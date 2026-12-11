import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { createRequestHandler } from "../http/handler.js";
import { ActivityStore } from "../self_host/activity_store.js";
import type { GatewayConfig, RouterConfig } from "../self_host/config.js";
import { createSelfHostedPlatform } from "../self_host/platform.js";
import { PrefixStore } from "../self_host/prefix_store.js";
import { SecretBox } from "../self_host/secret_box.js";
import { SessionPinStore } from "../self_host/session_pin_store.js";
import { chatReply, codexReply } from "../self_host/stub_gateway.js";
import { SubscriptionStore } from "../self_host/subscriptions/index.js";
import { codexAccessToken, fakeFetch, jsonResponse } from "../self_host/subscriptions/test_support.js";
import { waitFor } from "../self_host/subscription_test_gateway.js";
import type { SelectorBackend } from "../strategies/routing.js";
import { drainBackgroundTelemetry } from "../telemetry/background.js";
import { decodeCredentials, encodeCredentials } from "./credentials.js";
import { pkceChallenge } from "./endpoints.js";
import { linkHash } from "./grants.js";
import { SqliteLinkStore } from "./sqlite_store.js";
import { addTestApp, approveTestGrant } from "./test_support.js";

const MODEL = "openai/gpt-6.3-astra";
const REDIRECT_URI = "https://app.example/callback";
const SESSION_SECRET = "test-session-secret-0123456789abcdef";

const unusedSelector: SelectorBackend = {
  selectorModel: "unused",
  contextWindowChars: async () => 100_000,
  select: async () => {
    throw new Error("Selector should not be called for explicit model requests.");
  },
};

let providerServer: ReturnType<typeof Bun.serve> | undefined;
afterEach(async () => {
  await drainBackgroundTelemetry();
  providerServer?.stop(true);
  providerServer = undefined;
});

function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
}

function createGatewayFixture(options: {
  providerUrl: string;
  oauthFetch?: typeof fetch;
  planKinds?: GatewayConfig["link"] extends { plans?: infer P } ? P : never;
}) {
  const db = new Database(":memory:");
  const box = new SecretBox([randomBytes(32)]);
  const subscriptions = new SubscriptionStore(db, box);
  const links = new SqliteLinkStore(db, box);
  const activity = new ActivityStore(db);
  const prefixes = new PrefixStore(db);
  const sessionPins = new SessionPinStore(db);
  const defaultRouter: RouterConfig = {
    models: [{ id: MODEL }],
    agentModels: {},
    retries: 0,
    zdr: false,
    sessionPinning: false,
    nativeCompaction: false,
    resetMinHours: 24,
    roleModels: {},
    rolePrompts: {},
  };
  const config: GatewayConfig = {
    providers: {
      "openai-codex": { api: "openai-codex-responses", baseUrl: `${options.providerUrl}/codex` },
      openai: { api: "openai-completions", baseUrl: `${options.providerUrl}/openai` },
    },
    link: {
      allowHttpRedirectHosts: [],
      plans: options.planKinds ?? ["openai_codex", "anthropic_claude_code"],
    },
  };
  const platform = createSelfHostedPlatform({
    config,
    routers: { router: (id) => (id === "default" ? defaultRouter : undefined) },
    gatewayKeys: ["gw-owner-key"],
    subscriptions,
    links,
    activity,
    prefixes,
    sessionPins,
    providerApiKey: async () => undefined,
    autoRouting: false,
    env: { DARI_LINK_SESSION_SECRET: SESSION_SECRET },
    fetch: (options.oauthFetch ?? fetch) as typeof fetch,
  });
  const handle = createRequestHandler({ platform, selectorBackend: unusedSelector });
  return { db, config, links, activity, handle };
}

