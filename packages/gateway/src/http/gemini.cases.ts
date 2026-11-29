import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

import type { SelectorBackend } from "../strategies/routing.js";
import { testPlatform } from "../test_support/platform.js";
import type { ResolvedRouter } from "../types.js";
import { createRequestHandler } from "./handler.js";

// Gemini CLI end to end through the real handler, answered by a Claude API
// upstream: a thinking turn that calls a tool, then the turn that sends the
// tool's result back with the history Gemini CLI kept.
const HAIKU = "anthropic/claude-haiku-4-5";
const OPUS = "anthropic/claude-opus-4-8";

const toolTurn = (model: string) => [
  ["message_start", { type: "message_start", message: { model, id: "msg_1", type: "message", role: "assistant", content: [], stop_reason: null, usage: { input_tokens: 900, output_tokens: 1, cache_read_input_tokens: 100 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Listing first." } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "run_shell_command", input: {} } }],
  ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"command\":\"ls\"}" } }],
  ["content_block_stop", { type: "content_block_stop", index: 1 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 40 } }],
  ["message_stop", { type: "message_stop" }],
];
const answerTurn = (model: string) => [
  ["message_start", { type: "message_start", message: { model, id: "msg_2", type: "message", role: "assistant", content: [], stop_reason: null, usage: { input_tokens: 1000, output_tokens: 1 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Found a.ts." } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
  ["message_stop", { type: "message_stop" }],
];

type UpstreamBody = { model: string; thinking?: unknown; messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
const upstreamBodies: UpstreamBody[] = [];
const resolvedRouterIds: string[] = [];
let upstream: ReturnType<typeof Bun.serve>;
let handler: (request: Request) => Promise<Response>;
let router: ResolvedRouter;

// The selector serves Opus without thinking, so a routed request shows whose
// thinking settings won.
const selector: SelectorBackend = {
  selectorModel: "test/fixed",
  contextWindowChars: async () => 1_000_000,
  prepareMessages: () => [],
  supportsSpeculativeRouting: false,
  select: async (args) => ({
    decision: { selectedModel: OPUS, reasoningEffort: "off", reason: "Test." },
    selectorModel: args.selectorModel,
    candidates: args.candidates,
    selectorInput: args.selectorInput,
    selectorRequest: args.selectorRequest,
    outputText: "",
    usage: null,
    latencyMs: 0,
  }),
};

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.json() as UpstreamBody;
      upstreamBodies.push(body);
      const answering = body.messages.at(-1)!.content.some((block) => block.type === "tool_result");
      const events = (answering ? answerTurn : toolTurn)(body.model);
      return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  handler = createRequestHandler({
    platform: testPlatform({
      resolveRouter: async (request) => {
        if (request.apiKey !== "gw-key") throw Object.assign(new Error("Missing or invalid API key."), { status: 401 });
        resolvedRouterIds.push(request.routerId);
        return router;
      },
      resolveProviderCredential: async () => ({ apiKey: "upstream-key", baseUrl: `http://127.0.0.1:${upstream.port}` }),
    }),
    selectorBackend: selector,
  });
});

afterAll(async () => {
  await upstream.stop(true);
});

beforeEach(() => {
  upstreamBodies.length = 0;
  resolvedRouterIds.length = 0;
  router = resolvedRouter();
});

const USER_TURN = { role: "user", parts: [{ text: "list the files" }] };
const TOOLS = [{ functionDeclarations: [{ name: "run_shell_command", parametersJsonSchema: { type: "object", properties: { command: { type: "string" } } } }] }];

test("a streamed Gemini turn carries the thought, the call, and Dari's signature, which the next turn hands back", async () => {
  // @google/genai puts the model in the path unencoded.
  const first = await handler(gemini(`/v1beta/models/dari/model/${OPUS}:streamGenerateContent?alt=sse`, {
    contents: [USER_TURN],
    tools: TOOLS,
    generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 } },
  }, { "x-goog-api-key": "gw-key" }));
  expect(first.status).toBe(200);
  expect(first.headers.get("content-type")).toContain("text/event-stream");
  const chunks = sseData(await first.text());
  expect(resolvedRouterIds).toEqual(["default"]);
  expect(upstreamBodies[0]).toMatchObject({ model: "claude-opus-4-8", thinking: { type: "adaptive" } });

  expect(chunks.map((chunk) => chunk.candidates[0].content.parts)).toEqual([
    [{ text: "Listing first.", thought: true }],
    [{ functionCall: { id: "toolu_1", name: "run_shell_command", args: { command: "ls" } }, thoughtSignature: expect.stringMatching(/^[A-Za-z0-9+/]+=*$/) }],
  ]);
  const last = chunks.at(-1)!;
  expect(last.candidates[0].finishReason).toBe("STOP");
  expect(last.usageMetadata).toMatchObject({ promptTokenCount: 1000, cachedContentTokenCount: 100, candidatesTokenCount: 40, totalTokenCount: 1040 });
  expect(last.dari_routing.selected_model).toBe(OPUS);

  // Gemini CLI keeps the model turn without its thought text and sends the
  // tool's result back, here to a named router with a bearer key.
  const modelTurn = { role: "model", parts: last.candidates[0].content.parts };
  const second = await handler(gemini(`/rtr_gemini/v1beta/models/${encodeURIComponent(`dari/model/${OPUS}`)}:generateContent`, {
    contents: [USER_TURN, modelTurn, { role: "user", parts: [{ functionResponse: { id: "toolu_1", name: "run_shell_command", response: { output: "a.ts" } } }] }],
    tools: TOOLS,
    generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 } },
  }, { authorization: "Bearer gw-key" }));
  expect(second.status).toBe(200);
  expect(resolvedRouterIds.at(-1)).toBe("rtr_gemini");
  // The Claude API gets its signed thinking back ahead of the call it made.
  expect(upstreamBodies[1]!.messages.slice(1)).toEqual([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Listing first.", signature: "sig-1" },
        { type: "tool_use", id: "toolu_1", name: "run_shell_command", input: { command: "ls" } },
      ],
    },
    { role: "user", content: [expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_1", content: "{\"output\":\"a.ts\"}" })] },
  ]);
  const body = await second.json() as Record<string, any>;
  expect(body.candidates[0]).toMatchObject({ content: { role: "model", parts: [{ text: "Found a.ts." }] }, finishReason: "STOP" });
  expect(body.usageMetadata).toMatchObject({ promptTokenCount: 1000, candidatesTokenCount: 5 });
});

