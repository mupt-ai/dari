import { CLAUDE_ORG_OAUTH_REFUSAL } from "../../providers/subscription_limits.js";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { createRouterPlatform } from "./platform.js";
import { SubscriptionStore } from "../../self_host/subscriptions/index.js";
import { codexAccessToken, tokens } from "../../self_host/subscriptions/test_support.js";
import type { Source } from "../../models/sources.js";
import { noRoutingMemory, routerLookup } from "./test_support.js";

// With every Claude Code plan at its limit, a banked reset is spent on the
// plan out longest when the model's sources and the router's threshold say so
// (models/sources.ts shouldSpendReset), as on hosted Dari.
function gatewayWithTwoHeldPlans(policy: { sources: Source[]; resetMinHours: number }, grantEndsAt?: Date) {
  const db = new Database(":memory:");
  const subscriptions = new SubscriptionStore(db);
  const calls: string[] = [];
  const platform = createRouterPlatform({
    organizationId: "org",
    userId: "user",
    authenticate: (key) => (key === "k" ? "key-1" : null),
    providers: {},
    router: routerLookup({ default: { main: [{ models: ["anthropic/claude-sonnet-5-5"] }] } }),
    subscriptions,
    ...noRoutingMemory,
    providerApiKey: async () => undefined,
    autoRouting: false,
    fetch: async (url, init) => {
      calls.push(`${init.method ?? "GET"} ${url}`);
      if (url.includes("/api/oauth/usage")) {
        return Response.json({ cedar_ember: { eligible: true, next_grant_id: "g", grants: [{ id: "g", usable_now: true, resets_left: 1, ...(grantEndsAt ? { ends_at: grantEndsAt.toISOString() } : {}) }] } });
      }
      if (url.endsWith("/api/oauth/profile")) return Response.json({ organization: { uuid: "org_1" } });
      if (url.endsWith("/reset_rate_limits")) return Response.json({ result: "reset" });
      throw new Error(`unexpected request to ${url}`);
    },
  });
  const expiresAt = new Date(Date.now() + 86_400_000);
  const a = subscriptions.connect(tokens({ accountEmail: "a@example.com", expiresAt }), null)!;
  const b = subscriptions.connect(tokens({ accountEmail: "b@example.com", expiresAt }), null)!;
  subscriptions.markUnavailable(b.id, new Date(Date.now() + 3_600_000), "usage_limit");
  const hold = (signInRefused?: true) => platform.markSubscriptionUnavailable!({
    signInRefused,
    userId: "owner",
    credentialId: a.id,
    limit: { oauthProvider: "anthropic_claude_code", resetsAt: new Date(Date.now() + 1_800_000), reason: signInRefused ? CLAUDE_ORG_OAUTH_REFUSAL : "usage_limit" },
    ...policy,
  });
  return { subscriptions, calls, hold, a, b };
}

const SPEND = ["POST https://api.anthropic.com/api/organizations/org_1/reset_rate_limits"];
const posts = (calls: string[]) => calls.filter((call) => call.startsWith("POST"));

test("an organization OAuth refusal holds the Claude plan without refreshing it or spending a reset", async () => {
  const g = gatewayWithTwoHeldPlans({ sources: ["plan", "reset"], resetMinHours: 0 });
  expect(await g.hold(true)).toBe(false);
  expect(g.subscriptions.get(g.a.id)!.unavailableReason).toBe(CLAUDE_ORG_OAUTH_REFUSAL);
  expect(g.subscriptions.get(g.a.id)!.signInRefused).toBeNull();
  expect(g.calls).toEqual([]);
});

test("a plan out longer than the threshold spends a banked reset", async () => {
  const g = gatewayWithTwoHeldPlans({ sources: ["plan", "reset"], resetMinHours: 0.5 });
  expect(await g.hold()).toBe(true);
  expect(g.subscriptions.get(g.b.id)!.unavailableUntil).toBeNull();
  expect(g.subscriptions.get(g.a.id)!.unavailableUntil).not.toBeNull();
  expect(posts(g.calls)).toEqual(SPEND);
});

test("a short wait keeps the reset", async () => {
  const g = gatewayWithTwoHeldPlans({ sources: ["plan", "reset"], resetMinHours: 24 });
  expect(await g.hold()).toBe(false);
  expect(posts(g.calls)).toEqual([]);
});

test("a short wait still spends a reset that would expire before the plan returns", async () => {
  const g = gatewayWithTwoHeldPlans({ sources: ["plan", "reset"], resetMinHours: 24 }, new Date(Date.now() + 600_000));
  expect(await g.hold()).toBe(true);
  expect(posts(g.calls)).toEqual(SPEND);
});

