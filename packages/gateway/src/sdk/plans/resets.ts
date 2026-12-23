import { CLAUDE_ORG_OAUTH_REFUSAL } from "../../providers/subscription_limits.js";
import {
  claimClaudeReset,
  claudeOrganizationUuid,
  claudeResetsFromReport,
  claudeUsageFromReport,
  claudeUsageReport,
  codexResets,
  codexUsage,
  consumeCodexReset,
  nextClaudeGrant,
  uuidv5,
  type BankedReset,
  type CodexAccess,
  type CodexUsage,
} from "../../providers/subscription_resets.js";
import { codexUsageFromReport, fetchCodexUsageReport } from "../../providers/codex_usage.js";
import { shouldSpendReset, type Source } from "../../models/sources.js";
import { refreshedAccessToken } from "./access.js";
import { isChatGPTSignIn, type OAuthFetch, type SubscriptionProvider } from "../oauth.js";
import { planResets, spendReset, type PlanCredentials } from "./reports.js";
import { isHeld, type PlanRecord, type PlanStore } from "./store.js";

/**
 * Banked limit resets of the gateway owner's Claude Code plans and ChatGPT
 * plans signed in with Codex's sign-in, as hosted Dari spends them
 * (dari-routing-backend subscription_recovery.ts and the control plane's
 * subscription_resets.py): listed and spent on request, and spent once every
 * plan of its provider is held when the model's sources say so
 * (models/sources.ts shouldSpendReset). A ChatGPT plan signed in with Sign in
 * with ChatGPT has none: OpenAI offers its token no usage or reset endpoint.
 */

/** The held model's sources and its router's reset threshold. */
export type ResetPolicy = { sources: readonly Source[]; resetMinHours: number };

/** Where the gateway reaches Claude and ChatGPT: the config's endpoints, or the providers'. */
export type ProviderBaseUrls = { claude?: string; codex?: string };

export function providerBaseUrls(providers: Record<string, { baseUrl: string }>): ProviderBaseUrls {
  return {
    ...(providers.anthropic === undefined ? {} : { claude: providers.anthropic.baseUrl }),
    ...(providers["openai-codex"] === undefined ? {} : { codex: providers["openai-codex"].baseUrl }),
  };
}

export type ResetDeps = {
  store: PlanStore;
  fetch: OAuthFetch;
  baseUrls?: ProviderBaseUrls;
  now?: Date;
};

// Names a spend, so a repeat reuses its request id (the control plane's).
const CODEX_REDEEM_NAMESPACE = "5f0b3d1e-6a43-4f0e-9a4f-1c2d0b8e7a11";
const CLAUDE_CLAIM_NAMESPACE = "9b6e2f4a-3c1d-4e8b-a7f0-2d5c8e1b6a93";
// A window this full blocks the plan when none reports 100%.
const EXHAUSTED_PERCENT = 99;

/** The plan as the SDK takes it, with its token and the endpoint the gateway reaches its provider at. */
export function sdkPlan(credential: PlanRecord, accessToken: string, baseUrls?: ProviderBaseUrls): PlanCredentials {
  const baseUrl = credential.provider === "anthropic_claude_code" ? baseUrls?.claude
    : credential.provider === "openai_codex" ? baseUrls?.codex : undefined;
  return {
    id: credential.id, provider: credential.provider, accessToken, refreshToken: credential.refreshToken,
    expiresAt: credential.expiresAt.toISOString(), accountId: credential.accountId, accountEmail: credential.accountEmail,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  };
}

/** Whether the provider reports this plan's usage and banks its resets. */
export function hasBankedResets(credential: PlanRecord): boolean {
  return credential.provider === "anthropic_claude_code" || codexSignIn(credential);
}

// A ChatGPT plan signed in with the Codex CLI's sign-in, served by the Codex
// backend whose usage report and credits the gateway reads.
export function codexSignIn(credential: PlanRecord): boolean {
  return credential.provider === "openai_codex" && !isChatGPTSignIn(credential.refreshToken);
}

/** The plan's banked resets, the soonest to expire first. */
export async function listResets(deps: ResetDeps, credential: PlanRecord): Promise<BankedReset[]> {
  const token = await refreshedAccessToken(deps.store, credential, deps);
  return await planResets(sdkPlan(credential, token, deps.baseUrls), deps.fetch);
}

/**
 * Spend one reset now: the provider's answer, "reset" when it restored the
 * plan, which is then released. Checked against a fresh list first: one spent
 * or gone answers "unavailable", one not usable yet "not_usable".
 */
