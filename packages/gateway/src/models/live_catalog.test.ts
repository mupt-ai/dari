import { createEmbeddedPlatform } from "../platform/embedded.js";
import { modelPricingForRouter } from "../context/pricing.js";
import { expect, test } from "bun:test";
import { OPENROUTER_MODELS, VERCEL_MODELS } from "./catalog.fixtures.js";
import { createLiveCatalog } from "./live_catalog.js";
import type { GatewayId } from "./registry.js";

/** $ per million tokens as a gateway's per-token price string. */
const perToken = (rate: number) => (rate / 1_000_000).toFixed(12);

/** What the gateway's catalog says `id` costs by prompt size, in USD per million tokens. */
async function listed(gateway: GatewayId, id: string, pricing: Record<string, unknown>) {
  const entry = {
    id,
    type: "language",
    supported_parameters: ["tools"],
    architecture: { output_modalities: ["text"] },
    modalities: { output: ["text"] },
    pricing,
  };
  const live = await createLiveCatalog({ providers: [] });
  await live.refreshGateway(gateway, async () => Response.json({ data: [entry] }));
  return live.registry.gatewayPricing(gateway, id);
}

test("OpenRouter's prompt-size overrides become long-context tiers", async () => {
  // Shaped like OpenRouter's listing of Haiku 5.5 on 2026-10-07.
  expect(
    await listed("openrouter", "anthropic/claude-haiku-5.5", {
      prompt: perToken(0.1),
      completion: perToken(0.5),
      input_cache_read: perToken(0.01),
      input_cache_write: perToken(0.125),
      overrides: [
        {
          min_prompt_tokens: 100_000,
          prompt: perToken(0.5),
          completion: perToken(2.5),
          input_cache_read: perToken(0.05),
          input_cache_write: perToken(0.625),
        },
      ],
    }),
  ).toMatchObject({
    ...{ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    longContext: [{ from: 100_001, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
  });
  // A tier without the cache read price the base lists cannot price its prompts.
  const tier = (min: number, input: number) => ({
    min_prompt_tokens: min,
    prompt: perToken(input),
    completion: perToken(input * 4),
  });
  expect(
    await listed("openrouter", "vendor/partial", {
      prompt: perToken(1),
      completion: perToken(2),
      input_cache_read: perToken(0.1),
      overrides: [tier(64_000, 2), { ...tier(32_000, 1.5), input_cache_read: perToken(0.15) }],
    }),
  ).toMatchObject({
    longContext: [{ from: 32_001, input: 1.5, output: 6, cacheRead: 0.15, cacheWrite: 1.5 }],
    maxInputTokens: 64_000,
  });
});

test("Vercel's per-price tier lists combine into long-context tiers", async () => {
  const tiers = (...prices: [number, number, number | undefined][]) =>
    prices.map(([cost, min, max]) => ({
      cost: perToken(cost),
      min,
      ...(max === undefined ? {} : { max }),
    }));
  // Shaped like Vercel's listing of Haiku 5.5 on 2026-10-07.
  expect(
    (
      await listed("vercel-ai-gateway", "anthropic/claude-haiku-5.5", {
        input: perToken(0.1),
        output: perToken(0.5),
        input_cache_read: perToken(0.01),
        input_cache_write: perToken(0.125),
        input_tiers: tiers([0.1, 0, 100_001], [0.5, 100_001, undefined]),
        output_tiers: tiers([0.5, 0, 100_001], [2.5, 100_001, undefined]),
        input_cache_read_tiers: tiers([0.01, 0, 100_001], [0.05, 100_001, undefined]),
        input_cache_write_tiers: tiers([0.125, 0, 100_001], [0.625, 100_001, undefined]),
      })
    )?.longContext,
  ).toEqual([{ from: 100_001, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }]);
});

test("bundled prices work offline; refresh loads both gateways and Pi overrides", async () => {
  const urls: string[] = [];
  const live = await createLiveCatalog({
    providers: ["meta"],
    fetch: async (url) => {
      urls.push(url);
      return Response.json(url.includes("openrouter") ? OPENROUTER_MODELS : VERCEL_MODELS);
    },
  });
  const offline = live.keepGatewaysFresh({ offline: true });
  await offline.ready;
  offline.stop();
  expect(urls).toEqual([]);
  expect(
    live.servedModelCost("muse-spark-1.3", { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }),
  ).toBe(0.00125);
  const handle = live.keepGatewaysFresh();
  try {
    await handle.ready;
    expect(urls).toEqual(["https://openrouter.ai/api/v1/models", "https://ai-gateway.vercel.sh/v1/models"]);
    const { registry } = live;
    expect(registry.listedModels("openrouter").map(({ id }) => id)).toEqual([
      "openai/gpt-6.1-terra",
      "anthropic/claude-sonnet-5.5",
      "deepseek/deepseek-v4.1-flash-1017",
    ]);
    expect(registry.findListedModel("qwen/qwen3-max-thinking")?.pi).toMatchObject({
      contextWindow: 256_000,
      compat: { forceAdaptiveThinking: true, allowEmptySignature: true },
      thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
    });
    expect(
      registry.gatewayPricing("vercel-ai-gateway", "alibaba/qwen3-max-thinking")?.longContext?.[1],
    ).toMatchObject({
      from: 128_001,
      input: 3,
      output: 15,
      cacheRead: 0.6,
      cacheWrite: 3,
    });
  } finally {
    handle.stop();
  }
});

test("only successful refreshes replace entries, selectable models and prices together", async () => {
  const live = await createLiveCatalog({ providers: [] });
  const { registry, refreshGateway, catalogEntry } = live;
  const sample = (id: string, prompt = "0.000001") => ({
    id,
    name: "Vendor: Example",
    pricing: { prompt, completion: "0.000002" },
    architecture: { output_modalities: ["text"] },
    supported_parameters: ["tools"],
  });
  const refresh = (...data: unknown[]) => refreshGateway("openrouter", async () => Response.json({ data }));
  await refresh(
    sample("vendor/a"),
    sample("vendor/a:free"),
    sample("vendor/b", "-1"),
    sample("vendor/c", "invalid"),
  );
  expect(registry.listedModels("openrouter").map(({ id }) => id)).toEqual([
    "vendor/a",
    "vendor/b",
    "vendor/c",
  ]);
  expect(registry.gatewayServes("openrouter", "vendor/b")).toBe(true);
  expect(registry.gatewayPricing("openrouter", "vendor/b")).toBeUndefined();
  expect(registry.gatewayPricing("openrouter", "vendor/c")).toBeUndefined();
  expect(registry.gatewayPricing("openrouter", "vendor/a:free")?.input).toBe(1);
  const unpriced = "openrouter/vendor/b";
  const platform = createEmbeddedPlatform({
    routerId: "example",
    resolveGrant: () => ({ organizationId: "org", context: null, models: [{ model: unpriced, credentialId: "key" }] }),
    credential: async () => ({ kind: "direct", apiKey: "example" }),
    modelConfig: live.listedModelConfig,
    modelPrice: live.gatewayModelPrice,
    onError(error) { throw error; },
    onUsage() {},
  });
  const router = await platform.resolveRouter({ apiKey: "token" });
  expect(router.model_configs?.[unpriced]).toBeDefined();
  expect(modelPricingForRouter(router, unpriced)).toBeNull();
  const revision = registry.revision;
  await expect(refreshGateway("openrouter", async () => new Response(null, { status: 503 }))).rejects.toThrow(
    /503/,
  );
  await expect(refresh()).rejects.toThrow(/no prices/);
  await expect(refresh(sample("openrouter/auto"))).rejects.toThrow(/no models/);
  expect(registry.revision).toBe(revision);
  expect(catalogEntry("openrouter/vendor/a")?.price?.input).toBe(1);
  expect(registry.findListedModel("vendor/a")?.label).toBe("Example");
  await refresh(sample("vendor/d"));
  expect(registry.gatewayServes("openrouter", "vendor/a")).toBe(false);
  expect(catalogEntry("openrouter/vendor/a")).toBeUndefined();
  expect(live.listedModelConfig("openrouter/vendor/d")).toMatchObject({
    native_model_id: "vendor/d",
    api: "openai-completions",
  });
});