test("end-to-end app-kept flow: exchange delivers credentials, header serves & scrubs, errors & holds work, child token seals, refresh rotates & catches race", async () => {
  const seenInferenceCalls: Array<{ path: string; auth: string | null; dariCredentials: string | null }> = [];
  const allProviderDariHeaders: Array<string | null> = [];
  let nextProviderStatus = 200;
  providerServer = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      allProviderDariHeaders.push(request.headers.get("dari-credentials"));
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return new Response(null, { status: 426 });
      }
      if (pathname.endsWith("/wham/usage")) {
        return Response.json({
          rate_limit: {
            primary_window: {
              used_percent: 25,
              limit_window_seconds: 18_000,
              reset_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        });
      }
      seenInferenceCalls.push({
        path: pathname,
        auth: request.headers.get("authorization"),
        dariCredentials: request.headers.get("dari-credentials"),
      });
      if (nextProviderStatus === 429) {
        nextProviderStatus = 200;
        return Response.json(
          { error: { type: "usage_limit_reached", message: "limit reached", resets_in_seconds: 300 } },
          { status: 429, headers: { "retry-after": "300" } },
        );
      }
      return codexReply("gpt-6.3-astra");
    },
  });

  const rotatedAccess = codexAccessToken("acct_app_1");
  const oauthFetch = fakeFetch([
    jsonResponse({ access_token: rotatedAccess, refresh_token: "rt_rotated_2", expires_in: 3600 }),
    jsonResponse({ error: "invalid_grant" }, 400),
  ]);
  const fixture = createGatewayFixture({
    providerUrl: `http://127.0.0.1:${providerServer.port}`,
    oauthFetch: oauthFetch as unknown as typeof fetch,
  });

  const app = addTestApp(fixture.links, "MyApp", [REDIRECT_URI], true);
  const initialAccess = codexAccessToken("acct_app_1");
  const initialExpiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
  const plan = fixture.links.addAppCredential({
    subject: "lu_alice",
    appClientId: app.clientId,
    kind: "openai_codex",
    name: "ChatGPT Plus/Pro",
    label: "Alice ChatGPT",
    accountEmail: "alice@example.com",
    accountId: "acct_app_1",
    secret: {
      kind: "openai_codex",
      access_token: initialAccess,
      refresh_token: "rt_initial_1",
      expires_at: initialExpiresAt,
      account_id: "acct_app_1",
    },
  });

  const verifier = "v".repeat(50);
  const code = approveTestGrant(fixture.links, {
    subject: "lu_alice",
    clientId: app.clientId,
    redirectUri: REDIRECT_URI,
    codeChallenge: pkceChallenge(verifier),
    credentialIds: [plan.id],
  });

  // 1. Exchange code with stale incoming credentials (an ungranted plan gets dropped, pending plan is delivered).
  const staleIncoming = encodeCredentials({
    lkp_removed: {
      kind: "openai_codex",
      access_token: "stale",
      refresh_token: "stale-rt",
      expires_at: initialExpiresAt,
    },
  });
  const exchangeRes = await fixture.handle(
    new Request("http://gateway.test/v1/link/token", {
      method: "POST",
      headers: {
        authorization: basicAuth(app.clientId, app.clientSecret!),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        credentials: staleIncoming,
      }),
    }),
  );
  expect(exchangeRes.status).toBe(200);
  const exchanged = await exchangeRes.json() as {
    access_token: string;
    refresh_token: string;
    credentials: string;
    plans: Array<{ id: string; kept_by: string; models: unknown[] }>;
  };
  expect(exchanged.credentials).toStartWith("dcr_");
  const delivered = decodeCredentials(exchanged.credentials);
  expect(Object.keys(delivered)).toEqual([plan.id]);
  expect(delivered[plan.id]).toMatchObject({
    kind: "openai_codex",
    access_token: initialAccess,
    refresh_token: "rt_initial_1",
    account_id: "acct_app_1",
  });
  expect(exchanged.plans[0]).toMatchObject({ id: plan.id, kept_by: "app" });
  expect(exchanged.plans[0]!.models.length).toBeGreaterThan(0);
  // Pending secret was deleted on delivery, and delivered_refresh_hash recorded.
  expect(fixture.links.takePendingCredentials(app.clientId, [plan.id])).toEqual({});
  expect(fixture.links.deliveredRefreshHash(plan.id)).toBe(linkHash("rt_initial_1"));

  // 2. Missing Dari-Credentials -> 424 credentials_missing with plans: [plan.id].
  const missingRes = await fixture.handle(
    new Request("http://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${exchanged.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "hi" }] }),
    }),
  );
  expect(missingRes.status).toBe(424);
  expect(await missingRes.json()).toMatchObject({
    error: { code: "credentials_missing", plans: [plan.id] },
  });

  // 3. Expired Dari-Credentials (within 60s) -> 401 credentials_expired with plans: [plan.id].
  const expiredBundle = encodeCredentials({
    [plan.id]: {
      kind: "openai_codex",
      access_token: initialAccess,
      refresh_token: "rt_initial_1",
      expires_at: new Date(Date.now() + 30_000).toISOString(),
      account_id: "acct_app_1",
    },
  });
  const expiredRes = await fixture.handle(
    new Request("http://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${exchanged.access_token}`,
        "dari-credentials": expiredBundle,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "hi" }] }),
    }),
  );
  expect(expiredRes.status).toBe(401);
  expect(await expiredRes.json()).toMatchObject({
    error: { code: "credentials_expired", plans: [plan.id] },
  });

  // 4. Malformed Dari-Credentials on a Link token -> 400 invalid_request; ignored on a gateway key.
  const malformedRes = await fixture.handle(
    new Request("http://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${exchanged.access_token}`,
        "dari-credentials": "not-a-bundle",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "hi" }] }),
    }),
  );
  expect(malformedRes.status).toBe(400);
  expect(await malformedRes.json()).toMatchObject({ error: { code: "invalid_request" } });

  const nonLinkRes = await fixture.handle(
    new Request("http://gateway.test/v1/models", {
      headers: { authorization: "Bearer gw-owner-key", "dari-credentials": "not-a-bundle" },
    }),
  );
  expect(nonLinkRes.status).not.toBe(400);

  // 5. Valid Dari-Credentials serves the model, updates last_used_at & usage, and NEVER leaks into provider headers, Activity, or logs.
  const logs: string[] = [];
  const origInfo = console.info;
  const origError = console.error;
  console.info = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  let servedRes: Response;
  try {
    servedRes = await fixture.handle(
      new Request("http://gateway.test/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${exchanged.access_token}`,
          "dari-credentials": exchanged.credentials,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
  } finally {
    console.info = origInfo;
    console.error = origError;
  }
  expect(servedRes.status).toBe(200);
  await waitFor(() => fixture.links.appCredential(plan.id)?.usage !== null);
  await drainBackgroundTelemetry();
  expect(seenInferenceCalls).toHaveLength(1);
  expect(seenInferenceCalls[0]!.auth).toBe(`Bearer ${initialAccess}`);
  expect(allProviderDariHeaders.every((value) => value === null)).toBe(true);
  const updatedPlan = fixture.links.appCredential(plan.id)!;
  expect(updatedPlan.lastUsedAt).not.toBeNull();
  expect(updatedPlan.usage?.utilization).toBeCloseTo(0.25, 2);
  const joinedLogs = logs.join("\n");
  expect(joinedLogs).not.toContain(exchanged.credentials);
  expect(joinedLogs).not.toContain("rt_initial_1");
  expect(joinedLogs).not.toContain(initialAccess);
  // Activity table contains no trace of Dari-Credentials or tokens.
  const activityRows = JSON.stringify(fixture.db.query("SELECT * FROM routing_requests").all());
  expect(activityRows).not.toContain(exchanged.credentials);
  expect(activityRows).not.toContain("rt_initial_1");
  expect(activityRows).not.toContain(initialAccess);

  // 6. GET /v1/models with Dari-Credentials lists the app-kept plan's models.
  const modelsRes = await fixture.handle(
    new Request("http://gateway.test/v1/models", {
      headers: {
        authorization: `Bearer ${exchanged.access_token}`,
        "dari-credentials": exchanged.credentials,
      },
    }),
  );
  expect(modelsRes.status).toBe(200);
  const modelsBody = await modelsRes.json() as { data: Array<{ id: string }> };
  expect(modelsBody.data.some((entry) => entry.id === `dari/model/${MODEL}`)).toBe(true);

  // 7. Token exchange (child token) seals access token inside dlk_ct_<random>.<sealed>, caps expiry, and serves without Dari-Credentials.
  const childRes = await fixture.handle(
    new Request("http://gateway.test/v1/link/token", {
      method: "POST",
      headers: {
        authorization: basicAuth(app.clientId, app.clientSecret!),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: exchanged.access_token,
        subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
        model: `dari/model/${MODEL}`,
        expires_in: "7200", // 2h requested, plan expires in ~30m -> capped!
        credentials: exchanged.credentials,
      }),
    }),
  );
  expect(childRes.status).toBe(200);
  const child = await childRes.json() as { access_token: string; expires_in: number };
  expect(child.access_token).toMatch(/^dlk_ct_[^.]+\.[^.]+$/);
  expect(child.expires_in).toBeLessThanOrEqual(30 * 60);
  expect(child.expires_in).toBeGreaterThan(25 * 60);
  const childCall = await fixture.handle(
    new Request("http://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${child.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "from sandbox" }] }),
    }),
  );
  expect(childCall.status).toBe(200);
  await drainBackgroundTelemetry();
  expect(seenInferenceCalls).toHaveLength(2);
  expect(seenInferenceCalls[1]!.auth).toBe(`Bearer ${initialAccess}`);
  expect(allProviderDariHeaders.every((value) => value === null)).toBe(true);

  // 8. POST /v1/link/credentials/refresh rotates expiring tokens, drops ungranted entries, and returns 409 refresh_race on stale refresh token.
  const expiringWithExtra = encodeCredentials({
    [plan.id]: {
      kind: "openai_codex",
      access_token: initialAccess,
      refresh_token: "rt_initial_1",
      expires_at: new Date(Date.now() + 2 * 60_000).toISOString(),
      account_id: "acct_app_1",
    },
    lkp_gone: {
      kind: "openai_codex",
      access_token: "x",
      refresh_token: "y",
      expires_at: initialExpiresAt,
    },
  });
  const refreshRes = await fixture.handle(
    new Request("http://gateway.test/v1/link/credentials/refresh", {
      method: "POST",
      headers: {
        authorization: basicAuth(app.clientId, app.clientSecret!),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        refresh_token: exchanged.refresh_token,
        credentials: expiringWithExtra,
      }),
    }),
  );
  expect(refreshRes.status).toBe(200);
  const refreshed = await refreshRes.json() as { credentials: string; dropped: string[] };
  expect(refreshed.dropped).toEqual(["lkp_gone"]);
  const refreshedMap = decodeCredentials(refreshed.credentials);
  expect(refreshedMap[plan.id]).toMatchObject({
    access_token: rotatedAccess,
    refresh_token: "rt_rotated_2",
  });

  // Presenting the old refresh token now triggers 409 refresh_race without hitting the provider.
  const raceRes = await fixture.handle(
    new Request("http://gateway.test/v1/link/credentials/refresh", {
      method: "POST",
      headers: {
        authorization: basicAuth(app.clientId, app.clientSecret!),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        refresh_token: exchanged.refresh_token,
        credentials: expiringWithExtra,
      }),
    }),
  );
  expect(raceRes.status).toBe(409);
  expect(await raceRes.json()).toMatchObject({ error: "refresh_race" });

  // Provider refusal (400 invalid_grant) drops the entry and lists it in dropped.
  const expiringRotated = encodeCredentials({
    [plan.id]: {
      kind: "openai_codex",
      access_token: rotatedAccess,
      refresh_token: "rt_rotated_2",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      account_id: "acct_app_1",
    },
  });
  const revokedRes = await fixture.handle(
    new Request("http://gateway.test/v1/link/credentials/refresh", {
      method: "POST",
      headers: {
        authorization: basicAuth(app.clientId, app.clientSecret!),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        refresh_token: exchanged.refresh_token,
        credentials: expiringRotated,
      }),
    }),
  );
  expect(revokedRes.status).toBe(200);
  const revokedBody = await revokedRes.json() as { credentials: string; dropped: string[] };
  expect(revokedBody.dropped).toEqual([plan.id]);
  expect(decodeCredentials(revokedBody.credentials)).toEqual({});

  // 9. A 429 hold on the app-kept plan lands on its metadata row and blocks the next request with 424 subscription_exhausted.
  nextProviderStatus = 429;
  const heldAttempt = await fixture.handle(
    new Request("http://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${exchanged.access_token}`,
        "dari-credentials": refreshed.credentials,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "trigger hold" }] }),
    }),
  );
  expect(heldAttempt.status).toBe(424);
  expect(fixture.links.appCredential(plan.id)!.unavailableUntil).not.toBeNull();

  // 10. Mode switched off (config.link.plans drops openai_codex) -> 424 plan_moved with plans: [plan.id].
  fixture.config.link = { allowHttpRedirectHosts: [], plans: ["anthropic_claude_code"] };
  const movedRes = await fixture.handle(
    new Request("http://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${exchanged.access_token}`,
        "dari-credentials": refreshed.credentials,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "after switch off" }] }),
    }),
  );
  expect(movedRes.status).toBe(424);
  expect(await movedRes.json()).toMatchObject({
    error: { code: "plan_moved", plans: [plan.id] },
  });
});