export async function useReset(deps: ResetDeps, credential: PlanRecord, resetId: string): Promise<string> {
  const now = deps.now ?? new Date();
  const token = await refreshedAccessToken(deps.store, credential, deps);
  const plan = sdkPlan(credential, token, deps.baseUrls);
  const reset = (await planResets(plan, deps.fetch)).find((candidate) => candidate.id === resetId);
  if (reset === undefined) return "unavailable";
  if (!reset.usable) return "not_usable";
  // A ChatGPT credit is spent once, so a repeat names the same spend. A
  // Claude grant's spend is named by how many of its resets were left: a
  // retry is the same request, and the grant's next reset a new one.
  const spendId = credential.provider === "openai_codex" ? `${credential.id}:${resetId}` : `${credential.id}:${resetId}:${reset.remaining}`;
  const result = await spendReset(plan, resetId, spendId, deps.fetch);
  if (result === "reset") await readmit(deps, credential, token, now);
  return result;
}

/**
 * After a usage-limit hold on one of the owner's plans: correct a ChatGPT
 * plan's hold from Codex's report, and once every plan of the provider is
 * held, release one the provider already serves again or spend one banked
 * reset on the plan that would stay out longest, when the policy says so.
 * Returns whether a plan of the provider serves now.
 */
export async function recoverHeldPlans(deps: ResetDeps, held: PlanRecord, policy: ResetPolicy): Promise<boolean> {
  const now = deps.now ?? new Date();
  // A plan serves the held plan's requests only when it signed in the same way:
  // a request is built for one endpoint, OpenAI's API or the Codex backend.
  const serving = () => deps.store.list(held.provider).some((plan) => !isHeld(plan, now)
    && (plan.provider !== "openai_codex" || codexSignIn(plan) === codexSignIn(held)));
  try {
    if (held.provider === "openai_codex") await recoverCodex(deps, held, policy, now, serving);
    else if (held.provider === "anthropic_claude_code" && !serving()) await recoverClaude(deps, policy, now);
  } catch (error) {
    console.error("subscription recovery failed", error instanceof Error ? error.message : String(error));
  }
  return serving();
}

/**
 * A router's reset step (runtime/tiers.ts), reached with nothing above it
 * live: spend one banked reset on the first held plan of `kind` in plan
 * order, when worth it (shouldSpendReset). Whether a plan serves again.
 */
