/* This computer's connection to the Dari Link relay. The gateway keeps one
   WebSocket open to the relay, tells it which plans live here, and serves the
   Link requests the relay forwards for them with its own tokens: a plan's
   tokens never leave this computer. The relay protocol is JSON text frames:

   device to relay: `plans` (on connect and when they change), `ping`, and a
   request's `response` (status, headers), `data` (base64 chunks), `end`
   (with `error` when the stream broke).
   relay to device: `request` (id, method, path, headers, base64 body),
   `cancel` (id), `pong`. */

import { Buffer } from "node:buffer";

import { isDevicePlanKind } from "../models/subscriptions.js";
import type { DeviceKeys } from "./device_plan.js";
import { openBrowser, withLoopbackSignIn } from "./device_sign_in.js";
import { currentUsage, type SubscriptionCredential, type SubscriptionStore } from "./subscriptions/index.js";

// The calls a relayed request may make: a plan serving a model, and the
// subscription API's sign-in and removal (`/v1/subscriptions/...`).
const INFERENCE_PATHS = new Set(["/v1/responses", "/v1/messages", "/v1/chat/completions"]);
const SUBSCRIPTIONS = "/v1/subscriptions";
const SUBSCRIPTION_API = "/v1/organizations/current/credentials";
const PLAN_HEADER = "x-dari-device-plan";
// Headers the relay's caller set that the gateway builds itself.
const OWN_HEADERS = new Set(["host", "content-length", "connection", "authorization", "x-api-key", PLAN_HEADER]);

export type DeviceRelayTiming = {
  pingMs: number;
  // Without a frame from the relay this long, the connection is dead.
  deadMs: number;
  // How often plans are compared with what the relay was last told.
  plansMs: number;
  backoffMinMs: number;
  backoffMaxMs: number;
};

const DEFAULT_TIMING: DeviceRelayTiming = {
  pingMs: 25_000,
  deadMs: 60_000,
  plansMs: 5_000,
  backoffMinMs: 1_000,
  backoffMaxMs: 30_000,
};

export type DeviceRelayOptions = {
  // The relay's address, as `https://...` or `wss://...`, or how to look it
  // up before each connection; null when this computer has none.
  relay: { url: string | (() => Promise<string>); credential: string } | null;
  // Who paired this computer, when known.
  userEmail?: string;
  gateway: { id: string | null; name: string; version: string };
  subscriptions: SubscriptionStore;
  keys: DeviceKeys;
  // The gateway's handler for routed calls, called in process.
  serve: (request: Request) => Promise<Response>;
  // The subscription API (`handleSubscriptionRequest`), called in process.
  manage: (request: Request) => Promise<Response | null>;
  openBrowser?: (url: string) => void;
  timing?: Partial<DeviceRelayTiming>;
};

/** What `GET /v1/device/status` answers, for the menu bar app. */
export type DeviceStatus = {
  /** "refused": the relay ended the connection for good, the computer signed out of Dari. */
  relay: "connected" | "connecting" | "off" | "refused";
  user_email?: string;
  device: { id: string | null; name: string };
  plans: Array<{ id: string; provider: string; name: string; label: string | null; account_email: string | null }>;
  serving: { active: number; last_at?: string };
  apps: [];
};

type DevicePlan = {
  id: string;
  provider: string;
  name: string;
  label: string | null;
  account_email: string | null;
  unavailable_until: string | null;
  usage: Array<{ model_family?: string; minutes: number; utilization: number; resets_at: string }>;
  // To the minute, so serving does not change the frame on every request.
  last_used_at: string | null;
};

type RequestFrame = {
  type: "request";
  id: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | null;
};

export class DeviceRelay {
  private readonly timing: DeviceRelayTiming;
  private readonly manage: DeviceRelayOptions["manage"];
  private socket: WebSocket | null = null;
  private state: DeviceStatus["relay"];
  private stopped = false;
  private backoffMs: number;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private lastFrameAt = 0;
  private reportedPlans = "";
  // The requests being served, by the relay's id for each.
  private readonly active = new Map<string, AbortController>();
  private lastServedAt: Date | null = null;

  constructor(private readonly options: DeviceRelayOptions) {
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.backoffMs = this.timing.backoffMinMs;
    this.state = options.relay === null ? "off" : "connecting";
    this.manage = withLoopbackSignIn(options.manage, {
      open: options.openBrowser ?? openBrowser,
      changed: () => this.reportPlans(),
    });
  }

  start(): void {
    if (this.options.relay === null) return;
    void this.connect();
    this.timers = [
      setInterval(() => this.heartbeat(), Math.min(this.timing.pingMs, this.timing.deadMs / 2)),
      setInterval(() => this.reportPlans(), this.timing.plansMs),
    ];
    for (const timer of this.timers) timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    if (this.reconnect !== null) clearTimeout(this.reconnect);
    this.socket?.close();
    for (const controller of this.active.values()) controller.abort();
  }