test("credentials_expired beats credentials_missing, app-kept API keys serve and survive refresh, and provider 5xx does not drop plans", async () => {
  const seenOpenAiAuth: Array<string | null> = [];
  providerServer = Bun.serve({
    port: 0,
    async fetch(request) {
      seenOpenAiAuth.push(request.headers.get("authorization"));
      return chatReply("gpt-6.3-astra");
    },
  });

  const oauthFetch = fakeFetch([jsonResponse({ error: "server_error" }, 503)]);
  const fixture = createGatewayFixture({
    providerUrl: `http://127.0.0.1:${providerServer.port}`,
    oauthFetch: oauthFetch as unknown as typeof fetch,
  });

  const app = addTestApp(fixture.links, "MyApp", [REDIRECT_URI], true);
  const expiredPlan = fixture.links.addAppCredential({
    subject: "lu_bob",
    appClientId: app.clientId,
    kind: "openai_codex",
    name: "ChatGPT Plus/Pro",
    label: null,
    accountEmail: "bob@example.com",
    accountId: "acct_bob_1",
    secret: {
      kind: "openai_codex",
      access_token: codexAccessToken("acct_bob_1"),
      refresh_token: "rt_bob_1",
      expires_at: new Date(Date.now() + 20_000).toISOString(),
      account_id: "acct_bob_1",
    },
  });
  const appKey = fixture.links.addAppCredential({
    subject: "lu_bob",
    appClientId: app.clientId,
    kind: "api_key",
    apiKeyProvider: "openai",
    name: "OpenAI",
    label: "Key ending 9999",
    accountEmail: null,
    accountId: null,
    secret: { kind: "api_key", provider: "openai", key: "sk-app-openai-9999" },
  });

  const verifier = "w".repeat(50);
  const code = approveTestGrant(fixture.links, {
    subject: "lu_bob",
    clientId: app.clientId,
    redirectUri: REDIRECT_URI,
    codeChallenge: pkceChallenge(verifier),
    credentialIds: [expiredPlan.id, appKey.id],
  });

  const exRes = await fixture.handle(
    new Request("http://gateway.test/v1/link/token", {
      method: "POST",
      headers: {
        authorization: basicAuth(app.clientId, app.clientSecret!),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
      }),
    }),
  );
  expect(exRes.status).toBe(200);
  const ex = await exRes.json() as { access_token: string; refresh_token: string; credentials: string };
  const fullMap = decodeCredentials(ex.credentials);
  expect(Object.keys(fullMap).sort()).toEqual([appKey.id, expiredPlan.id].sort());

  // With only the expired plan in the header (API key missing), 401 credentials_expired wins over 424 credentials_missing.
  const onlyExpired = encodeCredentials({ [expiredPlan.id]: fullMap[expiredPlan.id]! });
  const precedenceRes = await fixture.handle(
    new Request("http://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ex.access_token}`,
        "dari-credentials": onlyExpired,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "hi" }] }),
    }),
  );
  expect(precedenceRes.status).toBe(401);
  expect(await precedenceRes.json()).toMatchObject({
    error: { code: "credentials_expired", plans: [expiredPlan.id] },
  });

  // With the full bundle, the app-kept API key serves the model even while the plan is expired.
  const keyServedRes = await fixture.handle(
    new Request("http://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ex.access_token}`,
        "dari-credentials": ex.credentials,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: `dari/model/${MODEL}`, messages: [{ role: "user", content: "hi" }] }),
    }),
  );
  expect(keyServedRes.status).toBe(200);
  expect(seenOpenAiAuth).toEqual(["Bearer sk-app-openai-9999"]);

  // Refreshing when provider returns 503 returns 502 instead of dropping the plan.
  const outageRes = await fixture.handle(
    new Request("http://gateway.test/v1/link/credentials/refresh", {
      method: "POST",
      headers: {
        authorization: basicAuth(app.clientId, app.clientSecret!),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        refresh_token: ex.refresh_token,
        credentials: ex.credentials,
      }),
    }),
  );
  expect(outageRes.status).toBe(502);
  expect(await outageRes.json()).toMatchObject({ error: "provider_error" });
});
