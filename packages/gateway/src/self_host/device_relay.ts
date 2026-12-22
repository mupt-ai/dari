/* This computer's connection to the Dari Link relay. The gateway keeps a
   WebSocket open to the relay, tells it which plans live here, and serves the
   Link requests the relay forwards for them with its own tokens: a plan's
   tokens never leave this computer. The relay protocol is JSON text frames:

   device to relay: `plans` (on connect and when they change), `ping`, and a
   request's `response` (status, headers), `data` (base64 chunks), `end`
   (with `error` when the stream broke).
   relay to device: `request` (id, method, path, headers, base64 body),
   `cancel` (id), `pong`, `move`. On a move the computer opens another
   socket and waits for its pong before sending `moved` on the first. Each
   socket finishes the requests it received. A gateway another one replaces
   sends `leaving` and finishes its requests while the new one connects. */

import { localChatGPTBinding } from "./local_chatgpt.js";
import { Buffer } from "node:buffer";

import { ATTEMPT_HEADER, DEVICE_PLAN_HEADER, DeviceAttempts } from "../link/device_attempt.js";
import { readLocalModels } from "./local_models.js";
import { isDevicePlanKind } from "../models/subscriptions.js";
import { openBrowser, withLoopbackSignIn } from "./device_sign_in.js";
import { usageBody } from "./subscriptions/http.js";
import { activeModelHolds, isChatGPTSignIn, type PlanRecord, type SubscriptionStore } from "./subscriptions/index.js";

// The calls a relayed request may make: a plan serving a model, and the
// subscription API's sign-in and removal (`/v1/subscriptions/...`).
const INFERENCE_PATHS = new Set(["/v1/responses", "/v1/messages", "/v1/chat/completions"]);
const SUBSCRIPTIONS = "/v1/subscriptions";
const SUBSCRIPTION_API = "/v1/organizations/current/credentials";
// Headers the relay's caller set that the gateway builds itself (or never accepts on a device).
const OWN_HEADERS = new Set(["host", "content-length", "connection", "authorization", "x-api-key", "dari-credentials"]);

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

const CONNECT_SETTLE_MS = 2_000;

export type DeviceRelayOptions = {
  // The relay's address, as `https://...` or `wss://...`, or how to look it
  // up before each connection; null when this computer has none.
  relay: { url: string | (() => Promise<string>); credential: string } | null;
  // Who paired this computer, when known.
  userEmail?: string;
  gateway: { id: string | null; name: string; version: string };
  subscriptions: SubscriptionStore;
  localModels?: string;
  // The gateway's handler for routed calls, called in process.
  serve: (request: Request, plan: string, model: string) => Promise<Response>;
  // The subscription API (`handleSubscriptionRequest`), called in process.
  manage: (request: Request) => Promise<Response | null>;
  openBrowser?: (url: string) => void;
  timing?: Partial<DeviceRelayTiming>;
};

/** What `GET /v1/device/status` answers, for the menu bar app. */
export type DeviceStatus = {
  /** "refused": the relay ended the connection for good; the computer was removed from Dari Link, or its pairing ended. */
  relay: "connected" | "connecting" | "off" | "refused";
  user_email?: string;
  device: { id: string | null; name: string };
  plans: DevicePlan[];
  serving: { active: number; last_at?: string };
  apps: [];
};

