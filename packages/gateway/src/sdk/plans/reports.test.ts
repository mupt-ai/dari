import { afterEach, expect, test } from "bun:test";
import { listResets, readUsage, useReset, type PlanCredentials } from "../../sdk.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
const claude: PlanCredentials = {
  id: "ada", provider: "anthropic_claude_code", accessToken: "sk-ant-oat01-ada", refreshToken: "sk-ant-ort01-ada",
  expiresAt: resetsAt, accountId: null, accountEmail: null, baseUrl: "https://claude.invalid",
};
// Claude's usage report, which carries both the plan's windows and its banked resets.
const report = {
  five_hour: { utilization: 25, resets_at: resetsAt },
  seven_day: { utilization: 50, resets_at: resetsAt },
  cedar_ember: { eligible: true, next_grant_id: "grant", grants: [{ id: "grant", resets_left: 3, usable_now: true, ends_at: resetsAt }] },
};

test("a plan's usage is read at its endpoint as the pool's usage update, with each window", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    return Response.json(report);
  }) as typeof fetch;

  expect(await readUsage(claude)).toEqual({
    type: "usage", id: "ada", utilization: 0.5, until: resetsAt,
    windows: [{ minutes: 300, utilization: 0.25, until: resetsAt }, { minutes: 10080, utilization: 0.5, until: resetsAt }],
  });
  expect(urls).toEqual(["https://claude.invalid/api/oauth/usage?cedar_ember=1&skip_spend=1"]);
  // A ChatGPT plan signed in with Sign in with ChatGPT has no usage report.
  expect(await readUsage({ ...claude, provider: "openai_codex", refreshToken: "siwc:app:refresh" })).toBeNull();
  expect(urls).toHaveLength(1);
});

test("a banked reset is listed, and a retried spend is spent once", async () => {
  const claims: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/oauth/profile")) return Response.json({ organization: { uuid: "org" } });
    if (init?.method === "POST") {
      claims.push(JSON.parse(String(init.body)).request_id);
      return Response.json({ result: "reset" });
    }
    return Response.json(report);
  }) as typeof fetch;

  expect(await listResets(claude)).toEqual([{ id: "grant", label: expect.any(String), expiresAt: resetsAt, usable: true }]);
  await useReset(claude, "grant", "spend-1");
  // The answer never arrived and the grant now has fewer resets left: the
  // retry names the same spend.
  report.cedar_ember.grants[0]!.resets_left = 2;
  await useReset(claude, "grant", "spend-1");
  expect(claims).toHaveLength(2);
  expect(claims[0]).toBe(claims[1]);
});

test("a Sign in with ChatGPT plan spends nothing and sends its token nowhere", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => { calls.push(url); return Response.json({}); }) as typeof fetch;
  const siwc = { ...claude, provider: "openai_codex" as const, refreshToken: "siwc:app:refresh" };
  expect(await useReset(siwc, "credit", "spend-1")).toBe("unavailable");
  expect(calls).toEqual([]);
});
