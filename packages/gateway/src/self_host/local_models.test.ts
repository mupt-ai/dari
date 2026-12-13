import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { SqliteLinkStore } from "../link/sqlite_store.js";
import { parseGatewayConfig } from "./config.js";
import { readLocalModels } from "./local_models.js";
import { resolveSelfHostedRouter, type SelfHostedResolverDeps } from "./resolve.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { testRouters } from "./routers_test_support.js";

const entry = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  pid: process.pid,
  id: "local/qwen",
  baseUrl: "http://127.0.0.1:8123/v1",
  contextWindow: 32768,
  maxOutputTokens: 8192,
  input: ["text"],
  thinking: ["off", "high"],
  ...overrides,
});

function dir(files: Record<string, string>): string {
  const path = mkdtempSync(join(tmpdir(), "local-models-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
  return path;
}

test("only entries of running launches are listed", () => {
  const listed = readLocalModels(dir({
    "a.json": entry(),
    "dead.json": entry({ pid: 2 ** 22 + 1, id: "local/gone" }),
    "other.json": entry({ id: "openai/gpt-6.1-sol" }),
    "broken.json": "{",
  }));
  expect(listed.models).toEqual([{ id: "local/qwen", thinking: ["off", "high"] }]);
  expect(listed.providers.local?.baseUrl).toBe("http://127.0.0.1:8123/v1");
});

test("an engine at another address is not offered beside the first", () => {
  const listed = readLocalModels(dir({
    "a.json": entry(),
    "b.json": entry({ id: "local/other", baseUrl: "http://127.0.0.1:9999/v1" }),
  }));
  expect(listed.models.map((model) => model.id)).toEqual(["local/qwen"]);
});

test("a connected gateway serves a local model from its engine, not hosted Dari", async () => {
  const db = new Database(":memory:");
  const deps: SelfHostedResolverDeps = {
    config: parseGatewayConfig({}),
    routers: testRouters({ default: { models: ["anthropic/claude-sonnet-5-5"] } }, db),
    gatewayKeys: ["gw"],
    subscriptions: new SubscriptionStore(db),
    links: new SqliteLinkStore(db),
    prefixHits: () => [],
    providerApiKey: async () => undefined,
    autoRouting: false,
    env: {},
    fetch: async () => {
      throw new Error("unexpected request");
    },
    hosted: { url: "https://routing.example", apiKey: "dari-key", gatewayId: "g", gatewayName: "g" },
    localModels: dir({ "a.json": entry() }),
  };
  // A configured provider of the same name never takes the engine's traffic.
  deps.config.providers.local = { baseUrl: "http://elsewhere.example/v1", api: "openai-completions" };
  const resolved = await resolveSelfHostedRouter(deps, { routerId: "default", apiKey: "gw" });
  expect(resolved.enabled_models).toEqual(["anthropic/claude-sonnet-5-5", "local/qwen"]);
  expect(resolved.model_configs!["anthropic/claude-sonnet-5-5"]!.provider).toBe("dari");
  expect(resolved.model_configs!["local/qwen"]).toMatchObject({
    provider: "local",
    native_model_id: "qwen",
    base_url: "http://127.0.0.1:8123/v1",
    context_window: 32768,
  });
  expect(resolved.provider_keys.local).toBe("no-key");

  const device = { ...deps, devicePlan: { plan: "local/qwen", model: "local/qwen" } };
  const request = { routerId: "default", apiKey: "attempt" };
  await expect(resolveSelfHostedRouter(device, request)).rejects.toThrow("not shared");
  device.localModels = dir({ "shared.json": entry({ share: true }) });
  const shared = await resolveSelfHostedRouter(device, request);
  expect(shared.enabled_models).toEqual(["local/qwen"]);
  expect(shared.model_configs!["local/qwen"]!.base_url).toBe("http://127.0.0.1:8123/v1");
  device.devicePlan.model = "local/other";
  await expect(resolveSelfHostedRouter(device, request)).rejects.toThrow("not shared");
});
