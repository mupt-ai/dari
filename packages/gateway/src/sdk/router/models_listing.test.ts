import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { createRequestHandler } from "../../http/handler.js";
import { createPrioritySelectorBackend } from "../../strategies/priority_selector.js";
import { createRouterPlatform } from "./platform.js";
import { SubscriptionStore } from "../../self_host/subscriptions/index.js";
import { tokens } from "../../self_host/subscriptions/test_support.js";
import { noRoutingMemory, routerLookup } from "./test_support.js";

// A Claude Code plan serves Anthropic models only to Claude Code, so a model
// list for Claude Code (named by the Dari CLI's launcher) includes them, and
// one for any other client does not, matching what each client's requests
// can be served.
test("the model list counts a Claude Code plan only for Claude Code", async () => {
  const db = new Database(":memory:");
  const subscriptions = new SubscriptionStore(db);
  subscriptions.connect(tokens({ expiresAt: new Date(Date.now() + 86_400_000) }), null);
  const platform = { recordRequest() {}, ...createRouterPlatform({
    organizationId: "org",
    userId: "user",
    authenticate: (key) => (key === "k" ? "key-1" : null),
    providers: {},
    router: routerLookup({ default: { main: [{ models: ["anthropic/claude-sonnet-5-5", "openai/gpt-6.1-sol"], sources: ["plan", "key"] }] } }),
    subscriptions,
    ...noRoutingMemory,
    providerApiKey: async (provider) => (provider === "openai" ? "sk-openai" : undefined),
    autoRouting: false,
    fetch: async () => {
      throw new Error("unexpected OAuth request");
    },
  }) };
  const handler = createRequestHandler({ platform, selectorBackend: createPrioritySelectorBackend() });
  const listed = async (headers: Record<string, string>) => {
    const response = await handler(new Request("http://gateway/v1/models", {
      headers: { authorization: "Bearer k", ...headers },
    }));
    expect(response.status).toBe(200);
    return ((await response.json()) as { models: { slug: string }[] }).models.map((model) => model.slug);
  };

  expect(await listed({ "x-dari-client-harness": "claude_code" })).toEqual([
    "dari/model/anthropic/claude-sonnet-5-5",
    "dari/model/openai/gpt-6.1-sol",
  ]);
  expect(await listed({})).toEqual(["dari/model/openai/gpt-6.1-sol"]);
  // Only known clients are accepted.
  expect(await listed({ "x-dari-client-harness": "anything" })).toEqual(["dari/model/openai/gpt-6.1-sol"]);
});
