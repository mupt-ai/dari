import type { Api, Model } from "@mupt-ai/pi-ai";
import { getBuiltinModel } from "@mupt-ai/pi-ai/providers/all";
import type { ResolvedRouterModelConfig } from "../types.js";
import {
  type CatalogModel,
  DEFAULT_CATALOG_PROVIDERS,
  listModelCatalog,
  type ModelCatalogOptions,
  piPrice,
} from "./catalog.js";
import {
  BEDROCK,
  createModelRegistry,
  type GatewayId,
  type GatewayListing,
  gatewayIds,
  gateways,
  isGateway,
  type ListedModel,
  type ListedRates,
  listedRates,
  type ModelRegistry,
  type PiModel,
  ratesPricing,
  type RequestUsage,
  requestsCost,
} from "./registry.js";

export interface LiveCatalogOptions {
  registry?: ModelRegistry;
  /** Bundled providers in lookup order for bare model ids. Bedrock is always included. */
  providers?: readonly string[];
  fetch?: ModelCatalogOptions["fetch"];
}

/** Loads bundled metadata only. Call refreshGateway or keepGatewaysFresh to opt into network access. */
export async function createLiveCatalog(options: LiveCatalogOptions = {}) {
  const registry = options.registry ?? createModelRegistry();
  const providers = (options.providers ?? DEFAULT_CATALOG_PROVIDERS).filter((id) => !isGateway(id));
  const entries = new Map<string, CatalogModel>();
  for (const model of await listModelCatalog({ providers: [...providers, BEDROCK] }))
    entries.set(model.id, model);
  registry.setBedrockModels(
    new Map(
      [...entries.values()]
        .filter((model) => model.provider === BEDROCK)
        .map((model) => [
          model.native_model_id,
          model.price ? listedRates(model.price, model.price_as_of.slice(0, 10)) : undefined,
        ]),
    ),
  );

  /** The catalog's entry for the gateway's model id `provider/model`. */
  function catalogEntry(model: string): CatalogModel | undefined {
    return entries.get(model);
  }

  /** Price the responding model, including a provider-native id on a registered endpoint. */
  function servedModelCost(model: string, usage: RequestUsage, provider?: string): number | undefined {
    const ids = model.includes("/") ? [model] : providers.map((vendor) => `${vendor}/${model}`);
    let price = ids.map(gatewayModelPrice).find((value) => value !== undefined);
    if (!price && provider) {
      const builtin = getBuiltinModel(provider as never, model as never) as Model<Api> | undefined;
      if (builtin) price = piPrice(builtin.cost);
    }
    if (!price) return undefined;
    const listed = listedRates(price, "");
    return requestsCost(ratesPricing(listed.rates, model, listed.asOf, listed), [usage]);
  }

  function gatewayModelPrice(model: string) {
    return catalogEntry(model)?.price ?? undefined;
  }

  /**
   * A gateway's model as the catalog describes it, when Pi's catalog, which the gateway reads first,
   * lacks it: its provider, native id, API, limits, thinking levels and price.
   */
  function listedModelConfig(model: string): ResolvedRouterModelConfig | undefined {
    const entry = catalogEntry(model);
    if (!entry || !isGateway(entry.provider)) return undefined;
    if (getBuiltinModel(entry.provider as never, entry.native_model_id as never)) return undefined;
    return {
      provider: entry.provider,
      native_model_id: entry.native_model_id,
      // Gateways speak OpenAI Chat Completions to every vendor (as Pi reaches them).
      api: "openai-completions",
      context_window: entry.context_window,
      max_output_tokens: entry.max_output_tokens,
      supported_thinking_levels: entry.thinking_levels,
      // Pi requires numeric execution metadata. Billing reads gatewayModelPrice, never this
      // placeholder (modelPricingForRouter returns null for a configured model without a price).
      cost: entry.price ?? { input: 0, output: 0 },
    };
  }

  /**
   * Loads a gateway's models and list prices. A failed load, or one with no prices or no models a
   * harness can drive, keeps the last good one.
   */
  async function refreshGateway(
    gateway: GatewayId,
    fetcher: ModelCatalogOptions["fetch"] = options.fetch,
  ): Promise<void> {
    const { label } = gateways[gateway];
    const models = await listModelCatalog({
      providers: [gateway],
      fetch: fetcher,
      signal: AbortSignal.timeout(10_000),
    });
    const listing = gatewayListing(gateway, models);
    if (!listing.rates.size) throw new Error(`${label} returned no prices`);
    if (!listing.models.length) throw new Error(`${label} returned no models agents can drive`);
    for (const id of entries.keys()) if (id.startsWith(`${gateway}/`)) entries.delete(id);
    for (const model of models) entries.set(model.id, model);
    registry.setGatewayListing(gateway, listing);
  }

  /** Refresh independently now and hourly. Failed listings never replace a working snapshot. */
  function keepGatewaysFresh({ offline = false } = {}) {
    if (offline) return { ready: Promise.resolve(), stop: () => undefined };
    const refresh = async () => {
      await Promise.all(
        gatewayIds.map(async (gateway) => {
          try {
            await refreshGateway(gateway);
          } catch (error) {
            console.warn(
              `${gateways[gateway].label} catalog refresh failed; keeping the current catalog`,
              error,
            );
          }
        }),
      );
    };
    const timer = setInterval(refresh, 60 * 60 * 1000);
    timer.unref();
    return { ready: refresh(), stop: () => clearInterval(timer) };
  }

  return {
    registry,
    catalogEntry,
    servedModelCost,
    gatewayModelPrice,
    listedModelConfig,
    refreshGateway,
    keepGatewaysFresh,
  };
}

