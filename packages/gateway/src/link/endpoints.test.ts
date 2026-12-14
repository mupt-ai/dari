import { expect, test } from "bun:test";

import { HttpError } from "../http/errors.js";
import type { LinkExecution, LinkPlatform } from "./contracts.js";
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
      { link } as unknown as LinkExecution,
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
  const response = await handleLinkRequest(new Request("http://gateway.test/v1/link/grants"), {} as LinkExecution);
  expect(response.status).toBe(404);
});

// The plans listing says where each plan lives and how much of it is used, for
// a page that shows the user's plans across their computers.
test("the plans listing gives each plan's computer, quota windows, and when they were read", async () => {
  const link = {
    plans: async () => [{
      id: "cred_1",
      provider: "anthropic_claude_code",
      name: "Claude",
      label: null,
      accountEmail: "me@example.test",
      unavailableUntil: null,
      usage: [{ minutes: 300, utilization: 0.58, resetsAt: "2026-12-05T00:00:00.000Z" }],
      usageObservedAt: "2026-12-04T21:00:00.000Z",
      lastUsedAt: "2026-12-04T23:10:00.000Z",
      keptBy: "device",
      device: { id: "dev_1", name: "Work Mac", online: true },
    }],
    approval: { keyProviders: [{ id: "openrouter", name: "OpenRouter" }] },
  };
  const response = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/plans", { headers: { authorization: "Bearer key" } }),
    { link } as unknown as LinkExecution,
  );
  const { plans, key_providers } = await response.json() as { plans: Array<Record<string, unknown>>; key_providers: unknown };
  expect(plans[0]).toMatchObject({
    id: "cred_1",
    kind: "anthropic_claude_code",
    kept_by: "device",
    device: { id: "dev_1", name: "Work Mac", online: true },
    unavailable_until: null,
    usage: [{ window_minutes: 300, utilization: 0.58, resets_at: "2026-12-05T00:00:00.000Z" }],
    // When the windows were read, so an app can show a stale reading as one.
    usage_observed_at: "2026-12-04T21:00:00.000Z",
    last_used_at: "2026-12-04T23:10:00.000Z",
  });
  expect(key_providers).toEqual([{ id: "openrouter", name: "OpenRouter" }]);
});

// One provider account on two computers is one account: the listing groups
// its plans under an opaque key, never the provider's account id or email.
test("the plans listing groups one account's plans by an opaque key", async () => {
  const chatgpt = (id: string, accountId: string | undefined, accountEmail: string) => ({
    id,
    provider: "openai_codex",
    name: "ChatGPT",
    label: null,
    accountEmail,
    ...(accountId === undefined ? {} : { accountId }),
    unavailableUntil: null,
    usage: [],
    lastUsedAt: null,
    keptBy: "device",
  });
  const link = {
    plans: async () => [
      chatgpt("cred_a1", "acct-personal", "ada@example.test"),
      chatgpt("cred_b", "acct-team", "ada@example.test"),
      chatgpt("cred_a2", "acct-personal", "ada@example.test"),
      chatgpt("cred_old", undefined, "ada@example.test"),
    ],
    approval: { keyProviders: [] },
  };
  const response = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/plans", { headers: { authorization: "Bearer key" } }),
    { link } as unknown as LinkExecution,
  );
  const text = await response.text();
  const { plans } = JSON.parse(text) as { plans: Array<{ id: string; account: string }> };
  expect(plans.map((plan) => [plan.id, plan.account])).toEqual([
    ["cred_a1", "cred_a1"],
    // Same email, another account: its own.
    ["cred_b", "cred_b"],
    ["cred_a2", "cred_a1"],
    // A computer that names no account is its own.
    ["cred_old", "cred_old"],
  ]);
  expect(text).not.toContain("acct-");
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
    { link } as unknown as LinkExecution,
  );

  const response = await add({ provider: "openrouter", api_key: " sk-or-1234 " });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ id: "cred_key", kind: "api_key", provider: "openrouter", plan: "OpenRouter API Key" });
  expect(added).toEqual([{ apiKey: "key", provider: "openrouter", key: "sk-or-1234" }]);

  expect((await add({ provider: "openrouter", api_key: "  " })).status).toBe(400);
  expect((await add({ api_key: "sk" })).status).toBe(400);
  expect(added).toHaveLength(1);
});

