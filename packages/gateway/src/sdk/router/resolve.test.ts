import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { HttpError } from "../../http/errors.js";
import type { ResolveRouterRequest } from "../../platform/platform.js";
import { parseRouterSpec, type RouterConfig } from "../../router_spec.js";
import { providersWithoutCredentials, resolveRouter, type ProviderEndpointConfig, type RouterResolverDeps } from "./resolve.js";
import { SubscriptionStore } from "../../self_host/subscriptions/index.js";
import { codexAccessToken, tokens } from "../../self_host/subscriptions/test_support.js";

const FUTURE = new Date(Date.now() + 24 * 60 * 60_000);

function deps(overrides: {
  apiKeys?: Record<string, string>;
  providers?: Record<string, ProviderEndpointConfig>;
  routers?: Record<string, Record<string, unknown>>;
  autoRouting?: boolean;
} = {}): RouterResolverDeps & { subscriptions: SubscriptionStore; routers: Record<string, RouterConfig> } {
  const specs = overrides.routers ?? {
    default: oneTier(["anthropic/claude-sonnet-4-5", { id: "openai/gpt-5.5", thinking: ["medium", "high"] }]),
  };
  const routers = Object.fromEntries(
    Object.entries(specs).map(([id, spec]) => [id, parseRouterSpec({ name: id, ...spec }).router]),
  );
  return {
    organizationId: "org",
    userId: "user",
    authenticate: (key) => ({ "gw-1": "key-1", "gw-2": "key-2" })[key] ?? null,
    router: (id) => routers[id],
    routers,
    providers: overrides.providers ?? {},
    subscriptions: new SubscriptionStore(new Database(":memory:")),
    prefixHits: () => [],
    providerApiKey: async (provider) => overrides.apiKeys?.[provider],
    autoRouting: overrides.autoRouting ?? false,
    fetch: async () => {
      throw new Error("unexpected OAuth request");
    },
  };
}

// One tier of these models, served by plans then keys unless a model says otherwise.
function oneTier(models: unknown[]): Record<string, unknown> {
  return { main: [{ models, sources: ["plan", "key"] }] };
}

function request(overrides: Partial<ResolveRouterRequest> = {}): ResolveRouterRequest {
  return { routerId: "default", apiKey: "gw-2", ...overrides };
}

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error("expected resolution to fail");
}

