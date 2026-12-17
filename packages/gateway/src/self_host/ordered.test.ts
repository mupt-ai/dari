import { Database } from "bun:sqlite";
import { secretBoxFromEnv } from "./secret_box.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropicReply, chatReply, startStubGateway, type StubGateway } from "./stub_gateway.fixtures.js";

const first = "anthropic/claude-fable-5";
const second = "anthropic/claude-sonnet-5-5";
const headers = {
  "x-api-key": "k",
  authorization: "Bearer k",
  "content-type": "application/json",
  "user-agent": "claude-cli/2.1.300 (external, cli)",
  "x-app": "cli",
  "x-claude-code-session-id": "33333333-3333-4333-8333-333333333333",
  "anthropic-version": "2023-06-01",
};
let gateway: StubGateway;
afterEach(async () => {
  await gateway?.stop();
});

async function configure(local = false) {
  const [a, b] = gateway.planIds;
  const ordered = {
    accounts: { [first]: [b, a], [second]: [a, b] },
    ...(local ? { local: { model: "test", window: 8192, image: false } } : {}),
  };
  const response = await fetch(`${gateway.baseUrl}/v1/routers/dari-ordered-test`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      spec: {
        name: "Ordered",
        models: [first, second],
        routing: { ordered },
      },
    }),
  });
  expect(await response.text()).toContain('"id":"dari-ordered-test"');
}

async function request(model = "dari/routing", text = "hello") {
  const response = await fetch(`${gateway.baseUrl}/dari-ordered-test/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model, max_tokens: 64, stream: true, messages: [{ role: "user", content: text }] }),
  });
  return await response.text();
}

function limit(modelOnly = false) {
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "usage limit" } },
    {
      status: 429,
      headers: {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600),
        "anthropic-ratelimit-unified-representative-claim": modelOnly ? "seven_day_overage_included" : "five_hour",
      },
    },
  );
}
const plans = ["anthropic_claude_code", "anthropic_claude_code"] as const;
test("model-specific holds preserve the ranked accounts on the next model", async () => {
  gateway = await startStubGateway({
    plans: [...plans],
    upstream: ({ model }) => (model === "claude-fable-5" ? limit(true) : anthropicReply()),
  });
  await configure();
  expect(await request()).toContain('"text":"hi"');
  expect(gateway.served).toEqual(["sk-ant-oat01-b", "sk-ant-oat01-a", "sk-ant-oat01-a"]);
  expect(await request()).toContain('"text":"hi"');
  expect(gateway.served.slice(3)).toEqual(["sk-ant-oat01-a"]);
});

test.skipIf(process.platform === "win32")("account holds skip every other model, never use the operator key and recover ahead of local", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ordered-"));
  const localCli = join(dir, "dari");
  let localCalls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      localCalls++;
      return chatReply("test");
    },
  });
  try {
    writeFileSync(localCli, `#!/bin/sh\necho http://127.0.0.1:${server.port}/v1\ncat >/dev/null\n`, { mode: 0o700 });
    let spent = true;
    gateway = await startStubGateway({ plans: [...plans], localCli, upstream: () => (spent ? limit() : anthropicReply()) });
    await configure(true);
    expect(await request()).toContain('"text":"hi"');
    expect(gateway.served).toEqual(["sk-ant-oat01-b", "sk-ant-oat01-a"]);
    expect(localCalls).toBe(1);
    expect(await request()).toContain('"text":"hi"');
    expect(localCalls).toBe(2);
    spent = false;
    gateway.setState({ limited: false });
    expect(await request()).toContain('"text":"hi"');
    expect(gateway.served.at(-1)).toBe("sk-ant-oat01-b");
    expect(localCalls).toBe(2);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true });
  }
});

test("an unavailable local engine fails closed even with a configured key", async () => {
  gateway = await startStubGateway({ plans: [...plans], upstream: () => limit() });
  await configure(true);
  expect(await request()).toContain(process.platform === "win32" ? "unavailable on Windows" : "local pull test");
  expect(gateway.served).toEqual(["sk-ant-oat01-b", "sk-ant-oat01-a"]);
  expect(await request("dari/routing", "hello ".repeat(40000))).toContain("context");
  expect(gateway.served).toHaveLength(2);
});

test("a named model never falls through to a different model", async () => {
  gateway = await startStubGateway({ plans: [...plans], upstream: () => limit(true) });
  await configure(true);
  await request(`dari/model/${first}`);
  expect(gateway.served).toEqual(["sk-ant-oat01-b", "sk-ant-oat01-a"]);
});

test("a quota error after text never replays on another subscription", async () => {
  const reply = await anthropicReply().text();
  const partial = reply.slice(0, reply.indexOf("event: content_block_stop"));
  gateway = await startStubGateway({
    plans: [...plans],
    upstream: () =>
      new Response(
        partial + 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"usage limit"}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  await configure();
  expect(await request()).toContain('"text":"hi"');
  expect(gateway.served).toEqual(["sk-ant-oat01-b"]);
  const db = new Database(gateway.dbPath);
  try {
    const store = new SubscriptionStore(db, secretBoxFromEnv(gateway.encryptionKey));
    const [a, b] = gateway.planIds;
    expect(store.get(b!)?.lastUsedAt).toBeInstanceOf(Date);
    expect(store.get(a!)?.lastUsedAt).toBeNull();
  } finally {
    db.close();
  }
});
