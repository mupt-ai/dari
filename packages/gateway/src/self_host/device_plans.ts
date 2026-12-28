/* The plans on this computer, for programs here that serve other apps from
   them, such as Dari Link's `dlink`: which there are, a call on exactly one of
   them, and signing in to and out of them. Their tokens never leave this
   process. Over loopback, with a gateway key:

   GET    /v1/device/plans                      the plans, without quotas
   POST   /v1/device/plans/{id}/v1/messages     a call on that plan (also
                                                /v1/responses and
                                                /v1/chat/completions); its
                                                `model` is `dari/model/<id>`
   DELETE /v1/device/plans/{id}                 sign out of it
   POST   /v1/device/sign-ins                   start a sign-in
   POST   /v1/device/sign-ins/complete          its plan, or 202 until then */

import { HttpError, errorResponse } from "../http/errors.js";
import { isDevicePlanKind } from "../models/subscriptions.js";
import { explicitModelId } from "../protocol/input/router_model.js";
import { openBrowser, withLoopbackSignIn } from "./device_sign_in.js";
import { localChatGPTBinding } from "./local_chatgpt.js";
import { readLocalModels } from "./local_models.js";
import { usageBody } from "./subscriptions/http.js";
import { activeModelHolds, isChatGPTSignIn, type PlanRecord, type SubscriptionStore } from "./subscriptions/index.js";

// The calls a plan serves.
const INFERENCE_PATHS = new Set(["/v1/responses", "/v1/messages", "/v1/chat/completions"]);
const SUBSCRIPTION_API = "/v1/organizations/current/credentials";
// Headers the caller set that the gateway builds itself (or never accepts on a device).
const OWN_HEADERS = ["host", "content-length", "connection", "authorization", "x-api-key", "dari-credentials"];

const DEVICE_PLANS_ROUTE = "/v1/device/plans";
const DEVICE_SIGN_INS_ROUTE = "/v1/device/sign-ins";

export type DevicePlansOptions = {
  subscriptions: SubscriptionStore;
  localModels?: string;
  // Serves a call on one plan (`serveDevicePlan`).
  // `binding` is a ChatGPT sign-in's id as reported, rechecked before every call.
  serve: (request: Request, plan: string, model: string, binding?: string) => Promise<Response>;
  // The subscription API (`handleSubscriptionRequest`).
  manage: (request: Request) => Promise<Response | null>;
  openBrowser?: (url: string) => void;
};

/** Only `list` includes quotas. `reported` is the plan identity, which may leave this computer. */
export type DevicePlan = {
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

export class DevicePlans {
  private readonly manage: DevicePlansOptions["manage"];

  constructor(private readonly options: DevicePlansOptions) {
    this.manage = withLoopbackSignIn(options.manage, options.openBrowser ?? openBrowser);
  }

  /** The plans with their quotas, for this computer's own screens. */
  list(): DevicePlan[] {
    return this.plans(false);
  }

  /** The plans as an app elsewhere may know them. */
  reported(): DevicePlan[] {
    return this.plans(true);
  }

  /**
   * Serve a call on exactly `plan`, by its id as reported. A ChatGPT sign-in
   * serves only by its `siwc_` id, which names the account its user agreed to
   * share.
   */
  private async serve(request: Request, plan: string, model: string): Promise<Response> {
    const binding = plan.startsWith("siwc_") ? plan : undefined;
    const id = binding === undefined ? plan : this.bound(binding)?.id;
    if (id === undefined || (binding === undefined && isChatGPTSignIn(this.options.subscriptions.get(plan)?.refreshToken ?? ""))) {
      return refusal(403, "That ChatGPT account is not on this computer.", "permission_denied");
    }
    const headers = new Headers(request.headers);
    for (const name of OWN_HEADERS) headers.delete(name);
    return await this.options.serve(new Request(request, { headers }), id, model, binding);
  }

  /** Start a sign-in on this computer, or ask whether it finished. */
  private async signIn(request: Request, complete: boolean): Promise<Response> {
    return await this.subscriptionCall("POST", `/oauth/sessions${complete ? "/complete" : ""}`, await request.text());
  }

  /** Sign out of a plan, by its id as reported. */
  private async remove(id: string): Promise<Response> {
    const store = this.options.subscriptions;
    const credential = id.startsWith("siwc_") ? this.bound(id) : store.get(id);
    if (credential === null || credential.owner !== null) {
      return Response.json({ detail: "That plan is not on this computer." }, { status: 404 });
    }
    return await this.subscriptionCall("DELETE", `/${credential.name}?scope=user`);
  }

  // The ChatGPT sign-in a reported `siwc_` id names.
  private bound(binding: string): PlanRecord | null {
    const store = this.options.subscriptions;
    return store.list().find((plan) => localChatGPTBinding(store, plan) === binding) ?? null;
  }

  /** The loopback routes above, or null for any other. The caller checked the gateway key. */
  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const { method } = request;
    if (url.pathname === DEVICE_PLANS_ROUTE && method === "GET") {
      return Response.json({ plans: this.reported() }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === DEVICE_SIGN_INS_ROUTE && method === "POST") return await this.signIn(request, false);
    if (url.pathname === `${DEVICE_SIGN_INS_ROUTE}/complete` && method === "POST") return await this.signIn(request, true);
    const named = /^\/v1\/device\/plans\/([^/]+)(\/v1\/.+)?$/.exec(url.pathname);
    if (named === null) return null;
    const plan = decodeURIComponent(named[1]!);
    const path = named[2];
    if (path === undefined) return method === "DELETE" ? await this.remove(plan) : null;
    if (method !== "POST" || !INFERENCE_PATHS.has(path)) return null;
    const body = await request.text();
    const model = explicitModelId(namedModel(body));
    if (model === null) return errorResponse(new HttpError(400, "Name the model as dari/model/<id>.", "invalid_request"));
    return await this.serve(new Request(new URL(path + url.search, url), {
      method, headers: request.headers, body, signal: request.signal,
    }), plan, model);
  }

  // Only the owner's own. API keys are hosted Dari's.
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
        // Keep the real id for local management. Report a distinct account
        // binding, so a Codex grant never becomes a ChatGPT one.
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

  private async subscriptionCall(method: string, path: string, body?: string): Promise<Response> {
    const response = await this.manage(new Request(`http://device.local${SUBSCRIPTION_API}${path}`, { method, ...(body === undefined ? {} : { body }) }));
    if (!response) return Response.json({ detail: "Not found" }, { status: 404 });
    // Keep quota details out of all sign-in and removal replies, including nested summaries.
    if (!response.body || !response.headers.get("content-type")?.includes("application/json")) return response;
    const privateFields = new Set(["usage", "usage_observed_at", "model_holds", "unavailable_until", "unavailable_reason"]);
    const kept = JSON.stringify(await response.json(), (key, value) => privateFields.has(key) ? undefined : value);
    return new Response(kept, { status: response.status, headers: { "content-type": "application/json" } });
  }
}

function namedModel(body: string): string | undefined {
  try {
    const { model } = JSON.parse(body) as { model?: unknown };
    return typeof model === "string" ? model : undefined;
  } catch {
    return undefined;
  }
}

/** Refuse a call before it reaches a plan. */
export function refusal(status: number, message: string, code: string): Response {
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
