import type { CatalogModelPrice } from "./catalog.js";

/** [input, output, cache read, cache write] in $ per million tokens. */
export type Rates = readonly [number, number, number, number];

/**
 * Rates a provider charges instead once a request's prompt reaches `from` tokens. They price the
 * whole request: its input, cache reads and writes, and output.
 */
export interface RateTier {
  readonly from: number;
  readonly rates: Rates;
}

/** What a provider charges by prompt size beyond its base rates. */
export interface PromptTiers {
  /** Long-context tiers, in ascending `from` order. */
  readonly longContext?: readonly RateTier[];
  /** The smallest prompt it charges rates for that are not recorded here. */
  readonly unpricedFrom?: number;
}

/** A long-context tier with named rates. */
interface TierPricing {
  from: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelPricing {
  /** The largest prompt the rates cover; past it the provider charges rates not recorded here. */
  maxInputTokens?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /**
   * The rates for longer prompts, in ascending `from` order: a request whose prompt reaches a
   * tier's `from` is billed whole at that tier's rates.
   */
  longContext?: TierPricing[];
  source: string;
  asOf: string;
}

/** A gateway's list price for one model, with what it charges longer prompts. */
export interface ListedRates extends PromptTiers {
  readonly rates: Rates;
  readonly asOf: string;
}

/** Convert exclusive thresholds to inclusive tiers. Stop at the first incomplete cache price. */
export function listedRates(price: CatalogModelPrice, asOf: string): ListedRates {
  const longContext: RateTier[] = [];
  let unpricedFrom: number | undefined;
  const tiers = [...price.tiers].sort((a, b) => a.input_tokens_above - b.input_tokens_above);
  for (const tier of tiers) {
    const from = tier.input_tokens_above + 1;
    if (longContext.at(-1)?.from === from) continue;
    const read = tier.cached_input ?? (price.cached_input === null ? tier.input : undefined);
    const write = tier.cache_write ?? (price.cache_write === null ? tier.input : undefined);
    if (read === undefined || write === undefined) {
      unpricedFrom = from;
      break;
    }
    longContext.push({ from, rates: [tier.input, tier.output, read, write] });
  }
  return {
    rates: [price.input, price.output, price.cached_input ?? price.input, price.cache_write ?? price.input],
    asOf,
    ...(longContext.length ? { longContext } : {}),
    ...(unpricedFrom !== undefined ? { unpricedFrom } : {}),
  };
}

export function ratesPricing(
  [input, output, cacheRead, cacheWrite]: Rates,
  source: string,
  asOf: string,
  { longContext = [], unpricedFrom }: PromptTiers = {},
): ModelPricing {
  const tiers = longContext.filter((tier) => unpricedFrom === undefined || tier.from < unpricedFrom);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    source,
    asOf,
    ...(tiers.length
      ? {
          longContext: tiers.map(({ from, rates }) => ({
            from,
            input: rates[0],
            output: rates[1],
            cacheRead: rates[2],
            cacheWrite: rates[3],
          })),
        }
      : {}),
    ...(unpricedFrom !== undefined ? { maxInputTokens: unpricedFrom - 1 } : {}),
  };
}

/** Disjoint token buckets. Hour-long writes are a subset of cacheWrite. */
export interface RequestUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  hourCacheWrite?: number;
}

/** Bill each request at its prompt tier. Sum tokens before pricing to avoid rounding drift. */
export function requestsCost(pricing: ModelPricing, requests: readonly RequestUsage[]): number | undefined {
  const totals = new Map<Omit<TierPricing, "from">, Required<RequestUsage>>();
  for (const request of requests) {
    const prompt = request.input + request.cacheRead + request.cacheWrite;
    if (pricing.maxInputTokens !== undefined && prompt > pricing.maxInputTokens) return undefined;
    const rates = pricing.longContext?.filter((tier) => prompt >= tier.from).at(-1) ?? pricing;
    const sum = totals.get(rates) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, hourCacheWrite: 0 };
    sum.input += request.input;
    sum.output += request.output;
    sum.cacheRead += request.cacheRead;
    sum.cacheWrite += request.cacheWrite;
    sum.hourCacheWrite += request.hourCacheWrite ?? 0;
    totals.set(rates, sum);
  }
  let cost = 0;
  for (const [rates, sum] of totals) {
    // Anthropic's one-hour cache writes cost twice the input price.
    cost +=
      (sum.input * rates.input +
        sum.output * rates.output +
        sum.cacheRead * rates.cacheRead +
        (sum.cacheWrite - sum.hourCacheWrite) * rates.cacheWrite +
        sum.hourCacheWrite * rates.input * 2) /
      1_000_000;
  }
  return cost;
}
