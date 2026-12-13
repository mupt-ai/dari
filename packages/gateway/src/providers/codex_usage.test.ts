import { expect, test } from "bun:test";

import { codexModelLimitResetFromReport, codexUsageFromReport, readCodexPlanAfterFailure, readCodexUsage } from "./codex_usage.js";

const NOW = new Date("2026-11-10T12:00:00Z");
const NOW_SECONDS = NOW.getTime() / 1000;

test("a skipped or failed token read doesn't consume the Codex report slot", async () => {
  let reports = 0;
  const args = {
    credentialId: "cred_codex_token_slot",
    now: NOW.getTime(),
    fetch: async () => { reports++; return Response.json({}); },
  };
  expect(await readCodexUsage({ ...args, accessToken: async () => null })).toBeNull();
  await expect(readCodexUsage({ ...args, accessToken: async () => { throw new Error("token unavailable"); } })).rejects.toThrow("token unavailable");
  expect(reports).toBe(0);
  await readCodexUsage({ ...args, accessToken: "token" });
  expect(reports).toBe(1);
});

test("reads every Codex window with a future reset, binding on the most used", () => {
  expect(codexUsageFromReport({
    rate_limit: {
      primary_window: { used_percent: 77, reset_at: NOW_SECONDS + 3600, limit_window_seconds: 18_000 },
      secondary_window: { used_percent: 41.5, reset_at: NOW_SECONDS + 86_400, limit_window_seconds: 604_800 },
    },
  }, NOW)).toEqual({
    utilization: 0.77,
    resetsAt: new Date((NOW_SECONDS + 3600) * 1000),
    windows: [
      { minutes: 300, utilization: 0.77, resetsAt: new Date((NOW_SECONDS + 3600) * 1000) },
      { minutes: 10_080, utilization: 0.415, resetsAt: new Date((NOW_SECONDS + 86_400) * 1000) },
    ],
  });
  expect(codexUsageFromReport({
    rate_limit: { primary_window: { used_percent: 99, reset_at: NOW_SECONDS - 60 } },
  }, NOW)).toBeNull();
  expect(codexUsageFromReport({}, NOW)).toBeNull();
});

test("asks the ChatGPT backend at most once a minute per subscription, as the account", async () => {
  const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } })).toString("base64url");
  const token = `header.${claims}.signature`;
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), headers: init?.headers as Record<string, string> });
    return Response.json({ rate_limit: { primary_window: { used_percent: 10, reset_at: NOW_SECONDS + 3600 } } });
  }) as typeof globalThis.fetch;
  const read = (now: number) => readCodexUsage({ credentialId: "cred_codex_throttle", accessToken: token, now, fetch });

  expect(await read(NOW.getTime())).toMatchObject({ utilization: 0.1, resetsAt: new Date((NOW_SECONDS + 3600) * 1000) });
  expect(await read(NOW.getTime() + 30_000)).toBeNull();
  expect(await read(NOW.getTime() + 61_000)).not.toBeNull();
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({
    url: "https://chatgpt.com/backend-api/wham/usage",
    headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": "acct_1" },
  });
});

test("a spent additional limit with room on the plan is a per-model limit until its reset", () => {
  const plan = { primary_window: { used_percent: 30, reset_at: NOW_SECONDS + 3600 } };
  const spark = {
    limit_name: "GPT-5.3-Codex-Spark",
    rate_limit: {
      limit_reached: true,
      primary_window: { used_percent: 100, reset_at: NOW_SECONDS + 7200 },
      secondary_window: { used_percent: 100, reset_at: NOW_SECONDS + 86_400 },
    },
  };
  expect(codexModelLimitResetFromReport({ rate_limit: plan, additional_rate_limits: [spark] }, NOW))
    .toEqual(new Date((NOW_SECONDS + 86_400) * 1000));
  // The plan's own limit spent is the plan's refusal.
  expect(codexModelLimitResetFromReport({
    rate_limit: { limit_reached: true, primary_window: { used_percent: 100, reset_at: NOW_SECONDS + 3600 } },
    additional_rate_limits: [spark],
  }, NOW)).toBeNull();
  // Nothing spent anywhere cannot say which model.
  expect(codexModelLimitResetFromReport({ rate_limit: plan, additional_rate_limits: [] }, NOW)).toBeNull();
  expect(codexModelLimitResetFromReport({}, NOW)).toBeNull();
});

test("after a failure, the usage report tells a refused sign-in, a spent plan, and a plan with room apart", async () => {
  const answer = (response: Response) => (async () => response) as unknown as typeof globalThis.fetch;
  const read = (credentialId: string, response: Response) =>
    readCodexPlanAfterFailure({ credentialId, accessToken: "token", now: NOW.getTime(), fetch: answer(response) });

  expect(await read("cred_after_401", new Response("", { status: 401 }))).toEqual({ signInRefused: true, status: 401 });
  expect(await read("cred_after_403", new Response("", { status: 403 }))).toEqual({ signInRefused: true, status: 403 });
  // Any other failed read says nothing.
  expect(await read("cred_after_500", new Response("", { status: 500 }))).toBeNull();
  expect(await read("cred_after_spent", Response.json({
    rate_limit: {
      allowed: false,
      limit_reached: true,
      primary_window: { used_percent: 40, reset_at: NOW_SECONDS + 3600 },
      secondary_window: { used_percent: 100, reset_at: NOW_SECONDS + 86_400 },
    },
  }))).toMatchObject({ signInRefused: false, spentUntil: new Date((NOW_SECONDS + 86_400) * 1000) });
  expect(await read("cred_after_room", Response.json({
    rate_limit: { primary_window: { used_percent: 40, reset_at: NOW_SECONDS + 3600, limit_window_seconds: 18_000 } },
  }))).toEqual({
    signInRefused: false,
    spentUntil: null,
    usage: {
      utilization: 0.4,
      resetsAt: new Date((NOW_SECONDS + 3600) * 1000),
      windows: [{ minutes: 300, utilization: 0.4, resetsAt: new Date((NOW_SECONDS + 3600) * 1000) }],
    },
  });
  // At most once a minute per subscription, shared with the read after a served call.
  expect(await read("cred_after_room", new Response("", { status: 401 }))).toBeNull();
  expect(await readCodexUsage({ credentialId: "cred_after_room", accessToken: "token", now: NOW.getTime() + 1000, fetch: answer(Response.json({})) })).toBeNull();
});