  status(): DeviceStatus {
    const { id, name } = this.options.gateway;
    return {
      relay: this.state,
      ...(this.options.userEmail === undefined ? {} : { user_email: this.options.userEmail }),
      device: { id, name },
      plans: this.plans().map(({ id, provider, name, label, account_email }) => ({ id, provider, name, label, account_email })),
      serving: {
        active: this.active.size,
        ...(this.lastServedAt === null ? {} : { last_at: this.lastServedAt.toISOString() }),
      },
      apps: [],
    };
  }

  // The plans on this computer Link may serve: the owner's own. API keys are
  // hosted Dari's.
  private plans(): DevicePlan[] {
    return this.options.subscriptions.list()
      .filter((credential) => credential.owner === null && isDevicePlanKind(credential.provider))
      .map(devicePlan);
  }

  /** Tell the relay the plans here, when they differ from what it was last told. */
  private reportPlans(force = false): void {
    if (this.state !== "connected") return;
    const frame = JSON.stringify({ type: "plans", plans: this.plans() });
    if (!force && frame === this.reportedPlans) return;
    this.reportedPlans = frame;
    this.socket?.send(frame);
  }

  private retry(): void {
    this.state = "connecting";
    this.reconnect = setTimeout(() => void this.connect(), this.backoffMs);
    this.backoffMs = Math.min(this.backoffMs * 2, this.timing.backoffMaxMs);
  }

  private async connect(): Promise<void> {
    const { url: address, credential } = this.options.relay!;
    let url: string;
    try {
      url = typeof address === "string" ? address : await address();
    } catch (error) {
      console.error("Dari Link relay lookup failed", error instanceof Error ? error.message : String(error));
      if (!this.stopped) this.retry();
      return;
    }
    if (this.stopped) return;
    const { id, name, version } = this.options.gateway;
    let socket: WebSocket;
    try {
      socket = new WebSocket(`${url.replace(/^http/, "ws").replace(/\/+$/, "")}/v1/device/connect`, {
        headers: {
          authorization: `Bearer ${credential}`,
          ...(id === null ? {} : { "x-dari-gateway-id": id }),
          // Percent-encoded: a header holds only ASCII, and a computer's name, such as
          // "Ada’s MacBook", may not.
          "x-dari-gateway-name": encodeURIComponent(name),
          "x-dari-gateway-version": version,
        },
      } as unknown as string[]);
    } catch (error) {
      // A relay address the socket refuses must not stop the gateway serving this computer.
      console.error("Dari Link relay connect failed", error instanceof Error ? error.message : String(error));
      if (!this.stopped) this.retry();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.state = "connected";
      this.backoffMs = this.timing.backoffMinMs;
      this.lastFrameAt = Date.now();
      this.reportPlans(true);
    };
    socket.onmessage = (event) => {
      this.lastFrameAt = Date.now();
      if (typeof event.data === "string") this.receive(event.data);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      for (const controller of this.active.values()) controller.abort();
      // The relay closes with 4001 when this computer's credential was revoked.
      if (this.stopped || event.code === 4001) {
        this.state = this.stopped ? "off" : "refused";
        return;
      }
      // 4002: another connection took this computer, such as a second gateway
      // with its id. Waiting the longest before reconnecting keeps the two
      // from trading it back and forth.
      if (event.code === 4002) this.backoffMs = this.timing.backoffMaxMs;
      this.retry();
    };
    // A failed attempt closes the socket too, which retries.
    socket.onerror = () => {};
  }

  private heartbeat(): void {
    if (this.state !== "connected" || this.socket === null) return;
    if (Date.now() - this.lastFrameAt > this.timing.deadMs) {
      this.socket.close();
      return;
    }
    this.socket.send(JSON.stringify({ type: "ping" }));
  }

  private receive(text: string): void {
    let frame: { type?: string; id?: string };
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (frame.type === "request") void this.serveRequest(frame as RequestFrame);
    else if (frame.type === "cancel" && frame.id !== undefined) this.active.get(frame.id)?.abort();
  }

  private send(frame: Record<string, unknown>): void {
    if (this.state === "connected") this.socket?.send(JSON.stringify(frame));
  }

