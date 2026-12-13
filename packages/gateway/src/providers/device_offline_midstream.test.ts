import { ATTEMPT_HEADER, DeviceAttempts } from "../link/device_attempt.js";
import { afterAll, expect, test } from "bun:test";

import { fileURLToPath } from "node:url";

// Hosted Dari serves a Dari Link plan on the user's computer as the `dari`
// provider, through the relay. When the computer disconnects mid-request the
// relay ends the computer's event stream with its offline comment (or answers
// 503 `link_device_offline` when nothing was answered yet): the app is told
// `link_device_offline`, naming the computer, in its own API's shape. A
// failure the computer relayed, or a stream cut off without the relay saying
// the computer went offline, stays `provider_execution_failed`.
const OPENAI = "openai/gpt-5.5";
const ANTHROPIC = "anthropic/claude-sonnet-5-5";
const COMPUTER = "Desktop-byh";
const OFFLINE = `: dari-link-device-offline ${JSON.stringify(COMPUTER)}\n\n`;
const WORDS = `${COMPUTER} went offline before the request finished; open Dari on it to serve this Dari Link grant's plans.`;

const sse = (events: Array<Record<string, unknown>>) =>
  events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const responseHead = { id: "resp_1", object: "response", model: "gpt-5.5", status: "in_progress", output: [] };
const message = { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] };
const responsesStarted = sse([{ type: "response.created", sequence_number: 0, response: responseHead }]);
const responsesSaidHi = sse([
  { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: message },
  { type: "response.output_text.delta", sequence_number: 2, output_index: 0, item_id: "msg_1", content_index: 0, delta: "hi" },
]);
const anthropicSaidHi = sse([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
]);

// What the relay sends for each computer.
const relayed: Record<string, () => Response> = {
  // Disconnected mid-stream: the relay's comment ends what the computer sent.
  gw_dropped: () => stream(responsesStarted + responsesSaidHi + OFFLINE),
  // Disconnected inside an event: the relay's newline ends a half-sent data line.
  gw_dropped_inside: () => stream(responsesStarted + responsesSaidHi + 'event: response.output_text.delta\ndata: {"type":"response.output_text.del\n' + OFFLINE),
  gw_dropped_anthropic: () => stream(anthropicSaidHi + OFFLINE),
  // Disconnected after answering, before it sent any output.
  gw_dropped_early: () => stream(responsesStarted + OFFLINE),
  // Disconnected before answering at all.
  gw_refused: () => Response.json(
    { error: { message: `${COMPUTER} disconnected before answering.`, type: "server_error", code: "link_device_offline", device: COMPUTER } },
    { status: 503 },
  ),
  // A relay revision that has been replaced, asked for a computer that has left it.
  gw_left: () => Response.json(
    { error: { message: `${COMPUTER} is not connected to Dari right now.`, type: "server_error", code: "link_device_offline", device: COMPUTER } },
    { status: 503, headers: { "x-dari-relay-replaced": "1" } },
  ),
  // The computer's provider failed, and the computer said so.
  gw_failed: () => stream(responsesStarted + responsesSaidHi + sse([{
    type: "response.failed",
    sequence_number: 3,
    response: { ...responseHead, status: "failed", error: { code: "provider_execution_failed", message: "OpenAI is having a moment." } },
  }])),
  // Cut off without the relay saying the computer went offline.
  gw_cut: () => stream(responsesStarted + responsesSaidHi),
};

function stream(body: string): Response {
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const calls: string[] = [];
const relay = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    const gatewayId = url.pathname.split("/")[3]!;
    const path = url.pathname.slice(`/internal/devices/${gatewayId}`.length) + url.search;
    const model = new DeviceAttempts().accept(request.headers.get(ATTEMPT_HEADER) ?? "", gatewayId,
      "local", path, new Uint8Array(await request.arrayBuffer()));
    if (!model) return new Response("invalid attempt", { status: 403 });
    calls.push(gatewayId);
    return relayed[gatewayId]?.() ?? new Response("no such computer", { status: 404 });
  },
});
afterAll(() => relay.stop(true));