test("a routed Gemini request takes the router's thinking, not Gemini CLI's budget", async () => {
  const response = await handler(gemini("/v1beta/models/dari%2Frouting:generateContent", {
    contents: [USER_TURN],
    generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 } },
  }, { "x-goog-api-key": "gw-key" }));
  expect(response.status).toBe(200);
  expect(upstreamBodies[0]!.model).toBe("claude-opus-4-8");
  expect(upstreamBodies[0]!.thinking).toEqual({ type: "disabled" });
  expect(((await response.json()) as Record<string, any>).dari_routing.selected_model).toBe(OPUS);
});

test("a zero thinking budget does not turn off a model that always thinks", async () => {
  const base = resolvedRouter();
  router = {
    ...base,
    model_thinking_levels: { ...base.model_thinking_levels, [OPUS]: ["high"] },
    model_configs: { ...base.model_configs, [OPUS]: { ...base.model_configs![OPUS]!, supported_thinking_levels: ["high"], default_thinking_level: "high" } },
  };
  const response = await handler(gemini(`/v1beta/models/dari/model/${OPUS}:generateContent`, {
    contents: [USER_TURN],
    generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
  }, { authorization: "Bearer gw-key" }));
  expect(response.status).toBe(200);
  expect(upstreamBodies[0]!.thinking).toMatchObject({ type: "adaptive" });
});

test("the model list is the router's models at each thinking level, in the Gemini API's shape", async () => {
  const list = (path: string, headers: Record<string, string>) => handler(new Request(`http://gateway.test${path}`, { headers }));
  const base = resolvedRouter();
  router = {
    ...base,
    // The router serves Opus at two of the levels it supports.
    model_thinking_levels: { [OPUS]: ["off", "low", "medium", "max"] },
    model_configs: {
      [HAIKU]: { ...base.model_configs![HAIKU]!, context_window: 200_000, max_output_tokens: 32_000, supported_thinking_levels: ["off"] },
      [OPUS]: {
        ...base.model_configs![OPUS]!,
        context_window: 1_000_000,
        standard_context_limit: 272_000,
        max_output_tokens: 128_000,
        supported_thinking_levels: ["off", "low", "medium", "high", "max"],
      },
    },
  };
  const response = await list("/rtr_gemini/v1beta/models?pageSize=1000", { authorization: "Bearer gw-key" });
  expect(resolvedRouterIds.at(-1)).toBe("rtr_gemini");
  const listed = (id: string, displayName: string, inputTokenLimit: number, outputTokenLimit: number, thinking: boolean) =>
    ({ name: `models/${id}`, displayName, inputTokenLimit, outputTokenLimit, thinking });
  expect(await response.json()).toEqual({
    models: [
      listed("dari/routing", "Dari Routing", 272_000, 32_000, true),
      listed(`dari/model/${HAIKU}`, HAIKU, 200_000, 32_000, false),
      // Antigravity CLI's own output limit caps a larger one.
      // Medium first: Antigravity starts on the first model listed.
      listed(`dari/model/${OPUS}-medium`, `${OPUS} (Medium)`, 272_000, 64_000, true),
      listed(`dari/model/${OPUS}-low`, `${OPUS} (Low)`, 272_000, 64_000, true),
      listed(`dari/model/${OPUS}-max`, `${OPUS} (Max)`, 272_000, 64_000, true),
    ],
  });

  router = { ...router, autorouting_enabled: false, allow_long_context: true };
  const pinned = await (await list("/v1beta/models", { "x-goog-api-key": "gw-key" })).json() as { models: Array<{ name: string; inputTokenLimit: number }> };
  expect(pinned.models.map((model) => [model.name, model.inputTokenLimit])).toEqual([
    [`models/dari/model/${HAIKU}`, 200_000],
    [`models/dari/model/${OPUS}-medium`, 1_000_000],
    [`models/dari/model/${OPUS}-low`, 1_000_000],
    [`models/dari/model/${OPUS}-max`, 1_000_000],
  ]);

  // A small window gives up output so Antigravity CLI has room for the conversation.
  router = { ...router, model_configs: { ...router.model_configs, [HAIKU]: { ...router.model_configs![HAIKU]!, context_window: 40_000 } } };
  const small = await (await list("/v1beta/models", { "x-goog-api-key": "gw-key" })).json() as { models: Array<{ inputTokenLimit: number; outputTokenLimit: number }> };
  expect([small.models[0]!.inputTokenLimit, small.models[0]!.outputTokenLimit]).toEqual([40_000, 20_000]);

  const unauthenticated = await list("/v1beta/models", {});
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.json()).toEqual({ error: { code: 401, message: "Missing or invalid API key.", status: "UNAUTHENTICATED" } });
});

