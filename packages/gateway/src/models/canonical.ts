import { providerForModel, type ReasoningEffort, type RouterModelPrice } from "@mupt-ai/dari-router/policy-engine";

import type { ResolvedRouterModelConfig } from "../types.js";
import canonicalModels from "./canonical_models.json" with { type: "json" };
import providerModels from "./provider_models.json" with { type: "json" };

export type CanonicalModel = {
  id: string;
  name: string;
  // Who made it, which model pickers group by: "Moonshot AI", not the
  // provider serving it.
  maker: string;
  // Still served, but no longer offered in a model picker.
  deprecated: boolean;
  // The default provider's accepted thinking levels.
  thinking_levels: string[];
  // The default provider's context limits.
  max_output_tokens: number | null;
  context_window: number | null;
  standard_context_limit: number | null;
  // The default provider's list price, null when the catalog has none.
  price: RouterModelPrice | null;
  // Output tokens a turn averages at each thinking level, which routing's
  // cost estimates need; null when the catalog has none.
  average_output_tokens: Partial<Record<ReasoningEffort, number>> | null;
  // The providers whose API keys serve it when a router spec names none, in
  // order: the provider its id names, alone, when that one serves it; else
  // every provider and gateway that runs it.
  providers: string[];
  // Cloud-account providers (Amazon Bedrock, Azure) that serve it with an
  // organization's own cloud credential, on hosted Dari only.
  cloud_providers: string[];
};

/** The canonical models Dari serves, from the monorepo's router catalog. */
export const CANONICAL_MODELS: readonly CanonicalModel[] = canonicalModels;

/** A model's catalog name; a model the catalog does not list keeps its id. */
export function canonicalModelName(id: string): string {
  return CANONICAL_MODELS.find((model) => model.id === id)?.name ?? id;
}

/** A model's average output tokens per turn; null for a model the catalog does not list. */
export function catalogAverageOutputTokens(id: string): CanonicalModel["average_output_tokens"] {
  return CANONICAL_MODELS.find((model) => model.id === id)?.average_output_tokens ?? null;
}

/** Whether the catalog deprecates a model; one it does not list is not. */
export function canonicalModelDeprecated(id: string): boolean {
  return CANONICAL_MODELS.find((model) => model.id === id)?.deprecated ?? false;
}

/**
 * The providers whose API keys may serve a model a router spec names no
 * provider for; a model the catalog does not list is its id's provider's.
 */
export function modelKeyProviders(id: string): string[] {
  return CANONICAL_MODELS.find((model) => model.id === id)?.providers ?? [providerForModel(id)];
}

/** Whether `provider` serves a model through an organization's cloud account (hosted Dari only). */
export function cloudAccountProvider(modelId: string, provider: string): boolean {
  return CANONICAL_MODELS.find((model) => model.id === modelId)?.cloud_providers.includes(provider) ?? false;
}

/** A canonical model as a provider other than the one its id names serves it. */
export type ProviderModel = {
  model_id: string;
  provider: string;
  native_model_id: string;
  api: string;
  base_url: string | null;
  max_output_tokens: number | null;
  context_window: number | null;
  standard_context_limit: number | null;
  price: RouterModelPrice | null;
};

const PROVIDER_MODELS: readonly ProviderModel[] = providerModels;

/** How `provider` serves a model whose id names another provider, if it does. */
export function providerModel(modelId: string, provider: string): ProviderModel | undefined {
  return PROVIDER_MODELS.find((row) => row.model_id === modelId && row.provider === provider);
}

/** The providers and gateways besides the one its id names that serve a model. */
export function otherModelProviders(modelId: string): string[] {
  return PROVIDER_MODELS.filter((row) => row.model_id === modelId).map((row) => row.provider);
}

/**
 * A model's context limits as `provider` serves it, else as its default
 * provider does; undefined for a model the catalog does not list.
 */
export function catalogContextLimits(
  modelId: string,
  provider: string | undefined,
): Pick<ResolvedRouterModelConfig, "context_window" | "standard_context_limit" | "max_output_tokens"> | undefined {
  return (provider === undefined ? undefined : providerModel(modelId, provider))
    ?? CANONICAL_MODELS.find((model) => model.id === modelId);
}
