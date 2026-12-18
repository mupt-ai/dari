import { afterEach, expect, test } from "bun:test";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { createAutoRouter, handle, inference, type FallbackEvent, type RequestRecord, type RoutingUpdate, type RouterGroup, type SubscriptionCredentials, type Usage } from "../sdk.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const local = (id: string) => ({ id, provider: "local", baseUrl: `https://${id}.invalid/v1` } as const);
const body = { model: "local/request", messages: [{ role: "user", content: "hello" }] };
const endpoint = "chat/completions";
function reply() {
  const delta = { choices: [{ index: 0, delta: { role: "assistant", content: "yes" }, finish_reason: "stop" }] };
  return new Response(`data: ${JSON.stringify(delta)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}
function mock(...statuses: number[]) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push(new URL(url).hostname + "/" + JSON.parse(String(init.body)).model);
    const status = statuses.shift();
    if (status === 0) throw new TypeError("offline");
    return status === 200 ? reply() : Response.json({ error: { message: "failure" } }, { status });
  }) as typeof fetch;
  return calls;
}
const routes = [{ credentials: [local("a"), local("b")] }, { model: "local/next", credentials: local("c") }];

test("policy sees eligible models only, drains the selected pool, then reselects before leaving the group", async () => {
  const calls = mock(429, 429, 429, 200);
  const selections: string[][] = [];
  const events: FallbackEvent[] = [];
  const updates: RoutingUpdate[] = [];
  const group: RouterGroup = {
    router: { select(input) {
      selections.push(input.candidates.map(c => c.id));
      expect(JSON.stringify(input)).not.toContain(".invalid");
      expect(JSON.stringify(input.request.items)).toContain("hello");
      return { model: input.candidates.at(-1)!.id };
    } },
    candidates: [
      { model: "openai/unsupported", credentials: local("bad") },
      { model: "local/held", credentials: local("held") },
      { model: "local/small", credentials: local("small") },
      { model: "local/big", credentials: [local("a"), local("b")] },
    ],
  };
  const response = await inference({ endpoint, body, routes: [group, routes[1]], conversationId: "thread",
    state: [{ type: "hold", id: "held", until: new Date(Date.now() + 60000).toISOString() }],
    onFallback: event => events.push(event), onStateChange: update => { updates.push(update); } });
  expect(await response.text()).toContain("yes");
  expect(calls).toEqual(["a.invalid/big", "b.invalid/big", "small.invalid/small", "c.invalid/next"]);
  expect(selections).toEqual([["local/small", "local/big"], ["local/small"]]);
  expect(events.map(e => [e.from.id, e.to.id, e.reason])).toEqual([
    ["a", "b", "exhausted"], ["b", "small", "exhausted"], ["small", "c", "exhausted"],
  ]);
  expect(updates).toContainEqual({ type: "pin", id: "c", conversationId: "thread" });
});

test("an unsupported group falls through but a mismatched explicit route fails closed", async () => {
  const calls = mock(200);
  const bad = { model: "openai/unsupported", credentials: local("bad") };
  const group = { router: () => { throw Error("empty group"); }, candidates: [bad] };
  expect((await inference({ endpoint, body, routes: [bad, routes[1]] })).status).toBe(400);
  expect((await inference({ endpoint, body, routes: [group, routes[1]] })).ok).toBe(true);
  expect(calls).toEqual(["c.invalid/next"]);
});

test("observer failures cannot interrupt fallback or discard a successful response", async () => {
  const calls = mock(429, 200);
  const response = await inference({ endpoint, body, routes, conversationId: "thread",
    onFallback() { throw Error("observer"); },
    async onStateChange() { throw Error("storage"); },
  });
  expect(await response.text()).toContain("yes");
  expect(calls).toEqual(["a.invalid/request", "b.invalid/request"]);
});

for (const status of [400, 401, 403, 404, 422, 500, 503, 0]) {
  test(`upstream ${status} stops by default and only transient failures switch with opt-in`, async () => {
    for (const fallbackOnTransient of [false, true]) {
      const calls = mock(status, 200);
      const events: FallbackEvent[] = [];
      const response = await inference({ endpoint, body, routes, fallbackOnTransient, onFallback: e => events.push(e) });
      const switched = fallbackOnTransient && (!status || status >= 500);
      expect(response.ok).toBe(switched);
      expect(calls).toEqual(switched ? ["a.invalid/request", "b.invalid/request"] : ["a.invalid/request"]);
      expect(events.map(e => e.reason)).toEqual(switched ? ["transient"] : []);
    }
  });
}

test("invalid policy output cannot reach an outer fallback", async () => {
  const calls = mock(200);
  const response = await inference({ endpoint, body, routes: [
    { router: () => ({ model: "local/next" }), candidates: [{ model: "local/a", credentials: local("a") }] },
    routes[1],
  ], fallbackOnTransient: true });
  expect(response.status).toBe(502);
  expect(calls).toEqual([]);
});

for (const modelOnly of [false, true]) {
  test(`ChatGPT exhaustion records a ${modelOnly ? "model" : "plan"} hold before the next route`, async () => {
    const credentials: SubscriptionCredentials & { id: string } = {
      id: "app-id", provider: "openai_codex", accountId: "acct", accountEmail: null,
      accessToken: "a." + btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })) + ".b",
      refreshToken: "secret", expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    const updates: RoutingUpdate[] = [];
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith("/usage")) return Response.json(modelOnly ? { additional_rate_limits: [{ rate_limit: { limit_reached: true } }] } : {});
      if (path.endsWith("/responses")) return Response.json({ error: {
        code: "usage_limit_reached", type: "usage_limit_reached", resets_at: Math.floor(Date.now()/1000) + 120,
      } }, { status: 429 });
      return reply();
    }) as typeof fetch;
    const response = await inference({ endpoint, body, routes: [
      { model: "openai/gpt-5.5", credentials }, { model: "openai/gpt-5.4", credentials }, routes[1],
    ], onStateChange: change => { updates.push(change); } });
    expect(await response.text()).toContain("yes");
    expect(calls.filter(path => path.endsWith("/responses"))).toHaveLength(modelOnly ? 2 : 1);
    expect(updates[0]).toMatchObject({ type: "hold", id: "app-id", model: modelOnly ? "openai/gpt-5.5" : undefined });
    expect(JSON.stringify(updates)).not.toContain("secret");
  });
}

test("Auto Router receives only the conversation and eligible model data", async () => {
  let sent = "";
  let executed = "";
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/select")) {
      sent = String(init.body);
      return Response.json({ selected_model: "local/a", reasoning_effort: "off", reason: "fast" });
    }
    executed = String(url);
    return reply();
  }) as typeof fetch;
  const response = await inference({ endpoint, body, routes: [{
    router: createAutoRouter({ apiKey: "selector-key" }),
    candidates: [
      { model: "local/a", credentials: local("private-engine") },
      { model: "openai/gpt-5.5", credentials: { provider: "openai", apiKey: "private-key", id: "private-id" } },
    ],
  }] });
  expect(sent).toContain("hello");
  expect(sent).not.toContain("private");
  expect(executed).toBe("https://private-engine.invalid/v1/chat/completions");
  expect(await response.text()).toContain("yes");
});

test("cancellation during selection prevents execution", async () => {
  const calls = mock(200);
  const control = new AbortController();
  const result = inference({ endpoint, body, signal: control.signal, routes: [{
    router: () => { control.abort(); return { model: "local/a" }; },
    candidates: [{ model: "local/a", credentials: local("a") }],
  }] });
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toEqual([]);
});

test("streaming commits to one account", async () => {
  const calls = mock(200, 200);
  const response = await inference({ endpoint, body: { ...body, stream: true }, routes, fallbackOnTransient: true });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  expect(await response.text()).toContain("yes");
  expect(calls).toEqual(["a.invalid/request"]);
});

test("Responses and Messages policies see normalized conversations without a client model", async () => {
  for (const protocol of ["responses", "messages"] as const) {
    const calls = mock(200);
    let items = "";
    const response = await inference({ endpoint: protocol, body: protocol === "responses"
      ? { instructions: "be concise", input: "hello" } : { messages: body.messages, max_tokens: 128 }, routes: [{
      router: ({ request }) => { items = JSON.stringify(request.items); return { model: "local/a" }; },
      candidates: [{ model: "local/a", credentials: local("a") }],
    }] });
    expect(items).toContain("hello");
    if (protocol === "responses") expect(items).toContain("be concise");
    expect(await response.text()).toContain("yes");
    expect(calls).toEqual(["a.invalid/a"]);
  }
});

test("a paid key's 429 honors Retry-After and skips duplicate account IDs", async () => {
  const key = { provider: "openai", apiKey: "private-key", id: "primary" };
  const updates: RoutingUpdate[] = [];
  let attempts = 0;
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes("api.openai.com")) {
      attempts++;
      return Response.json({ error: { message: "quota" } }, { status: 429, headers: { "retry-after": "60" } });
    }
    return reply();
  }) as typeof fetch;
  const response = await inference({ endpoint, body, routes: [
    { model: "openai/gpt-5.5", credentials: [key, { ...key }] },
    { model: "openai/gpt-5.4", credentials: { ...key } },
    routes[1],
  ], onStateChange: change => { updates.push(change); } });
  expect(await response.text()).toContain("yes");
  expect(attempts).toBe(1);
  expect(updates).toEqual([{ type: "hold", id: "primary", until: expect.any(String) }]);
});

test("a policy failure is terminal and its private exception is never echoed", async () => {
  const calls = mock(200);
  const response = await inference({ endpoint, body, routes: [{
    router: () => { throw new Error("private details"); },
    candidates: [{ model: "local/a", credentials: local("a") }],
  }, routes[1]], fallbackOnTransient: true });
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("private details");
  expect(calls).toEqual([]);
});

test("a broken stream after the first delta never starts another account", async () => {
  let attempts = 0;
  let fail!: () => void;
  globalThis.fetch = (async (_url: string) => {
    attempts++;
    return new Response(new ReadableStream({
      start(controller) {
        const first = { choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }] };
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(first)}\n\n`));
        fail = () => controller.error(new Error("disconnected"));
      },
    }), { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const response = await inference({ endpoint, body: { ...body, stream: true }, routes, fallbackOnTransient: true });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let output = "";
  while (!output.includes("partial")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    output += decoder.decode(chunk.value);
  }
  fail();
  while (!(await reader.read().catch(() => ({ done: true }))).done) { /* drain the terminal error event */ }
  expect(output).toContain("partial");
  expect(attempts).toBe(1);
});

