import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "bun:test";

import { fakeRelay } from "./device_relay_test_support.js";
import { writeRouterSpecs } from "./routers_test_support.js";

// Two gateways as their own processes, as an update runs them: the new one
// takes the port while the old one is still streaming a reply.
const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const EVENTS = [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "second" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

test("a new gateway takes over at once while the old one finishes its reply", async () => {
  const finish = Promise.withResolvers<void>();
  let calls = 0;
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/messages")) return Response.json({ data: [] });
      const held = calls++ === 0;
      return new Response(new ReadableStream({
        async start(controller) {
          for (const event of EVENTS.slice(0, 3)) controller.enqueue(Buffer.from(event));
          if (held) await finish.promise;
          for (const event of EVENTS.slice(3)) controller.enqueue(Buffer.from(event));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const relay = fakeRelay();
  stops.push(() => provider.stop(true), () => relay.stop());
  const dir = mkdtempSync(join(tmpdir(), "dari-handover-"));
  writeRouterSpecs(join(dir, "routers"), { default: { main: [{ models: [{ id: "anthropic/claude-sonnet-5-5", sources: ["key"] }] }] } });
  writeFileSync(join(dir, "dari-gateway.yaml"), `
providers:
  anthropic:
    baseUrl: http://127.0.0.1:${provider.port}
    api: anthropic-messages
    apiKeyEnv: OPERATOR_ANTHROPIC_KEY
`);
  const encryptionKey = randomBytes(32).toString("base64");
  const start = async (name: string, port: string, env: Record<string, string> = {}) => {
    const portFile = join(dir, `${name}.port`);
    const child = Bun.spawn([process.execPath, fileURLToPath(new URL("./cli.ts", import.meta.url))], {
      env: {
        PATH: process.env.PATH ?? "",
        DARI_GATEWAY_KEYS: "gw-key",
        DARI_GATEWAY_CONFIG: join(dir, "dari-gateway.yaml"),
        DARI_GATEWAY_DB: join(dir, "gateway.db"),
        DARI_GATEWAY_ENCRYPTION_KEY: encryptionKey,
        DARI_GATEWAY_ID: "gw_ada",
        DARI_GATEWAY_NAME: name,
        DARI_GATEWAY_UPDATE_REQUEST: join(dir, "update"),
        DARI_LINK_RELAY_URL: relay.url,
        DARI_LINK_DEVICE_TOKEN: "ldv_secret",
        DARI_SESSION_PORT_FILE: portFile,
        OPERATOR_ANTHROPIC_KEY: "operator-key",
        PORT: port,
        ...env,
      },
      stdout: "ignore",
      stderr: "inherit",
    });
    stops.push(async () => {
      child.kill();
      await child.exited;
    });
    for (let attempt = 0; attempt < 1000 && !existsSync(portFile); attempt += 1) await Bun.sleep(10);
    return { child, port: await Bun.file(portFile).text() };
  };
  const old = await start("old", "0");
  const baseUrl = `http://127.0.0.1:${old.port}`;
  const serving = async () => {
    const response = await fetch(`${baseUrl}/v1/device/status`, { headers: { authorization: "Bearer gw-key" } });
    return (await response.json() as { device: { name: string } }).device.name;
  };
  const ask = () => fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { authorization: "Bearer gw-key", "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: "dari/routing", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  await relay.until(() => relay.plans());
  expect(await serving()).toBe("old");

  const reader = (await ask()).body!.getReader();
  const decoder = new TextDecoder();
  let reply = "";
  const readUntil = async (text: string | null) => {
    while (text === null || !reply.includes(text)) {
      const { done, value } = await reader.read();
      if (done && text !== null) throw new Error(`The reply ended without ${text}: ${reply}`);
      if (done) return;
      reply += decoder.decode(value, { stream: true });
    }
  };
  await readUntil("first");

  const next = await start("new", old.port, { DARI_GATEWAY_REPLACES: String(old.child.pid) });
  expect(next.port).toBe(old.port);
  // A connection kept open to the old gateway may carry one more call.
  await serving();
  expect(await serving()).toBe("new");
  expect(await (await ask()).text()).toContain("second");
  expect(relay.frames.filter((frame) => frame.type === "leaving")).toHaveLength(1);
  await relay.until(() => relay.handshakes.length === 2);

  expect(old.child.exitCode).toBeNull();
  expect(reply).not.toContain("second");
  finish.resolve();
  await readUntil(null);
  expect(reply).toContain("second");
  expect(reply).toContain("message_stop");
  expect(await old.child.exited).toBe(0);
  expect(next.child.exitCode).toBeNull();
}, 30_000);
