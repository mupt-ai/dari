import { afterEach, expect, test } from "bun:test";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { handle, inference, type Credentials, type RoutingUpdate } from "../sdk.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const body = { messages: [{ role: "user", content: "hello" }] };
const gpt = CANONICAL_MODELS.find(m => m.id.startsWith("openai/") && !m.deprecated)!.id;
// A ChatGPT access token names its workspace, which the Codex backend is sent.
const segment = (value: Record<string, unknown>) => Buffer.from(JSON.stringify(value)).toString("base64url");
const accessToken = `${segment({ alg: "none" })}.${segment({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })}.signature`;
const plan = (id: string, refreshToken = "codex-refresh"): Credentials => ({
  id, provider: "openai_codex", accountId: "acct", accountEmail: null,
  accessToken, refreshToken, expiresAt: new Date(Date.now() + 60000).toISOString(),
});
const hosts: string[] = [];
function refuse(status = 400) {
  hosts.length = 0;
  globalThis.fetch = (async (url: string) => {
    hosts.push(new URL(url).host + new URL(url).pathname);
    return Response.json({ error: { message: "stop" } }, { status });
  }) as typeof fetch;
}

test("a local engine's model is listed and served with the limits it was started with", async () => {
  globalThis.fetch = (async () => Response.json({ data: [{ id: "coder" }] })) as unknown as typeof fetch;
  const local: Credentials = { provider: "local", baseUrl: "https://engine.invalid/v1", contextWindow: 32_000, thinking: ["low", "high"] };
  const list = await (await handle(new Request("https://app.test/v1/models"), { routes: [{ credentials: local }] })).json() as {
    models: { slug: string; context_window: number; supported_reasoning_levels: { effort: string }[] }[];
  };
  expect(list.models).toMatchObject([{ slug: "dari/model/local/coder", context_window: 32_000 }]);
  expect(list.models[0]!.supported_reasoning_levels.map(l => l.effort)).toEqual(["low", "high"]);
  // An engine that declares no levels is offered none.
  const { thinking: _, ...undeclared } = local;
  const bare = await (await handle(new Request("https://app.test/v1/models"), { routes: [{ credentials: undeclared }] })).json() as typeof list;
  expect(bare.models[0]!.supported_reasoning_levels ?? []).toEqual([]);
});

test("a key or plan with its own endpoint is served there, and a ChatGPT sign-in on OpenAI's API", async () => {
  refuse();
  await inference({ endpoint: "chat/completions", body: { ...body, model: gpt },
    routes: [{ credentials: { provider: "openai", apiKey: "key", baseUrl: "https://proxy.invalid/v1" } }] });
  await inference({ endpoint: "chat/completions", body: { ...body, model: gpt },
    routes: [{ credentials: { ...plan("codex"), baseUrl: "https://codex.invalid/backend-api" } }] });
  await inference({ endpoint: "chat/completions", body: { ...body, model: gpt }, routes: [{ credentials: plan("siwc", "siwc:refresh") }] });
  expect(hosts.filter(h => !h.includes("usage"))).toEqual([
    "proxy.invalid/v1/responses",
    "codex.invalid/backend-api/codex/responses",
    "api.openai.com/v1/responses",
  ]);
});

test("a refused sign-in asks the application to refresh that plan", async () => {
  refuse(401);
  const updates: RoutingUpdate[] = [];
  // On the Codex backend, and on OpenAI's API with a ChatGPT sign-in.
  for (const credentials of [plan("codex"), plan("siwc", "siwc:refresh")]) {
    await inference({ endpoint: "chat/completions", body: { ...body, model: gpt }, routes: [{ credentials }],
      onStateChange: update => { updates.push(update); } });
  }
  expect(updates).toEqual([{ type: "signInRefused", id: "codex" }, { type: "signInRefused", id: "siwc" }]);
});

test("a plan serves no more calls at once than the application allows", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = 0;
  globalThis.fetch = (async (url: string) => {
    // The plan's usage report, read after a failure, is not a call it serves.
    if (url.includes("/usage")) return Response.json({}, { status: 404 });
    started++;
    await held;
    return Response.json({ error: { message: "stop" } }, { status: 400 });
  }) as typeof fetch;
  const call = () => inference({ endpoint: "chat/completions", body: { ...body, model: gpt },
    routes: [{ credentials: plan("one") }], planConcurrency: { openai_codex: 1 } });
  const calls = [call(), call()];
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  for (let i = 0; i < 100 && started === 0; i++) await wait(10);
  await wait(100);
  expect(started).toBe(1);
  release();
  await Promise.all(calls);
  expect(started).toBe(2);
});