/**
 * A gateway's listing from its catalog models, in the catalog's order. Variants (`:free`, ...)
 * and OpenRouter's own routers are left out of the picker, but keep their prices.
 */
function gatewayListing(gateway: GatewayId, models: readonly CatalogModel[]): GatewayListing {
  const rates = new Map<string, ListedRates>();
  const listed: ListedModel[] = [];
  for (const model of models) {
    const id = model.native_model_id;
    if (model.price) rates.set(id, listedRates(model.price, model.price_as_of.slice(0, 10)));
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(id) || id.startsWith("openrouter/")) continue;
    // A model that cannot reason lists only "off", which offers no choice.
    const thinking = model.thinking_levels.some((level) => level !== "off") ? model.thinking_levels : [];
    listed.push({
      id,
      // OpenRouter's names lead with the vendor: "MoonshotAI: Kimi K3" is "Kimi K3".
      label: model.name.replace(/^[^:]+:\s*/, "").trim() || id,
      ...(thinking.length ? { thinking } : {}),
      ...(gateway === "vercel-ai-gateway" ? { pi: piModel(model, thinking) } : {}),
    });
  }
  return { rates, models: listed };
}

/**
 * Pi reaches Vercel AI Gateway over Anthropic Messages. Pi asks a model its catalog lacks for a
 * thinking budget, which the gateway cannot pass to some vendors (Mistral: "invalid mistral
 * provider options"), while every model that lists efforts takes adaptive thinking with an effort.
 */
function piModel(model: CatalogModel, thinking: readonly string[]): PiModel {
  // Anthropic Messages has no minimal effort, so Pi keeps its own mapping (to low) for it.
  const efforts = thinking.filter((level) => level !== "off" && level !== "minimal");
  const { price } = model;
  return {
    id: model.native_model_id,
    name: model.name,
    reasoning: thinking.length > 0,
    input: model.input_modalities.includes("image") ? ["text", "image"] : ["text"],
    ...(model.context_window ? { contextWindow: model.context_window } : {}),
    ...(model.max_output_tokens ? { maxTokens: model.max_output_tokens } : {}),
    ...(price
      ? {
          cost: {
            input: price.input,
            output: price.output,
            cacheRead: price.cached_input ?? price.input,
            cacheWrite: price.cache_write ?? price.input,
          },
        }
      : {}),
    ...(efforts.length
      ? { thinkingLevelMap: Object.fromEntries(efforts.map((level) => [level, level])) }
      : {}),
    // The gateway returns other vendors' reasoning without Anthropic's signatures, and takes it
    // back so; Pi would otherwise replay it as text.
    compat: {
      allowEmptySignature: true,
      ...(efforts.length ? { forceAdaptiveThinking: true } : {}),
    },
  };
}