test("a request that falls back is one record, with its conversation and the coding agent's session", async () => {
  const calls = mock(429, 200);
  const records: RequestRecord[] = [];
  const usage: Usage[] = [];
  const response = await handle(new Request("https://app.test/v1/chat/completions", {
    method: "POST", headers: { "x-opencode-session-id": "ses_app", "x-session-affinity": "ses_app", authorization: "Bearer caller-secret" }, body: JSON.stringify(body),
  }), { routes, onRequest: record => records.push(record), onUsage: event => usage.push(event) });
  expect(await response.text()).toContain("yes");
  await new Promise(resolve => setTimeout(resolve));
  expect(calls).toEqual(["a.invalid/request", "b.invalid/request"]);
  expect(usage).toEqual([{ id: "b", model: "local/request", inputTokens: 0, outputTokens: 0 }]);
  expect(records).toHaveLength(1);
  expect(records[0].summary).toMatchObject({ status: "completed", selected_model: "local/request", provider_attempt_count: 2 });
  expect(JSON.stringify(records[0].interaction.items)).toContain("hello");
  expect(records[0].harnessConversationIdentity).toEqual({ kind: "openai_chat_session", value: "ses_app" });
  expect(JSON.stringify(records[0])).not.toContain("caller-secret");
});

test("a policy's thinking level serves a request that names none, and never replaces the client's", async () => {
  const model = CANONICAL_MODELS.find(m => m.id.startsWith("openai/") && !m.deprecated
    && ["low", "high"].every(level => m.thinking_levels.includes(level)))!;
  for (const [asked, sent] of [[undefined, "low"], ["high", "high"]] as const) {
    let effort: unknown;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      effort = JSON.parse(String(init.body)).reasoning?.effort;
      return Response.json({ error: { message: "stop" } }, { status: 400 });
    }) as typeof fetch;
    await inference({ endpoint, body: { ...body, ...(asked && { reasoning_effort: asked }) }, routes: [{
      router: () => ({ model: model.id, reasoningEffort: "low" }),
      candidates: [{ model: model.id, credentials: { provider: "openai", apiKey: "key" } }],
    }] });
    expect(effort).toBe(sent);
  }
});