/** Only loopback status includes quotas. The relay gets the plan identity. */
type DevicePlan = {
  // Only in local status. Binding eligibility is not an app grant.
  sign_in?: "chatgpt" | "codex";
  link_eligible?: boolean;
  id: string;
  provider: string;
  name: string;
  label: string | null;
  account_email: string | null;
  // The provider's id for the account, when its sign-in carries one (a
  // ChatGPT account id): the same id on two computers is one account.
  account_id: string | null;
  unavailable_until: string | null;
  // The provider refused the plan's refresh token: its sign-in is gone until
  // the user signs in to it again, which a hold that ends does not say.
  needs_reconnect: boolean;
  usage?: NonNullable<ReturnType<typeof usageBody>>["windows"];
  model_holds?: Array<{ model: string; unavailable_until: string }>;
  // When `usage` was read; null when it is empty.
  usage_observed_at?: string | null;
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

type Connection = {
  socket: WebSocket;
  lastFrameAt: number;
  moveAgain: boolean;
  active: Map<string, AbortController>;
};

export class DeviceRelay {
  private readonly attempts = new DeviceAttempts();
  private readonly timing: DeviceRelayTiming;
  private readonly manage: DeviceRelayOptions["manage"];
  private primary: Connection | null = null;
  private candidate: Connection | null = null;
  private readonly connections = new Set<Connection>();
  // Includes looking up the address and waiting to retry a failed dial.
  private dialing = false;
  private state: DeviceStatus["relay"];
  private stopped = false;
  private left = false;
  private backoffMs: number;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private reportedPlans = "";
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
    this.state = "off";
    for (const connection of this.connections) {
      connection.socket.close();
      for (const controller of connection.active.values()) controller.abort();
    }
  }

  /**
   * Whether a connection is being opened. The relay may still accept it after
   * this gateway closes it, and take it for the newest, so `leave` waits for it.
   * Only for as long as a relay that answers takes: every update, and the
   * launch that brings it, would otherwise wait up to `deadMs` on one that does
   * not. Should such a relay accept it after all, it closes the new gateway's
   * connection, which that gateway opens again (`onclose`, code 4002).
   */
  connecting(): boolean {
    return this.candidate !== null && Date.now() - this.candidate.lastFrameAt < CONNECT_SETTLE_MS;
  }

  /** Take no new requests: the gateway replacing this one connects for them. */
  leave(): void {
    this.left = true;
    if (this.reconnect !== null) clearTimeout(this.reconnect);
    this.candidate?.socket.close();
    this.candidate = null;
    this.state = "off";
    if (this.primary !== null) this.send(this.primary, { type: "leaving" });
  }

  activeRequests(): number {
    return [...this.connections].reduce((count, c) => count + c.active.size, 0);
  }

  status(): DeviceStatus {
    const { id, name } = this.options.gateway;
    return {
      relay: this.state,
      ...(this.options.userEmail === undefined ? {} : { user_email: this.options.userEmail }),
      device: { id, name },
      plans: this.plans(),
      serving: {
        active: this.activeRequests(),
        ...(this.lastServedAt === null ? {} : { last_at: this.lastServedAt.toISOString() }),
      },
      apps: [],
    };
  }

  // The plans on this computer Link may serve: the owner's own. API keys are
  // hosted Dari's.
  private plans(reporting = false): DevicePlan[] {
    const plans = this.options.subscriptions.list()
      .filter((credential) => credential.owner === null && isDevicePlanKind(credential.provider))
      .map((credential) => {
        const plan = devicePlan(credential);
        if (!reporting) {
          const now = new Date();
          const usage = usageBody(credential, now, true);
          plan.usage = usage?.windows ?? [];
          plan.usage_observed_at = usage?.observed_at ?? null;
          plan.unavailable_until = credential.unavailableUntil && credential.unavailableUntil > now
            ? credential.unavailableUntil.toISOString() : null;
          plan.model_holds = activeModelHolds(credential, now).map((hold) => ({
            model: hold.model, unavailable_until: hold.until.toISOString(),
          }));
        }
        // Keep the real id for local management. Give Link a distinct account
        // binding, so old Codex grants never become local ChatGPT grants.
        if (credential.provider === "openai_codex") {
          const binding = localChatGPTBinding(this.options.subscriptions, credential);
          if (reporting) plan.id = binding ?? plan.id;
          else {
            plan.sign_in = isChatGPTSignIn(credential.refreshToken) ? "chatgpt" : "codex";
            plan.link_eligible = binding !== null;
          }
        }
        return plan;
      });
    for (const { id } of readLocalModels(this.options.localModels, true).models) {
      plans.push({
        id, provider: "local", name: id, label: "Dari Inference", account_email: null, account_id: null,
        unavailable_until: null, needs_reconnect: false, last_used_at: null,
      });
    }
    return plans;
  }

  /** Tell the relay the plans here, when they differ from what it was last told. */
  private reportPlans(force = false): void {
    const primary = this.primary;
    // A socket that is closing drops a frame without a word, so the plans
    // count as told only when it is open.
    if (this.state !== "connected" || primary === null || primary.socket.readyState !== WebSocket.OPEN) return;
    const frame = JSON.stringify({ type: "plans", plans: this.plans(true) });
    if (!force && frame === this.reportedPlans) return;
    this.reportedPlans = frame;
    primary.socket.send(frame);
  }

  private retry(): void {
    if (!this.primary) this.state = "connecting";
    this.reconnect = setTimeout(() => void this.connect(), this.backoffMs);
    this.backoffMs = Math.min(this.backoffMs * 2, this.timing.backoffMaxMs);
  }

  private async connect(): Promise<void> {
    this.dialing = true;
    const moving = this.primary !== null;
    const { url: address, credential } = this.options.relay!;
    let url: string;
    try {
      url = typeof address === "string" ? address : await address();
    } catch (error) {
      console.error("Dari Link relay lookup failed", error instanceof Error ? error.message : String(error));
      if (!this.stopped && !this.left) this.retry();
      return;
    }
    if (this.stopped || this.left) return;
    const { id, name, version } = this.options.gateway;
    let socket: WebSocket;
    try {
      socket = new WebSocket(`${url.replace(/^http/, "ws").replace(/\/+$/, "")}/v1/device/connect`, {
        headers: {
          authorization: `Bearer ${credential}`,
          "x-dari-gateway-accepts": "move",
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
    const connection: Connection = { socket, active: new Map(), lastFrameAt: Date.now(), moveAgain: false };
    this.connections.add(connection);
    this.candidate = connection;
    // A refused upgrade can still open and then immediately close. A pong
    // means the relay finished its connect write and checked the pairing.
    const promote = () => {
      const previous = this.primary;
      this.primary = connection;
      this.candidate = null;
      this.dialing = false;
      this.state = "connected";
      this.backoffMs = this.timing.backoffMinMs;
      this.reportPlans(true);
      if (previous) this.send(previous, { type: "moved" });
      if (connection.moveAgain) void this.connect();
    };
    socket.onopen = () => {
      if (this.stopped || this.left) return;
      connection.lastFrameAt = Date.now();
      if (moving) this.send(connection, { type: "ping" });
      else promote();
    };
    socket.onmessage = (event) => {
      if (this.stopped || typeof event.data !== "string") return;
      connection.lastFrameAt = Date.now();
      const type = this.receive(connection, event.data);
      if (type === "pong" && this.candidate === connection) promote();
      if (type === "move") {
        if (connection === this.candidate) connection.moveAgain = true;
        else if (connection === this.primary && !this.dialing) void this.connect();
      }
    };
    socket.onclose = (event) => {
      this.connections.delete(connection);
      for (const controller of connection.active.values()) controller.abort();
      if (this.stopped || this.left) return;
      if (event.code === 4001) {
        this.stop();
        this.state = "refused";
        return;
      }
      if (connection === this.primary) {
        this.primary = null;
        this.state = "connecting";
        if (this.dialing) return;
      } else if (connection === this.candidate) this.candidate = null;
      else return;
      this.dialing = true;
      if (event.code === 4002) this.backoffMs = this.timing.backoffMaxMs;
      this.retry();
    };
    // A failed attempt closes the socket too, which retries.
    socket.onerror = () => {};
  }

  private heartbeat(): void {
    for (const c of this.connections) {
      // One that has not opened in that time is as dead as one gone quiet.
      // Closing it retries the dial, which a move would otherwise wait on
      // for as long as the handshake hangs.
      if (Date.now() - c.lastFrameAt > this.timing.deadMs) c.socket.close();
      else this.send(c, { type: "ping" });
    }
  }

  private receive(connection: Connection, text: string): string | undefined {
    let frame: { type?: string; id?: string };
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (frame.type === "request") void this.serveRequest(connection, frame as RequestFrame);
    else if (frame.type === "cancel" && frame.id !== undefined) connection.active.get(frame.id)?.abort();
    return frame.type;
  }

  private send(connection: Connection, frame: Record<string, unknown>): void {
    if (connection.socket.readyState === WebSocket.OPEN) connection.socket.send(JSON.stringify(frame));
  }

  private async serveRequest(connection: Connection, frame: RequestFrame): Promise<void> {
    // A duplicate transport frame must not replace the live cancellation handle.
    if (connection.active.has(frame.id)) return;
    const controller = new AbortController();
    connection.active.set(frame.id, controller);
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
      const headers = Object.fromEntries([...response.headers].filter(([name]) =>
        !/rate-?limit|^x-codex-|^retry-after$/i.test(name)));
      this.send(connection, { type: "response", id: frame.id, status: response.status, headers });
      await this.stream(connection, frame.id, response, controller.signal);
    } finally {
      connection.active.delete(frame.id);
      this.reportPlans();
    }
  }

  private async stream(connection: Connection, id: string, response: Response, signal: AbortSignal): Promise<void> {
    if (response.body === null) {
      this.send(connection, { type: "end", id });
      return;
    }
    const reader = response.body.getReader();
    // A pending read might never produce a chunk after cancellation.
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) return cancel();
      for (;;) {
        const { done, value } = await reader.read();
        if (signal.aborted) return;
        if (done) break;
        this.send(connection, { type: "data", id, data: Buffer.from(value).toString("base64") });
      }
      this.send(connection, { type: "end", id });
    } catch (error) {
      this.send(connection, { type: "end", id, error: error instanceof Error ? error.message : String(error) });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  private async dispatch(frame: RequestFrame, signal: AbortSignal): Promise<Response> {
    const url = new URL(frame.path, "http://device.local");
    const headers = new Headers();
    let plan: string | undefined;
    let attempt: string | undefined;
    for (const [name, value] of Object.entries(frame.headers ?? {})) {
      const key = name.toLowerCase();
      if (key === DEVICE_PLAN_HEADER) plan = value;
      else if (key === ATTEMPT_HEADER) attempt = value;
      else if (!OWN_HEADERS.has(key)) headers.set(key, value);
    }
    const body = frame.body == null ? null : Buffer.from(frame.body, "base64");
    const init = { method: frame.method, headers, signal, ...(body === null || body.length === 0 ? {} : { body }) };

    const inference = frame.method === "POST" && INFERENCE_PATHS.has(url.pathname);
    if (attempt !== undefined && !inference) return refusal(403, "Invalid device attempt.", "permission_denied");
    if (inference) {
      if (plan === undefined || plan === "") {
        return refusal(400, "A relayed call names the plan to serve it on.", "invalid_request");
      }
      const model = attempt === undefined || body === null ? null
        : this.attempts.accept(attempt, this.options.gateway.id, plan, frame.path, body);
      if (model === null) return refusal(403, "Invalid device attempt.", "permission_denied");
      if (plan.startsWith("siwc_") || isChatGPTSignIn(this.options.subscriptions.get(plan)?.refreshToken ?? "")) {
        return refusal(403, "Use the local ChatGPT endpoint.", "permission_denied");
      }
      return await this.options.serve(new Request(url, init), plan, model);
    }

    if (url.pathname === `${SUBSCRIPTIONS}/oauth/sessions` || url.pathname === `${SUBSCRIPTIONS}/oauth/sessions/complete`) {
      if (frame.method === "POST") return await this.subscriptionCall(url, init, url.pathname.slice(SUBSCRIPTIONS.length));
    }
    const removing = url.pathname.startsWith(`${SUBSCRIPTIONS}/`) ? decodeURIComponent(url.pathname.slice(SUBSCRIPTIONS.length + 1)) : null;
    if (frame.method === "DELETE" && removing !== null && !removing.includes("/")) {
      const store = this.options.subscriptions;
      const credential = removing.startsWith("siwc_")
        ? store.list().find((plan) => localChatGPTBinding(store, plan) === removing) ?? null
        : store.get(removing);
      if (credential === null || credential.owner !== null) {
        return Response.json({ detail: "That plan is not on this computer." }, { status: 404 });
      }
      return await this.subscriptionCall(url, init, `/${credential.name}`);
    }
    return refusal(403, "The relay may not make that call.", "permission_denied");
  }

  private async subscriptionCall(url: URL, init: RequestInit, path: string): Promise<Response> {
    const target = new URL(`${SUBSCRIPTION_API}${path}${url.search}`, "http://device.local");
    const response = await this.manage(new Request(target, init));
    if (!response) return Response.json({ detail: "Not found" }, { status: 404 });
    // Keep quota details out of all sign-in and removal replies, including nested summaries.
    if (!response.body || !response.headers.get("content-type")?.includes("application/json")) return response;
    const privateFields = new Set(["usage", "usage_observed_at", "model_holds", "unavailable_until", "unavailable_reason"]);
    const body = JSON.stringify(await response.json(), (key, value) => privateFields.has(key) ? undefined : value);
    return new Response(body, { status: response.status, headers: { "content-type": "application/json" } });
  }
}

function refusal(status: number, message: string, code: string): Response {
  return Response.json({ error: { message, type: code, code } }, { status });
}

// Explicit allowlist: a device report must not carry local limits or reset times.
function devicePlan(credential: PlanRecord): DevicePlan {
  return {
    id: credential.id,
    provider: credential.provider,
    name: credential.name,
    label: credential.label,
    account_email: credential.accountEmail,
    account_id: credential.accountId,
    unavailable_until: null,
    needs_reconnect: credential.signInRefused !== null,
    last_used_at: credential.lastUsedAt === null
      ? null
      : new Date(Math.floor(credential.lastUsedAt.getTime() / 60_000) * 60_000).toISOString(),
  };
}