test("a model without reset in its sources never spends one", async () => {
  const g = gatewayWithTwoHeldPlans({ sources: ["plan", "key"], resetMinHours: 0 });
  expect(await g.hold()).toBe(false);
  expect(posts(g.calls)).toEqual([]);
});

// ChatGPT plans signed in with Codex's sign-in report their usage and bank
// resets on the Codex backend; plans on Sign in with ChatGPT report neither.
function gatewayWithCodexPlans(
  signIns: Array<"codex" | "chatgpt">,
  policy: { sources: Source[]; resetMinHours: number },
  weeklyUsedPercent?: number,
  // What OpenAI answers a refresh of a Codex sign-in.
  refresh?: () => Response,
) {
  const db = new Database(":memory:");
  const subscriptions = new SubscriptionStore(db);
  const calls: string[] = [];
  const spent: string[] = [];
  const platform = createRouterPlatform({
    organizationId: "org",
    userId: "user",
    authenticate: (key) => (key === "k" ? "key-1" : null),
    providers: {},
    router: routerLookup({ default: { main: [{ models: ["openai/gpt-5.5"] }] } }),
    subscriptions,
    ...noRoutingMemory,
    providerApiKey: async () => undefined,
    autoRouting: false,
    fetch: async (url, init) => {
      calls.push(`${init.method ?? "GET"} ${url}`);
      const backend = "https://chatgpt.com/backend-api";
      if (url === "https://auth.openai.com/oauth/token" && refresh !== undefined) return refresh();
      if (url === `${backend}/wham/usage`) {
        return Response.json({
          rate_limit: { allowed: false, limit_reached: true, primary_window: { used_percent: 100, reset_at: Math.floor(Date.now() / 1000) + 10_800 },
            ...(weeklyUsedPercent === undefined ? {} : { secondary_window: { used_percent: weeklyUsedPercent, reset_at: Math.floor(Date.now() / 1000) + 400_000 } }),
          },
          rate_limit_reset_credits: { available_count: 1 },
        });
      }
      if (url === `${backend}/wham/rate-limit-reset-credits`) {
        return Response.json({
          credits: [
            // Soonest to expire, but not one this plan can spend.
            { id: "credit_unusable", reset_type: "codex_rate_limits", status: "available", is_supported_by_plan: false, expires_at: "2026-12-04T00:00:00Z" },
            { id: "credit_1", reset_type: "codex_rate_limits", status: "available" },
          ],
        });
      }
      if (url === `${backend}/wham/rate-limit-reset-credits/consume`) {
        spent.push(JSON.parse(String(init.body)).credit_id);
        return Response.json({ code: "reset" });
      }
      throw new Error(`unexpected request to ${url}`);
    },
  });
  const expiresAt = new Date(Date.now() + 86_400_000);
  const plans = signIns.map((signIn, index) => subscriptions.connect(tokens({
    provider: "openai_codex",
    accountId: `acct_${index}`,
    accountEmail: `${index}@example.com`,
    expiresAt,
    ...(signIn === "codex" ? { refreshToken: `codex-refresh-${index}` } : {}),
  }), null)!);
  const hold = (plan: (typeof plans)[number], signInRefused?: true) => platform.markSubscriptionUnavailable!({
    userId: "owner",
    credentialId: plan.id,
    limit: { oauthProvider: "openai_codex", resetsAt: new Date(Date.now() + 1_800_000), reason: "usage_limit" },
    ...policy,
    ...(signInRefused ? { signInRefused } : {}),
  });
  return { subscriptions, calls, spent, hold, plans, platform };
}

test("with every Codex sign-in plan held, a banked reset is spent on the plan out longest", async () => {
  const g = gatewayWithCodexPlans(["codex", "codex"], { sources: ["plan", "reset"], resetMinHours: 0.5 });
  g.subscriptions.markUnavailable(g.plans[1]!.id, new Date(Date.now() + 3_600_000), "usage_limit");
  expect(await g.hold(g.plans[0]!)).toBe(true);
  expect(posts(g.calls)).toEqual(["POST https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume"]);
  // The credit the plan cannot spend is passed over for one it can.
  expect(g.spent).toEqual(["credit_1"]);
});

test("a plan on Sign in with ChatGPT is never read for usage or resets", async () => {
  const g = gatewayWithCodexPlans(["chatgpt", "chatgpt"], { sources: ["plan", "reset"], resetMinHours: 0 });
  g.subscriptions.markUnavailable(g.plans[1]!.id, new Date(Date.now() + 3_600_000), "usage_limit");
  expect(await g.hold(g.plans[0]!)).toBe(false);
  expect(g.calls).toEqual([]);
});

