import { afterEach, expect, test } from "bun:test";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { handle, type Credentials, type Route } from "../sdk.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const local = (id: string) => ({ id, provider: "local", baseUrl: `https://${id}.invalid/v1` } as const);
const openai = CANONICAL_MODELS.find(m => m.id.startsWith("openai/") && !m.deprecated
  && ["low", "high"].every(level => m.thinking_levels.includes(level)))!;
const claude: Credentials = {
  id: "claude", provider: "anthropic_claude_code", accountId: "acct", accountEmail: null,
  accessToken: "sk-ant-oat01-test", refreshToken: "secret", expiresAt: new Date(Date.now() + 60000).toISOString(),
};
const claudeModel = "anthropic/claude-sonnet-5-5";
const get = (path: string, routes: readonly Route[], headers: Record<string, string> = {}) =>
  handle(new Request(`https://app.test${path}`, { headers }), { routes });

test("model lists name the models the routes serve this caller, by their explicit IDs", async () => {
  globalThis.fetch = (async (url: string) => {
    expect(url).toBe("https://disc.invalid/v1/models");
    return Response.json({ data: [{ id: "found" }] });
  }) as typeof fetch;
  const routes: Route[] = [
    { model: openai.id, credentials: { provider: "openai", apiKey: "key" } },
    { model: claudeModel, credentials: claude },
    { credentials: local("disc") },
  ];
  const codex = await (await get("/v1/models", routes)).json() as { models: { slug: string }[] };
  expect(codex.models.map(m => m.slug)).toEqual([`dari/model/${openai.id}`, "dari/model/local/found"]);
  const forClaudeCode = await (await get("/v1/models", routes, { "x-dari-client-harness": "claude_code" })).json() as typeof codex;
  expect(forClaudeCode.models.map(m => m.slug)).toContain(`dari/model/${claudeModel}`);
  // Never the whole catalog.
  const detail = await (await get("/v1/models?detail=1", routes.slice(0, 1))).json() as typeof codex;
  expect(detail.models.map(m => m.slug)).toEqual([`dari/model/${openai.id}`]);
  // An Anthropic client asks for each model by the ID it is listed under.
  const anthropic = await (await get("/v1/models", routes, { "anthropic-version": "2023-06-01" })).json() as { data: { id: string }[] };
  expect(anthropic.data.map(m => m.id)).toEqual([`dari/model/${openai.id}`, "dari/model/local/found"]);
  const gemini = await (await get("/v1beta/models", routes.slice(0, 1))).json() as { models: { name: string }[] };
  expect(gemini.models.map(m => m.name)).toContain(`models/dari/model/${openai.id}-high`);
});

test("a Gemini call runs on the routes at the level its model name picks, and answers in Gemini's shape", async () => {
  const sent: unknown[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push([body.model, body.reasoning?.effort]);
    return sent.length === 1
      ? Response.json({ error: { message: "slow down" } }, { status: 429 })
      : Response.json({ error: { message: "stop" } }, { status: 400 });
  }) as typeof fetch;
  const key = (id: string) => ({ id, provider: "openai", apiKey: id } as const);
  const response = await handle(new Request(`https://app.test/v1beta/models/${encodeURIComponent(`dari/model/${openai.id}-high`)}:generateContent`, {
    method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
  }), { routes: [{ credentials: [key("a"), key("b")] }] });
  const native = openai.id.slice("openai/".length);
  expect(sent).toEqual([[native, "high"], [native, "high"]]);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 400, status: "INVALID_ARGUMENT" } });

  const none = await handle(new Request(`https://app.test/v1beta/models/dari/model/${claudeModel}:generateContent`, {
    method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
  }), { routes: [{ credentials: claude }] });
  expect(none.status).toBe(424);
  expect(await none.json()).toMatchObject({ error: { code: 424 } });
  expect(sent).toHaveLength(2);
});

test("a Gemini call to one model is served by the model its route pins", async () => {
  const sent: unknown[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push([body.model, body.reasoning?.effort]);
    return Response.json({ error: { message: "stop" } }, { status: 400 });
  }) as typeof fetch;
  await handle(new Request(`https://app.test/v1beta/models/${encodeURIComponent("dari/model/openai/other-high")}:generateContent`, {
    method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
  }), { routes: [{ model: openai.id, credentials: { provider: "openai", apiKey: "key" } }] });
  expect(sent).toEqual([[openai.id.slice("openai/".length), "high"]]);
});

test("a level-like ending of a model's own ID is never read as a picked level", async () => {
  const sent: unknown[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).model);
    return Response.json({ error: { message: "stop" } }, { status: 400 });
  }) as typeof fetch;
  await handle(new Request("https://app.test/v1beta/models/gemini-3.1-pro-preview:generateContent", {
    method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
  }), { routes: [{ model: "local/coder-max", credentials: local("max") }] });
  expect(sent).toEqual(["coder-max"]);
});

test("an Anthropic client's list fails in Anthropic's shape when local discovery is down", async () => {
  globalThis.fetch = (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch;
  const response = await get("/v1/models", [{ credentials: local("down") }], { "anthropic-version": "2023-06-01" });
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({ type: "error", error: { message: "Local model discovery failed." } });
});

test("a Gemini path with a malformed escape is not an endpoint", async () => {
  const response = await handle(new Request("https://app.test/v1beta/models/dari%2:generateContent", { method: "POST", body: "{}" }),
    { routes: [{ credentials: local("any") }] });
  expect(response.status).toBe(404);
});
