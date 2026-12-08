import type { SubscriptionKind } from "../types.js";

// The execution providers whose models each kind of plan serves. A ChatGPT
// plan's OpenAI models execute as `openai` on a Sign in with ChatGPT token and
// as `openai-codex` on the Codex backend with a Codex sign-in's.
//
// The order is the order a model's plans serve it in, maker plans first, then
// the router's API credential. It matches the control plane's
// SUBSCRIPTION_OAUTH_PROVIDERS; keep the two in sync.
export const SUBSCRIPTION_MODEL_PROVIDERS: Record<SubscriptionKind, readonly string[]> = {
  anthropic_claude_code: ["anthropic"],
  openai_codex: ["openai", "openai-codex"],
  xai_grok: ["xai"],
  meta_muse: ["meta"],
  opencode_go: ["opencode-go"],
  vercel_token_pass: ["vercel-token-pass"],
};

// Every kind of plan. On hosted Dari each lives on the user's own computer,
// and Dari Link reaches it through the computer's relay connection; a
// self-hosted gateway keeps the kinds its config's `link.plans` lists.
export const DEVICE_PLAN_KINDS = Object.keys(SUBSCRIPTION_MODEL_PROVIDERS) as SubscriptionKind[];
export type DevicePlanKind = SubscriptionKind;

/** Whether this is a kind of plan, which lives on the user's own computer. */
export function isDevicePlanKind(kind: string): kind is DevicePlanKind {
  return (DEVICE_PLAN_KINDS as readonly string[]).includes(kind);
}