test("the user lists their computers, names one, and removes one", async () => {
  const devices = [{ id: "gw_1", name: "Ada's MacBook", online: true }];
  const link = {
    devices: async () => devices,
    removeDevice: async ({ deviceId }: { deviceId: string }) => devices.splice(0, devices.length, ...devices.filter((device) => device.id !== deviceId)).length > devices.length,
    renameDevice: async ({ deviceId, name }: { deviceId: string; name: string }) => {
      const device = devices.find((candidate) => candidate.id === deviceId);
      if (device === undefined) return false;
      device.name = name;
      return true;
    },
  };
  const call = (path: string, init: RequestInit = {}) => handleLinkRequest(
    new Request(`http://gateway.test${path}`, { ...init, headers: { authorization: "Bearer key" } }),
    { link } as unknown as LinkExecution,
  );
  expect(await (await call("/v1/link/devices")).json()).toEqual({ devices });

  const renamed = await call("/v1/link/devices/gw_1", { method: "PUT", body: JSON.stringify({ name: "  Work Mac " }) });
  expect(await renamed.json()).toEqual({ id: "gw_1", name: "Work Mac", online: true });

  expect((await call("/v1/link/devices/gw_2", { method: "PUT", body: JSON.stringify({ name: "x" }) })).status).toBe(404);
  expect((await call("/v1/link/devices/gw_1", { method: "PUT", body: JSON.stringify({ name: "x".repeat(65) }) })).status).toBe(400);

  expect((await call("/v1/link/devices/gw_2", { method: "DELETE" })).status).toBe(404);
  expect(await (await call("/v1/link/devices/gw_1", { method: "DELETE" })).json()).toEqual({ id: "gw_1", removed: true });
  expect(await (await call("/v1/link/devices")).json()).toEqual({ devices: [] });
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
    { link } as unknown as LinkExecution,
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
    { link } as unknown as LinkExecution,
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
    // An app from before apps chose where sign-ins are kept: every way.
    app: async () => ({ keepModes: ["device", "app", "dari"] }),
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
  } as unknown as LinkExecution;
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

// One ChatGPT account kept on a computer and on Dari is two plans with two
// usage readings of one quota: the grant names them one account, so an app
// shows one, by an opaque key and never the provider's id or the email.
test("a grant groups one account's plans by an opaque key", async () => {
  const chatgpt = (id: string, accountId: string | undefined) => ({
    id,
    provider: "openai_codex",
    name: "ChatGPT",
    label: null,
    accountEmail: "ada@example.test",
    ...(accountId === undefined ? {} : { accountId }),
    unavailableUntil: null,
    usage: [],
  });
  const link = {
    keeps: { openai_codex: ["device", "dari"] },
    // An app from before apps chose where sign-ins are kept: every way.
    app: async () => ({ keepModes: ["device", "app", "dari"] }),
    grant: async () => ({
      id: "lgr_1",
      clientId: "lnk_1",
      appName: "Notes",
      endpoint: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      budget: [],
      spend: [],
      subscriptions: [
        { ...chatgpt("sub_mac", "acct-personal"), keptBy: "device", device: { id: "gw_mac", name: "Ada's MacBook", online: true } },
        { ...chatgpt("sub_team", "acct-team"), keptBy: "dari" },
        { ...chatgpt("sub_dari", "acct-personal"), keptBy: "dari" },
        { ...chatgpt("sub_old", undefined), keptBy: "dari" },
      ],
    }),
  } as unknown as LinkPlatform;
  const platform = { link, resolveRouter: async () => ({ enabled_models: [] }) } as unknown as LinkExecution;
  const response = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
    platform,
  );
  const text = await response.text();
  const { plans } = JSON.parse(text) as { plans: Array<{ id: string; account: string }> };
  expect(plans.map((plan) => [plan.id, plan.account])).toEqual([
    ["sub_mac", "sub_mac"],
    // Same email, another account: its own.
    ["sub_team", "sub_team"],
    ["sub_dari", "sub_mac"],
    // A sign-in that names no account is its own.
    ["sub_old", "sub_old"],
  ]);
  expect(text).not.toContain("acct-");
});

