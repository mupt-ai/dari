import {
  claimClaudeReset,
  claudeOrganizationUuid,
  claudeResetsFromReport,
  claudeUsageFromReport,
  claudeUsageReport,
  nextClaudeGrant,
  uuidv5,
  type BankedReset,
} from "../../providers/subscription_resets.js";
import { shouldSpendReset, type Source } from "../../models/sources.js";
import { refreshedAccessToken } from "./access.js";
import type { OAuthFetch } from "./oauth.js";
import { isHeld, type SubscriptionCredential, type SubscriptionStore } from "./store.js";

/**
 * Banked limit resets of the gateway owner's Claude Code plans, as hosted
 * Dari spends them (dari-routing-backend subscription_recovery.ts and the
 * control plane's subscription_resets.py): listed and spent on request, and
 * spent once every plan is held when the model's sources say so
 * (models/sources.ts shouldSpendReset). ChatGPT plans have none: Sign in with
 * ChatGPT offers no resets.
 */

/** The held model's sources and its router's reset threshold. */
export type ResetPolicy = { sources: readonly Source[]; resetMinHours: number };

/** Where the gateway reaches Claude: the config's endpoint, or Anthropic's. */
export type ProviderBaseUrls = { claude?: string };

export function providerBaseUrls(providers: Record<string, { baseUrl: string }>): ProviderBaseUrls {
  return providers.anthropic === undefined ? {} : { claude: providers.anthropic.baseUrl };
}

export type ResetDeps = {
  store: SubscriptionStore;
  fetch: OAuthFetch;
  baseUrls?: ProviderBaseUrls;
  now?: Date;
};

// Names a spend, so a repeat reuses its request id (the control plane's).
const USE_NAMESPACE = "0c7d4b2e-8f1a-4c3e-9b6d-5a2e1f0d7c48";
const CLAUDE_CLAIM_NAMESPACE = "9b6e2f4a-3c1d-4e8b-a7f0-2d5c8e1b6a93";

export function hasBankedResets(credential: SubscriptionCredential): boolean {
  return credential.provider === "anthropic_claude_code";
}

/** The plan's banked resets, the soonest to expire first. */
export async function listResets(deps: ResetDeps, credential: SubscriptionCredential): Promise<BankedReset[]> {
  const token = await refreshedAccessToken(deps.store, credential, deps);
  return claudeResetsFromReport(await claudeUsageReport(deps.fetch, token, deps.baseUrls?.claude));
}

/**
 * Spend one reset now: the provider's answer, "reset" when it restored the
 * plan, which is then released. Checked against a fresh list first: one spent
 * or gone answers "unavailable", one not usable yet "not_usable".
 */
export async function useReset(deps: ResetDeps, credential: SubscriptionCredential, resetId: string): Promise<string> {
  const now = deps.now ?? new Date();
  const token = await refreshedAccessToken(deps.store, credential, deps);
  const reset = (await listResets(deps, credential)).find((candidate) => candidate.id === resetId);
  if (reset === undefined) return "unavailable";
  if (!reset.usable) return "not_usable";
  const organizationUuid = await claudeOrganizationUuid(deps.fetch, token, deps.baseUrls?.claude);
  if (organizationUuid === null) throw new Error("Claude did not name the account's organization.");
  const result = await claimClaudeReset(deps.fetch, token, {
    organizationUuid,
    grantId: resetId,
    // The grant and how many of its resets were left: a retry is the same
    // request, and the grant's next reset a new one.
    requestId: uuidv5(`${credential.id}:${resetId}:${reset.remaining}`, USE_NAMESPACE),
  }, deps.baseUrls?.claude);
  if (result === "reset") await readmit(deps, credential, token, now);
  return result;
}

/**
 * After a usage-limit hold on one of the owner's Claude Code plans: once every
 * one is held, spend one banked reset on the plan that would stay out longest,
 * when the policy says so. Returns whether a plan of the provider serves now.
 */
export async function recoverHeldPlans(deps: ResetDeps, held: SubscriptionCredential, policy: ResetPolicy): Promise<boolean> {
  const now = deps.now ?? new Date();
  const serving = () => deps.store.activeCredential(held.provider, now) !== null;
  try {
    if (held.provider === "anthropic_claude_code" && !serving()) await recoverClaude(deps, policy, now);
  } catch (error) {
    console.error("subscription recovery failed", error instanceof Error ? error.message : String(error));
  }
  return serving();
}

async function recoverClaude(deps: ResetDeps, policy: ResetPolicy, now: Date): Promise<void> {
  const candidates = deps.store.list("anthropic_claude_code")
    .filter((plan) => isHeld(plan, now))
    .sort((a, b) => b.unavailableUntil!.getTime() - a.unavailableUntil!.getTime());
  for (const plan of candidates) {
    const outcome = await claimOnHold(deps, plan, policy, now);
    // At most one reset per outage.
    if (outcome !== "skipped") return;
  }
}

async function claimOnHold(deps: ResetDeps, plan: SubscriptionCredential, policy: ResetPolicy, now: Date): Promise<"skipped" | "spent" | "restored"> {
  let token: string;
  let grant: { grantId: string; organizationUuid: string } | null = null;
  try {
    token = await refreshedAccessToken(deps.store, plan, deps);
    const report = await claudeUsageReport(deps.fetch, token, deps.baseUrls?.claude);
    const resets = claudeResetsFromReport(report);
    if (!shouldSpendReset({ ...policy, returnsAt: plan.unavailableUntil!, resets, now })) return "skipped";
    const grantId = nextClaudeGrant(report);
    const organizationUuid = grantId === null ? null : await claudeOrganizationUuid(deps.fetch, token, deps.baseUrls?.claude);
    if (grantId !== null && organizationUuid !== null) grant = { grantId, organizationUuid };
  } catch (error) {
    console.error("claude reset grant read failed", error instanceof Error ? error.message : String(error));
    return "skipped";
  }
  if (grant === null) return "skipped";
  let result: string;
  try {
    result = await claimClaudeReset(deps.fetch, token, {
      ...grant,
      // One outage is one held window, so its end names it.
      requestId: uuidv5(`${plan.id}:${Math.trunc(plan.unavailableUntil!.getTime() / 1000)}`, CLAUDE_CLAIM_NAMESPACE),
    }, deps.baseUrls?.claude);
  } catch (error) {
    // The reset may have been spent; never risk a second one.
    console.error("claude reset claim failed", error instanceof Error ? error.message : String(error));
    return "spent";
  }
  if (result === "reset") {
    await readmit(deps, plan, token, now);
    return "restored";
  }
  // Claude declined without spending a reset; another plan may claim one.
  return ["not_limited", "ineligible", "cooldown"].includes(result) ? "skipped" : "spent";
}

// A plan the provider restored: release its holds, and record its usage now
// when it can be read (a failed read leaves it to the next response).
async function readmit(deps: ResetDeps, plan: SubscriptionCredential, token: string, now: Date): Promise<void> {
  deps.store.markAvailable(plan.name, now);
  try {
    const usage = claudeUsageFromReport(await claudeUsageReport(deps.fetch, token, deps.baseUrls?.claude), now);
    if (usage !== null) deps.store.recordUsage(plan.id, usage, now);
  } catch (error) {
    console.error("usage read after a reset failed", error instanceof Error ? error.message : String(error));
  }
}