test("a Sign in with ChatGPT plan beside a Codex sign-in one is left out of the Codex recovery", async () => {
  const g = gatewayWithCodexPlans(["codex", "chatgpt"], { sources: ["plan", "reset"], resetMinHours: 0.5 });
  g.subscriptions.markUnavailable(g.plans[1]!.id, new Date(Date.now() + 3_600_000), "usage_limit");
  await g.hold(g.plans[0]!);
  // Only the Codex plan is read: its own usage, its credits, and the spend.
  expect(g.calls.every((call) => call.includes("/wham/"))).toBe(true);
  expect(g.subscriptions.get(g.plans[1]!.id)!.unavailableUntil).not.toBeNull();
});

test("a Sign in with ChatGPT plan still serving does not stop a Codex plan's banked reset", async () => {
  const g = gatewayWithCodexPlans(["codex", "chatgpt"], { sources: ["plan", "reset"], resetMinHours: 0.5 });
  expect(await g.hold(g.plans[0]!)).toBe(true);
  expect(posts(g.calls)).toEqual(["POST https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume"]);
  expect(g.subscriptions.get(g.plans[0]!.id)!.unavailableUntil).toBeNull();
});

test("a spent five-hour window is not held until a nearly full weekly window resets", async () => {
  const g = gatewayWithCodexPlans(["codex"], { sources: ["plan"], resetMinHours: 0 }, 99);
  await g.hold(g.plans[0]!);
  const heldMs = g.subscriptions.get(g.plans[0]!.id)!.unavailableUntil!.getTime() - Date.now();
  expect(heldMs).toBeLessThan(4 * 3_600_000);
});

test("a plan whose weekly window is spent too is held until that resets", async () => {
  const g = gatewayWithCodexPlans(["codex"], { sources: ["plan"], resetMinHours: 0 }, 100);
  await g.hold(g.plans[0]!);
  const heldMs = g.subscriptions.get(g.plans[0]!.id)!.unavailableUntil!.getTime() - Date.now();
  expect(heldMs).toBeGreaterThan(100 * 3_600_000);
});

test("a retry on a ChatGPT plan goes only to a plan signed in the same way", async () => {
  const g = gatewayWithCodexPlans(["codex", "chatgpt", "chatgpt"], { sources: ["plan"], resetMinHours: 0 });
  const retry = (provider: string) => g.platform.nextSubscription!({ userId: "owner", provider, model: "openai/gpt-5.5", conversationId: "c" });
  // The Codex backend's request retries on the Codex plan, which is the one that was held.
  expect((await retry("openai-codex"))?.credentialId).toBe(g.plans[0]!.id);
  g.subscriptions.markUnavailable(g.plans[0]!.id, new Date(Date.now() + 3_600_000), "usage_limit");
  expect(await retry("openai-codex")).toBeUndefined();
  // OpenAI's API request retries on a Sign in with ChatGPT plan only.
  expect([g.plans[1]!.id, g.plans[2]!.id]).toContain((await retry("openai"))?.credentialId!);
});

const REFRESH = "POST https://auth.openai.com/oauth/token";

test("a ChatGPT plan whose access token is refused before its expiry is refreshed and serves the retry", async () => {
  const fresh = codexAccessToken("acct_0");
  const g = gatewayWithCodexPlans(["codex"], { sources: ["plan"], resetMinHours: 0 }, undefined,
    () => Response.json({ access_token: fresh, refresh_token: "codex-refresh-rotated", expires_in: 3600 }));
  const plan = g.plans[0]!;
  expect(await g.hold(plan, true)).toBe(true);
  expect(g.subscriptions.get(plan.id)).toMatchObject({ unavailableUntil: null, accessToken: fresh, refreshToken: "codex-refresh-rotated" });
  const retry = await g.platform.nextSubscription!({ userId: "owner", provider: "openai-codex", model: "openai/gpt-5.5", conversationId: "c" });
  expect(retry).toMatchObject({ credentialId: plan.id, apiKey: fresh });

  // The new token refused as well: the plan sits out, and is not refreshed again.
  expect(await g.hold(plan, true)).toBe(false);
  expect(g.subscriptions.get(plan.id)!.unavailableUntil).not.toBeNull();
  expect(g.calls.filter((call) => call === REFRESH)).toHaveLength(1);
});

test("a ChatGPT plan whose refresh is refused too is held and asks to sign in again", async () => {
  const g = gatewayWithCodexPlans(["codex"], { sources: ["plan"], resetMinHours: 0 }, undefined,
    () => Response.json({ error: "invalid_grant" }, { status: 400 }));
  const plan = g.plans[0]!;
  expect(await g.hold(plan, true)).toBe(false);
  expect(g.subscriptions.get(plan.id)!.unavailableUntil).not.toBeNull();
  expect(g.subscriptions.get(plan.id)!.signInRefused).toContain("Sign in to it again");
});
