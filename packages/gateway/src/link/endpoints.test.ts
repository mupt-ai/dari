import { expect, test } from "bun:test";

import type { GatewayPlatform, LinkPlatform } from "../platform/platform.js";
import { handleLinkRequest } from "./endpoints.js";

// A platform whose storage fails: the cause stays in the log, not the response.
test("a failed link request answers with a request id and none of the cause", async () => {
  const link = {
    app: async () => {
      throw new Error("connection to db-internal-7 refused: password=hunter2");
    },
  } as unknown as LinkPlatform;
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  let response: Response;
  try {
    response = await handleLinkRequest(
      new Request("http://gateway.test/v1/link/authorize?client_id=lnk_1&redirect_uri=https://app.example/cb"),
      { link } as unknown as GatewayPlatform,
    );
  } finally {
    console.error = original;
  }
  expect(response.status).toBe(500);
  const text = await response.text();
  expect(text).not.toContain("hunter2");
  expect(text).not.toContain("db-internal-7");
  const { error } = JSON.parse(text) as { error: { code: string; message: string; request_id: string } };
  expect(error.code).toBe("link_request_failed");
  expect(error.message).toContain(error.request_id);
  // The log line carries the same id beside the cause.
  expect(String(logged[0]![0])).toContain(error.request_id);
  expect(String(logged[0]![1])).toContain("hunter2");
});

test("a gateway without Dari Link answers 404", async () => {
  const response = await handleLinkRequest(new Request("http://gateway.test/v1/link/grants"), {} as GatewayPlatform);
  expect(response.status).toBe(404);
});

// The plans listing says where each plan lives and how much of it is used, for
// a page that shows the user's plans across their computers.
test("the plans listing gives each plan's computer and quota windows", async () => {
  const link = {
    plans: async () => [{
      id: "cred_1",
      provider: "anthropic_claude_code",
      name: "Claude",
      label: null,
      accountEmail: "me@example.test",
      unavailableUntil: null,
      usage: [{ minutes: 300, utilization: 0.58, resetsAt: "2026-12-05T00:00:00.000Z" }],
      lastUsedAt: "2026-12-04T23:10:00.000Z",
      device: { id: "dev_1", name: "Work Mac", online: true },
    }],
    approval: { keyProviders: [{ id: "openrouter", name: "OpenRouter" }] },
  };
  const response = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/plans", { headers: { authorization: "Bearer key" } }),
    { link } as unknown as GatewayPlatform,
  );
  const { plans, key_providers } = await response.json() as { plans: Array<Record<string, unknown>>; key_providers: unknown };
  expect(plans[0]).toMatchObject({
    id: "cred_1",
    kind: "anthropic_claude_code",
    device: { id: "dev_1", name: "Work Mac", online: true },
    unavailable_until: null,
    usage: [{ window_minutes: 300, utilization: 0.58, resets_at: "2026-12-05T00:00:00.000Z" }],
    last_used_at: "2026-12-04T23:10:00.000Z",
  });
  expect(key_providers).toEqual([{ id: "openrouter", name: "OpenRouter" }]);
});

test("the user adds an API key, which comes back as their plans list it", async () => {
  const added: unknown[] = [];
  const link = {
    addKey: async (request: { provider: string; key: string }) => {
      added.push(request);
      return {
        id: "cred_key",
        provider: "api_key",
        apiKeyProvider: request.provider,
        name: "OpenRouter",
        label: "Key ending 1234",
        accountEmail: null,
        unavailableUntil: null,
        usage: [],
        lastUsedAt: null,
      };
    },
  };
  const add = (body: unknown) => handleLinkRequest(
    new Request("http://gateway.test/v1/link/plans", {
      method: "POST",
      headers: { authorization: "Bearer key" },
      body: JSON.stringify(body),
    }),
    { link } as unknown as GatewayPlatform,
  );

  const response = await add({ provider: "openrouter", api_key: " sk-or-1234 " });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ id: "cred_key", kind: "api_key", provider: "openrouter", plan: "OpenRouter API Key" });
  expect(added).toEqual([{ apiKey: "key", provider: "openrouter", key: "sk-or-1234" }]);

  expect((await add({ provider: "openrouter", api_key: "  " })).status).toBe(400);
  expect((await add({ api_key: "sk" })).status).toBe(400);
  expect(added).toHaveLength(1);
});

test("the user lists their computers and names one", async () => {
  const devices = [{ id: "gw_1", name: "Ada's MacBook", online: true }];
  const link = {
    devices: async () => devices,
    renameDevice: async ({ deviceId, name }: { deviceId: string; name: string }) => {
      const device = devices.find((candidate) => candidate.id === deviceId);
      if (device === undefined) return false;
      device.name = name;
      return true;
    },
  };
  const call = (path: string, init: RequestInit = {}) => handleLinkRequest(
    new Request(`http://gateway.test${path}`, { ...init, headers: { authorization: "Bearer key" } }),
    { link } as unknown as GatewayPlatform,
  );
  expect(await (await call("/v1/link/devices")).json()).toEqual({ devices });

  const renamed = await call("/v1/link/devices/gw_1", { method: "PUT", body: JSON.stringify({ name: "  Work Mac " }) });
  expect(await renamed.json()).toEqual({ id: "gw_1", name: "Work Mac", online: true });

  expect((await call("/v1/link/devices/gw_2", { method: "PUT", body: JSON.stringify({ name: "x" }) })).status).toBe(404);
  expect((await call("/v1/link/devices/gw_1", { method: "PUT", body: JSON.stringify({ name: "x".repeat(65) }) })).status).toBe(400);
});

