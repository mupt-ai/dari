import { withGatewayPlatform } from "../platform/platform.js";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

import type { GatewayPlatform, RequestAccounting, RequestRecord } from "../platform/platform.js";
import { prepareRoutedCompletion } from "../runtime/prepare_routed_completion.js";
import type { SelectorBackend } from "../strategies/routing.js";
import { testPlatform } from "../test_support/platform.js";
import type { ResolvedRouter } from "../types.js";
import { createRequestHandler } from "./handler.js";

// Private and ZDR are one thing: a private request, and every request on a
// private (ZDR) router, asks the provider not to retain it. Through
// OpenRouter that is `provider: { data_collection: "deny", zdr: true }`.
const MODEL = "openrouter/acme/model-a";

const upstreamBodies: Array<{ provider?: unknown }> = [];
let upstream: ReturnType<typeof Bun.serve>;
let handler: (request: Request) => Promise<Response>;
let router: ResolvedRouter;
let platform: GatewayPlatform;
const records: RequestRecord[] = [];
const accounts: RequestAccounting[] = [];

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.json() as { model: string; provider?: unknown };
      upstreamBodies.push(body);
      const chunks = [
        { choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } },
      ].map((chunk) => `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", created: 0, model: body.model, ...chunk })}\n\n`);
      return new Response(`${chunks.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  platform = testPlatform({
    recordRequest: (record) => { records.push(record); },
    resolveRouter: async () => router,
    resolveProviderCredential: async () => ({
      apiKey: "upstream-key",
      baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
    }),
  });
  handler = createRequestHandler({
    platform,
    // Every request here names its model, so nothing is selected.
    selectorBackend: {} as SelectorBackend,
  });
});

afterAll(async () => {
  await upstream.stop(true);
});

beforeEach(() => {
  upstreamBodies.length = 0;
  records.length = accounts.length = 0;
  delete platform.recordAccounting;
  delete platform.requestHistory;
  router = resolvedRouter({});
});

test("a private request requires provider ZDR and settles without content on recordRequest-only platforms", async () => {
  await send({ private: true });
  expect(upstreamBodies.map((body) => body.provider)).toEqual([{ data_collection: "deny", zdr: true }]);

  expect(records).toHaveLength(1);
  expect(records[0]!.interaction.items).toEqual([]);
  expect(records[0]!.summary).toMatchObject({ input_tokens: 8, output_tokens: 3 });
  expect(JSON.stringify(records)).not.toContain("hello");
});

test("history opt-out and private routers use the accounting sink instead of Activity", async () => {
  platform.recordAccounting = (record) => { accounts.push(record); };
  platform.requestHistory = false;
  await send({});
  platform.requestHistory = true;
  router = resolvedRouter({ zdr: true });
  await send({});
  expect(records).toEqual([]);
  expect(accounts).toHaveLength(2);
  for (const record of accounts) {
    expect(record.row.billing_terminal_outcome).toBe("completed");
    expect(record.row.billing_provider_attempts).toHaveLength(1);
    expect(record.row.client_request_json).toBeUndefined();
    expect(record.row.client_response_json).toBeUndefined();
    expect(record).not.toHaveProperty("interaction");
  }
});

test("a failed history serialization cannot lose or duplicate canceled usage", () => withGatewayPlatform(platform, async () => {
  platform.recordAccounting = (record) => { accounts.push(record); };
  const { reporter } = await prepareRoutedCompletion({
    apiKey: "gw-key", routerId: router.router_id, requestId: "cancel", clientRequestId: null,
    receivedAt: new Date(), startedMs: Date.now(), tagsHeader: null,
    interaction: {
      model: `dari/model/${MODEL}`, sourceProtocol: "openai_chat", stream: true,
      items: [], tools: [], generation: {},
    },
    protocol: { responseBody: () => ({}), streamBody: () => new ReadableStream() },
  });
  const execution = { provider: "openrouter", model: MODEL, providerKeySource: "user" } as const;
  const message = { usage: { output: 3, estimated: true } };
  reporter.recordProviderAttempt({
    execution, message, attempt: 1, outcome: "canceled", billingOutcome: "customer_canceled",
    model: MODEL, reasoning_effort: "off",
  });
  const partial: Record<string, unknown> = {};
  partial.circular = partial;
  const terminal = reporter.freezeProviderTerminal({
    execution, message, status: "customer_canceled", responseBody: partial, providerLatencyMs: 10,
  });
  terminal.report();
  terminal.report();
  expect(records).toEqual([]);
  expect(accounts).toHaveLength(1);
  expect(accounts[0]!.row.billing_terminal_outcome).toBe("customer_canceled");
  expect(accounts[0]!.summary.output_tokens).toBe(3);
}));

test("a throwing history sink is not retried through accounting", async () => {
  const recordRequest = platform.recordRequest;
  platform.recordAccounting = (record) => { accounts.push(record); };
  platform.recordRequest = (record) => {
    records.push(record);
    throw new Error("failed after settlement");
  };
  try {
    await send({});
    expect(records).toHaveLength(1);
    expect(accounts).toEqual([]);
  } finally {
    platform.recordRequest = recordRequest;
  }
});

test("missing required accounting refuses the call before dispatch", async () => {
  const recordUsage = platform.recordUsage;
  try {
    Reflect.deleteProperty(platform, "recordUsage");
    await send({ status: 500 });
    expect(upstreamBodies).toEqual([]);
  } finally {
    platform.recordUsage = recordUsage;
  }
});

test("every request on a private router asks the provider not to retain it", async () => {
  router = resolvedRouter({ zdr: true });
  await send({});
  expect(upstreamBodies.map((body) => body.provider)).toEqual([{ data_collection: "deny", zdr: true }]);
});

test("a request that is not private asks for nothing", async () => {
  await send({});
  expect(upstreamBodies.map((body) => body.provider)).toEqual([undefined]);
  expect(records[0]!.row.client_request_json).toContain("hello");
});

async function send(args: { private?: boolean; status?: number }): Promise<void> {
  const response = await handler(new Request("http://gateway.test/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer gw-key",
      "content-type": "application/json",
      ...(args.private ? { "x-dari-private": "true" } : {}),
    },
    body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "hello" }] }),
  }));
  expect(response.status).toBe(args.status ?? 200);
  await response.text();
}

function resolvedRouter(overrides: Partial<ResolvedRouter>): ResolvedRouter {
  return {
    router_id: "rtr_private",
    organization_id: "org_private",
    api_key_id: null,
    attributed_user_id: null,
    enabled_models: [MODEL],
    provider_keys: { openrouter: "resolved-key" },
    primary_retries: 0,
    lease_context_enabled: false,
    routing_strategy: "dari",
    model_thinking_levels: { [MODEL]: ["off"] },
    model_prices: { [MODEL]: { input: 1, output: 1 } },
    model_configs: {
      [MODEL]: {
        provider: "openrouter",
        native_model_id: "acme/model-a",
        api: "openai-completions",
        supported_thinking_levels: ["off"],
        default_thinking_level: "off",
        cost: { input: 1, output: 1, cached_input: 0.1, cache_write: 1 },
      },
    },
    ...overrides,
  };
}
