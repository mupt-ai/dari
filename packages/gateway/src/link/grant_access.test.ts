import { expect, test } from "bun:test";
import type { InteractionRequest } from "../interaction/types.js";
import type { ResolvedRouter } from "../types.js";
import { catalogModelFor, linkGrantAccess } from "./grant_access.js";

const DEEPSEEK = "deepseek-ai/DeepSeek-V4.1-Flash-1017";

test("a model id with capitals is the catalog model it names, by any case of its full or bare id", () => {
  const models = ["openai/gpt-6.1-sol", DEEPSEEK, "anthropic/claude-haiku-4-5"];
  expect(catalogModelFor(DEEPSEEK, models)).toBe(DEEPSEEK);
  expect(catalogModelFor(DEEPSEEK.toLowerCase(), models)).toBe(DEEPSEEK);
  expect(catalogModelFor("DeepSeek-V4.1-Flash-1017", models)).toBe(DEEPSEEK);
  expect(catalogModelFor("claude-haiku-4-5-20251001", models)).toBe("anthropic/claude-haiku-4-5");
  expect(catalogModelFor("deepseek-ai/DeepSeek-V9", models)).toBeNull();
});

test("a Dari Link grant that serves a model with capitals in its id serves a request naming it", () => {
  const credentials = { link_grant_id: "grant_1", link_models: [DEEPSEEK], enabled_models: [], model_configs: {}, model_thinking_levels: {} } as unknown as ResolvedRouter;
  const interaction = { model: `dari/model/${DEEPSEEK}` } as unknown as InteractionRequest;
  const served = linkGrantAccess(credentials, interaction);
  expect(served.credentials.enabled_models).toEqual([DEEPSEEK]);
  expect(served.interaction.model).toBe(`dari/model/${DEEPSEEK}`);
});

test("Link alias resolution cannot widen a strict grant", () => {
  const alias = DEEPSEEK.toLowerCase();
  const credentials = {
    strict: true, link_grant_id: "grant", link_models: [DEEPSEEK], enabled_models: [alias],
  } as unknown as ResolvedRouter;
  const interaction = { model: `dari/model/${alias}` } as InteractionRequest;
  expect(() => linkGrantAccess(credentials, interaction)).toThrow("exact Link model ID");
});
test("Link rejects unscoped keys, managed primaries and managed retries before routing", () => {
  const interaction = { model: "dari/routing" } as InteractionRequest;
  for (const extra of [
    { provider_keys: { openai: "standin" } },
    { provider_auth: { bedrock: { type: "aws_ambient" } } },
    { provider_credentials: { [DEEPSEEK]: { apiKey: "standin" } } },
    { provider_credentials: { [DEEPSEEK]: { apiKey: "standin", managed: true } } },
    { provider_key_sources: { openai: "managed" } },
    { managed_keys: { openai: "standin" } },
    { model_fallbacks: { [DEEPSEEK]: [{ managed: true }] } },
    { model_fallbacks: { [DEEPSEEK]: [{ device: { apiKey: "standin" } }] } },
  ]) {
    const router = { enabled_models: [DEEPSEEK], ...extra } as unknown as ResolvedRouter;
    expect(linkGrantAccess(router, interaction).credentials).toBe(router);
    expect(() => linkGrantAccess({ ...router, link_grant_id: "grant" }, interaction)).toThrow(
      expect.objectContaining({ code: "model_not_granted" }),
    );
  }
});

test("child pins only narrow the live parent grant and override client thinking", () => {
  const router = {
    link_grant_id: "grant", link_models: [DEEPSEEK, "openai/gpt-5"], enabled_models: [DEEPSEEK],
    link_pins: [{ model: DEEPSEEK, thinking: "high" }],
  } as ResolvedRouter;
  const ask = (model: string, credentials = router) =>
    linkGrantAccess(credentials, { model, reasoning: { effort: "low" } } as InteractionRequest);
  expect(ask(`dari/model/${DEEPSEEK}`).interaction.reasoning?.effort).toBe("high");
  expect(() => ask("dari/routing")).toThrow();
  expect(() => ask("dari/model/openai/gpt-5")).toThrow();
  expect(() => ask(`dari/model/${DEEPSEEK}`, { ...router, link_models: [] })).toThrow();
});
