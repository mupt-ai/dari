import { expect, test } from "bun:test";
import { providerAuthForSelectedModel } from "../strategies/routing.js";
import { createGateway } from "../gateway.js";
import { createEmbeddedPlatform, type StrictGatewayOptions } from "./embedded.js";
import { gatewayPlatform, type RequestRecord } from "./platform.js";

const model = "custom/auto";
const key = { apiKey: "token" };
const scope = { ...key, routerId: "embedded", organizationId: "org", provider: "custom" };
function options(): StrictGatewayOptions<string> {
  return {
    routerId: "embedded",
    resolveGrant: ({ token }) => ({
      context: token, organizationId: "org", models: [{ model, credentialId: "a", api: "anthropic-messages" }],
    }),
    credential: async () => ({ kind: "custom", apiKey: "secret", baseUrl: "https://example.org/v1" }),
    onUsage() {},
    onError(error) { throw error; },
  };
}

test("concurrent Fetch handlers scope the platform, resolve once per request and never share snapshots", async () => {
  const seen = new Set<unknown>();
  const make = (org: string) => createGateway({
    ...options(),
    async credential(token, id) {
      const scoped = gatewayPlatform();
      await Bun.sleep(1);
      expect(gatewayPlatform()).toBe(scoped);
      expect([token, id]).toEqual([org, "a"]);
      seen.add(scoped);
      return { kind: "direct", apiKey: org };
    },
  });
  const first = make("first");
  const second = make("second");
  const responses = await Promise.all(["first", "second", "first"].map(token =>
    (token === "first" ? first : second).fetch(new Request("http://test/v1/models", { headers: { "x-api-key": token } }))));
  expect(responses.map(r => r.status)).toEqual([200, 200, 200]);
  expect(seen.size).toBe(3);
});

test("strict endpoint credentials, provider-reported zero and unknown serving prices", async () => {
  const costs: unknown[] = [];
  const platform = createEmbeddedPlatform({
    ...options(),
    servedModelCost: (id, usage) => id === "known" ? usage.input / 1000 : undefined,
    onUsage: (_, { summary }) => costs.push([summary.total_cost_usd, summary.cost_source]),
  });
  const router = await platform.resolveRouter(key);
  expect(router.strict).toBe(true);
  expect(router.model_fallbacks).toBeUndefined();
  expect(await platform.resolveProviderCredential({ ...scope, model })).toEqual({
    apiKey: "secret", baseUrl: "https://example.org", headers: { authorization: "Bearer secret" },
  });
  await expect(platform.resolveProviderCredential({ ...scope, model: "custom/other" })).rejects.toMatchObject({status: 401});
  for (const [served_model, cost_source] of [["known", "provider"], ["unknown", null], ["known", null]]) {
    await platform.resolveRouter(key);
    platform.recordRequest({ tags: {}, summary: {
      api_key_id: router.api_key_id, selected_model: model, served_model, total_cost_usd: 0, input_tokens: 50, cost_source,
    }} as RequestRecord);
  }
  expect(costs).toEqual([[0, "provider"], [null, null], [0.05, "pricing"]]);
});

test("a Bedrock-only grant keeps signing auth scoped to the authorized model", async () => {
  const model = "amazon-bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0";
  const roleArn = "arn:aws:iam::123456789012:role/inference";
  const platform = createEmbeddedPlatform({
    ...options(),
    resolveGrant: () => ({ organizationId: "org", context: "tenant", models: [{ model, credentialId: "role" }] }),
    credential: async () => ({ kind: "amazon-bedrock", key: { region: "us-west-2", roleArn, externalId: "tenant" } }),
  });
  const router = await platform.resolveRouter(key);
  const request = { ...key, model, organizationId: "org", routerId: "embedded", provider: "amazon-bedrock" };
  expect(await platform.resolveProviderCredential(request)).toBeUndefined();
  expect(providerAuthForSelectedModel({ credentials: router, selectedModel: model })).toEqual({
    type: "aws_assume_role", region: "us-west-2", role_arn: roleArn, external_id: "tenant",
  });
  for (const change of [{ model: "amazon-bedrock/other" }, { provider: "openai" }, { organizationId: "other" }]) {
    await expect(platform.resolveProviderCredential({ ...request, ...change })).rejects.toMatchObject({ status: 401 });
  }
});

