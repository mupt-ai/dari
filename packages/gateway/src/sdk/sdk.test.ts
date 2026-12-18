import { afterEach, expect, test } from "bun:test";
import { authorize, complete, refresh, handle, inference, selectSubscription, type ModelRoute, type SubscriptionCredentials } from "../sdk.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const credentials: SubscriptionCredentials = {
  provider: "openai_codex", accountId: "acct", accountEmail: null,
  accessToken: "private", refreshToken: "secret", expiresAt: new Date(Date.now() + 60000).toISOString(),
};
test("provider approval state stays server-side; completing a device flow polls only once", async () => {
  let calls = 0;
  globalThis.fetch = (async (url: string) => {
    expect(new URL(url).hostname).toBe("auth.openai.com");
    if (++calls === 1) return Response.json({ user_code: "public", device_auth_id: "secret" });
    return Response.json({}, { status: 403 });
  }) as typeof fetch;
  const { authorization, state } = await authorize("openai_codex");
  expect(authorization).toMatchObject({ type: "device_code", code: "public" });
  expect(JSON.stringify(authorization)).not.toContain("secret");
  expect(await complete(state)).toEqual({ status: "pending", retryAfter: 5 });
  expect(calls).toBe(2);
});

test("credentials survive JSON storage and explicit refresh; expired sessions do not exchange", async () => {
  const { state } = await authorize("vercel_token_pass");
  const result = await complete(state, { key: "test-key" });
  if (result.status !== "connected") throw Error("not connected");
  expect((await refresh(JSON.parse(JSON.stringify(result.credentials)))).accessToken).toBe("test-key");
  await expect(complete(JSON.stringify({ ...JSON.parse(state), expiresAt: new Date(0) }))).rejects.toMatchObject({ code: "authorization_expired" });
});

test("pools respect scoped holds, conversation pins and reported utilization", () => {
  const until = credentials.expiresAt;
  const pool = [{ ...credentials, id: "a" }, { ...credentials, id: "b" }];
  const state = [
    { type: "usage", id: "a", utilization: 0.8, until }, { type: "usage", id: "b", utilization: 0.2, until },
    { type: "pin", conversationId: "thread", id: "a" }, { type: "hold", id: "a", model: "m1", until },
  ] as const;
  const opts = { credentials: pool, state, conversationId: "thread" };
  expect(selectSubscription({ ...opts, model: "m1" })?.id).toBe("b");
  expect(selectSubscription({ ...opts, model: "m2" })?.id).toBe("a");
  expect(selectSubscription({ ...opts, conversationId: "other" })?.id).toBe("b");
});