// `dari/routing` needs the user's Autorouting plan once it would choose
// between models: without it the grant says it does not route, as the 402 does.
test("a grant routes only when the user's plan allows Autorouting", async () => {
  const link = {
    // An app from before apps chose where sign-ins are kept: every way.
    app: async () => ({ keepModes: ["device", "app", "dari"] }),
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
    const platform = { link, resolveRouter: async () => router } as unknown as LinkExecution;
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

// The user's own routers are served on the grant's plans: each says where to
// call it, and whether it serves the grant now.
test("a grant lists the user's routers, each with its endpoint and whether it serves", async () => {
  const link = {
    // An app from before apps chose where sign-ins are kept: every way.
    app: async () => ({ keepModes: ["device", "app", "dari"] }),
    grant: async () => ({
      id: "lgr_1",
      clientId: "lnk_1",
      appName: "Notes",
      endpoint: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      budget: [],
      spend: [],
      subscriptions: [],
      routers: [{ id: "rtr_a", name: "Research" }, { id: "rtr_b", name: "Empty" }, { id: "rtr_gone", name: "Gone" }],
    }),
  } as unknown as LinkPlatform;
  const asked: string[] = [];
  const models = ["zai-org/GLM-5.3"];
  const platform = {
    link,
    resolveRouter: async ({ routerId }: { routerId: string }) => {
      asked.push(routerId);
      if (routerId === "rtr_b") throw new HttpError(424, "serves nothing", "link_grant_unserved");
      if (routerId === "rtr_gone") throw new HttpError(404, "no such router", "router_not_found");
      return { link_models: models, enabled_models: models, autorouting_enabled: true };
    },
  } as unknown as LinkExecution;
  const response = await handleLinkRequest(
    new Request("https://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
    platform,
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { routers: unknown[]; routes: boolean };
  expect(body.routes).toBe(true);
  expect(body.routers).toEqual([
    { id: "rtr_a", name: "Research", endpoint: "https://gateway.test/rtr_a/v1", model: "dari/routing", context_window: 1_048_576, serves: true },
    { id: "rtr_b", name: "Empty", endpoint: "https://gateway.test/rtr_b/v1", model: "dari/routing", context_window: 128_000, serves: false },
    { id: "rtr_gone", name: "Gone", endpoint: "https://gateway.test/rtr_gone/v1", model: "dari/routing", context_window: 128_000, serves: false },
  ]);
  expect(asked).toEqual(["default", "rtr_a", "rtr_b", "rtr_gone"]);
});

// An app hides a deprecated model from its picker but keeps it for whoever
// already chose it, so the grant still lists it, marked. Each model, and
// `dari/routing`, states the largest prompt it takes at standard price, which
// a coding agent compacts against.
test("a grant's models say whether they are deprecated and their standard-price context window", async () => {
  const CURRENT = "openai/gpt-6.3-astra";
  const DEPRECATED = "openai/gpt-6.2-astra";
  const link = {
    // An app from before apps chose where sign-ins are kept: every way.
    app: async () => ({ keepModes: ["device", "app", "dari"] }),
    grant: async () => ({
      id: "lgr_1",
      clientId: "lnk_1",
      appName: "Agents",
      endpoint: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      budget: [],
      spend: [],
      subscriptions: [{
        id: "key_openai",
        provider: "openai",
        apiKeyProvider: "openai",
        name: "OpenAI",
        label: null,
        accountEmail: null,
        unavailableUntil: null,
        usage: [],
      }],
    }),
  } as unknown as LinkPlatform;
  const models = [CURRENT, DEPRECATED];
  const limits = { context_window: 1_050_000, standard_context_limit: 272_000 };
  const platform = {
    link,
    resolveRouter: async () => ({
      link_models: models,
      enabled_models: models,
      model_configs: { [CURRENT]: limits, [DEPRECATED]: limits },
    }),
  } as unknown as LinkExecution;
  const response = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
    platform,
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { models: unknown[]; plans: Array<{ models: unknown[] }>; routing_context_window: number };
  const expected = [
    { id: `dari/model/${CURRENT}`, name: "GPT-6.3 Astra", client: null, deprecated: false, context_window: 272_000 },
    { id: `dari/model/${DEPRECATED}`, name: "GPT-6.2 Astra", client: null, deprecated: true, context_window: 272_000 },
  ];
  expect(body.models).toEqual(expected);
  expect(body.plans[0]!.models).toEqual(expected);
  expect(body.routing_context_window).toBe(272_000);
});

// A plan and the grant say whether a request sent now would be served, and
// when not, the code that request gets: a plan on an offline computer is
// unavailable, and a grant whose every plan is unavailable is too.
test("a plan on an offline computer is unavailable, and so is a grant with nothing ready", async () => {
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const soon = new Date(Date.now() + 600_000).toISOString();
  const subscription = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    provider: "openai_codex",
    name: "ChatGPT",
    label: null,
    accountEmail: null,
    keptBy: "device",
    unavailableUntil: null,
    usage: [],
    ...extra,
  });
  const offline = { device: { id: "dev_1", name: "Work Mac", online: false } };
  const grantOf = async (subscriptions: unknown[], extra: Record<string, unknown> = {}) => {
    const link = {
      keeps: { openai_codex: ["device", "dari"] },
      // An app from before apps chose where sign-ins are kept: every way.
      app: async () => ({ keepModes: ["device", "app", "dari"] }),
      grant: async () => ({
        id: "lgr_1",
        clientId: "lnk_1",
        appName: "Notes",
        endpoint: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        budget: [],
        spend: [],
        subscriptions,
        ...extra,
      }),
    } as unknown as LinkPlatform;
    const platform = { link, resolveRouter: async () => ({ link_models: [], enabled_models: [] }) } as unknown as LinkExecution;
    const response = await handleLinkRequest(
      new Request("http://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
      platform,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      state: string;
      reason: string | null;
      available_at: string | null;
      plans: Array<{ id: string; state: string; reason: string | null; available_at: string | null }>;
    };
  };
  const ready = { state: "ready", reason: null, available_at: null };

  // A full meter neither blocks a request nor extends a provider hold.
  const full = { keptBy: "dari", usage: [{ minutes: 300, utilization: 1, resetsAt: later }] };
  const metered = await grantOf([subscription("sub_a", full)]);
  expect(metered).toMatchObject(ready);
  expect(metered.plans[0]).toMatchObject({
    ...ready,
    usage: [{ window_minutes: 300, utilization: 1, resets_at: later }],
  });
  const held = await grantOf([subscription("sub_a", { ...full, unavailableUntil: soon })]);
  const exhausted = { state: "unavailable", reason: "subscription_exhausted", available_at: soon };
  expect(held).toMatchObject(exhausted);
  expect(held.plans[0]).toMatchObject(exhausted);

  // Every plan on an offline computer: the request gets link_device_offline.
  const away = await grantOf([subscription("sub_a", offline), subscription("sub_b", offline)]);
  expect(away.plans).toMatchObject([
    { id: "sub_a", state: "unavailable", reason: "link_device_offline", available_at: null },
    { id: "sub_b", state: "unavailable", reason: "link_device_offline", available_at: null },
  ]);
  expect(away).toMatchObject({ state: "unavailable", reason: "link_device_offline", available_at: null });

  // One plan ready is enough for the grant.
  const one = await grantOf([subscription("sub_a", offline), subscription("sub_b", { device: { id: "dev_2", name: "Home", online: true } })]);
  expect(one).toMatchObject(ready);
  expect(one.plans[1]).toMatchObject(ready);

  // A plan at its own limit, and one at the user's limit: the grant takes the
  // code a request gets first, back when the first plan is.
  const limited = await grantOf(
    [subscription("sub_a", { unavailableUntil: later }), subscription("sub_b")],
    { spend: [{ credentialId: "sub_b", spentUsd: 1, requests: 1, tokens: 1, monthlyUsd: 0, maxPercent: null, usedPercent: null, reached: true, resetsAt: soon }] },
  );
  expect(limited.plans).toMatchObject([
    { state: "unavailable", reason: "subscription_exhausted", available_at: later },
    { state: "unavailable", reason: "grant_budget_exhausted", available_at: soon },
  ]);
  expect(limited).toMatchObject({ state: "unavailable", reason: "subscription_exhausted", available_at: soon });

  // At its own limit on an offline computer: a request is told the computer
  // is offline, as nothing asks it about the limit until it is back.
  expect((await grantOf([subscription("sub_a", { ...offline, unavailableUntil: later })])).plans[0])
    .toMatchObject({ state: "unavailable", reason: "link_device_offline", available_at: null });
  // At the user's limit on an offline computer: the user's limit, which is
  // checked before any computer is.
  expect((await grantOf([subscription("sub_a", offline)], {
    spend: [{ credentialId: "sub_a", spentUsd: 1, requests: 1, tokens: 1, monthlyUsd: 0, maxPercent: null, usedPercent: null, reached: true, resetsAt: soon }],
  })).plans[0]).toMatchObject({ state: "unavailable", reason: "grant_budget_exhausted", available_at: soon });

  // The budget used up holds the grant whatever its plans say.
  const spent = await grantOf([subscription("sub_a")], {
    budget: [{ windowMinutes: 300, maxTokens: 10, usedTokens: 12, resetsAt: later }],
  });
  expect(spent).toMatchObject({ state: "unavailable", reason: "grant_budget_exhausted", available_at: later });
  expect(spent.plans[0]).toMatchObject(ready);

  // No plan at all serves nothing.
  expect(await grantOf([])).toMatchObject({ state: "unavailable", reason: "model_not_granted", available_at: null });

  // A plan whose kept_by mode was turned off by the platform is unavailable with plan_moved.
  const movedLink = {
    keeps: { anthropic_claude_code: ["dari", "app"], openai_codex: ["device", "dari", "app"] },
    // An app from before apps chose where sign-ins are kept: every way.
    app: async () => ({ keepModes: ["device", "app", "dari"] }),
    grant: async () => ({
      id: "lgr_moved",
      clientId: "lnk_1",
      appName: "Notes",
      endpoint: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      budget: [],
      spend: [],
      subscriptions: [
        subscription("sub_moved", {
          provider: "anthropic_claude_code",
          name: "Claude",
          keptBy: "device",
          device: { id: "dev_1", name: "Work Mac", online: true },
        }),
      ],
    }),
  } as unknown as LinkPlatform;
  const movedResp = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
    { link: movedLink, resolveRouter: async () => ({ link_models: [], enabled_models: [] }) } as unknown as LinkExecution,
  );
  expect(movedResp.status).toBe(200);
  expect(await movedResp.json()).toMatchObject({
    state: "unavailable",
    reason: "plan_moved",
    available_at: null,
    plans: [{ id: "sub_moved", kept_by: "device", state: "unavailable", reason: "plan_moved", available_at: null }],
  });
});

// A Claude plan serves only Claude Code. The grant lists its models under
// the plan, marked as Claude Code's alone, and a child token can be minted for them: its
// requests are then served only from Claude Code, as the access token's are.
test("a Claude plan's models are listed as Claude Code's, and a child token can be minted for them", async () => {
  const SONNET = "anthropic/claude-sonnet-5-5";
  const GLM = "zai-org/GLM-5.3";
  const subscription = (id: string, provider: string) => ({
    id,
    provider,
    name: provider,
    label: null,
    accountEmail: null,
    unavailableUntil: null,
    usage: [],
    device: { id: "dev_1", name: "Work Mac", online: true },
  });
  const minted: unknown[] = [];
  const link = {
    // An app from before apps chose where sign-ins are kept: every way.
    app: async () => ({ keepModes: ["device", "app", "dari"] }),
    grant: async () => ({
      id: "lgr_1",
      clientId: "lnk_1",
      appName: "Agents",
      endpoint: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      budget: [],
      spend: [],
      subscriptions: [subscription("sub_claude", "anthropic_claude_code"), subscription("sub_pass", "vercel_token_pass")],
    }),
    exchangeToken: async (request: unknown) => {
      minted.push(request);
      return { accessToken: "dlk_ct_test", expiresIn: 3600, grantId: "lgr_1" };
    },
  } as unknown as LinkPlatform;
  // The Claude plan serves Sonnet only to Claude Code; GLM serves any app.
  const asked: Array<string | undefined> = [];
  const platform = {
    link,
    resolveRouter: async ({ clientHarness }: { clientHarness?: string }) => {
      asked.push(clientHarness);
      const models = clientHarness === "claude_code" ? [GLM, SONNET] : [GLM];
      return { link_models: models, enabled_models: models };
    },
  } as unknown as LinkExecution;

  const response = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
    platform,
  );
  expect(response.status).toBe(200);
  expect(asked.sort()).toEqual(["claude_code", undefined].sort());
  const body = (await response.json()) as {
    state: string;
    plans: Array<{ id: string; client: string | null; models: Array<{ id: string; client: string | null }> }>;
    models: unknown[];
  };
  const plan = (id: string) => body.plans.find((entry) => entry.id === id)!;
  expect(plan("sub_claude")).toMatchObject({ client: "claude_code", models: [{ id: `dari/model/${SONNET}`, client: "claude_code" }] });
  expect(plan("sub_pass")).toMatchObject({ client: null, models: [{ id: `dari/model/${GLM}`, client: null }] });
  // The top level is what any app can name: Sonnet only under its plan.
  expect(body.models).toEqual([{ id: `dari/model/${GLM}`, name: "GLM 5.3", client: null, deprecated: false, context_window: 1_048_576 }]);

  const mint = async (...models: string[]) => await handleLinkRequest(
    new Request("http://gateway.test/v1/link/token", {
      method: "POST",
      body: new URLSearchParams([
        ["grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"],
        ["client_id", "lnk_1"],
        ["subject_token", "dlk_at_test"],
        ["subject_token_type", "urn:ietf:params:oauth:token-type:access_token"],
        ...models.map((model) => ["model", model] as [string, string]),
      ]),
    }),
    platform,
  );
  const child = await mint(`dari/model/${SONNET}`, GLM);
  expect(child.status).toBe(200);
  expect(await child.json()).toMatchObject({
    access_token: "dlk_ct_test",
    models: [{ model: `dari/model/${SONNET}`, thinking: null }, { model: `dari/model/${GLM}`, thinking: null }],
  });
  expect(minted).toEqual([expect.objectContaining({ models: [{ model: SONNET }, { model: GLM }] })]);
  // A model no client is served still refuses the mint.
  const refused = await mint("openai/gpt-6.3-astra");
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: "invalid_target", error_code: "model_not_granted" });
  expect(minted).toHaveLength(1);
});

