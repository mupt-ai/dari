import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

import type { RequestRecord } from "../platform/platform.js";
import type { SelectorBackend } from "../strategies/routing.js";
import { testPlatform } from "../test_support/platform.js";
import type { ResolvedRouter, ResolvedTier } from "../types.js";
import { createRequestHandler } from "./handler.js";

// Router tiers end to end through the real handler (runtime/tiers.ts): the
// selector always picks MODEL_C when it may, so any other served model shows
// which tier served and how.
const MODEL_A = "openrouter/acme/model-a";
const MODEL_B = "openrouter/acme/model-b";
const MODEL_C = "openrouter/acme/model-c";
const SESSION = "4b1f0c3e-2a6d-4e8f-9b7a-1c2d3e4f5a6b";

const records: RequestRecord[] = [];
const upstreamBodies: Array<{ model: string; messages: Array<{ role: string; content: unknown }> }> = [];
let selections = 0;
let upstream: ReturnType<typeof Bun.serve>;
let handler: (request: Request) => Promise<Response>;
let router: ResolvedRouter;

const selector: SelectorBackend = {
  selectorModel: "test/fixed",
  contextWindowChars: async () => 1_000_000,
  prepareMessages: () => [],
  supportsSpeculativeRouting: false,
  select: async (args) => {
    selections += 1;
    const candidate = args.candidates.find((candidate) => candidate.model === MODEL_C)!;
    return {
      decision: { selectedModel: candidate.model, reasoningEffort: candidate.reasoningEffort, reason: "Test." },
      selectorModel: args.selectorModel,
      candidates: args.candidates,
      selectorInput: args.selectorInput,
      selectorRequest: args.selectorRequest,
      outputText: "",
      usage: null,
      latencyMs: 0,
    };
  },
};

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.json() as (typeof upstreamBodies)[number];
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
      // As a platform resolves tiers: a subagent's walk starts with the
      // subagent tiers; every other request walks main.
      resolveRouter: async (request) => ({
        ...router,
        tiers: router.tiers?.filter((tier) => tier.list === "main" || request.role === "subagent"),
      }),
      resolveProviderCredential: async () => ({
        apiKey: "upstream-key",
        baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
      }),
      recordRequest: (record) => {
        records.push(record);
      },
    }),
    selectorBackend: selector,
  });
});

afterAll(async () => {
  await upstream.stop(true);
});

beforeEach(() => {
  records.length = 0;
  upstreamBodies.length = 0;
  selections = 0;
  router = resolvedRouter([
    tier("main", 1, [MODEL_A], { route: "ordered" }),
    tier("main", 2, [MODEL_C, MODEL_B]),
  ]);
});

test("the top live tier serves, as its route says", async () => {
  // An ordered tier serves its first model without the selector.
  expect(await served({ requestClass: "main" })).toBe(MODEL_A);
  expect(selections).toBe(0);
  // With the top tier out, the next tier routes automatically.
  router = resolvedRouter([tier("main", 2, [MODEL_C, MODEL_B])]);
  expect(await served({ requestClass: "main" })).toBe(MODEL_C);
  expect(selections).toBe(1);

  await waitForRecords(2);
  expect(records.map((record) => record.row.decision_details)).toEqual([
    expect.objectContaining({ tier: "Main · Tier 1", decision_source: "ordered_tier" }),
    expect.objectContaining({ tier: "Main · Tier 2" }),
  ]);
});

test("an ordered tier serves its first model to background work too, not the cheapest", async () => {
  router = resolvedRouter([tier("main", 1, [MODEL_C, MODEL_A], { route: "ordered" })]);
  expect(await served({ requestClass: "auxiliary" })).toBe(MODEL_C);
  expect(selections).toBe(0);
});

test("subagents walk their own tiers first, then main", async () => {
  router = resolvedRouter([
    tier("subagents", 1, [MODEL_B], { route: "ordered" }),
    tier("main", 1, [MODEL_A], { route: "ordered" }),
  ]);
  expect(await served({ requestClass: "subagent", agentId: "agent_explore" })).toBe(MODEL_B);
  expect(await served({ requestClass: "workflow", agentId: "agent_step" })).toBe(MODEL_B);
});

test("a tier that cannot take the request passes it to the next", async () => {
  // MODEL_A reads no images, so the image request skips the tier it leads.
  router = resolvedRouter([
    tier("main", 1, [MODEL_A], { route: "ordered" }),
    tier("main", 2, [MODEL_B], { route: "ordered" }),
  ], { model_configs: { ...configs(), [MODEL_A]: { ...configs()[MODEL_A]!, input: ["text"] } } });
  expect(await served({ requestClass: "main", image: true })).toBe(MODEL_B);
});

