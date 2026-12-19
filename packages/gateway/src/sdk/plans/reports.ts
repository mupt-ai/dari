import { codexUsageFromReport, fetchCodexUsageReport } from "../../providers/codex_usage.js";
import { openCodeGoUsageFromReport, tokenPassUsageFromCredits, type SubscriptionUsage } from "../../providers/subscription_limits.js";
import {
  claimClaudeReset,
  claudeOrganizationUuid,
  claudeResetsFromReport,
  claudeUsageFromReport,
  claudeUsageReport,
  codexResets,
  consumeCodexReset,
  uuidv5,
  type BankedReset,
} from "../../providers/subscription_resets.js";
import type { SubscriptionCredentials } from "../auth.js";
import { isChatGPTSignIn, type OAuthFetch } from "../oauth.js";
import type { RoutingUpdate } from "../pool.js";

/* What a plan's provider says about it outside a request: its usage now, and
   the limit resets it has banked. Claude Code and ChatGPT report usage on the
   responses they serve; these read it for a plan that served nothing lately,
   and for OpenCode Go and Vercel Token Pass, which report none on responses. */

/**
 * A plan, with its stable ID. `baseUrl` is the endpoint that serves it, where
 * a Claude Code or ChatGPT plan's usage and resets are read too. OpenCode Go
 * and Token Pass report usage only from their own services, so a plan served
 * elsewhere reports none: its token never goes to a host that does not serve it.
 */
export type PlanCredentials = SubscriptionCredentials & { id: string; baseUrl?: string };
/** A limit reset the provider banked for the plan. */
export type Reset = { id: string; label: string; expiresAt: string | null; usable: boolean };

const READ_TIMEOUT_MS = 8_000;
const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const TOKEN_PASS_CREDITS_URL = "https://ai-gateway.vercel.sh/v1/credits";
// Names a spend, so a repeat reuses its request id (the control plane's).
const USE_NAMESPACE = "0c7d4b2e-8f1a-4c3e-9b6d-5a2e1f0d7c48";

const send: OAuthFetch = (url, init) => fetch(url, init);

/**
 * The plan's usage as its provider reports it now, as a `usage` update for
 * the pool's state; null when its provider reports none (Muse Code, Grok, a
 * ChatGPT plan signed in with Sign in with ChatGPT). Pass a fresh access token.
 */
export async function readUsage(plan: PlanCredentials): Promise<Extract<RoutingUpdate, { type: "usage" }> | null> {
  const usage = await planUsage(plan, send);
  return usage === null ? null : usageUpdate(plan.id, usage);
}

/** The plan's banked limit resets, the soonest to expire first. Claude Code and ChatGPT signed in with Codex bank them. */
export async function listResets(plan: PlanCredentials): Promise<Reset[]> {
  return (await planResets(plan, send)).map(({ id, label, expiresAt, usable }) => ({
    id, label, expiresAt: expiresAt?.toISOString() ?? null, usable,
  }));
}

/**
 * Spend one of the plan's banked resets (`listResets`, which says whether it
 * is usable now). The provider's answer: "reset" when it restored the plan.
 * `spendId` is your name for this spend, kept until you see an answer: a
 * retry with the same one is the same request, which the provider spends
 * only once. A Claude grant can hold several resets; each is its own spend.
 */
export async function useReset(plan: PlanCredentials, resetId: string, spendId: string): Promise<string> {
  return await spendReset(plan, resetId, spendId, send);
}

/** Internal, with the caller's fetch: the plan's usage, or null. */
export async function planUsage(plan: PlanCredentials, fetch: OAuthFetch, now = new Date()): Promise<SubscriptionUsage | null> {
  switch (plan.provider) {
    case "anthropic_claude_code":
      return claudeUsageFromReport(await claudeUsageReport(fetch, plan.accessToken, plan.baseUrl), now);
    case "openai_codex":
      // OpenAI offers a Sign in with ChatGPT token no usage endpoint. Read
      // outside the gateway's once-a-minute slot, which belongs to reading a
      // failed call's cause.
      return isChatGPTSignIn(plan.refreshToken) ? null : codexUsageFromReport(await fetchCodexUsageReport({
        accessToken: plan.accessToken, fetch, ...(plan.baseUrl === undefined ? {} : { baseUrl: plan.baseUrl }),
      }), now);
    case "opencode_go": {
      if (plan.baseUrl !== undefined) return null;
      const response = await fetch(OPENCODE_GO_USAGE_URL, {
        method: "GET",
        headers: {
          Accept: "application/json", Authorization: `Bearer ${plan.accessToken}`, "User-Agent": "dari-gateway",
          ...(plan.accountId === null ? {} : { "x-opencode-org-id": plan.accountId }),
        },
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      // Go answers 403 for a workspace without a Go plan.
      if (!response.ok) throw new Error(`OpenCode Go usage read failed with status ${response.status}.`);
      return openCodeGoUsageFromReport(await response.json(), now);
    }
    case "vercel_token_pass": {
      if (plan.baseUrl !== undefined) return null;
      const response = await fetch(TOKEN_PASS_CREDITS_URL, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${plan.accessToken}`, "User-Agent": "dari-gateway" },
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`Token Pass usage read failed with status ${response.status}.`);
      return tokenPassUsageFromCredits(await response.json(), now);
    }
    default:
      return null;
  }
}

/** Internal, with the caller's fetch: the plan's banked resets. */
export async function planResets(plan: PlanCredentials, fetch: OAuthFetch): Promise<BankedReset[]> {
  if (plan.provider === "openai_codex") {
    return isChatGPTSignIn(plan.refreshToken) ? [] : await codexResets(fetch, codexAccess(plan));
  }
  if (plan.provider !== "anthropic_claude_code") return [];
  return claudeResetsFromReport(await claudeUsageReport(fetch, plan.accessToken, plan.baseUrl));
}

/** Internal, with the caller's fetch: spend one banked reset (`useReset`). */
export async function spendReset(plan: PlanCredentials, resetId: string, spendId: string, fetch: OAuthFetch): Promise<string> {
  const requestId = uuidv5(spendId, USE_NAMESPACE);
  if (plan.provider === "openai_codex") {
    // A Sign in with ChatGPT token is not a Codex one: it banks no resets and is never sent there.
    if (isChatGPTSignIn(plan.refreshToken)) return "unavailable";
    return await consumeCodexReset(fetch, codexAccess(plan), resetId, requestId);
  }
  if (plan.provider !== "anthropic_claude_code") return "unavailable";
  const organizationUuid = await claudeOrganizationUuid(fetch, plan.accessToken, plan.baseUrl);
  if (organizationUuid === null) throw new Error("Claude did not name the account's organization.");
  return await claimClaudeReset(fetch, plan.accessToken, { organizationUuid, grantId: resetId, requestId }, plan.baseUrl);
}

/** A plan's usage as the pool's `usage` update. */
export function usageUpdate(id: string, usage: SubscriptionUsage): Extract<RoutingUpdate, { type: "usage" }> {
  return {
    type: "usage", id, utilization: usage.utilization, until: usage.resetsAt.toISOString(),
    ...(usage.windows.length > 0 ? { windows: usage.windows.map(({ resetsAt, ...window }) => ({ ...window, until: resetsAt.toISOString() })) } : {}),
  };
}

const codexAccess = (plan: PlanCredentials) => ({
  accessToken: plan.accessToken, accountId: plan.accountId, ...(plan.baseUrl === undefined ? {} : { baseUrl: plan.baseUrl }),
});
