import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateway, createPrepaidGateway } from "../index.js";
import { sqlitePrepaidStore, startSelfHostedGateway } from "../bun.js";

const id = crypto.randomUUID();
const body = { model: "openai/gpt-6-luna", messages: [{ role: "user", content: "Hi" }], max_completion_tokens: 32 };
const authorization = "Bearer prepaid";
const headers = { authorization, "X-Dari-Prepaid-Id": id, "X-Dari-Max-Cost-Microusd": "265572" };
const originalFetch = globalThis.fetch;
let directory: string;
let file: string;
let db: Database;

beforeEach(() => {
  globalThis.fetch = Object.assign(async () => { throw Error("unexpected network"); }, originalFetch);
  directory = mkdtempSync(join(tmpdir(), "gateway-prepaid-"));
  file = join(directory, "gateway.db");
  db = new Database(file, { create: true });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function chat(payload: unknown = body) {
  return new Request("https://gateway.test/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(payload) });
}

function answer() {
  const item = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Hello", annotations: [] }] };
  const response = { id: "resp_1", model: "gpt-6-luna", output: [item] };
  const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 0 } };
  const events = [
    { type: "response.created", response },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.content_part.added", output_index: 0, content_index: 0, part: { ...item.content[0], text: "" } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Hello" },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...response, status: "completed", usage } },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}

test("two workers share one SQLite claim; receipt survives restart and key rotation", async () => {
  let sends = 0;
  function worker(database: Database, organizationId = "one", apiKeyId = "original") {
    return createPrepaidGateway({
      store: sqlitePrepaidStore(database),
      async authenticate(token) { return token === "prepaid" ? { organizationId, apiKeyId } : null; },
      providerKey: "synthetic",
      async providerFetch(_, init) {
        sends++;
        expect(JSON.parse(String(init.body))).toMatchObject({ service_tier: "default", max_output_tokens: 32 });
        return answer();
      },
    });
  }
  const peer = new Database(file);
  try {
    const responses = await Promise.all([worker(db).fetch(chat()), worker(peer).fetch(chat())]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect(responses.find(r => r.ok)?.headers.get("X-Dari-Cost-Microusd")).toBe("20");
  } finally {
    peer.close();
  }
  db.close();
  db = new Database(file);
  const receipt = () => new Request(`https://gateway.test/v1/prepaid/${id}`, { headers: { authorization } });
  expect((await worker(db, "two").fetch(receipt())).status).toBe(404);
  const rotated = worker(db, "one", "replacement");
  expect(await (await rotated.fetch(receipt())).json()).toEqual({ id, status: "settled", cost_microusd: 20 });
  expect((await rotated.fetch(chat())).status).toBe(409);
  expect(sends).toBe(1);
});

test("an interrupted SQLite claim can be waived but never reused or settled late", async () => {
  const store = sqlitePrepaidStore(db);
  const operation = { id, organizationId: "tenant", apiKeyId: "original" };
  expect(await store.claim(operation, "hash", 100)).toBe(true);
  expect(await store.receipt(operation, 600)).toEqual({ cost_microusd: null, waived: false });
  db.run("UPDATE prepaid_dispatches SET created_at = unixepoch() - 601");
  expect(await store.settle(operation, 10, 600)).toBe(false);
  expect(await store.receipt(operation, 600)).toEqual({ cost_microusd: 0, waived: true });
  expect(await store.claim(operation, "hash", 100)).toBe(false);
  expect(await store.settle(operation, 10, 600)).toBe(false);
});

test("ordinary gateways never silently bill a prepaid request", async () => {
  const ordinary = createGateway({ resolveGrant() { throw Error("unexpected ordinary grant"); } });
  expect((await ordinary.fetch(chat())).status).toBe(403);
});

test("only bounded text and client function calls reach the provider", async () => {
  const store = sqlitePrepaidStore(db);
  let sends = 0;
  const gateway = createPrepaidGateway({
    store, providerKey: "synthetic",
    async authenticate() { return { organizationId: "one", apiKeyId: "key" }; },
    async providerFetch() { sends++; return answer(); },
  });
  for (const override of [
    { max_completion_tokens: 4097 }, { max_completion_tokens: 15 }, { max_completion_tokens: 16.5 },
    { stream: true }, { n: 2 }, { service_tier: "priority" }, { model: "other" }, { tools: [{ type: "web_search" }] },
    { messages: [{ role: "user", content: [{ type: "image_url" }] }] },
  ]) {
    const request = chat({ ...body, ...override });
    request.headers.set("X-Dari-Prepaid-Id", crypto.randomUUID());
    expect((await gateway.fetch(request)).status).toBe(400);
  }
  expect(sends).toBe(0);
});

test("standalone gateway requires a distinct key and persists cancellation without a provider key", async () => {
  const env = { DARI_GATEWAY_KEYS: "ordinary", DARI_GATEWAY_DB: file, PORT: "0", DARI_GATEWAY_PREPAID_KEY: "prepaid" };
  await expect(startSelfHostedGateway({ ...env, DARI_GATEWAY_KEYS: "prepaid" })).rejects.toThrow("separate key");
  const app = await startSelfHostedGateway(env);
  try {
    const base = `http://127.0.0.1:${app.server.port}/v1/prepaid`;
    const cancel = `${base}/${id}/cancel`;
    expect((await originalFetch(cancel, { method: "POST", headers: { authorization: "Bearer ordinary" } })).status).toBe(401);
    const result = await originalFetch(cancel, { method: "POST", headers: { authorization } });
    expect(await result.json()).toEqual({ id, status: "rejected", cost_microusd: 0 });
    expect((await originalFetch(base, { headers: { authorization } })).status).toBe(403);
  } finally {
    await app.server.stop(true);
    app.close();
  }
});