  private async serveRequest(frame: RequestFrame): Promise<void> {
    const controller = new AbortController();
    this.active.set(frame.id, controller);
    this.lastServedAt = new Date();
    try {
      let response: Response;
      try {
        response = await this.dispatch(frame, controller.signal);
      } catch (error) {
        console.error("device request failed", error instanceof Error ? error.message : String(error));
        response = refusal(500, "The gateway on this computer could not serve the request.", "internal_error");
      }
      // The plans a sign-in or a call just changed go first.
      this.reportPlans();
      this.send({ type: "response", id: frame.id, status: response.status, headers: Object.fromEntries(response.headers) });
      await this.stream(frame.id, response, controller.signal);
    } finally {
      this.active.delete(frame.id);
      this.reportPlans();
    }
  }

  private async stream(id: string, response: Response, signal: AbortSignal): Promise<void> {
    if (response.body === null) {
      this.send({ type: "end", id });
      return;
    }
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (signal.aborted) {
          await reader.cancel();
          return;
        }
        if (done) break;
        this.send({ type: "data", id, data: Buffer.from(value).toString("base64") });
      }
      this.send({ type: "end", id });
    } catch (error) {
      this.send({ type: "end", id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async dispatch(frame: RequestFrame, signal: AbortSignal): Promise<Response> {
    const url = new URL(frame.path, "http://device.local");
    const headers = new Headers();
    let plan: string | undefined;
    for (const [name, value] of Object.entries(frame.headers ?? {})) {
      const key = name.toLowerCase();
      if (key === PLAN_HEADER) plan = value;
      else if (!OWN_HEADERS.has(key)) headers.set(key, value);
    }
    const body = frame.body == null ? null : Buffer.from(frame.body, "base64");
    const init = { method: frame.method, headers, signal, ...(body === null || body.length === 0 ? {} : { body }) };

    if (frame.method === "POST" && INFERENCE_PATHS.has(url.pathname)) {
      if (plan === undefined || plan === "") {
        return refusal(400, "A relayed call names the plan to serve it on.", "invalid_request");
      }
      const key = this.options.keys.issue(plan);
      headers.set("authorization", `Bearer ${key}`);
      headers.set("x-api-key", key);
      return await this.options.serve(new Request(url, init));
    }

    if (url.pathname === `${SUBSCRIPTIONS}/oauth/sessions` || url.pathname === `${SUBSCRIPTIONS}/oauth/sessions/complete`) {
      if (frame.method === "POST") return await this.subscriptionCall(url, init, url.pathname.slice(SUBSCRIPTIONS.length));
    }
    const removing = url.pathname.startsWith(`${SUBSCRIPTIONS}/`) ? decodeURIComponent(url.pathname.slice(SUBSCRIPTIONS.length + 1)) : null;
    if (frame.method === "DELETE" && removing !== null && !removing.includes("/")) {
      const credential = this.options.subscriptions.get(removing);
      if (credential === null || credential.owner !== null) {
        return Response.json({ detail: "That plan is not on this computer." }, { status: 404 });
      }
      return await this.subscriptionCall(url, init, `/${credential.name}`);
    }
    return refusal(403, "The relay may not make that call.", "permission_denied");
  }

  private async subscriptionCall(url: URL, init: RequestInit, path: string): Promise<Response> {
    const target = new URL(`${SUBSCRIPTION_API}${path}${url.search}`, "http://device.local");
    return (await this.manage(new Request(target, init))) ?? Response.json({ detail: "Not found" }, { status: 404 });
  }
}

function refusal(status: number, message: string, code: string): Response {
  return Response.json({ error: { message, type: code, code } }, { status });
}

// A plan as a `plans` frame names it: never its tokens. Usage reported without
// per-window detail has only its binding window, which still counts against a
// plan's share limit, so it is one window here.
function devicePlan(credential: SubscriptionCredential): DevicePlan {
  const now = new Date();
  const usage = currentUsage(credential, now);
  const windows = usage === null || usage === undefined
    ? []
    : usage.windows.length > 0
      ? usage.windows
      : [{ minutes: Math.max(1, Math.ceil((usage.resetsAt.getTime() - now.getTime()) / 60_000)), utilization: usage.utilization, resetsAt: usage.resetsAt }];
  return {
    id: credential.id,
    provider: credential.provider,
    name: credential.name,
    label: credential.label,
    account_email: credential.accountEmail,
    unavailable_until: credential.unavailableUntil !== null && credential.unavailableUntil > now
      ? credential.unavailableUntil.toISOString()
      : null,
    usage: windows.map((window) => ({
      ...("modelFamily" in window && window.modelFamily !== undefined ? { model_family: window.modelFamily } : {}),
      minutes: window.minutes,
      utilization: window.utilization,
      resets_at: window.resetsAt.toISOString(),
    })),
    last_used_at: credential.lastUsedAt === null
      ? null
      : new Date(Math.floor(credential.lastUsedAt.getTime() / 60_000) * 60_000).toISOString(),
  };
}