describe("resolveRouter", () => {
  test("serves models with provider API keys and catalog prices", async () => {
    const resolved = await resolveRouter(
      deps({ apiKeys: { anthropic: "sk-ant", openai: "sk-openai" } }),
      request(),
    );
    expect(resolved).toMatchObject({
      router_id: "default",
      api_key_id: "key-2",
      organization_id: "org",
      attributed_user_id: "user",
      enabled_models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.5"],
      provider_keys: { anthropic: "sk-ant", openai: "sk-openai" },
      provider_key_sources: { anthropic: "user", openai: "user" },
      model_thinking_levels: { "openai/gpt-5.5": ["medium", "high"] },
      primary_retries: 1,
    });
    expect(resolved.model_prices?.["anthropic/claude-sonnet-4-5"]?.input).toBeGreaterThan(0);
  });

  test("refuses unknown keys and routers", async () => {
    expect((await rejection(resolveRouter(deps(), request({ apiKey: "nope" })))).status).toBe(401);
    expect((await rejection(resolveRouter(deps(), request({ routerId: "other" })))).status).toBe(404);
  });

  test("leaves out models no credential can serve", async () => {
    const resolved = await resolveRouter(deps({ apiKeys: { openai: "sk-openai" } }), request());
    expect(resolved.enabled_models).toEqual(["openai/gpt-5.5"]);
    const missing = await rejection(resolveRouter(deps(), request()));
    expect(missing).toMatchObject({ status: 424, code: "provider_credentials_missing" });
  });

  test("a Claude Code plan serves Anthropic models only for Claude Code", async () => {
    const resolver = deps({ apiKeys: { openai: "sk-openai" } });
    const plan = resolver.subscriptions.connect(tokens({ expiresAt: FUTURE }), null)!;

    const claudeCode = await resolveRouter(resolver, request({ clientHarness: "claude_code" }));
    expect(claudeCode.provider_credentials?.["anthropic/claude-sonnet-4-5"]).toEqual({
      apiKey: "sk-ant-oat01-access",
      subscription: "anthropic_claude_code",
      credentialId: plan.id,
      account: "one@example.com",
    });
    expect(claudeCode.provider_keys.anthropic).toBeUndefined();

    const otherClient = await resolveRouter(resolver, request());
    expect(otherClient.enabled_models).toEqual(["openai/gpt-5.5"]);
  });

  test("a Muse Code plan serves Meta models only for Muse Code, as Meta's own key", async () => {
    const resolver = deps({
      apiKeys: { meta: "meta-api-key" },
      routers: { default: oneTier(["meta/muse-spark-1.3"]) },
    });
    const plan = resolver.subscriptions.connect(
      tokens({ provider: "meta_muse", accessToken: "meta-minted-key", refreshToken: "meta-sign-in", expiresAt: FUTURE }),
      null,
    )!;

    const museCode = await resolveRouter(resolver, request({ clientHarness: "muse_code" }));
    expect(museCode.provider_credentials).toEqual({
      "meta/muse-spark-1.3": { apiKey: "meta-minted-key", subscription: "meta_muse", credentialId: plan.id, account: "one@example.com" },
    });
    expect(museCode.model_configs?.["meta/muse-spark-1.3"]).toBeUndefined();
    // Meta's API key serves the request when the plan cannot.
    expect(museCode.provider_keys).toEqual({ meta: "meta-api-key" });
    expect(museCode.model_fallbacks?.["meta/muse-spark-1.3"]).toEqual([
      { config: expect.objectContaining({ provider: "meta", native_model_id: "muse-spark-1.3" }) },
    ]);

    const otherClient = await resolveRouter(resolver, request());
    expect(otherClient.provider_keys).toEqual({ meta: "meta-api-key" });
    expect(otherClient.provider_key_sources).toEqual({ meta: "user" });

    resolver.subscriptions.markUnavailable(plan.id, FUTURE, "usage_limit");
    const held = await resolveRouter(resolver, request({ clientHarness: "muse_code" }));
    expect(held.provider_keys).toEqual({ meta: "meta-api-key" });
    expect(held.provider_credentials).toEqual({});
  });

  test("an exhausted Muse Code plan with no API key names the plan", async () => {
    const resolver = deps({ routers: { default: oneTier(["meta/muse-spark-1.3"]) } });
    const plan = resolver.subscriptions.connect(tokens({ provider: "meta_muse", expiresAt: FUTURE }), null)!;
    resolver.subscriptions.markUnavailable(plan.id, FUTURE, "usage_limit");
    const exhausted = await rejection(resolveRouter(resolver, request({ clientHarness: "muse_code" })));
    expect(exhausted).toMatchObject({ status: 424, code: "personal_subscription_unavailable" });
    expect(exhausted.message).toContain("Every connected Muse Code subscription is at its usage limit");
  });

  test("a ChatGPT plan serves OpenAI models on OpenAI's API with its own token", async () => {
    const resolver = deps({ apiKeys: { anthropic: "sk-ant", openai: "sk-openai" } });
    const accessToken = codexAccessToken("acct_1");
    const plan = resolver.subscriptions.connect(
      tokens({ provider: "openai_codex", accessToken, accountId: "acct_1", expiresAt: FUTURE }),
      null,
    )!;
    const resolved = await resolveRouter(resolver, request());
    expect(resolved.provider_credentials?.["openai/gpt-5.5"]).toEqual({
      apiKey: accessToken,
      subscription: "openai_codex",
      credentialId: plan.id,
      account: "one@example.com",
      // Its account's other plans share its cap on calls at once.
      accountId: "acct_1",
    });
    expect(resolved.provider_keys).toEqual({ anthropic: "sk-ant", openai: "sk-openai" });
    expect(resolved.model_fallbacks?.["openai/gpt-5.5"]).toEqual([
      { config: expect.objectContaining({ provider: "openai", native_model_id: "gpt-5.5" }) },
    ]);
    expect(resolved.model_configs?.["openai/gpt-5.5"]).toMatchObject({
      provider: "openai",
      native_model_id: "gpt-5.5",
      api: "openai-responses",
      base_url: "https://api.openai.com/v1",
      fast_mode: false,
    });
  });

  test("a ChatGPT plan signed in with Codex's sign-in serves OpenAI models through the Codex backend", async () => {
    const resolver = deps({ apiKeys: { anthropic: "sk-ant", openai: "sk-openai" } });
    const accessToken = codexAccessToken("acct_1");
    resolver.subscriptions.connect(
      tokens({ provider: "openai_codex", refreshToken: "codex-refresh", accessToken, accountId: "acct_1", expiresAt: FUTURE }),
      null,
    )!;
    const resolved = await resolveRouter(resolver, request());
    expect(resolved.model_configs?.["openai/gpt-5.5"]).toMatchObject({
      provider: "openai-codex",
      native_model_id: "gpt-5.5",
      api: "openai-codex-responses",
      base_url: "https://chatgpt.com/backend-api",
      fast_mode: false,
    });
    expect(resolved.model_configs?.["openai/gpt-5.5"]).not.toHaveProperty("chatgpt_plan");
  });

  test("held plans give way to the API key, or fail when there is none", async () => {
    const withKey = deps({ apiKeys: { anthropic: "sk-ant" } });
    const plan = withKey.subscriptions.connect(tokens({ expiresAt: FUTURE }), null)!;
    withKey.subscriptions.markUnavailable(plan.id, FUTURE, "usage_limit");
    const resolved = await resolveRouter(withKey, request({ clientHarness: "claude_code" }));
    expect(resolved.provider_keys.anthropic).toBe("sk-ant");
    expect(resolved.provider_key_sources?.anthropic).toBe("user");

    const withoutKey = deps({
      routers: { default: oneTier(["anthropic/claude-sonnet-4-5"]) },
    });
    const held = withoutKey.subscriptions.connect(tokens({ expiresAt: FUTURE }), null)!;
    withoutKey.subscriptions.markUnavailable(held.id, FUTURE, "usage_limit");
    const exhausted = await rejection(
      resolveRouter(withoutKey, request({ clientHarness: "claude_code" })),
    );
    expect(exhausted).toMatchObject({ status: 424, code: "personal_subscription_unavailable" });
  });

  test("a model on two tiers is live in each tier its own sources serve it from", async () => {
    const both = deps({
      apiKeys: { anthropic: "sk-ant" },
      routers: { default: { main: [
        { models: ["anthropic/claude-sonnet-4-5"], sources: ["plan"] },
        { models: ["anthropic/claude-sonnet-4-5"], sources: ["key"] },
      ] } },
    });
    const plan = both.subscriptions.connect(tokens({ expiresAt: FUTURE }), null)!;
    const onPlan = await resolveRouter(both, request({ clientHarness: "claude_code", role: "main" }));
    // The plan's tier is on top and pays; the key's tier stays live below it.
    expect(onPlan.tiers?.map((tier) => tier.tier)).toEqual([1, 2]);
    expect(onPlan.model_sources?.["anthropic/claude-sonnet-4-5"]).toEqual(["plan"]);

    both.subscriptions.markUnavailable(plan.id, FUTURE, "usage_limit");
    const onKey = await resolveRouter(both, request({ clientHarness: "claude_code", role: "main" }));
    expect(onKey.tiers?.map((tier) => tier.tier)).toEqual([2]);
    expect(onKey.model_sources?.["anthropic/claude-sonnet-4-5"]).toEqual(["key"]);
    expect(onKey.provider_keys.anthropic).toBe("sk-ant");
  });

  test("a local engine below the top tier is not started, so its model leaves the lower tiers", async () => {
    const lower = deps({
      apiKeys: { anthropic: "sk-ant" },
      routers: { default: { main: [
        { models: ["anthropic/claude-sonnet-4-5"], sources: ["key"] },
        { models: ["local/qwen4-35b-a3b"] },
      ] } },
    });
    lower.startLocalEngine = async () => {
      throw new Error("engine unavailable");
    };
    const resolved = await resolveRouter(lower, request({ role: "main" }));
    expect(resolved.tiers?.map((tier) => tier.models)).toEqual([["anthropic/claude-sonnet-4-5"]]);
    expect(resolved.enabled_models).toEqual(["anthropic/claude-sonnet-4-5"]);
  });

  test("a tier of several local models starts only the first this computer has", async () => {
    const any = deps({
      routers: { default: { main: [{ models: ["local/inkling-2-mini", "local/qwen4-35b-a3b", "local/muse-glimmer-1.5-30b"] }] } },
    });
    const started: string[] = [];
    any.startLocalEngine = async (model) => {
      started.push(model);
      if (model === "inkling-2-mini") throw new Error("not installed");
      return { baseUrl: "http://127.0.0.1:8200/v1", contextWindow: 32768, input: ["text"] };
    };
    const resolved = await resolveRouter(any, request({ role: "main" }));
    expect(started).toEqual(["inkling-2-mini", "qwen4-35b-a3b"]);
    expect(resolved.enabled_models).toEqual(["local/qwen4-35b-a3b"]);
  });

  test("a running local engine serves its tier without starting another", async () => {
    const any = deps({
      routers: { default: { main: [{ models: ["local/inkling-2-mini", "local/qwen4-35b-a3b"] }] } },
    });
    any.localModels = () => ({
      models: [{ id: "local/qwen4-35b-a3b", sources: ["key"] }],
      providers: { local: { baseUrl: "http://127.0.0.1:8123/v1", api: "openai-completions", contextWindow: 32768, maxOutputTokens: 8192 } },
    });
    const started: string[] = [];
    any.startLocalEngine = async (model) => {
      started.push(model);
      return { baseUrl: "http://127.0.0.1:8200/v1", contextWindow: 32768, input: ["text"] };
    };
    const resolved = await resolveRouter(any, request({ role: "main" }));
    expect(started).toEqual([]);
    expect(resolved.enabled_models).toEqual(["local/qwen4-35b-a3b"]);
  });

  test("a connected gateway serves a local model from its running engine, not hosted Dari", async () => {
    const resolver = deps({
      routers: { default: { main: [{ models: ["anthropic/claude-sonnet-5-5"], sources: ["plan", "key"] }] } },
      // A configured provider of the same name never takes the engine's traffic.
      providers: { local: { baseUrl: "http://elsewhere.example/v1", api: "openai-completions" } },
    });
    resolver.hosted = { url: "https://routing.example", apiKey: "dari-key" };
    resolver.localModels = () => ({
      models: [{ id: "local/qwen", sources: ["key"] }],
      providers: { local: { baseUrl: "http://127.0.0.1:8123/v1", api: "openai-completions", contextWindow: 32768, maxOutputTokens: 8192 } },
    });
    const resolved = await resolveRouter(resolver, request());
    expect(resolved.enabled_models).toEqual(["anthropic/claude-sonnet-5-5", "local/qwen"]);
    expect(resolved.model_configs!["anthropic/claude-sonnet-5-5"]!.provider).toBe("dari");
    expect(resolved.model_configs!["local/qwen"]).toMatchObject({
      provider: "local",
      native_model_id: "qwen",
      base_url: "http://127.0.0.1:8123/v1",
      context_window: 32768,
    });
    expect(resolved.provider_keys.local).toBe("no-key");
  });

  test("a model held at its own limit leaves routing while the plan serves the rest", async () => {
    const resolver = deps({
      routers: { default: oneTier(["anthropic/claude-sonnet-5-5", "anthropic/claude-fable-5"]) },
    });
    const plan = resolver.subscriptions.connect(tokens({ expiresAt: FUTURE }), null)!;
    resolver.subscriptions.holdModel(plan.id, "anthropic/claude-fable-5", FUTURE, "seven day fable");
    const resolved = await resolveRouter(resolver, request({ clientHarness: "claude_code" }));
    expect(resolved.enabled_models).toEqual(["anthropic/claude-sonnet-5-5"]);
    expect(Object.keys(resolved.provider_credentials ?? {})).toEqual(["anthropic/claude-sonnet-5-5"]);

    resolver.subscriptions.holdModel(plan.id, "anthropic/claude-sonnet-5-5", FUTURE, "seven day sonnet");
    const exhausted = await rejection(resolveRouter(resolver, request({ clientHarness: "claude_code" })));
    expect(exhausted).toMatchObject({ status: 424, code: "personal_subscription_unavailable" });
    expect(exhausted.message).toContain("Every connected Claude Code subscription is at its usage limit for the models");
  });

  test("on a connected gateway a plan-only model held here leaves routing, not falls to hosted Dari", async () => {
    const resolver = {
      ...deps({
        routers: { default: oneTier([
          { id: "anthropic/claude-opus-5-5", sources: ["plan"] },
          { id: "anthropic/claude-fable-5", sources: ["plan"] },
          { id: "anthropic/claude-sonnet-5-5", sources: ["plan", "key"] },
        ]) },
      }),
      hosted: { url: "https://routing.example", apiKey: "dari-key" },
    };
    const plan = resolver.subscriptions.connect(tokens({ expiresAt: FUTURE }), null)!;
    resolver.subscriptions.holdModel(plan.id, "anthropic/claude-fable-5", FUTURE, "seven day fable");
    resolver.subscriptions.holdModel(plan.id, "anthropic/claude-sonnet-5-5", FUTURE, "seven day sonnet");
    const resolved = await resolveRouter(resolver, request({ clientHarness: "claude_code" }));
    // Hosted Dari holds no plans; it serves only a model whose sources reach its key or credits.
    expect(resolved.enabled_models).toEqual(["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"]);
    expect(resolved.model_configs!["anthropic/claude-sonnet-5-5"]!.provider).toBe("dari");
  });

  test("a model's sources set the order of its plans and key, skipping managed", async () => {
    const resolver = deps({
      apiKeys: { anthropic: "sk-ant" },
      routers: { default: {
        reset_min_hours: 6,
        ...oneTier([
          { id: "anthropic/claude-sonnet-4-5", sources: ["managed", "key", "plan"] },
          { id: "anthropic/claude-opus-4-5", sources: ["key"] },
          "anthropic/claude-haiku-4-5",
        ]),
      } },
    });
    resolver.subscriptions.connect(tokens({ expiresAt: FUTURE }), null);
    const resolved = await resolveRouter(resolver, request({ clientHarness: "claude_code" }));
    expect(resolved.provider_keys.anthropic).toBe("sk-ant");
    expect(resolved.provider_credentials?.["anthropic/claude-sonnet-4-5"]).toBeUndefined();
    expect(resolved.model_fallbacks?.["anthropic/claude-sonnet-4-5"]).toEqual([expect.objectContaining({ subscription: "anthropic_claude_code" })]);
    expect(resolved.model_fallbacks?.["anthropic/claude-opus-4-5"]).toBeUndefined();
    expect(resolved.provider_credentials?.["anthropic/claude-haiku-4-5"]).toMatchObject({ subscription: "anthropic_claude_code" });
    expect(resolved.model_sources).toEqual({
      "anthropic/claude-sonnet-4-5": ["managed", "key", "plan"],
      "anthropic/claude-opus-4-5": ["key"],
      "anthropic/claude-haiku-4-5": ["plan", "key"],
    });
    expect(resolved.reset_min_hours).toBe(6);
  });

  test("configured endpoints get an execution config and their own key", async () => {
    const resolver = deps({
      routers: { default: oneTier(["local/qwen3"]) },
      providers: { local: { baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions" } },
      apiKeys: { local: "local-secret" },
    });
    const resolved = await resolveRouter(resolver, request());
    expect(resolved.provider_keys).toEqual({ local: "local-secret" });
    expect(resolved.model_configs?.["local/qwen3"]).toMatchObject({
      provider: "local",
      native_model_id: "qwen3",
      api: "openai-completions",
      base_url: "http://127.0.0.1:8000/v1",
    });
  });

  test("a model bound to OpenCode Go runs as its OpenCode Go model on the Go plan", async () => {
    const resolver = deps({
      routers: {
        default: oneTier([{ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", provider: "opencode-go", thinking: ["high"] }]),
      },
    });
    const plan = resolver.subscriptions.connect(
      tokens({ provider: "opencode_go", accessToken: "go-plan-key", expiresAt: FUTURE }),
      null,
    )!;
    const resolved = await resolveRouter(resolver, request());
    expect(resolved).toMatchObject({
      enabled_models: ["deepseek-ai/DeepSeek-V4.1-Flash-1017"],
      provider_credentials: {
        "deepseek-ai/DeepSeek-V4.1-Flash-1017": { apiKey: "go-plan-key", subscription: "opencode_go", credentialId: plan.id },
      },
      model_thinking_levels: { "deepseek-ai/DeepSeek-V4.1-Flash-1017": ["high"] },
    });
    expect(resolved.model_configs?.["deepseek-ai/DeepSeek-V4.1-Flash-1017"]).toMatchObject({
      provider: "opencode-go",
      native_model_id: "deepseek-v4.1-flash",
      api: "openai-completions",
      base_url: "https://opencode.ai/inference/go/openai/v1",
    });
    // Priced as the OpenCode Go model, for estimates; the plan bills no tokens.
    expect(resolved.model_prices?.["deepseek-ai/DeepSeek-V4.1-Flash-1017"]).toBeDefined();
  });

  test("a model bound to Vercel Token Pass runs as Vercel's featured model on the Token Pass key", async () => {
    const resolver = deps({
      routers: { default: oneTier([{ id: "zai-org/GLM-5.3", provider: "vercel-token-pass" }]) },
    });
    resolver.subscriptions.connect(
      tokens({ provider: "vercel_token_pass", accessToken: "vck_pass", refreshToken: "vck_pass", expiresAt: FUTURE }),
      null,
    );
    const resolved = await resolveRouter(resolver, request());
    expect(resolved).toMatchObject({
      enabled_models: ["zai-org/GLM-5.3"],
      provider_credentials: { "zai-org/GLM-5.3": { apiKey: "vck_pass", subscription: "vercel_token_pass" } },
    });
    expect(resolved.model_configs?.["zai-org/GLM-5.3"]).toMatchObject({
      provider: "vercel-token-pass",
      native_model_id: "zai/glm-5.3",
      api: "anthropic-messages",
      base_url: "https://ai-gateway.vercel.sh",
    });
    // Priced as Vercel AI Gateway lists the model, for estimates.
    expect(resolved.model_prices?.["zai-org/GLM-5.3"]).toBeDefined();
  });

  // Kimi's id names its maker, which serves no API; any provider or gateway
  // the catalog runs it on serves it with its key.
  test("a model its maker does not serve runs on the key of a provider that runs it", async () => {
    const routers = { default: oneTier(["moonshotai/Kimi-K3.1-Pro"]) };
    expect((await rejection(resolveRouter(deps({ routers }), request()))).status).toBe(424);
    const fireworks = await resolveRouter(
      deps({ routers, apiKeys: { fireworks: "fw-key", openrouter: "or-key" } }),
      request(),
    );
    expect(fireworks).toMatchObject({ enabled_models: ["moonshotai/Kimi-K3.1-Pro"], provider_keys: { fireworks: "fw-key" } });
    expect(fireworks.model_configs?.["moonshotai/Kimi-K3.1-Pro"]).toMatchObject({
      provider: "fireworks",
      native_model_id: "accounts/fireworks/models/kimi-k3p1-pro",
    });
    for (const [gateway, baseUrl] of [
      ["openrouter", "https://openrouter.ai/api/v1"],
      ["vercel-ai-gateway", "https://ai-gateway.vercel.sh/v1"],
    ] as const) {
      const resolved = await resolveRouter(deps({ routers, apiKeys: { [gateway]: "gw-provider-key" } }), request());
      expect(resolved.provider_keys).toEqual({ [gateway]: "gw-provider-key" });
      expect(resolved.model_configs?.["moonshotai/Kimi-K3.1-Pro"]).toMatchObject({
        provider: gateway,
        native_model_id: "moonshotai/kimi-k3.1-pro",
        api: "openai-completions",
        base_url: baseUrl,
      });
      expect(resolved.model_prices?.["moonshotai/Kimi-K3.1-Pro"]).toBeDefined();
    }
    // A model its maker serves stays with its maker's key.
    const openai = deps({ routers: { default: oneTier(["openai/gpt-6.1-sol"]) }, apiKeys: { openrouter: "or-key" } });
    expect((await rejection(resolveRouter(openai, request()))).status).toBe(424);
  });

  test("xAI models are served on a Grok plan, and on the xAI key without one", async () => {
    const resolver = deps({
      apiKeys: { xai: "xai-key" },
      routers: { default: oneTier(["xai/grok-4.7"]) },
    });
    expect((await resolveRouter(resolver, request())).provider_key_sources).toEqual({ xai: "user" });
    resolver.subscriptions.connect(tokens({ provider: "xai_grok", accessToken: "grok-access", expiresAt: FUTURE }), null);
    expect(await resolveRouter(resolver, request())).toMatchObject({
      provider_credentials: { "xai/grok-4.7": { apiKey: "grok-access", subscription: "xai_grok" } },
      provider_keys: { xai: "xai-key" },
      model_fallbacks: { "xai/grok-4.7": [{ config: expect.objectContaining({ provider: "xai" }) }] },
    });
  });

  // Plans serve a model in a fixed order, not the order they were connected.
  test("a model is served by its plans in order", async () => {
    const resolver = deps({
      routers: { default: oneTier(["moonshotai/Kimi-K3"]) },
    });
    resolver.subscriptions.connect(
      tokens({ provider: "vercel_token_pass", accessToken: "vck_pass", refreshToken: "vck_pass", expiresAt: FUTURE }),
      null,
    );
    const goPlan = resolver.subscriptions.connect(
      tokens({ provider: "opencode_go", accessToken: "go-key", expiresAt: FUTURE }),
      null,
    )!;

    const resolved = await resolveRouter(resolver, request());
    expect(resolved.provider_credentials?.["moonshotai/Kimi-K3"]).toMatchObject({
      subscription: "opencode_go",
      credentialId: goPlan.id,
    });
    expect(resolved.model_configs?.["moonshotai/Kimi-K3"]).toMatchObject({ provider: "opencode-go" });
    expect(resolved.model_fallbacks?.["moonshotai/Kimi-K3"]).toEqual([
      { config: expect.objectContaining({ provider: "vercel-token-pass" }), subscription: "vercel_token_pass" },
    ]);
  });
});

describe("providersWithoutCredentials", () => {
  test("lists providers that neither an API key nor a connected subscription can serve", async () => {
    const resolverDeps = deps({ apiKeys: { openai: "sk-openai" } });
    expect(await providersWithoutCredentials(resolverDeps, resolverDeps.routers.default!)).toEqual([
      "anthropic",
    ]);
  });

  test("counts the key of a provider that runs a model its maker does not serve", async () => {
    const resolverDeps = deps({ apiKeys: { "vercel-ai-gateway": "vck" }, routers: { default: oneTier(["moonshotai/Kimi-K3"]) } });
    expect(await providersWithoutCredentials(resolverDeps, resolverDeps.routers.default!)).toEqual([]);
  });

  // Muse Spark Open runs on Fireworks and the gateways, not Meta: a Meta key
  // serves its sibling, and the warning names who would serve it.
  test("names the providers that run a model its maker does not serve", async () => {
    const resolverDeps = deps({
      apiKeys: { meta: "meta-key" },
      routers: { default: oneTier(["meta/muse-spark-open", "meta/muse-spark-1.2"]) },
    });
    expect(await providersWithoutCredentials(resolverDeps, resolverDeps.routers.default!)).toEqual([
      "fireworks",
      "openrouter",
      "vercel-ai-gateway",
    ]);
  });

  test("counts a plan that serves the provider's model though another provider", async () => {
    const resolverDeps = deps({ routers: { default: oneTier(["moonshotai/Kimi-K3"]) } });
    resolverDeps.subscriptions.connect(tokens({ provider: "opencode_go", accessToken: "go-key", expiresAt: FUTURE }), null);
    expect(await providersWithoutCredentials(resolverDeps, resolverDeps.routers.default!)).toEqual([]);
  });
});

// Without Dari Auto Routing, dari/routing only serves the first model, so
// model lists leave it out; with it, they offer it.
test("routing is listed only with Dari Auto Routing", async () => {
  const apiKeys = { anthropic: "sk-ant", openai: "sk-openai" };
  expect((await resolveRouter(deps({ apiKeys }), request())).routing_listed).toBe(false);
  expect((await resolveRouter(deps({ apiKeys, autoRouting: true }), request())).routing_listed).toBe(true);
});

// Claude Code requests resolve twice and only the second resolve's
// credentials serve. The first must not mark a plan used or refresh it: a
// failed refresh there would fail a request whose own plan is fine.
test("a provisional resolve neither marks a plan used nor refreshes it", async () => {
  const resolver = deps({ apiKeys: { openai: "sk-openai" } });
  // Expires within the refresh margin, and the deps' fetch fails any refresh.
  const plan = resolver.subscriptions.connect(tokens({ expiresAt: new Date(Date.now() + 60_000) }), null)!;

  const provisional = await resolveRouter(resolver, request({ clientHarness: "claude_code", provisional: true }));
  expect(provisional.provider_credentials?.["anthropic/claude-sonnet-4-5"]?.apiKey).toBe("sk-ant-oat01-access");
  expect(resolver.subscriptions.get(plan.id)?.lastUsedAt).toBeNull();

  // The serving resolve does both, and here the refresh fails.
  await expect(resolveRouter(resolver, request({ clientHarness: "claude_code" }))).rejects.toThrow();
  expect(resolver.subscriptions.get(plan.id)?.lastUsedAt).not.toBeNull();
});

// A plan whose refresh token the provider refused cannot serve until its
// owner signs in again: it is held, and the owner's next plan serves.
test("a plan whose refresh the provider refused is held, and the next plan serves", async () => {
  const resolver = deps();
  const refreshes: string[] = [];
  resolver.fetch = async (url) => {
    refreshes.push(url);
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  };
  const expiring = { expiresAt: new Date(Date.now() + 60_000) };
  const dead = resolver.subscriptions.connect(tokens({ ...expiring, accountEmail: "ada@example.com" }), null)!;

  const refused = await rejection(resolveRouter(resolver, request({ clientHarness: "claude_code" })));
  expect(refused.status).toBe(403);
  expect(refused.code).toBe("subscription_sign_in_refused");
  expect(resolver.subscriptions.get(dead.id)).toMatchObject({ unavailableReason: refused.message });
  expect(refreshes).toHaveLength(1);

  // Held, it is not refreshed again; the owner's next plan serves.
  const next = resolver.subscriptions.connect(tokens({ accessToken: "sk-ant-oat01-next", accountEmail: "pat@example.com", expiresAt: FUTURE }), null)!;
  const resolved = await resolveRouter(resolver, request({ clientHarness: "claude_code" }));
  expect(resolved.provider_credentials?.["anthropic/claude-sonnet-4-5"]).toMatchObject({ credentialId: next.id, apiKey: "sk-ant-oat01-next" });
  expect(refreshes).toHaveLength(1);
});

// A refresh the provider could not answer now (5xx, unreachable) says nothing
// about the sign-in: the plan is not held.
test("a plan whose refresh failed transiently is not held", async () => {
  const resolver = deps();
  resolver.fetch = async () => Response.json({ error: "server_error" }, { status: 503 });
  const plan = resolver.subscriptions.connect(tokens({ expiresAt: new Date(Date.now() + 60_000) }), null)!;

  const failed = await resolveRouter(resolver, request({ clientHarness: "claude_code" })).catch((error: unknown) => error);
  expect(failed).toBeInstanceOf(Error);
  expect(failed).not.toBeInstanceOf(HttpError);
  expect(resolver.subscriptions.get(plan.id)!.unavailableUntil).toBeNull();
});