test("GET /v1/link/grant marks plans in a disabled keep mode plan_moved and missing app credentials credentials_missing", async () => {
  const link = {
    keeps: { api_key: ["app", "dari"], anthropic_claude_code: ["app", "dari"] },
    // An app from before apps chose where sign-ins are kept: every way.
    app: async () => ({ keepModes: ["device", "app", "dari"] }),
    grant: async () => ({
      id: "lgr_1",
      clientId: "lnk_1",
      appName: "Acme",
      endpoint: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      budget: [],
      spend: [],
      subscriptions: [
        {
          id: "lkp_codex",
          provider: "openai_codex",
          name: "ChatGPT",
          label: null,
          accountEmail: "u@example.test",
          keptBy: "app",
          appClientId: "lnk_1",
          unavailableUntil: null,
          usage: [],
          usageObservedAt: null,
          lastUsedAt: null,
        },
        {
          id: "lkp_claude",
          provider: "anthropic_claude_code",
          name: "Claude",
          label: null,
          accountEmail: "u@example.test",
          keptBy: "app",
          appClientId: "lnk_1",
          unavailableUntil: null,
          usage: [],
          usageObservedAt: null,
          lastUsedAt: null,
        },
      ],
    }),
  } as unknown as LinkPlatform;
  const platform = {
    link,
    resolveRouter: async () => ({ link_models: [], enabled_models: [] }),
  } as unknown as LinkExecution;

  // Without Dari-Credentials: only disabled openai_codex is plan_moved; enabled claude is ready.
  const withoutHeader = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
    platform,
  );
  expect(withoutHeader.status).toBe(200);
  const body1 = (await withoutHeader.json()) as {
    state: string;
    reason: string | null;
    plans: Array<{ id: string; state: string; reason: string | null }>;
  };
  expect(body1.plans.find((p) => p.id === "lkp_codex")).toMatchObject({ state: "unavailable", reason: "plan_moved" });
  expect(body1.plans.find((p) => p.id === "lkp_claude")).toMatchObject({ state: "ready", reason: null });
  expect(body1.state).toBe("ready");

  // With an empty Dari-Credentials bundle: claude is reported credentials_missing, and the grant is unavailable.
  const emptyBundle = `dcr_${Buffer.from(JSON.stringify({ v: 1, plans: {} }), "utf8").toString("base64url")}`;
  const withHeader = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/grant", {
      headers: { authorization: "Bearer dlk_at_test", "dari-credentials": emptyBundle },
    }),
    platform,
  );
  expect(withHeader.status).toBe(200);
  const body2 = (await withHeader.json()) as typeof body1;
  expect(body2.plans.find((p) => p.id === "lkp_codex")).toMatchObject({ state: "unavailable", reason: "plan_moved" });
  expect(body2.plans.find((p) => p.id === "lkp_claude")).toMatchObject({ state: "unavailable", reason: "credentials_missing" });
  expect(body2).toMatchObject({ state: "unavailable", reason: "credentials_missing" });
});

