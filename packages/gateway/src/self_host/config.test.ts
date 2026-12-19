import { expect, test } from "bun:test";

import { DEFAULT_ROUTER_SPEC, parseGatewayConfig } from "./config.js";
import { parseRouterSpec } from "../router_spec.js";
import { parseRouterSpecText } from "./router_specs.js";

test("routers are router specs, not part of the config file", () => {
  expect(() => parseGatewayConfig({ routers: { default: { models: ["openai/gpt-5.5"] } } }))
    .toThrow("write each as a router spec, routers/<id>.yaml beside the config file");
});

test("planConcurrency caps calls at once per kind of plan, and is absent by default", () => {
  expect(parseGatewayConfig({}).planConcurrency).toBeUndefined();
  expect(parseGatewayConfig({ planConcurrency: { openai_codex: 16, xai_grok: 2 } }).planConcurrency)
    .toEqual({ openai_codex: 16, xai_grok: 2 });
  for (const planConcurrency of [{ chatgpt: 4 }, { openai_codex: 0 }, { openai_codex: 2.5 }, { openai_codex: "4" }, [4]]) {
    expect(() => parseGatewayConfig({ planConcurrency })).toThrow("planConcurrency must map kinds of plan");
  }
});

test("the built-in default router is a valid spec", () => {
  expect(parseRouterSpec(parseRouterSpecText(DEFAULT_ROUTER_SPEC)).name).toBe("Default");
});