export async function spendResetStep(deps: ResetDeps, kind: SubscriptionProvider, resetMinHours: number): Promise<boolean> {
  const now = deps.now ?? new Date();
  const policy: ResetPolicy = { sources: ["plan", "reset"], resetMinHours };
  const held = deps.store.list(kind).filter((plan) => isHeld(plan, now) && hasBankedResets(plan));
  for (const plan of held) {
    const outcome = kind === "openai_codex"
      ? await redeemOnHold(deps, plan, plan.unavailableUntil!, policy, now)
      : await claimOnHold(deps, plan, policy, now);
    // At most one reset per outage.
    if (outcome !== "skipped") return outcome === "restored";
  }
  return false;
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

async function claimOnHold(deps: ResetDeps, plan: PlanRecord, policy: ResetPolicy, now: Date): Promise<"skipped" | "spent" | "restored"> {
  if (plan.unavailableReason === CLAUDE_ORG_OAUTH_REFUSAL) return "skipped";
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

async function recoverCodex(deps: ResetDeps, held: PlanRecord, policy: ResetPolicy, now: Date, serving: () => boolean): Promise<void> {
  const usages = new Map<string, CodexUsage | null>();
  const usageOf = async (plan: PlanRecord) => {
    if (!usages.has(plan.id)) {
      try {
        usages.set(plan.id, await codexUsage(deps.fetch, codexAccess(deps, plan, await refreshedAccessToken(deps.store, plan, deps))));
      } catch (error) {
        // The report only refines a hold that already landed.
        console.error("codex usage read failed", error instanceof Error ? error.message : String(error));
        usages.set(plan.id, null);
      }
    }
    return usages.get(plan.id)!;
  };
  const heldUsage = await usageOf(held);
  const recovery = heldUsage === null ? null : naturalRecovery(heldUsage, now);
  // Holds only grow.
  if (recovery !== null) deps.store.markUnavailable(held.id, recovery, held.unavailableReason ?? "ChatGPT usage limit reached.", now);
  if (serving()) return;
  const candidates: Array<{ plan: PlanRecord; recovery: Date }> = [];
  for (const plan of deps.store.list("openai_codex").filter(codexSignIn)) {
    const usage = await usageOf(plan);
    if (usage === null) continue;
    // The just-held plan's report can lag its own refusal.
    if (usage.allowed === true && plan.id !== held.id) {
      deps.store.markAvailable(plan.name, now);
      return;
    }
    const back = naturalRecovery(usage, now);
    if (back !== null && usage.availableResets > 0) candidates.push({ plan, recovery: back });
  }
  // The plan that would stay out longest gains the most from a reset.
  candidates.sort((a, b) => b.recovery.getTime() - a.recovery.getTime());
  for (const { plan, recovery: back } of candidates) {
    const outcome = await redeemOnHold(deps, plan, back, policy, now);
    // At most one credit per outage, even when Codex has not caught up.
    if (outcome !== "skipped") return;
  }
}

async function redeemOnHold(deps: ResetDeps, plan: PlanRecord, recovery: Date, policy: ResetPolicy, now: Date): Promise<"skipped" | "spent" | "restored"> {
  let access: CodexAccess;
  let resets: BankedReset[];
  try {
    access = codexAccess(deps, plan, await refreshedAccessToken(deps.store, plan, deps));
    // Only a credit the plan can spend now, as a spend on request checks.
    resets = (await codexResets(deps.fetch, access)).filter((reset) => reset.usable);
  } catch (error) {
    console.error("codex reset credit read failed", error instanceof Error ? error.message : String(error));
    return "skipped";
  }
  if (!shouldSpendReset({ ...policy, returnsAt: recovery, resets, now })) return "skipped";
  const creditId = resets[0]!.id;
  let code: string;
  try {
    // One outage is one exhausted window, so its reset names it.
    code = await consumeCodexReset(deps.fetch, access, creditId, uuidv5(`${plan.id}:${Math.trunc(recovery.getTime() / 1000)}`, CODEX_REDEEM_NAMESPACE));
  } catch (error) {
    // The credit may have been spent; never risk a second one.
    console.error("codex reset redemption failed", error instanceof Error ? error.message : String(error));
    return "spent";
  }
  // Codex declined without spending a credit; another plan may redeem one.
  if (code === "no_credit" || code === "nothing_to_reset") return "skipped";
  // A repeat for this outage restores only once Codex says the plan serves.
  const restored = code === "reset"
    || (code === "already_redeemed" && (await codexUsage(deps.fetch, access).catch(() => null))?.allowed === true);
  if (!restored) return "spent";
  await readmit(deps, plan, access.accessToken, now);
  return "restored";
}

// When a blocked ChatGPT plan returns on its own: the latest reset among the
// windows at their limit. A window only nearly full (Codex may round a spent
// one down) counts when none reports its limit, so a spent five-hour window
// is not stretched to a weekly one that still has room.
function naturalRecovery(usage: CodexUsage, now: Date): Date | null {
  if (usage.allowed !== false && usage.limitReached !== true) return null;
  const resetsOf = (atLeast: number) => usage.windows
    .filter(([used, resetAt]) => used >= atLeast && resetAt !== null && resetAt * 1000 > now.getTime())
    .map(([, resetAt]) => resetAt! * 1000);
  const spent = resetsOf(100);
  const future = spent.length > 0 ? spent : resetsOf(EXHAUSTED_PERCENT);
  return future.length > 0 ? new Date(Math.max(...future)) : null;
}

// A plan the provider restored: release its holds, and record its usage now
// when it can be read (a failed read leaves it to the next response).
async function readmit(deps: ResetDeps, plan: PlanRecord, token: string, now: Date): Promise<void> {
  deps.store.markAvailable(plan.name, now);
  try {
    const usage = plan.provider === "openai_codex"
      ? codexUsageFromReport(await fetchCodexUsageReport({ accessToken: token, fetch: deps.fetch as typeof fetch, ...(deps.baseUrls?.codex ? { baseUrl: deps.baseUrls.codex } : {}) }), now)
      : claudeUsageFromReport(await claudeUsageReport(deps.fetch, token, deps.baseUrls?.claude), now);
    if (usage !== null) deps.store.recordUsage(plan.id, usage, now);
  } catch (error) {
    console.error("usage read after a reset failed", error instanceof Error ? error.message : String(error));
  }
}

function codexAccess(deps: ResetDeps, plan: PlanRecord, token: string): CodexAccess {
  return { accessToken: token, accountId: plan.accountId, ...(deps.baseUrls?.codex ? { baseUrl: deps.baseUrls.codex } : {}) };
}
