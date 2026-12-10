import { expect, test } from "bun:test";

import {
  parseGatewayConfig,
  parseRouterSpec,
  parseRouterSpecText,
  routerSpecFor,
  routerSpecYaml,
} from "./config.js";

test("routers are router specs, not part of the config file", () => {
  expect(() => parseGatewayConfig({ routers: { default: { models: ["openai/gpt-5.5"] } } }))
    .toThrow("write each as a router spec, routers/<id>.yaml beside the config file");
});

test("link.allowHttpRedirectHosts lists dev hosts, and nothing else is allowed by default", () => {
  expect(parseGatewayConfig({}).link).toBeUndefined();
  expect(parseGatewayConfig({ link: { allowHttpRedirectHosts: ["*.Example.ts.net", "dev.local"] } }).link)
    .toEqual({ allowHttpRedirectHosts: ["*.example.ts.net", "dev.local"], plans: [] });
  expect(() => parseGatewayConfig({ link: { allowHttpRedirectHosts: ["http://dev.local"] } })).toThrow("allowHttpRedirectHosts");
  expect(() => parseGatewayConfig({ link: { allowHttpRedirectHosts: ["*"] } })).toThrow("allowHttpRedirectHosts");
});

test("link.plans lists the kinds of plan users may connect, and none by default", () => {
  expect(parseGatewayConfig({ link: {} }).link!.plans).toEqual([]);
  expect(parseGatewayConfig({ link: { plans: ["openai_codex", "anthropic_claude_code", "openai_codex"] } }).link!.plans)
    .toEqual(["openai_codex", "anthropic_claude_code"]);
  // A plan is named as Dari Link names it, not as the CLI does.
  expect(() => parseGatewayConfig({ link: { plans: ["claude-code"] } })).toThrow("link.plans must list kinds of plan");
  expect(() => parseGatewayConfig({ link: { plans: "anthropic_claude_code" } })).toThrow("link.plans");
});

const EXAMPLE_SPEC = `
name: Opus 5.5 + DeepSeek Subagents
models:
  - anthropic/claude-opus-5-5
  - id: deepseek-ai/DeepSeek-V4.1-Flash-1017
    thinking: [off, high]
    provider: opencode-go
    fast: true
roles:
  main: { model: anthropic/claude-opus-5-5 }
  subagent: { model: deepseek-ai/DeepSeek-V4.1-Flash-1017, prompt: Be brief. }
routing: { session_pinning: true, retries: 2, rules: [] }
payment: { allow: [subscription, key, credits] }
native_compaction: true
agents: { codex: [openai/gpt-6.1-sol] }
hosted: { speculative_routing: true }
`;

test("planConcurrency caps calls at once per kind of plan, and is absent by default", () => {
  expect(parseGatewayConfig({}).planConcurrency).toBeUndefined();
  expect(parseGatewayConfig({ planConcurrency: { openai_codex: 16, xai_grok: 2 } }).planConcurrency)
    .toEqual({ openai_codex: 16, xai_grok: 2 });
  for (const planConcurrency of [{ chatgpt: 4 }, { openai_codex: 0 }, { openai_codex: 2.5 }, { openai_codex: "4" }, [4]]) {
    expect(() => parseGatewayConfig({ planConcurrency })).toThrow("planConcurrency must map kinds of plan");
  }
});

