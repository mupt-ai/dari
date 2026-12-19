/* Serving a Dari Link request on one plan of this computer, which came over
   the device relay (device_relay.ts). Hosted Dari chose the plan; this gateway
   serves exactly that plan through the SDK, with no router, API key, hosted
   Dari fallback, or Activity. */

import { HttpError } from "../http/errors.js";
import { linkUnavailableError, modelNotGranted, plansExhausted } from "../link/errors.js";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { modelSubscriptions, subscriptionModelProvider } from "../models/subscriptions.js";
import { LOCAL_PROVIDER } from "../platform/routing_contract.js";
import { handleGranted, refusal, type EmbeddedGrant } from "../sdk/inference.js";
import type { Credentials, RoutingUpdate } from "../sdk/pool.js";
import type { SubscriptionKind } from "../types.js";
import type { GatewayConfig } from "./config.js";
import { localChatGPTBinding } from "./local_chatgpt.js";
import { readLocalModels } from "./local_models.js";
import { refreshRefusedToken } from "../sdk/plans/access.js";
import {
  activeModelHolds,
  freshAccessToken,
  isChatGPTSignIn,
  isHeld,
  type OAuthFetch,
  type SubscriptionStore,
} from "./subscriptions/index.js";

export type DevicePlanDeps = {
  subscriptions: SubscriptionStore;
  fetch: OAuthFetch;
  // The gateway config's endpoints, which serve plans as they serve keys.
  providers: GatewayConfig["providers"];
  // A directory of the models engines on this computer serve (local_models.ts).
  localModels?: string;
  planConcurrency?: Partial<Record<SubscriptionKind, number>>;
};

/**
 * Serve a relayed request on `plan` alone, for `model`: one of the owner's
 * plans, or a shared local engine (`local/<id>`). `binding` is a native app's
 * local ChatGPT consent (local_chatgpt.ts), rechecked before every call.
 */
export async function serveDevicePlan(
  deps: DevicePlanDeps,
  request: Request,
  plan: string,
  model: string,
  binding?: string,
): Promise<Response> {
  const checkPlan: EmbeddedGrant["checkPlan"] = binding === undefined ? undefined : (served, id, kind) => {
    const current = deps.subscriptions.get(plan);
    if (id !== plan || kind !== "openai_codex" || served !== model || !current
      || current.signInRefused !== null || localChatGPTBinding(deps.subscriptions, current) !== binding) {
      throw new HttpError(403, "The local ChatGPT account changed.", "plan_not_granted");
    }
  };
  let credentials: Credentials;
  try {
    checkPlan?.(model, plan, "openai_codex");
    credentials = await deviceCredentials(deps, plan, model);
  } catch (error) {
    return refusal(request, error);
  }
  return await handleGranted(request, {
    routes: [{ model, credentials }],
    ...(deps.planConcurrency === undefined ? {} : { planConcurrency: deps.planConcurrency }),
    onStateChange: (update) => recordUpdate(deps, update),
  }, { id: `device:${plan}`, appId: "device", ...(checkPlan ? { checkPlan } : {}) });
}

async function deviceCredentials(deps: DevicePlanDeps, plan: string, model: string): Promise<Credentials> {
  if (plan.startsWith("local/")) {
    const local = readLocalModels(deps.localModels, true);
    const shared = local.models.find(({ id }) => id === plan);
    const endpoint = local.providers[LOCAL_PROVIDER];
    if (plan !== model || shared === undefined || endpoint === undefined) {
      throw new HttpError(404, "That model is not shared on this Mac.", "link_device_plan_missing");
    }
    return {
      id: plan, provider: "local", baseUrl: endpoint.baseUrl,
      ...(endpoint.contextWindow === undefined ? {} : { contextWindow: endpoint.contextWindow }),
      ...(endpoint.maxOutputTokens === undefined ? {} : { maxOutputTokens: endpoint.maxOutputTokens }),
      ...(endpoint.input === undefined ? {} : { input: endpoint.input }),
      ...(shared.thinking === undefined ? {} : { thinking: shared.thinking }),
    };
  }
  const current = deps.subscriptions.get(plan);
  if (current === null || current.owner !== null) {
    throw new HttpError(404, "That plan is not on this computer.", "link_device_plan_missing");
  }
  if (!CANONICAL_MODELS.some(({ id }) => id === model) || !modelSubscriptions(model).includes(current.provider)) {
    throw modelNotGranted(model);
  }
  const now = new Date();
  const modelHold = activeModelHolds(current, now).find((hold) => hold.model === model);
  if (modelHold !== undefined || isHeld(current, now)) {
    throw linkUnavailableError(plansExhausted([current.provider], modelHold?.until ?? current.unavailableUntil));
  }
  const accessToken = await freshAccessToken(deps.subscriptions, current, { fetch: deps.fetch });
  const fresh = deps.subscriptions.get(plan) ?? current;
  // A ChatGPT plan's endpoint depends on how it signed in (sdk/router/resolve.ts candidateConfig).
  const endpoint = current.provider !== "openai_codex" ? subscriptionModelProvider(current.provider)
    : isChatGPTSignIn(fresh.refreshToken) ? "chatgpt" : "openai-codex";
  const baseUrl = deps.providers[endpoint]?.baseUrl;
  return {
    id: plan, provider: current.provider, accessToken, refreshToken: fresh.refreshToken,
    expiresAt: fresh.expiresAt.toISOString(), accountId: fresh.accountId, accountEmail: fresh.accountEmail,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  };
}

// What a request found out about its plan, kept for the plan's next request.
async function recordUpdate({ subscriptions, fetch }: DevicePlanDeps, update: RoutingUpdate): Promise<void> {
  if (update.type === "hold") {
    const until = new Date(update.until);
    const reason = update.reason ?? "Usage limit reached.";
    if (update.model === undefined) subscriptions.markUnavailable(update.id, until, reason);
    else subscriptions.holdModel(update.id, update.model, until, reason);
  } else if (update.type === "usage") {
    subscriptions.recordUsage(update.id, {
      utilization: update.utilization,
      resetsAt: new Date(update.until),
      windows: (update.windows ?? []).map(({ until, ...window }) => ({ ...window, resetsAt: new Date(until) })),
    });
  } else if (update.type === "signInRefused") {
    // The provider refused the plan's token, or answered it 401/403: refresh
    // it for the plan's next request, at most once in ten minutes. Never a
    // hold: a refresh the provider refuses holds the plan itself
    // (sdk/plans/access.ts), and a 403 that was only a permission error
    // leaves a plan that still serves.
    await refreshRefusedToken(subscriptions, update.id, { fetch });
  }
}
