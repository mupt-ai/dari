import { expect, test } from "bun:test";
import { createGateway, HttpError, type StrictGatewayOptions } from "@mupt-ai/dari-gateway";
import { createPrioritySelectorBackend } from "@mupt-ai/dari-gateway/platform";
import { testPlatform } from "./test_support/platform.js";

const headers = { authorization: "Bearer caller" };
const models = () => new Request("http://gateway.test/v1/models", { headers });
const model = "meta/muse-spark-1.3";

test("platform mode delegates authorization and rejects mixed options", async () => {
  const platform = testPlatform({ async resolveRouter() { throw new HttpError(403, "Denied"); } });
  const selector = createPrioritySelectorBackend();
  const gateway = createGateway({ platform, selector });
  expect((await gateway.fetch(models())).status).toBe(403);
  // @ts-expect-error A host cannot also supply strict grants.
  expect(() => createGateway({ platform, selector, resolveGrant() {} })).toThrow(TypeError);
  // @ts-expect-error A platform must supply its selector.
  expect(() => createGateway({ platform })).toThrow(TypeError);
});

test("strict options resolve a vault credential using the caller's context", async () => {
  const seen: string[] = [];
  const options: StrictGatewayOptions<{ caller: string }> = {
    routerId: "strict",
    resolveGrant: ({ token }) => ({
      organizationId: "org", context: { caller: token }, models: [{ model, credentialId: "vault" }],
    }),
    async credential({ caller }, id) {
      seen.push(caller, id);
      return { kind: "direct", apiKey: "fixture" };
    },
    onUsage() {},
    onError(error) { throw error; },
  };
  const { fetch } = createGateway(options);
  expect((await fetch(models())).status).toBe(200);
  expect(seen).toEqual(["caller", "vault"]);
});

test("inline grants require matching providers", async () => {
  const gateway = createGateway({
    resolveGrant: () => ({ subject: "user", models: [
      { model, provider: "openai", credential: { type: "key", key: "fixture" } },
    ] }),
  });
  expect((await gateway.fetch(models())).status).toBe(401);
});

test("a signed request for an ungranted model records exactly one refusal", async () => {
  const outcomes: unknown[] = [];
  const gateway = createGateway({
    resolveGrant: () => ({ subject: "app", models: [
      { model, provider: "meta", credential: { type: "key", key: "fixture" } },
    ] }),
    onUsage: ({ summary }) => outcomes.push([summary.status, summary.total_cost_usd]),
  });
  const response = await gateway.fetch(new Request("http://gateway.test/v1/responses", {
    method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ model: "dari/model/anthropic/claude-sonnet-5-5", input: "Hello" }),
  }));
  expect(response.status).toBe(400);
  expect(outcomes).toEqual([["selector_error", null]]);
});
