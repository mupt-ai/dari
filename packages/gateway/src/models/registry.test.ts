import { expect, test } from "bun:test";
import {
  bedrockVendor,
  catalogModelId,
  createModelRegistry,
  gatewayModelId,
  mergeGatewayModels,
} from "./registry.js";

test("gateways spell some vendors their own way; the catalog spells them as OpenRouter does", () => {
  expect(gatewayModelId("vercel-ai-gateway", "z-ai/glm-5.3")).toBe("zai/glm-5.3");
  expect(catalogModelId("vercel-ai-gateway", "zai/glm-5.3")).toBe("z-ai/glm-5.3");
  expect(catalogModelId("vercel-ai-gateway", "spacexai/grok-4.7")).toBe("x-ai/grok-4.7");
  expect(catalogModelId("vercel-ai-gateway", "anthropic/claude-sonnet-5")).toBe("anthropic/claude-sonnet-5");
});

test("Bedrock prefers global profiles and keeps native fallback, aliases and prices local to the registry", () => {
  const registry = createModelRegistry();
  registry.setBedrockModels(
    new Map([
      ["global.meta.example", { rates: [1, 2, 0, 1], asOf: "2026-01-01" }],
      ["meta.example", undefined],
      ["zai.example", undefined],
    ]),
  );
  expect(registry.bedrockModelId("meta-llama/example")).toBe("global.meta.example");
  expect(registry.bedrockModelId("z-ai/example")).toBe("zai.example");
  expect(bedrockVendor("amazon-bedrock/us-gov.meta.example")).toBe("meta-llama");
  expect(registry.bedrockPricing("global.meta.example")).toMatchObject({ input: 1, cacheRead: 0 });
  expect(registry.bedrockPricing("zai.example")).toBeUndefined();
  expect(createModelRegistry().bedrockModelId("meta-llama/example")).toBeUndefined();
});

test("merge pairs unique vendor names but never guesses between ambiguous variants", () => {
  const registry = createModelRegistry();
  registry.setGatewayListing("openrouter", {
    rates: new Map(),
    models: [
      { id: "qwen/a", label: "Model A" },
      { id: "qwen/b", label: "Model B" },
    ],
  });
  registry.setGatewayListing("vercel-ai-gateway", {
    rates: new Map(),
    models: [
      { id: "alibaba/a-v1", label: "Model-A" },
      { id: "alibaba/b-v1", label: "Model B" },
      { id: "alibaba/b-v2", label: "Model B" },
    ],
  });
  const merged = mergeGatewayModels(registry);
  expect(merged.map(({ id }) => id)).toEqual(["qwen/a", "qwen/b", "qwen/b-v1", "qwen/b-v2"]);
  expect(merged[0]?.gateways).toEqual({ openrouter: "qwen/a", "vercel-ai-gateway": "alibaba/a-v1" });
});