const local = { provider: "local", baseUrl: "http://127.0.0.1:1234/v1" } as const;
const body = { model: "local/test", messages: [{ role: "user", content: "hi" }] };
function reply() {
  const delta = { choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: "stop" }] };
  return new Response(`data: ${JSON.stringify(delta)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}
test("local inference uses the configured engine without forwarding client credentials", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => { urls.push(String(url)); return reply(); }) as typeof fetch;
  const response = await inference({ endpoint: "chat/completions", body, routes: [{ credentials: local }] });
  expect(await response.text()).toContain("hello");
  expect(urls).toEqual([`${local.baseUrl}/chat/completions`]);
});

test("bad requests never move to a paid fallback", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw Error("unexpected call"); }) as unknown as typeof fetch;
  const response = await inference({ endpoint: "chat/completions", body: { model: "local/test", messages: false },
    routes: [{ credentials: local }, { model: "openai/gpt-5.5", credentials: { provider: "openai", apiKey: "paid" } }] });
  expect(response.status).toBe(400);
  expect(calls).toBe(0);
});

test("selection skips expired credentials, keeps stable order for partial usage, and drops a spent pin", () => {
  const a = { ...credentials, id: "a" };
  const b = { ...credentials, id: "b" };
  const pool = [{ ...credentials, id: "expired", expiresAt: new Date(0).toISOString() }, a, b];
  const usage = { type: "usage", id: "a", utilization: 0.9, until: a.expiresAt } as const;
  const opts = { credentials: pool, conversationId: "thread" };
  expect(selectSubscription({ ...opts, state: [usage] })).toBe(a);
  expect(selectSubscription({ ...opts, state: [usage, { ...usage, id: "b", utilization: 0.2 }] })).toBe(b);
  expect(selectSubscription({ ...opts, state: [
    { type: "pin", id: "b", conversationId: "thread" },
    { type: "hold", id: "b", until: new Date(0).toISOString() },
  ] })).toBe(a);
  expect(selectSubscription({ credentials: [pool[0]] })).toBeNull();
});


test("expired credentials cannot silently promote a paid fallback", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return reply(); }) as unknown as typeof fetch;
  const response = await inference({ endpoint: "chat/completions", body, fallbackOnTransient: true, routes: [
    { model: "openai/gpt-5.5", credentials: { ...credentials, expiresAt: new Date(0).toISOString() } },
    { model: "openai/gpt-5.5", credentials: { provider: "openai", apiKey: "paid" } },
  ] });
  expect(response.status).toBe(401);
  expect(calls).toBe(0);
});

test("Claude Code's session header reaches client validation without a legacy beta", async () => {
  const session = crypto.randomUUID();
  const sessions: (string | null)[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sessions.push(new Request(input, init).headers.get("x-claude-code-session-id"));
    return Response.json({ error: { type: "invalid_request_error", message: "test refusal" } }, { status: 400 });
  }) as typeof fetch;
  const model = "anthropic/claude-sonnet-5-5";
  const call = (headers: Record<string, string>) => handle(new Request("https://app.test/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01",
      "user-agent": "claude-cli/2.1.300 (external, cli)", "x-app": "cli", ...headers },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 10 }),
  }), { routes: [{ model, credentials: { ...credentials, accessToken: "sk-ant-oat01-test", provider: "anthropic_claude_code" } }] });
  expect((await call({})).ok).toBe(false);
  expect(sessions).toEqual([]);
  expect((await call({ "x-claude-code-session-id": session })).status).toBe(400);
  expect(sessions).toEqual([session]);
});

test("a Claude plan is skipped for a caller that is not Claude Code, and its pool's key serves", async () => {
  const sent: (string | null)[][] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { headers } = new Request(input, init);
    sent.push([headers.get("authorization"), headers.get("x-api-key")]);
    return Response.json({ error: { type: "invalid_request_error", message: "test refusal" } }, { status: 400 });
  }) as typeof fetch;
  const model = "anthropic/claude-sonnet-5-5";
  const plan = { ...credentials, accessToken: "sk-ant-oat01-test", provider: "anthropic_claude_code" } as const;
  const call = (pool: ModelRoute["credentials"]) => inference({
    endpoint: "messages", body: { model, messages: [{ role: "user", content: "hi" }], max_tokens: 10 },
    routes: [{ model, credentials: pool }],
  });
  expect((await call([plan, { provider: "anthropic", apiKey: "sk-key" }])).status).toBe(400);
  expect(sent).toEqual([[null, "sk-key"]]);
  expect((await call(plan)).status).toBe(424);
  expect(sent).toHaveLength(1);
});

test("agent headers the gateway refuses are refused in the endpoint's own error shape, before any route is chosen", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw Error("unexpected call"); }) as unknown as typeof fetch;
  const model = "anthropic/claude-sonnet-5-5";
  const response = await handle(new Request("https://app.test/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01",
      "user-agent": "claude-cli/2.1.300 (external, cli)", "x-app": "cli",
      "x-claude-code-session-id": crypto.randomUUID(), "x-claude-code-request-class": "subagent" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 10 }),
  }), { routes: [{ model, credentials: {
    ...credentials, accessToken: "sk-ant-oat01-test", provider: "anthropic_claude_code", expiresAt: new Date(0).toISOString(),
  } }] });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });
  expect(calls).toBe(0);
});
