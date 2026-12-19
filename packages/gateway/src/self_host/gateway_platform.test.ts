import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { resolveRouter } from "../sdk/router/resolve.js";
import { ActivityStore } from "./activity_store.js";
import { parseGatewayConfig } from "./config.js";
import { routerPlatformDeps, type SelfHostedDeps } from "./gateway_platform.js";
import { PrefixStore } from "./prefix_store.js";
import { RouterSpecStore, storedSpec } from "./router_specs.js";
import { SessionPinStore } from "./session_pin_store.js";
import { SubscriptionStore } from "./subscriptions/index.js";

function deps(env: Record<string, string>): SelfHostedDeps {
  const db = new Database(":memory:");
  return {
    activity: new ActivityStore(db),
    config: parseGatewayConfig({}),
    router: () => undefined,
    gatewayKeys: ["gw-1", "gw-2"],
    subscriptions: new SubscriptionStore(db),
    prefixes: new PrefixStore(db),
    sessionPins: new SessionPinStore(db),
    providerApiKey: async () => undefined,
    autoRouting: false,
    env,
    fetch: async () => {
      throw new Error("unexpected request");
    },
  };
}

// A model with no running engine starts one only through the Dari CLI, and not
// on Windows.
test.skipIf(process.platform === "win32")("a local engine can start only when the Dari CLI launched this gateway", () => {
  expect(routerPlatformDeps(deps({})).startLocalEngine).toBeUndefined();
  expect(routerPlatformDeps(deps({ DARI_LOCAL_CLI: "/usr/bin/dari" })).startLocalEngine).toBeFunction();
});

test("gateway keys authenticate as numbered key ids", () => {
  const { authenticate } = routerPlatformDeps(deps({}));
  expect(authenticate("gw-2")).toBe("gateway_key_2");
  expect(authenticate("nope")).toBeNull();
});

test("the platform resolves the router a saved spec set, over its spec file's", async () => {
  const text = "name: Saved\nmain:\n  - models:\n      - openai/gpt-6.1-sol\n    sources:\n      - key\n";
  const files = new Map([["default", storedSpec(text.replace("Saved", "File").replace("openai/gpt-6.1-sol", "anthropic/claude-opus-5-5"))]]);
  const routers = new RouterSpecStore(new Database(":memory:"), files);
  routers.save("default", storedSpec(text));
  const platform = routerPlatformDeps({ ...deps({}), router: (id) => routers.router(id), providerApiKey: async () => "sk" });
  const resolved = await resolveRouter(
    { ...platform, prefixHits: () => [] },
    { routerId: "default", apiKey: "gw-1" },
  );
  expect(resolved.enabled_models).toEqual(["openai/gpt-6.1-sol"]);
});
