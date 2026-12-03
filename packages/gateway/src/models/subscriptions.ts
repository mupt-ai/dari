import { nativeModelId, providerForModel, type RouterModelPrice } from "@mupt-ai/dari-router/policy-engine";

import { providerModel } from "./canonical.js";
import type { ClientHarness, ResolvedRouterModelConfig, SubscriptionKind } from "../types.js";

// A ChatGPT plan's token (Sign in with ChatGPT) calls OpenAI's public API; a
// plan signed in with Codex's sign-in calls the Codex backend.
const CHATGPT_PLAN_URL = "https://api.openai.com/v1";
const CODEX_BACKEND_URL = "https://chatgpt.com/backend-api";

// The execution providers whose models each kind of plan serves. A ChatGPT
// plan's OpenAI models execute as `openai` on a Sign in with ChatGPT token and
// as `openai-codex` on the Codex backend with a Codex sign-in's.
//
// The order is the order a model's plans serve it in, maker plans first, then
// the router's API credential. It matches the control plane's
// SUBSCRIPTION_OAUTH_PROVIDERS; keep the two in sync.
const SUBSCRIPTION_MODEL_PROVIDERS: Record<SubscriptionKind, readonly string[]> = {
  anthropic_claude_code: ["anthropic"],
  openai_codex: ["openai", "openai-codex"],
  xai_grok: ["xai"],
  meta_muse: ["meta"],
  opencode_go: ["opencode-go"],
  vercel_token_pass: ["vercel-token-pass"],
};

// The plans hosted Dari may hold and serve ("Cloud" plans), and so the only
// plans Dari Link offers. Every other kind connects only on the user's own
// computer.
export const CLOUD_PLAN_KINDS = ["vercel_token_pass"] as const satisfies readonly SubscriptionKind[];
export type CloudPlanKind = (typeof CLOUD_PLAN_KINDS)[number];

/** Whether hosted Dari may hold and serve this kind of plan. */
export function isCloudPlanKind(kind: string): kind is CloudPlanKind {
  return (CLOUD_PLAN_KINDS as readonly string[]).includes(kind);
}

// The client each plan is limited to, as its provider limits it: a Claude Code
// plan serves only Claude Code, and a Muse Code plan only Muse Code.
const SUBSCRIPTION_CLIENTS: Partial<Record<SubscriptionKind, ClientHarness>> = {
  anthropic_claude_code: "claude_code",
  meta_muse: "muse_code",
};

/** The model provider whose models a plan serves, such as `openai`. */
export function subscriptionModelProvider(kind: SubscriptionKind): string {
  return SUBSCRIPTION_MODEL_PROVIDERS[kind][0]!;
}

/**
 * The plans that can serve a model, in the order they serve it: each whose
 * provider is the model's maker or serves it as its own model.
 */
export function modelSubscriptions(modelId: string): SubscriptionKind[] {
  const maker = providerForModel(modelId);
  return (Object.keys(SUBSCRIPTION_MODEL_PROVIDERS) as SubscriptionKind[]).filter((kind) => {
    const provider = subscriptionModelProvider(kind);
    return provider === maker || providerModel(modelId, provider) !== undefined;
  });
}

/**
 * The only client a plan may serve, or undefined when it serves any client,
 * as ChatGPT plans do.
 */
export function subscriptionClient(kind: SubscriptionKind): ClientHarness | undefined {
  return SUBSCRIPTION_CLIENTS[kind];
}

/**
 * Whether a plan may serve a model executed by `provider` for this client:
 * each plan serves only its own provider's models, and only to the client its
 * provider allows.
 */
export function subscriptionServes(
  kind: SubscriptionKind,
  provider: string,
  clientHarness: ClientHarness | undefined,
): boolean {
  if (!SUBSCRIPTION_MODEL_PROVIDERS[kind].includes(provider)) return false;
  const client = SUBSCRIPTION_CLIENTS[kind];
  return client === undefined || clientHarness === client;
}

// A ChatGPT plan signed in with Codex's sign-in (a plan hosted Dari supplies,
// or one on this computer) serves OpenAI models as the `openai-codex` provider
// through the Codex backend, at `baseUrl` when the gateway's config points it
// elsewhere.
export function codexModelConfig(
  modelId: string,
  price: RouterModelPrice | null,
  baseUrl = CODEX_BACKEND_URL,
): ResolvedRouterModelConfig {
  return {
    provider: "openai-codex",
    native_model_id: nativeModelId(modelId),
    api: "openai-codex-responses",
    base_url: baseUrl,
    // A plan bills no tokens; the catalog price only feeds cost estimates.
    cost: price ?? { input: 0, output: 0 },
    fast_mode: false,
  };
}

// A ChatGPT plan on this computer serves OpenAI models on OpenAI's Responses API with its own
// token, at `baseUrl` when the gateway's config points OpenAI elsewhere.
export function chatgptPlanModelConfig(
  modelId: string,
  price: RouterModelPrice | null,
  baseUrl = CHATGPT_PLAN_URL,
): ResolvedRouterModelConfig {
  return {
    provider: "openai",
    native_model_id: nativeModelId(modelId),
    api: "openai-responses",
    base_url: baseUrl,
    // A plan bills no tokens; the catalog price only feeds cost estimates.
    cost: price ?? { input: 0, output: 0 },
    fast_mode: false,
    chatgpt_plan: true,
  };
}