test("Bedrock signs with one role, never silently swapping identities or sending it as a bearer", async () => {
  const bedrock = (child: string) => createEmbeddedPlatform({
    ...options(),
    resolveGrant: () => ({ organizationId: "one", context: "one", models: [
      { model: "amazon-bedrock/a", credentialId: "role" }, { model: "amazon-bedrock/b", credentialId: child },
    ] }),
    credential: async (_, id) => ({ kind: "amazon-bedrock", key: {
      region: "us-west-2", roleArn: `arn:aws:iam::123456789012:role/${id}`, externalId: "example",
    } }),
  });
  const shared = bedrock("role");
  expect((await shared.resolveRouter(key)).provider_auth?.["amazon-bedrock"]?.type).toBe("aws_assume_role");
  expect(await shared.resolveProviderCredential({ ...scope, organizationId: "one", provider: "amazon-bedrock", model: "amazon-bedrock/a" })).toBeUndefined();
  await expect(bedrock("other").resolveRouter(key)).rejects.toMatchObject({status: 400});
});

test("the request adapter refuses a second token without losing the first request's usage", async () => {
  const seen: string[] = [];
  const platform = createEmbeddedPlatform({ ...options(), onUsage: token => seen.push(token) });
  const first = platform.resolveRouter(key);
  await expect(platform.resolveRouter({ apiKey: "other" })).rejects.toMatchObject({ status: 401 });
  platform.recordRequest({ summary: { api_key_id: (await first).api_key_id }, tags: {} } as RequestRecord);
  expect(seen).toEqual([key.apiKey]);
});

test("vault lookups and usage retain the original grant across callback mutations", async () => {
  const grant = {
    organizationId: "org", context: "original",
    models: [{ model, credentialId: "a" }, { model: "custom/two", credentialId: "b" }],
  };
  const reads: string[] = [];
  const usage: string[] = [];
  const platform = createEmbeddedPlatform({
    ...options(),
    resolveGrant: () => grant,
    async credential(context, id) {
      reads.push(`${context}/${id}`);
      grant.models[1]!.credentialId = "a";
      grant.models[1]!.model = "custom/other";
      grant.context = "changed";
      return { kind: "custom", baseUrl: "https://example.org", apiKey: id, headers: { tenant: context } };
    },
    onUsage: context => usage.push(context),
  });
  const router = await platform.resolveRouter(key);
  expect(reads).toEqual(["original/a", "original/b"]);
  expect(router.enabled_models).toEqual([model, "custom/two"]);
  router.enabled_models.push("custom/other");
  router.strict = false;
  router.model_configs![model]!.native_model_id = "other";
  const copy = await platform.resolveRouter(key);
  expect(copy.strict).toBe(true);
  expect(copy.enabled_models).toEqual([model, "custom/two"]);
  expect(copy.model_configs![model]!.native_model_id).toBe("auto");
  const request = { ...scope, model: "custom/two" };
  const first = await platform.resolveProviderCredential(request);
  first!.headers!.tenant = "changed";
  expect(await platform.resolveProviderCredential(request)).toMatchObject({ apiKey: "b", headers: { tenant: "original" } });
  for (const change of [{ model: "custom/other" }, { organizationId: "other" }, { routerId: "other" }, { provider: "openai" }]) {
    await expect(platform.resolveProviderCredential({ ...request, ...change })).rejects.toMatchObject({ status: 401 });
  }
  platform.recordRequest({ summary: { api_key_id: router.api_key_id }, tags: {} } as RequestRecord);
  expect(usage).toEqual(["original"]);
});

test("wildcard credentials stay scoped to the original provider's catalog", async () => {
  const provider = { provider: "openai", credentialId: "a" };
  const platform = createEmbeddedPlatform({
    ...options(),
    resolveGrant: () => ({ organizationId: "org", context: "one", models: [], provider }),
    credential: async () => ({ kind: "direct", apiKey: "example" }),
  });
  const router = await platform.resolveRouter(key);
  provider.provider = "anthropic";
  router.strict_providers![0] = "anthropic";
  expect(await platform.resolveProviderCredential({ ...scope, provider: "openai", model: "openai/gpt-5.5" })).toBeDefined();
  for (const model of ["anthropic/claude-sonnet-5-5", "openai/unknown", "openai/"]) {
    await expect(platform.resolveProviderCredential({ ...scope, provider: "openai", model })).rejects.toMatchObject({ status: 401 });
  }
});

test("asynchronous usage failures reach the error handler once", async () => {
  const failure = new Error("usage unavailable");
  const errors: unknown[] = [];
  const platform = createEmbeddedPlatform({
    ...options(),
    async onUsage() { throw failure; },
    onError: error => errors.push(error),
  });
  const router = await platform.resolveRouter(key);
  const record = { summary: { api_key_id: router.api_key_id }, tags: {} } as RequestRecord;
  platform.recordRequest(record);
  platform.recordRequest(record);
  await Promise.resolve();
  expect(errors).toEqual([failure]);
});