test("GET /v1/link/grant marks plans as plan_moved when disallowed by keeps and credentials_missing when revoked", async () => {
  const plan = (overrides: Record<string, unknown>) => ({
    id: "lkp_1",
    provider: "openai_codex",
    name: "ChatGPT",
    label: "ada@example.test",
    accountEmail: "ada@example.test",
    keptBy: "dari" as const,
    unavailableUntil: null,
    usage: [],
    usageObservedAt: null,
    lastUsedAt: null,
    ...overrides,
  });
  const link = {
    keeps: {
      openai_codex: ["app"],
      anthropic_claude_code: ["dari"],
      api_key: ["dari"],
    },
    // An app from before apps chose where sign-ins are kept: every way.
    app: async () => ({ keepModes: ["device", "app", "dari"] }),
    grant: async () => ({
      id: "lgr_1",
      clientId: "lnk_1",
      appName: "Agents",
      endpoint: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      budget: [],
      spend: [],
      subscriptions: [
        plan({ id: "lkp_moved", provider: "openai_codex", keptBy: "dari" }),
        plan({ id: "lkp_revoked", provider: "anthropic_claude_code", keptBy: "dari", needsReconnect: true }),
      ],
    }),
  } as unknown as LinkPlatform;
  const platform = {
    link,
    resolveRouter: async () => ({ link_models: [], enabled_models: [] }),
  } as unknown as LinkExecution;

  const response = await handleLinkRequest(
    new Request("http://gateway.test/v1/link/grant", { headers: { authorization: "Bearer dlk_at_test" } }),
    platform,
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    state: string;
    reason: string | null;
    plans: Array<{ id: string; state: string; reason: string | null; needs_reconnect?: boolean }>;
  };
  expect(body.state).toBe("unavailable");
  expect(body.plans.find((entry) => entry.id === "lkp_moved")).toMatchObject({
    state: "unavailable",
    reason: "plan_moved",
  });
  expect(body.plans.find((entry) => entry.id === "lkp_revoked")).toMatchObject({
    state: "unavailable",
    reason: "credentials_missing",
    needs_reconnect: true,
  });
});
