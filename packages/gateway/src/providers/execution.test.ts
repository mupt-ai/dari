import { expect, test } from "bun:test";

import { prepareProviderExecution } from "./provider_call.js";
import type { ResolvedRouter } from "../types.js";

const mappedRouter = (overrides: Partial<ResolvedRouter> = {}): ResolvedRouter => ({
  router_id: "rtr_openrouter",
  organization_id: "org_1",
  api_key_id: "key_1",
  attributed_user_id: null,
  enabled_models: ["xai/grok-4.5"],
  provider_keys: { openrouter: "or-key" },
  provider_key_sources: { openrouter: "user" },
  model_configs: {
    "xai/grok-4.5": {
      provider: "openrouter",
      native_model_id: "x-ai/grok-4.5",
      api: "openai-completions",
      cost: { input: 2, output: 6, cached_input: 0.3, cache_write: 0 },
    },
  },
  ...overrides,
});

const prepare = (credentials: ResolvedRouter) =>
  prepareProviderExecution({
    decision: {
      selectedModel: "xai/grok-4.5",
      reasoningEffort: "high",
      reason: "test",
    },
    credentials,
    billable: true,
    routerId: credentials.router_id,
    pricing: () => null,
    conversationId: "conv_1",
  });

test("prepareProviderExecution uses the mapped provider key and keeps BYOK unbilled", () => {
  const execution = prepare(mappedRouter());
  expect(execution.apiKey).toBe("or-key");
  expect(execution.headers["X-Dari-Provider-Key-Source"]).toBe("user");
  expect(execution.usageContext).toBeUndefined();
});

test("prepareProviderExecution bills a managed primary to the organization", () => {
  const managed = mappedRouter({
    provider_keys: {},
    provider_credentials: { "xai/grok-4.5": { apiKey: "managed-key", managed: true } },
  });

  const execution = prepare(managed);
  expect(execution.apiKey).toBe("managed-key");
  expect(execution.headers["X-Dari-Provider-Key-Source"]).toBe("managed");
  expect(execution.usageContext).toMatchObject({
    organizationId: "org_1",
    routerId: "rtr_openrouter",
    model: "xai/grok-4.5",
  });
});

test("prepareProviderExecution carries Bedrock SigV4 credentials without exposing them as an API key", () => {
  const execution = prepareProviderExecution({
    decision: {
      selectedModel: "openai/gpt-5.6-sol",
      reasoningEffort: "medium",
      reason: "test",
    },
    credentials: mappedRouter({
      enabled_models: ["openai/gpt-5.6-sol"],
      provider_keys: {},
      provider_auth: {
        "amazon-bedrock": {
          type: "aws_sigv4",
          access_key_id: "AKIAEXAMPLE",
          secret_access_key: "secret-example",
          session_token: "session-example",
          region: "us-east-1",
        },
      },
      provider_key_sources: { "amazon-bedrock": "user" },
      model_configs: {
        "openai/gpt-5.6-sol": {
          provider: "amazon-bedrock",
          native_model_id: "global.openai.gpt-5.6-sol",
          api: "bedrock-converse-stream",
          cost: { input: 1, output: 2 },
        },
      },
    }),
    billable: true,
    routerId: "rtr_openrouter",
    pricing: () => null,
    conversationId: "conv_1",
  });

  expect(execution.apiKey).toBe("");
  expect(execution.auth).toEqual({
    type: "aws_sigv4",
    access_key_id: "AKIAEXAMPLE",
    secret_access_key: "secret-example",
    session_token: "session-example",
    region: "us-east-1",
  });
  expect(execution.headers["X-Dari-Provider-Key-Source"]).toBe("user");
});

test("prepareProviderExecution carries the router's ZDR setting onto the model config", () => {
  expect(prepare(mappedRouter({ zdr: true })).config?.zdr).toBe(true);
  expect(prepare(mappedRouter({ zdr: false })).config?.zdr).toBe(false);
});

test("the execution target is independent of the key's source", () => {
  const model = "xai/grok-4.5";
  const config = mappedRouter().model_configs![model]!;
  const delegated = (provider: string, headers?: Record<string, string>) => mappedRouter({
    model_configs: { [model]: { ...config, provider, headers } },
    provider_keys: { [provider]: "test" },
  });
  expect(prepare(mappedRouter()).target).toBe("provider");
  expect(prepare(delegated("local")).target).toBe("local");
  const gateway = delegated("dari");
  gateway.model_sources = { [model]: ["managed"] };
  expect(prepare(gateway)).toMatchObject({ target: "gateway", providerKeySource: "user" });

  const headers = { "X-Dari-Device-Plan": "device-plan" };
  const device = delegated("dari", headers);
  device.attributed_user_id = "owner";
  device.provider_credentials = { [model]: { apiKey: "relay", subscription: "xai_grok", credentialId: "plan" } };
  const execution = prepare(device);
  expect(execution).toMatchObject({
    target: "device", providerKeySource: "subscription", subscriptionCredentialId: "plan", config: { headers },
  });
  expect(execution.subscriptionUserId).toBeUndefined(); // Only the device holds or refreshes the plan.
});

test("neither a reset nor a Link grant authorizes managed spending", () => {
  const model = "xai/grok-4.5";
  const provider_credentials = { [model]: { apiKey: "test", managed: true as const } };
  expect(() => prepare(mappedRouter({ provider_credentials, model_sources: { [model]: ["plan", "reset"] } }))).toThrow("not allowed");
  expect(() => prepare(mappedRouter({ provider_credentials, link_grant_id: "grant" }))).toThrow("not allowed");
});
