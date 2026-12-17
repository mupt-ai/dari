import { afterEach, expect, test } from "bun:test";
import { authorize, complete, DariError, providers, refresh, type SubscriptionCredentials } from "./auth.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

function respond(...responses: (Response | Error)[]) {
  const calls: RequestInit[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    const response = responses.shift();
    if (!response || response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
  return calls;
}

const credentials: SubscriptionCredentials = {
  provider: "anthropic_claude_code", accessToken: "old", refreshToken: "private",
  expiresAt: new Date(0).toISOString(), accountEmail: "account@example.com", accountId: null,
};

test("provider metadata advertises the SDK flow for each plan", () => {
  expect(Object.fromEntries(providers.map(p => [p.id, p.authorization]))).toEqual({
    openai_codex: "device_code", anthropic_claude_code: "authorization_code", xai_grok: "device_code",
    meta_muse: "device_code", opencode_go: "device_code", vercel_token_pass: "api_key",
  });
  expect(providers.every(p => p.name && Object.isFrozen(p))).toBe(true);
});

test("Codex device polling distinguishes nested pending, denied and expired errors", async () => {
  respond(
    Response.json({ device_auth_id: "private", user_code: "public", interval: "7", expires_in: 60 }),
    ...["pending", "denied", "expired"].map(status => Response.json({
      error: { type: "invalid_request_error", code: `deviceauth_authorization_${status}` },
    }, { status: 403 })),
  );
  const { state } = await authorize("openai_codex");
  expect(await complete(state)).toEqual({ status: "pending", retryAfter: 7 });
  await expect(complete(state)).rejects.toMatchObject({ code: "authorization_denied" });
  await expect(complete(state)).rejects.toMatchObject({ code: "authorization_expired" });
});

test("device polling honors provider timing and carries each slowdown across calls", async () => {
  const calls = respond(
    Response.json({ device_auth_id: "private", user_code: "public", interval: "7", expires_in: 60 }),
    Response.json({ error: "slow_down" }, { status: 403 }),
    Response.json({ error: "authorization_pending" }),
    Response.json({ error: "slow_down" }),
    Response.json({ error: "access_denied" }, { status: 403 }),
    Response.json({ error: "expired_token" }, { status: 400 }),
  );
  const before = Date.now();
  const { authorization, state } = await authorize("openai_codex");
  expect(authorization).toMatchObject({ interval: 7, code: "public" });
  expect(Date.parse(authorization.expiresAt)).toBeGreaterThanOrEqual(before + 60000);
  expect(Date.parse(authorization.expiresAt)).toBeLessThanOrEqual(Date.now() + 60000);
  const first = await complete(state);
  if (first.status !== "pending" || !first.state) throw Error("missing replacement state");
  expect(first.retryAfter).toBe(12);
  expect(await complete(first.state)).toEqual({ status: "pending", retryAfter: 12 });
  expect(await complete(first.state)).toMatchObject({ status: "pending", retryAfter: 17 });
  await expect(complete(state)).rejects.toMatchObject({ code: "authorization_denied" });
  await expect(complete(state)).rejects.toMatchObject({ code: "authorization_expired" });
  expect(calls).toHaveLength(6);
  expect(calls.every(call => call.redirect === "error")).toBe(true);
});

test("invalid state and mismatched paste inputs fail locally", async () => {
  const calls = respond();
  const { state } = await authorize("anthropic_claude_code");
  for (const bad of ["{", "null", JSON.stringify({ ...JSON.parse(state), flow: {} })]) {
    await expect(complete(bad, { code: "secret" })).rejects.toMatchObject({ code: "invalid_authorization" });
  }
  await expect(complete(state, { key: "key" })).rejects.toMatchObject({ code: "invalid_authorization" });
  await expect(complete(state, { code: "code#wrong" })).rejects.toMatchObject({ code: "invalid_authorization" });
  expect(calls).toHaveLength(0);
});

test("refresh distinguishes revoked tokens from transient failures without leaking provider detail", async () => {
  for (const [response, code] of [
    [Response.json({ error: "invalid_grant", error_description: "private" }, { status: 400 }), "reauthorization_required"],
    [Response.json({ error: { code: "refresh_token_expired" } }, { status: 400 }), "reauthorization_required"],
    [Response.json({}, { status: 401 }), "reauthorization_required"],
    [Response.json({}, { status: 429 }), "rate_limited"],
    [Response.json({ error: "invalid_grant" }, { status: 503 }), "provider_error"],
    [new Error("private"), "network_error"],
  ] as const) {
    respond(response);
    const error = await refresh(credentials).catch(error => error);
    expect(error).toBeInstanceOf(DariError);
    expect(error).toMatchObject({ code, message: code });
  }
});

test("refresh preserves omitted metadata and replaces rotated secrets", async () => {
  respond(Response.json({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }));
  const result = await refresh(credentials);
  expect(result).toMatchObject({ accessToken: "new", refreshToken: "rotated", accountEmail: credentials.accountEmail });
  expect(new Date(result.expiresAt).toISOString()).toBe(result.expiresAt);
});
