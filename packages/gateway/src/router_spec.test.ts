import { expect, test } from "bun:test";

import { parseRouterSpec, routerSpecFor } from "./router_spec.js";
import { parseRouterSpecText, routerSpecYaml } from "./self_host/router_specs.js";

const EXAMPLE_SPEC = `
name: Claude, Then OpenAI
reset_min_hours: 6
main:
  - models:
      - anthropic/claude-opus-5-5
      - id: deepseek-ai/DeepSeek-V4.1-Flash-1017
        thinking:
          - off
          - high
        provider: opencode-go
        fast: true
    sources:
      - plan
      - reset
  - reset:
      - claude
  - route: ordered
    models:
      - openai/gpt-6.1-sol
    sources:
      - key
subagents:
  - models:
      - id: deepseek-ai/DeepSeek-V4.1-Flash-1017
        thinking:
          - off
          - high
        provider: opencode-go
        fast: true
    prompt: Be brief.
session_pinning: true
retries: 2
native_compaction: true
hosted:
  speculative_routing: true
`;

const parse = (text: string) => parseRouterSpec(parseRouterSpecText(text));

test("a router spec reads as the tiers the gateway walks", () => {
  // YAML 1.2: an unquoted `off` is the thinking level, not false.
  const deepseek = { id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", thinking: ["off", "high"], provider: "opencode-go", fast: true };
  expect<unknown>(parse(EXAMPLE_SPEC)).toEqual({
    name: "Claude, Then OpenAI",
    router: {
      main: [
        {
          kind: "tier",
          route: "auto",
          models: [
            { id: "anthropic/claude-opus-5-5", sources: ["plan", "reset"] },
            { ...deepseek, sources: ["plan", "reset"] },
          ],
        },
        { kind: "reset", plans: ["anthropic_claude_code"] },
        { kind: "tier", route: "ordered", models: [{ id: "openai/gpt-6.1-sol", sources: ["key"] }] },
      ],
      subagents: [{ kind: "tier", route: "auto", models: [{ ...deepseek, sources: ["plan"] }], prompt: "Be brief." }],
      retries: 2,
      resetMinHours: 6,
      sessionPinning: true,
      nativeCompaction: true,
      zdr: false,
    },
  });
});

test("an omitted setting takes its default, and a tier's sources default to plan", () => {
  expect(parse("name: Plain\nmain:\n  - models:\n      - openai/gpt-6.1-sol").router).toEqual({
    main: [{ kind: "tier", route: "auto", models: [{ id: "openai/gpt-6.1-sol", sources: ["plan"] }] }],
    retries: 1,
    resetMinHours: 24,
    sessionPinning: false,
    nativeCompaction: false,
    zdr: false,
  });
});

test("a router spec that is not one is refused, saying why", () => {
  const tier = "main:\n  - models:\n      - openai/gpt-6.1-sol";
  const refused = (text: string) => () => parse(text);
  expect(refused(`name: R\nmodels:\n  - openai/gpt-6.1-sol`)).toThrow("The router spec has unknown field models");
  expect(refused(`name: R\n${tier}\nprivate: on`)).toThrow("private must be true or false");
  expect(refused(`name: R\n${tier}\nretries: 9`)).toThrow("retries must be an integer from 0 to 5.");
  expect(refused(`name: R\nmain:\n  - models:\n      - id: openai/gpt-6.1-sol\n        speed: 1`)).toThrow("main[0].models[0] has unknown field speed");
  expect(refused(`name: R\nmain:\n  - models:\n      - id: openai/gpt-6.1-sol\n        thinking:\n          - loud`)).toThrow("invalid thinking levels");
  expect(refused(`name: R\nmain:\n  - models:\n      - openai/gpt-6.1-sol\n    sources:\n      - reset\n      - plan`)).toThrow("Source reset must come right after plan.");
  expect(refused(`name: R\nmain:\n  - models:\n      - openai/gpt-6.1-sol\n      - openai/gpt-6.1-sol`)).toThrow("lists openai/gpt-6.1-sol twice");
  expect(refused(`name: R\nmain:\n  - route: rules\n    models:\n      - openai/gpt-6.1-sol`)).toThrow("rules go with route: rules");
  expect(refused(`name: R\nmain:\n  - reset:\n      - claude`)).toThrow("main must list at least one tier.");
  expect(refused(`name: R\n${tier}\n  - reset:\n      - grok`)).toThrow("main[1].reset must list kinds of plan: claude, chatgpt.");
  expect(refused(`name: R\nmain:\n  - models:\n      - openai/gpt-6.1-sol\n    prompt: "${"x".repeat(4001)}"`)).toThrow("prompt must be text of at most 4000 characters.");
  expect(refused(`name: R\n${tier}\n  - models:\n      - id: openai/gpt-6.1-sol\n        thinking:\n          - high`))
    .toThrow("openai/gpt-6.1-sol is listed with different thinking, provider, or fast settings");
  expect(refused(tier)).toThrow("name must be text");
  expect(refused(`name: R\nmain: [openai/gpt-6.1-sol\n`)).toThrow("not valid YAML");
});

test("a rules tier's rules use the tier's own models", () => {
  const rules = (use: string) => `name: R\nmain:\n  - route: rules\n    models:\n      - openai/gpt-6.1-sol\n      - anthropic/claude-opus-5-5\n    rules:\n      - when: hard tasks\n        use: ${use}`;
  const tier = parse(rules("anthropic/claude-opus-5-5")).router.main[0];
  expect(tier).toMatchObject({ route: "rules", rules: [{ when: "hard tasks", use: "anthropic/claude-opus-5-5" }] });
  expect(() => parse(rules("openai/gpt-5.5"))).toThrow("main[0].rules[0].use must be one of the tier's models.");
});

test("a model names another provider only when that provider serves it", () => {
  const spec = (model: Record<string, unknown>) => parseRouterSpec({ name: "R", main: [{ models: [model] }] });
  expect(spec({ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", provider: "fireworks" }).router.main[0])
    .toMatchObject({ models: [{ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", provider: "fireworks" }] });
  // The provider its id names needs no `provider`.
  expect(spec({ id: "openai/gpt-6.1-sol", provider: "openai" }).router.main[0])
    .toMatchObject({ models: [{ id: "openai/gpt-6.1-sol", sources: ["plan"] }] });
  // A cloud account (Bedrock, Azure) serves a model the catalog maps there, on hosted Dari.
  expect(spec({ id: "anthropic/claude-sonnet-5", provider: "amazon-bedrock" }).router.main[0])
    .toMatchObject({ models: [{ id: "anthropic/claude-sonnet-5", provider: "amazon-bedrock" }] });
  expect(() => spec({ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", provider: "xai" }))
    .toThrow("use fireworks or opencode-go or openrouter or vercel-ai-gateway, or leave out `provider`");
});

test("a router reads back as the same spec, in block YAML", () => {
  const { router } = parse(EXAMPLE_SPEC);
  const yaml = routerSpecYaml(routerSpecFor("Claude, Then OpenAI", router));
  expect(yaml).toContain('- "off"');
  expect(yaml).not.toContain("{");
  expect(parse(yaml)).toEqual({ name: "Claude, Then OpenAI", router });
});