// The gateway runs in its own process, so no other test file's module mocks
// (strategies/routing.test.ts mocks the provider client) reach it.
const modules = Object.fromEntries(Object.entries({
  handler: "../http/handler.ts",
  contract: "../platform/routing_contract.ts",
  selector: "../strategies/priority_selector.ts",
  platform: "../test_support/platform.ts",
}).map(([name, path]) => [name, fileURLToPath(new URL(path, import.meta.url))]));

type Ask = { gatewayId: string; path: string; model: string; stream: boolean };

async function ask({ gatewayId, path, model, stream }: Ask): Promise<{ status: number; body: string }> {
  const anthropic = model === ANTHROPIC;
  const base = `http://127.0.0.1:${relay.port}/internal/devices/${gatewayId}`;
  const body = path === "/v1/responses"
    ? { model: `dari/model/${model}`, input: "hi", stream }
    : path === "/v1/messages"
      ? { model: `dari/model/${model}`, max_tokens: 64, messages: [{ role: "user", content: "hi" }], stream }
      : { model: `dari/model/${model}`, messages: [{ role: "user", content: "hi" }], stream };
  const child = `
    const { createRequestHandler } = await import(${JSON.stringify(modules.handler)});
    const { HOSTED_DARI_PROVIDER } = await import(${JSON.stringify(modules.contract)});
    const { createPrioritySelectorBackend } = await import(${JSON.stringify(modules.selector)});
    const { testPlatform } = await import(${JSON.stringify(modules.platform)});
    const router = {
      router_id: "default", organization_id: "org", api_key_id: "key", attributed_user_id: "user",
      enabled_models: [${JSON.stringify(model)}],
      provider_keys: { [HOSTED_DARI_PROVIDER]: "relay-secret" },
      provider_key_sources: { [HOSTED_DARI_PROVIDER]: "subscription" },
      model_configs: { ${JSON.stringify(model)}: {
        provider: HOSTED_DARI_PROVIDER,
        headers: { "X-Dari-Device-Plan": "local" },
        native_model_id: ${JSON.stringify(`dari/model/${model}`)},
        api: ${JSON.stringify(anthropic ? "anthropic-messages" : "openai-responses")},
        base_url: ${JSON.stringify(anthropic ? base : `${base}/v1`)},
        cost: { input: 0, output: 0 },
      } },
      primary_retries: 2, routing_strategy: "dari", custom_config: null, evals: [],
    };
    const serve = createRequestHandler({
      platform: testPlatform({ resolveRouter: async () => router }),
      selectorBackend: createPrioritySelectorBackend(),
    });
    const response = await serve(new Request(${JSON.stringify(`http://gateway${path}`)}, {
      method: "POST",
      headers: { authorization: "Bearer k", "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: ${JSON.stringify(JSON.stringify(body))},
    }));
    process.stdout.write(JSON.stringify({ status: response.status, body: await response.text() }));
    process.exit(0);
  `;
  const run = Bun.spawn([process.execPath, "-e", child], { stdout: "pipe", stderr: "inherit" });
  const output = await new Response(run.stdout).text();
  await run.exited;
  return JSON.parse(output) as { status: number; body: string };
}

// The `data` of each event in a server-sent event stream.
function events(body: string): Array<Record<string, unknown>> {
  return body.split("\n").flatMap((line) => {
    if (!line.startsWith("data: ") || line === "data: [DONE]") return [];
    return [JSON.parse(line.slice(6)) as Record<string, unknown>];
  });
}

// The last error a Chat Completions stream sent.
function lastError(body: string): Record<string, unknown> | undefined {
  return events(body).filter((event) => event.error !== undefined).at(-1);
}

test("a Chat Completions stream ends with a link_device_offline error chunk when the computer drops mid-stream", async () => {
  const { status, body } = await ask({ gatewayId: "gw_dropped", path: "/v1/chat/completions", model: OPENAI, stream: true });

  expect(status).toBe(200);
  expect(body).toContain('"content":"hi"');
  const last = lastError(body);
  expect(last?.error).toEqual({ message: WORDS, type: "server_error", code: "link_device_offline" });
  expect(body).not.toContain("provider_execution_failed");
});

test("a stream cut off inside an event still ends with link_device_offline", async () => {
  const { body } = await ask({ gatewayId: "gw_dropped_inside", path: "/v1/chat/completions", model: OPENAI, stream: true });

  expect(body).toContain('"content":"hi"');
  expect(lastError(body)?.error).toEqual({ message: WORDS, type: "server_error", code: "link_device_offline" });
});

test("a Responses stream ends with response.failed, code link_device_offline", async () => {
  const { status, body } = await ask({ gatewayId: "gw_dropped", path: "/v1/responses", model: OPENAI, stream: true });

  expect(status).toBe(200);
  const failed = events(body).find((event) => event.type === "response.failed") as { response: { error: unknown } } | undefined;
  expect(failed?.response.error).toEqual({ message: WORDS, type: "server_error", code: "link_device_offline" });
});

test("an Anthropic Messages stream ends with an error event carrying link_device_offline", async () => {
  const { status, body } = await ask({ gatewayId: "gw_dropped_anthropic", path: "/v1/messages", model: ANTHROPIC, stream: true });

  expect(status).toBe(200);
  expect(body).toContain('"text":"hi"');
  const error = events(body).find((event) => event.type === "error");
  expect(error).toEqual({ type: "error", error: { type: "api_error", message: WORDS, code: "link_device_offline" } });
});

test("a drop before any output is sent is a 424 link_device_offline JSON error", async () => {
  for (const ask_ of [
    { gatewayId: "gw_dropped_early", path: "/v1/chat/completions", model: OPENAI, stream: true },
    { gatewayId: "gw_dropped_early", path: "/v1/chat/completions", model: OPENAI, stream: false },
    { gatewayId: "gw_refused", path: "/v1/responses", model: OPENAI, stream: true },
    { gatewayId: "gw_refused", path: "/v1/chat/completions", model: OPENAI, stream: false },
  ]) {
    const { status, body } = await ask(ask_);

    expect(status).toBe(424);
    expect(JSON.parse(body).error).toMatchObject({ code: "link_device_offline", message: WORDS });
  }
});

test("a computer that dropped before answering is not asked again, and Anthropic's client gets Anthropic's shape", async () => {
  calls.length = 0;
  const { status, body } = await ask({ gatewayId: "gw_refused", path: "/v1/messages", model: ANTHROPIC, stream: true });

  expect(calls).toEqual(["gw_refused"]);
  expect(status).toBe(424);
  expect(JSON.parse(body)).toMatchObject({ type: "error", error: { code: "link_device_offline", message: WORDS } });
});

test("a call a replaced relay refused is asked once more through Anthropic's and Chat Completions' clients too", async () => {
  for (const ask_ of [
    { gatewayId: "gw_left", path: "/v1/messages", model: ANTHROPIC, stream: true },
    { gatewayId: "gw_left", path: "/v1/chat/completions", model: OPENAI, stream: false },
  ]) {
    calls.length = 0;
    const { status } = await ask(ask_);

    // Once more and no further; still refused, it is the computer being offline.
    expect(calls).toEqual(["gw_left", "gw_left"]);
    expect(status).toBe(424);
  }
});

test("a provider failure the computer relayed stays provider_execution_failed", async () => {
  const { body } = await ask({ gatewayId: "gw_failed", path: "/v1/chat/completions", model: OPENAI, stream: true });

  const last = lastError(body);
  expect(last?.error).toMatchObject({ code: "provider_execution_failed" });
  expect(JSON.stringify(last?.error)).toContain("OpenAI is having a moment.");
});

test("a stream cut off without the relay's word stays provider_execution_failed", async () => {
  const { body } = await ask({ gatewayId: "gw_cut", path: "/v1/chat/completions", model: OPENAI, stream: true });

  const last = lastError(body);
  expect(last?.error).toMatchObject({ code: "provider_execution_failed" });
  expect(body).not.toContain("link_device_offline");
});