test("a named model skips the tiers", async () => {
  expect(await served({ requestClass: "main", model: `dari/model/${MODEL_B}` })).toBe(MODEL_B);
  expect(selections).toBe(0);
});

test("a rules tier routes by its own rules", async () => {
  router = resolvedRouter([
    tier("main", 1, [MODEL_A, MODEL_C], { route: "rules", rules: [{ when: "everything", use: MODEL_C }] }),
  ]);
  expect(await served({ requestClass: "main" })).toBe(MODEL_C);
});

test("the serving tier's prompt ends the agents' system prompts, not background work's", async () => {
  router = resolvedRouter([
    tier("subagents", 1, [MODEL_B], { route: "ordered", prompt: "Report back briefly." }),
    tier("main", 1, [MODEL_A], { route: "ordered", prompt: "Delegate exploration to subagents." }),
  ]);
  await served({ requestClass: "main", system: "You are Claude Code." });
  await served({ requestClass: "subagent", agentId: "agent_explore", system: "You are Claude Code." });
  await served({ requestClass: "auxiliary", system: "You are Claude Code." });

  expect(upstreamBodies.map((body) => body.messages[0])).toEqual([
    { role: "system", content: "You are Claude Code.\n\nDelegate exploration to subagents." },
    { role: "system", content: "You are Claude Code.\n\nReport back briefly." },
    { role: "system", content: "You are Claude Code." },
  ]);
});

async function served(args: { requestClass?: string; agentId?: string; model?: string; system?: string; image?: boolean }): Promise<string> {
  const response = await handler(new Request("http://gateway.test/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": "gw-key",
      "content-type": "application/json",
      "user-agent": "claude-cli/2.1.0 (external, cli)",
      "x-app": "cli",
      "x-claude-code-session-id": SESSION,
      ...(args.requestClass === undefined ? {} : { "x-claude-code-request-class": args.requestClass }),
      ...(args.agentId === undefined ? {} : { "x-claude-code-agent-id": args.agentId }),
    },
    body: JSON.stringify({
      model: args.model ?? "dari/routing",
      max_tokens: 64,
      ...(args.system === undefined ? {} : { system: args.system }),
      messages: [{
        role: "user",
        content: args.image
          ? [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }, { type: "text", text: "what is this" }]
          : `task for ${args.agentId ?? "main"}`,
      }],
    }),
  }));
  const body = await response.json() as { dari_routing?: { selected_model?: string } };
  expect({ status: response.status, body: response.status === 200 ? null : body }).toEqual({ status: 200, body: null });
  return body.dari_routing!.selected_model!;
}

async function waitForRecords(count: number): Promise<void> {
  for (let attempt = 0; attempt < 200 && records.length < count; attempt += 1) await Bun.sleep(5);
  expect(records).toHaveLength(count);
}

function tier(list: ResolvedTier["list"], at: number, models: string[], extra: Partial<ResolvedTier> = {}): ResolvedTier {
  return { list, tier: at, route: "auto", models, ...extra };
}

function configs(): NonNullable<ResolvedRouter["model_configs"]> {
  const config = (nativeId: string, price: number) => ({
    provider: "openrouter",
    native_model_id: nativeId,
    api: "openai-completions",
    supported_thinking_levels: ["off" as const],
    default_thinking_level: "off" as const,
    input: ["text" as const, "image" as const],
    cost: { input: price, output: price, cached_input: price / 10, cache_write: price },
  });
  return {
    [MODEL_A]: config("acme/model-a", 1),
    [MODEL_B]: config("acme/model-b", 2),
    [MODEL_C]: config("acme/model-c", 3),
  };
}

function resolvedRouter(tiers: ResolvedTier[], overrides: Partial<ResolvedRouter> = {}): ResolvedRouter {
  return {
    router_id: "rtr_tiers",
    organization_id: "org_tiers",
    api_key_id: null,
    attributed_user_id: null,
    enabled_models: [MODEL_A, MODEL_B, MODEL_C],
    tiers,
    provider_keys: { openrouter: "resolved-key" },
    primary_retries: 0,
    lease_context_enabled: false,
    model_thinking_levels: { [MODEL_A]: ["off"], [MODEL_B]: ["off"], [MODEL_C]: ["off"] },
    model_prices: { [MODEL_A]: { input: 1, output: 1 }, [MODEL_B]: { input: 2, output: 2 }, [MODEL_C]: { input: 3, output: 3 } },
    model_configs: configs(),
    ...overrides,
  };
}
