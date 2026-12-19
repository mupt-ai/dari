import { expect, test } from "bun:test";

import type { RouterStep, RouterTier } from "../router_spec.js";
import { fallthrough, liveTiers, walkFor } from "./tiers.js";

const tier = (...models: string[]): RouterTier => ({
  kind: "tier",
  route: "auto",
  models: models.map((id) => ({ id, sources: ["plan"] })),
});
const reset: RouterStep = { kind: "reset", plans: ["anthropic_claude_code"] };

test("a subagent walks the subagent tiers, then main; other requests walk main", () => {
  const router = { main: [tier("a/main")], subagents: [tier("a/sub")] };
  const lists = (role: Parameters<typeof walkFor>[1]) => walkFor(router, role).map(({ list, tier }) => `${list} ${tier}`);
  expect(lists("subagent")).toEqual(["subagents 1", "main 1"]);
  expect(lists("main")).toEqual(["main 1"]);
  expect(lists(null)).toEqual(["main 1"]);
  // A model list covers both.
  expect(lists(undefined)).toEqual(["subagents 1", "main 1"]);
});

test("tiers keep their live models, and a tier with none is skipped", async () => {
  const live = new Set(["a/two", "b/one"]);
  const tiers = await liveTiers(walkFor({ main: [tier("a/one", "a/two"), tier("x/out"), tier("b/one")] }, "main"), {
    liveModels: async (step) => step.models.map(({ id }) => id).filter((id) => live.has(id)),
    spendReset: async () => true,
  });
  expect(tiers.map(({ tier, models }) => [tier, models])).toEqual([[1, ["a/two"]], [3, ["b/one"]]]);
});

test("a reset step spends only with nothing live above it, then walks again from the top", async () => {
  const live = new Set(["b/one"]);
  let spent = 0;
  const walk = walkFor({ main: [tier("a/one"), reset, tier("b/one")] }, "main");
  const deps = {
    liveModels: async (step: RouterTier) => step.models.map(({ id }) => id).filter((id) => live.has(id)),
    spendReset: async () => {
      spent += 1;
      live.add("a/one");
      return true;
    },
  };
  expect((await liveTiers(walk, deps)).map(({ models }) => models)).toEqual([["a/one"], ["b/one"]]);
  expect(spent).toBe(1);

  // With a tier above it live, the reset step is passed by.
  expect((await liveTiers(walk, deps)).map(({ models }) => models)).toEqual([["a/one"], ["b/one"]]);
  expect(spent).toBe(1);
});

test("a reset not spent leaves the walk going down", async () => {
  const tiers = await liveTiers(walkFor({ main: [tier("a/one"), reset, tier("b/one")] }, "main"), {
    liveModels: async (step) => step.models.map(({ id }) => id).filter((id) => id === "b/one"),
    spendReset: async () => false,
  });
  expect(tiers.map(({ tier }) => tier)).toEqual([2]);
});

test("mid-request, the serving tier's other models come next, then later tiers'", () => {
  const tiers = [
    { list: "main" as const, tier: 1, route: "auto" as const, models: ["a/one"] },
    { list: "main" as const, tier: 2, route: "auto" as const, models: ["b/one", "b/two"] },
    { list: "main" as const, tier: 3, route: "auto" as const, models: ["b/two", "c/one"] },
  ];
  expect(fallthrough(tiers, tiers[1]!, new Set(["b/one"]))).toEqual([
    { tier: tiers[1], model: "b/two" },
    { tier: tiers[2], model: "c/one" },
  ]);
});