test("a thinking level at the end of a model's name is the one served", async () => {
  // Antigravity CLI sends its own thinking budget with the model it picked.
  const response = await handler(gemini(`/v1beta/models/dari/model/${OPUS}-high:generateContent`, {
    contents: [USER_TURN],
    generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 1024 } },
  }, { authorization: "Bearer gw-key" }));
  expect(response.status).toBe(200);
  expect(response.headers.get("x-dari-selected-model")).toBe(OPUS);
  expect(response.headers.get("x-dari-thinking-level")).toBe("high");
  expect(upstreamBodies[0]!.model).toBe("claude-opus-4-8");
});

test("countTokens answers without a provider call", async () => {
  const response = await handler(gemini("/v1beta/models/dari/routing:countTokens", { contents: [USER_TURN] }, { "x-goog-api-key": "gw-key" }));
  expect(await response.json()).toEqual({ totalTokens: Math.ceil(JSON.stringify([USER_TURN]).length / 4) });
  expect(upstreamBodies).toHaveLength(0);
});

test("Gemini requests fail in Gemini's error shape", async () => {
  const unauthenticated = await handler(gemini("/v1beta/models/dari/routing:generateContent", { contents: [USER_TURN] }, {}));
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.json()).toEqual({ error: { code: 401, message: "Missing or invalid API key.", status: "UNAUTHENTICATED" } });

  const invalid = await handler(gemini("/v1beta/models/dari/routing:generateContent", { contents: [] }, { "x-goog-api-key": "gw-key" }));
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: { code: 400, message: "contents must be a non-empty array.", status: "INVALID_ARGUMENT" } });
  expect(upstreamBodies).toHaveLength(0);
});

function gemini(path: string, body: unknown, headers: Record<string, string>): Request {
  return new Request(`http://gateway.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "GeminiCLI/0.30.0/gemini-3-pro (darwin; arm64)", ...headers },
    body: JSON.stringify(body),
  });
}

function sseData(text: string): Array<Record<string, any>> {
  return text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice("data: ".length)));
}

function resolvedRouter(): ResolvedRouter {
  const claude = (nativeId: string, price: number) => ({
    provider: "anthropic",
    native_model_id: nativeId,
    api: "anthropic-messages",
    supported_thinking_levels: ["off" as const, "high" as const],
    default_thinking_level: "off" as const,
    cost: { input: price, output: price * 5, cached_input: price / 10, cache_write: price },
  });
  return {
    router_id: "rtr_gemini",
    organization_id: "org_gemini",
    api_key_id: null,
    attributed_user_id: null,
    enabled_models: [HAIKU, OPUS],
    provider_keys: { anthropic: "resolved-key" },
    primary_retries: 0,
    lease_context_enabled: false,
    routing_strategy: "dari",
    model_thinking_levels: { [HAIKU]: ["off", "high"], [OPUS]: ["off", "high"] },
    model_prices: { [HAIKU]: { input: 1, output: 5 }, [OPUS]: { input: 5, output: 25 } },
    model_configs: { [HAIKU]: claude("claude-haiku-4-5", 1), [OPUS]: claude("claude-opus-4-8", 5) },
  };
}