// A self-hosted gateway may allow http redirect URIs on private dev hosts it
// lists; anything else stays https or loopback.
test("http redirect URIs are allowed only on loopback and the hosts the gateway lists", async () => {
  const registered: string[][] = [];
  const link = {
    httpRedirectHosts: ["*.example.ts.net", "dev.local"],
    registerApp: async ({ name, redirectUris }: { name: string; redirectUris: string[] }) => {
      registered.push(redirectUris);
      return { clientId: "lnk_1", name, redirectUris, confidential: false };
    },
  } as unknown as LinkPlatform;
  const register = (uri: string) => handleLinkRequest(
    new Request("http://gateway.test/v1/link/register", {
      method: "POST",
      body: JSON.stringify({ client_name: "Dev", redirect_uris: [uri] }),
    }),
    { link } as unknown as GatewayPlatform,
  );
  expect((await register("http://box.example.ts.net:3000/cb")).status).toBe(201);
  expect((await register("http://dev.local/cb")).status).toBe(201);
  expect((await register("http://127.0.0.1:4000/cb")).status).toBe(201);
  expect((await register("http://example.ts.net/cb")).status).toBe(400);
  expect((await register("http://other.dev.local/cb")).status).toBe(400);
  expect((await register("http://evil.test/cb")).status).toBe(400);
  expect(registered).toHaveLength(3);

  // Users approve and manage connections on the gateway's own pages.
  const metadata = await handleLinkRequest(
    new Request("http://gateway.test/.well-known/oauth-authorization-server"),
    { link } as unknown as GatewayPlatform,
  );
  expect(await metadata.json()).toMatchObject({
    web_message_origin: "http://gateway.test",
    connected_apps_uri: "http://gateway.test/v1/link/connections",
    callback_script: "http://gateway.test/v1/link/callback.js",
  });
});

// A plan lists the models it has an offering of, whoever makes them: an
// OpenCode Go plan has none of its own, and a model two plans run is listed
// under both. A plan on the user's computer names it, so the app can say why
// it is not serving.
test("a plan lists the models it runs for other makers, and the computer it is on", async () => {
  const subscription = (id: string, provider: string) => ({
    id,
    provider,
    name: provider,
    label: null,
    accountEmail: "go@example.com",
    unavailableUntil: null,
    usage: [],
  });
  const link = {
    grant: async () => ({
      id: "lgr_1",
      clientId: "lnk_1",
      appName: "Notes",
      endpoint: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      budget: [],
      spend: [],
      subscriptions: [
        { ...subscription("sub_go", "opencode_go"), device: { id: "gw_mac", name: "Ada's MacBook", online: false } },
        subscription("sub_pass", "vercel_token_pass"),
        { ...subscription("key_fw", "fireworks"), apiKeyProvider: "fireworks" },
      ],
    }),
  } as unknown as LinkPlatform;
  const any = ["zai-org/GLM-5.3", "moonshotai/Kimi-K3"];
  const platform = {
    link,
    resolveRouter: async () => ({ link_models: any, enabled_models: any }),
  } as unknown as GatewayPlatform;
  const response = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
    platform,
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { plans: Array<{ id: string; device?: unknown; models: Array<{ id: string }> }>; models: Array<{ id: string }> };
  const plan = (id: string) => body.plans.find((entry) => entry.id === id)!;
  const models = (id: string) => plan(id).models.map((model) => model.id);
  expect(models("sub_go")).toEqual(["dari/model/zai-org/GLM-5.3", "dari/model/moonshotai/Kimi-K3"]);
  // Token Pass runs GLM and Kimi K3 too: each is listed under every plan that runs it.
  expect(models("sub_pass")).toEqual(["dari/model/zai-org/GLM-5.3", "dari/model/moonshotai/Kimi-K3"]);
  expect(plan("sub_go").device).toEqual({ id: "gw_mac", name: "Ada's MacBook", online: false });
  expect(plan("sub_pass").device).toBeUndefined();
  // A key lists its own provider's models, none of which Fireworks makes.
  expect(models("key_fw")).toEqual([]);
  expect(body.models.map((model) => model.id)).toEqual(any.map((model) => `dari/model/${model}`));
});

// `dari/routing` needs the user's Autorouting plan once it would choose
// between models: without it the grant says it does not route, as the 402 does.
test("a grant routes only when the user's plan allows Autorouting", async () => {
  const link = {
    grant: async () => ({
      id: "lgr_1",
      clientId: "lnk_1",
      appName: "Notes",
      endpoint: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      budget: [],
      spend: [],
      subscriptions: [],
    }),
  } as unknown as LinkPlatform;
  const routes = async (router: Record<string, unknown>) => {
    const platform = { link, resolveRouter: async () => router } as unknown as GatewayPlatform;
    const response = await handleLinkRequest(
      new Request("http://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
      platform,
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { routes: boolean }).routes;
  };
  const two = ["zai-org/GLM-5.3", "moonshotai/Kimi-K3"];
  expect(await routes({ link_models: two, enabled_models: two, autorouting_enabled: true })).toBe(true);
  expect(await routes({ link_models: two, enabled_models: two, autorouting_enabled: false })).toBe(false);
  // One model at one thinking level never selects, so it routes without the plan.
  const one = ["zai-org/GLM-5.3"];
  expect(await routes({ link_models: one, enabled_models: one, model_thinking_levels: { [one[0]!]: ["high"] }, autorouting_enabled: false })).toBe(true);
});
