import { expect, test } from "bun:test";

import type { ResolvedRouter } from "../types.js";
import { assertAutoroutingAllowed, autoroutingRefused, linkRoutes } from "./usage.js";

const router = (fields: Partial<ResolvedRouter>) =>
  ({ enabled_models: ["zai-org/GLM-5.3", "moonshotai/Kimi-K3"], ...fields }) as ResolvedRouter;

test("the 402 and a Link token's dari/routing share one condition", () => {
  for (const [fields, refused] of [
    [{ autorouting_enabled: true }, false],
    [{}, false],
    [{ autorouting_enabled: false }, true],
    [{ autorouting_enabled: false, enabled_models: ["zai-org/GLM-5.3"], model_thinking_levels: { "zai-org/GLM-5.3": ["high"] } }, false],
  ] as const) {
    const credentials = router(fields as Partial<ResolvedRouter>);
    expect(autoroutingRefused(credentials)).toBe(refused);
    expect(linkRoutes(credentials)).toBe(!refused);
    const assert = () => assertAutoroutingAllowed(credentials, true);
    if (refused) expect(assert).toThrow(/Autorouting plan/);
    else expect(assert).not.toThrow();
  }
});

test("a Link token without models, or pinned to some, never routes", () => {
  expect(linkRoutes(router({ enabled_models: [] }))).toBe(false);
  expect(linkRoutes(router({ link_pins: [{ model: "zai-org/GLM-5.3" }] }))).toBe(false);
});
