import { expect, test } from "bun:test";
import { listedRates, ratesPricing, requestsCost } from "./pricing.js";

test("cached prompt tokens select the whole request's tier; incomplete tiers stop pricing", () => {
  const rates = listedRates(
    {
      input: 1,
      output: 2,
      cached_input: 0,
      cache_write: 1.25,
      tiers: [
        { input_tokens_above: 20, input: 3, output: 6, cached_input: null, cache_write: 4 },
        { input_tokens_above: 10, input: 2, output: 4, cached_input: 0.5, cache_write: 2.5 },
      ],
    },
    "2026-01-01",
  );
  const price = ratesPricing(rates.rates, "example", rates.asOf, rates);
  const base = { input: 8, cacheRead: 2, cacheWrite: 0, output: 10 };
  const long = { ...base, cacheWrite: 2, hourCacheWrite: 1 };
  expect(requestsCost(price, [base, long])).toBeCloseTo((28 + 16 + 1 + 2.5 + 4 + 40) / 1e6, 12);
  expect(requestsCost(price, [base, { ...long, input: 17 }])).toBeUndefined();
});
