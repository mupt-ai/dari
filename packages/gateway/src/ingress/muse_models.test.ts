import { expect, test } from "bun:test";

import type { ResolvedRouterModelConfig } from "../types.js";
import { museCodeModelsResponse } from "./muse_models.js";

const config = (limits: Pick<ResolvedRouterModelConfig, "context_window" | "standard_context_limit">): ResolvedRouterModelConfig => ({
  provider: "provider",
  native_model_id: "model",
  api: "openai-responses",
  cost: { input: 1, output: 1, cached_input: 1, cache_write: 1 },
  ...limits,
});
const model_configs = {
  "meta/muse-spark-1.3": config({ context_window: 1_048_576 }),
  "openai/gpt-6.2-sol": config({ context_window: 1_050_000, standard_context_limit: 272_000 }),
};
const limit = (context: number) => ({ "muse-code": { limit: { context } } });

// Muse Code compacts against the limit an entry states: a model's
// standard-price limit where it has one, and for Dari Routing the largest of
// the models it may route to.
test("Muse Code lists Dari Routing and the router's models, routing as the default, each with its context limit", () => {
  expect(museCodeModelsResponse({ enabled_models: ["meta/muse-spark-1.3", "openai/gpt-6.2-sol"], model_configs })).toEqual({
    data: [
      { id: "dari/routing", display_label: "Dari Routing", is_default: true, metadata: limit(1_048_576) },
      { id: "dari/model/meta/muse-spark-1.3", display_label: "meta/muse-spark-1.3", is_default: false, metadata: limit(1_048_576) },
      { id: "dari/model/openai/gpt-6.2-sol", display_label: "openai/gpt-6.2-sol", is_default: false, metadata: limit(272_000) },
    ],
  });
});

test("without the Autorouting plan the list starts on the router's first model", () => {
  for (const off of [{ autorouting_enabled: false }, { routing_listed: false }]) {
    expect(museCodeModelsResponse({ enabled_models: ["meta/muse-spark-1.3"], model_configs, ...off })).toEqual({
      data: [{ id: "dari/model/meta/muse-spark-1.3", display_label: "meta/muse-spark-1.3", is_default: true, metadata: limit(1_048_576) }],
    });
  }
});
