import type { ReasoningEffort } from "@mupt-ai/dari-router/policy-engine";
import { bedrockVendors, catalogModelId, gatewayIds, gateways, type GatewayId } from "./gateway_metadata.js";
import { type ListedRates, type ModelPricing, ratesPricing } from "./pricing.js";
export * from "./gateway_metadata.js";
export * from "./pricing.js";
export * from "./merge.js";

/** A model a gateway lists that a coding agent can drive. */
export interface ListedModel {
  /** The gateway's id for it. */
  readonly id: string;
  readonly label: string;
  /** The reasoning efforts the gateway says it accepts, in display order. */
  readonly thinking?: readonly ReasoningEffort[];
  /** Pi models.json metadata for models missing from its bundled catalog. */
  readonly pi?: PiModel;
}

/** A model in Pi's models.json (Pi's docs/models.md); what is left out takes Pi's defaults. */
export interface PiModel {
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly input: readonly ("text" | "image")[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  /** $ per million tokens. */
  readonly cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Pi's thinking levels to the efforts the endpoint takes. */
  readonly thinkingLevelMap?: Readonly<Partial<Record<ReasoningEffort, string>>>;
  readonly compat?: Readonly<Record<string, boolean>>;
}

/** A gateway's agent-capable models and its prices. */
export interface GatewayListing {
  readonly models: readonly ListedModel[];
  /** List prices by the gateway's model id. */
  readonly rates: ReadonlyMap<string, ListedRates>;
}

/** A loaded listing, with its models also keyed by catalog id. */
interface Loaded extends GatewayListing {
  readonly byCatalogId: ReadonlyMap<string, ListedModel>;
}

const EMPTY: Loaded = { models: [], rates: new Map(), byCatalogId: new Map() };
const BEDROCK_PRICING_PAGE = "https://aws.amazon.com/bedrock/pricing/";

export type ModelRegistry = ReturnType<typeof createModelRegistry>;

/** Independent in-memory listings. Safe to use in a browser, with no fetch or timers. */
export function createModelRegistry() {
  let revision = 0;
  const listings = new Map<GatewayId, Loaded>();

  function setGatewayListing(gateway: GatewayId, { models, rates }: GatewayListing): void {
    const byCatalogId = new Map(models.map((model) => [catalogModelId(gateway, model.id), model]));
    listings.set(gateway, { models, rates, byCatalogId });
    revision++;
  }

  function listing(gateway: GatewayId): Loaded {
    return listings.get(gateway) ?? EMPTY;
  }

  /** The gateway's agent-capable models, frontier first; empty until a server process loads them. */
  function listedModels(gateway: GatewayId): readonly ListedModel[] {
    return listing(gateway).models;
  }

  /** A listed model by its catalog id, from the first gateway that lists it. */
  function findListedModel(id: string): ListedModel | undefined {
    for (const gateway of gatewayIds) {
      const listed = listing(gateway).byCatalogId.get(id);
      if (listed) return listed;
    }
    return undefined;
  }

  /**
   * Pi's models.json for the gateway's model `id`, when its listing describes the model to Pi
   * (ListedModel.pi); the gateway's id is Pi's provider name for it. The whole entry is for a Pi
   * whose catalog lacks the model; a Pi that lists it keeps its own entry, overriding only how it
   * asks for thinking.
   */
  function piModels(gateway: GatewayId, id: string): object | undefined {
    const model = listedPiModel(gateway, id);
    if (!model) return undefined;
    const thinking = piThinking(model);
    return {
      providers: {
        [gateway]: {
          models: [model],
          ...(thinking ? { modelOverrides: { [model.id]: thinking } } : {}),
        },
      },
    };
  }

  /** The part of piModels for a Pi that lists the model itself: only how it asks for thinking. */
  function piModelOverrides(gateway: GatewayId, id: string): object | undefined {
    const model = listedPiModel(gateway, id);
    const thinking = model && piThinking(model);
    return thinking && { providers: { [gateway]: { modelOverrides: { [model.id]: thinking } } } };
  }

  function listedPiModel(gateway: GatewayId, id: string): PiModel | undefined {
    return listing(gateway).models.find((entry) => entry.id === id)?.pi;
  }

  function piThinking({ thinkingLevelMap, compat }: PiModel): object | undefined {
    const thinking = {
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      ...(compat?.forceAdaptiveThinking ? { compat: { forceAdaptiveThinking: true } } : {}),
    };
    return Object.keys(thinking).length ? thinking : undefined;
  }

  /**
   * Whether the gateway serves its model `id`: it prices or lists it (including variable-price
   * routers), or its prices have not loaded yet, when curated models are assumed to be served.
   */
  function gatewayServes(gateway: GatewayId, id: string): boolean {
    const { rates, models } = listing(gateway);
    return rates.size === 0 || rates.has(id) || models.some((model) => model.id === id);
  }

  function gatewayPricing(gateway: GatewayId, id: string): ModelPricing | undefined {
    const live = listing(gateway).rates.get(id);
    return live && ratesPricing(live.rates, gateways[gateway].modelPage(id), live.asOf, live);
  }

  /** Bedrock's models by its own id, with their list prices where the catalog has them. */
  let listed: ReadonlyMap<string, ListedRates | undefined> = new Map();

  function setBedrockModels(models: ReadonlyMap<string, ListedRates | undefined>): void {
    listed = models;
    revision++;
  }

  /**
   * Bedrock's id for the catalog model `vendor/model` (`anthropic/claude-opus-5-5`): its global
   * cross-region inference profile, which any commercial region serves, else the model's own id.
   * Undefined when Bedrock lists neither.
   */
  function bedrockModelId(id: string): string | undefined {
    const slash = id.indexOf("/");
    if (slash <= 0) return undefined;
    const vendor = id.slice(0, slash);
    const name = `${Object.hasOwn(bedrockVendors, vendor) ? bedrockVendors[vendor] : vendor}.${id.slice(slash + 1)}`;
    return [`global.${name}`, name].find((candidate) => listed.has(candidate));
  }

  /** Bedrock's list price for its model `id`, when the catalog has one. */
  function bedrockPricing(id: string): ModelPricing | undefined {
    const rates = listed.get(id);
    return rates && ratesPricing(rates.rates, BEDROCK_PRICING_PAGE, rates.asOf, rates);
  }

  return {
    get revision() {
      return revision;
    },
    setGatewayListing,
    listedModels,
    findListedModel,
    piModels,
    piModelOverrides,
    gatewayServes,
    gatewayPricing,
    setBedrockModels,
    bedrockModelId,
    bedrockPricing,
  };
}