test("a router spec reads as the router the gateway serves", () => {
  // YAML 1.2: an unquoted `off` is the thinking level, not false.
  expect(parseRouterSpec("opus", parseRouterSpecText(EXAMPLE_SPEC))).toEqual({
    name: "Opus 5.5 + DeepSeek Subagents",
    router: {
      models: [
        { id: "anthropic/claude-opus-5-5" },
        { id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", thinking: ["off", "high"], provider: "opencode-go" },
      ],
      agentModels: { codex: [{ id: "openai/gpt-6.1-sol" }] },
      roleModels: { main: "anthropic/claude-opus-5-5", subagent: "deepseek-ai/DeepSeek-V4.1-Flash-1017" },
      rolePrompts: { subagent: "Be brief." },
      retries: 2,
      resetMinHours: 24,
      sessionPinning: true,
      nativeCompaction: true,
      zdr: false,
    },
  });
});

test("an omitted setting takes its default", () => {
  const spec = (text: string) => parseRouterSpec("r", parseRouterSpecText(text)).router;
  expect(spec("name: Plain\nmodels: [openai/gpt-6.1-sol]")).toMatchObject({
    retries: 1,
    resetMinHours: 24,
    sessionPinning: false,
    nativeCompaction: false,
    roleModels: {},
    rolePrompts: {},
    agentModels: {},
  });
});

test("a spec reads each model's sources and the reset threshold", () => {
  const spec = (text: string) => parseRouterSpec("r", parseRouterSpecText(text)).router;
  const router = spec("name: S\nreset_min_hours: 6\nmodels:\n  - { id: openai/gpt-6.1-sol, sources: [key, plan, reset] }\n  - openai/gpt-5.5");
  expect(router.resetMinHours).toBe(6);
  expect(router.models).toEqual([{ id: "openai/gpt-6.1-sol", sources: ["key", "plan", "reset"] }, { id: "openai/gpt-5.5" }]);
  expect(() => spec("name: S\nmodels: [{ id: openai/gpt-5.5, sources: [reset, plan] }]")).toThrow("Source reset must come right after plan.");
  expect(() => spec("name: S\nmodels: [{ id: openai/gpt-5.5, sources: [plan, credits] }]")).toThrow("Unknown source");
  expect(() => spec("name: S\nreset_min_hours: -1\nmodels: [openai/gpt-5.5]")).toThrow("reset_min_hours must be a number of hours");
});

test("a router spec the gateway cannot serve as written is refused", () => {
  const refused = (text: string) => () => parseRouterSpec("r", parseRouterSpecText(text));
  const models = "models: [openai/gpt-6.1-sol]";
  expect(refused(`name: R\n${models}\nprivate: on`)).toThrow("private must be true or false");
  expect(refused(`name: R\nmodels: [{ id: openai/gpt-6.1-sol, speed: 1 }]`)).toThrow("models[0] has unknown field speed");
  expect(refused(`name: R\n${models}\nrouting: { rules: [{ when: x }] }`)).toThrow("routing.rules runs only on hosted Dari");
  expect(refused(`name: R\n${models}\nroles: { main: { model: openai/gpt-6.1-terra } }`))
    .toThrow("roles.main.model must be one of the router's models.");
  expect(refused(`name: R\n${models}\nroles: { subagent: { prompt: "${"x".repeat(4001)}" } }`))
    .toThrow("roles.subagent.prompt must be text of at most 4000 characters.");
  expect(refused(`name: R\n${models}\npayment: { allow: [] }`)).toThrow("payment.allow needs at least one way to pay.");
  expect(refused(`name: R\n${models}\nrouting: { retries: 9 }`)).toThrow("routing.retries must be an integer from 0 to 5.");
  expect(refused(`name: R\nmodels: [{ id: openai/gpt-6.1-sol, thinking: [loud] }]`)).toThrow("invalid thinking levels");
  expect(refused(`name: R\nmodels: []`)).toThrow("non-empty `models` list");
  expect(refused(`models: [openai/gpt-6.1-sol]`)).toThrow("name must be text");
  expect(refused(`name: R\nmodels: [openai/gpt-6.1-sol\n`)).toThrow("not valid YAML");
});

test("a model names another provider only when that provider serves it", () => {
  const spec = (models: unknown[]) => parseRouterSpec("default", { name: "R", models });
  const parsed = spec([
      { id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", provider: "fireworks" },
      { id: "moonshotai/Kimi-K3.1-Pro", provider: "openrouter" },
      // The provider its id names needs no `provider`.
      { id: "openai/gpt-6.1-sol", provider: "openai" },
  ]);
  expect(parsed.router.models).toEqual([
    { id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", provider: "fireworks" },
    { id: "moonshotai/Kimi-K3.1-Pro", provider: "openrouter" },
    { id: "openai/gpt-6.1-sol" },
  ]);
  expect(() => spec([{ id: "google/gemini-4-neon", provider: "opencode-go" }])).toThrow("cannot be served by provider opencode-go on a self-hosted gateway; leave out `provider` to use google.");
  expect(() => spec([{ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", provider: "xai" }])).toThrow("use fireworks or opencode-go or openrouter or vercel-ai-gateway, or leave out `provider`");
});

test("a router reads back as an equivalent spec", () => {
  const { router } = parseRouterSpec("default", {
    name: "default",
    models: [
      { id: "anthropic/claude-opus-5-5", sources: ["plan", "reset", "key"] },
      { id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", thinking: ["off"], provider: "opencode-go" },
    ],
    agents: { codex: ["openai/gpt-6.1-sol"] },
    roles: { main: { prompt: "Delegate." }, subagent: { model: "deepseek-ai/DeepSeek-V4.1-Flash-1017" } },
    reset_min_hours: 12,
    routing: { session_pinning: true, retries: 0 },
    private: true,
  });
  const yaml = routerSpecYaml(routerSpecFor("default", router));
  expect(yaml).toContain('- "off"');
  expect(parseRouterSpec("default", parseRouterSpecText(yaml))).toEqual({ name: "default", router });
});
