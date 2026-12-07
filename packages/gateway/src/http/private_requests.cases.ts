import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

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
  handler = createRequestHandler({
    platform: testPlatform({
      resolveRouter: async () => router,
      resolveProviderCredential: async () => ({
        apiKey: "upstream-key",
        baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
      }),
    }),
    // Every request here names its model, so nothing is selected.
    selectorBackend: {} as SelectorBackend,
  });
});

afterAll(async () => {
  await upstream.stop(true);
});

beforeEach(() => {
  upstreamBodies.length = 0;
  router = resolvedRouter({});
});

test("a private request asks the provider not to retain it", async () => {
  await send({ private: true });
  expect(upstreamBodies.map((body) => body.provider)).toEqual([{ data_collection: "deny", zdr: true }]);
});

test("every request on a private router asks the provider not to retain it", async () => {
  router = resolvedRouter({ zdr: true });
  await send({});
  expect(upstreamBodies.map((body) => body.provider)).toEqual([{ data_collection: "deny", zdr: true }]);
});

test("a request that is not private asks for nothing", async () => {
  await send({});
  expect(upstreamBodies.map((body) => body.provider)).toEqual([undefined]);
});

async function send(args: { private?: boolean }): Promise<void> {
  const response = await handler(new Request("http://gateway.test/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer gw-key",
      "content-type": "application/json",
      ...(args.private ? { "x-dari-private": "true" } : {}),
    },
    body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "hello" }] }),
  }));
  expect(response.status).toBe(200);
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
