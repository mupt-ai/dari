/**
 * A self-hosted gateway on stand-in providers, for testing an app's Dari Link
 * integration without a real API key or any paid call. It needs Bun.
 *
 * From a Bun test:
 *
 * ```ts
 * import { startStubGateway } from "@mupt-ai/dari-gateway/bun";
 * const gateway = await startStubGateway(); // one stand-in OpenAI API key
 * // Your app's Dari Link settings in the test: gateway.app.
 * // The user clicks Connect with Dari and approves:
 * const { code, codeVerifier } = await gateway.connect();
 * // Send them to your server as your page does; then gateway.calls; await gateway.stop();
 * ```
 *
 * From any other test runner, as a process (`dari-gateway-stub`, see
 * stub_main.ts): it prints one JSON line with the same fields and serves the
 * recorded calls at `GET <controlUrl>/served`.
 *
 * `gateway.app` is a server app registered on the gateway (a confidential
 * client: `gatewayUrl`, `clientId`, `clientSecret`, `redirectUri`), and
 * `gateway.connect()` (or `POST <controlUrl>/connect`) is its user approving
 * it: it resolves with what `DariLink.open` hands your page, `{code,
 * codeVerifier, state}`, or rejects with the `LinkError` it would (`deny`;
 * `disconnect` with `grantId`, the user disconnecting the app on its Link
 * screen, rejects with `grant_revoked`).
 * `plans`, `keyProviders`, `allowPooling`, and `grantId` are `DariLink.open`'s.
 *
 * To drive an approval for an app you registered yourself:
 * `gateway.approve(authorizeUrl)` (or `POST <controlUrl>/approve` with
 * `{"url"}`) opens the approval page as the user who added the stand-in API
 * keys, keeps the keys the page ticks (or ticks `credentialIds`), approves (or
 * denies with `deny`, or disconnects with `disconnect`), and returns what the page hands the app:
 * `{message, targetOrigin}`, the `web_message` post or the redirect's query.
 * Each lands in `gateway.messages` and `GET <controlUrl>/messages`.
 *
 * A grant's token budget, once its replies' tokens reach it, leads to 424
 * `grant_budget_exhausted`, and a key's monthly limit the user set to
 * `plans[].state` `unavailable` with `reason` `grant_budget_exhausted`.
 *
 * API keys: `keys: ["anthropic", "openai", "openrouter"]` gives the approval
 * page's user an API key for each (`stub-key-<provider>`, ids in
 * `gateway.keyIds`), which `approve` ticks. Default: an OpenAI key. Their
 * calls go to the stand-in: an OpenAI or OpenRouter key's as chat
 * completions, so a grant on an OpenRouter key can be asked for any
 * `openrouter/<id>` model.
 *
 * Plans: Dari Link offers only API keys, so `plans` are the gateway owner's,
 * serving the gateway key: Vercel Token Pass plans (keys `vtp-a`, `vtp-b`,
 * ...) to a stand-in Vercel AI Gateway, Claude Code plans (`sk-ant-oat01-a`,
 * ...) to a stand-in Anthropic, and ChatGPT plans to a stand-in OpenAI
 * Responses API. `gateway.setState({...})` (or `POST <controlUrl>/state`)
 * forces their states: `limited: true` holds every plan at its usage limit for
 * an hour and makes every plan call a usage-limit refusal; `limited: false`
 * (or a state without it) clears it; `five_hour` and `weekly` (0 to 1) are the
 * usage each default reply reports.
 *
 * The gateway runs through its own entrypoint as a separate process.
 * `upstream` answers each provider call; by default every call gets a short
 * streamed "hi". `calls` records what each provider call carried, and `served`
 * just its token.
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { zstdDecompressSync } from "node:zlib";
import { builtinModels } from "@mupt-ai/pi-ai/providers/all";

import { bearerToken } from "../http/auth.js";
import { errorResponse, HttpError } from "../http/errors.js";
import { createGateway } from "../gateway.js";
import { installShutdownHandlers, startServer } from "../http/serve.js";
import { authorizeUrl, createLinkToken, LinkError, type LinkKeep, type LinkKeepOption } from "../link/client.js";
import { linkUserCookie } from "../link/endpoints.js";
import { devicesOffline } from "../link/errors.js";
import { provisionRestrictedLink, validateRestrictedCallback } from "./restricted_link.js";
import { SqliteLinkStore } from "../link/sqlite_store.js";
import { CANONICAL_MODELS } from "../models/canonical.js";
import type { LinkKeeps, LinkPlatform, LinkSubscription } from "../platform/platform.js";
import { subscriptionUsageFromWindows } from "../providers/subscription_limits.js";
import { createPrioritySelectorBackend } from "../strategies/priority_selector.js";
import type { SubscriptionKind } from "../types.js";
import { ActivityStore } from "./activity_store.js";
import { DEFAULT_CONFIG_PATH, loadGatewayConfig } from "./config.js";
import { createSelfHostedPlatform } from "./platform.js";
import { PrefixStore } from "./prefix_store.js";
import { gatewayKeyIndex, SELF_HOSTED_ORGANIZATION_ID } from "./resolve.js";
import { handleRouterModelsRequest, migrateSavedModelLists, ROUTER_MODELS_ROUTE } from "./router_models.js";
import { handleRouterSpecsRequest, loadRouterSpecDirectory, ROUTERS_ROUTE, RouterSpecStore } from "./router_specs.js";
import { secretBoxFromEnv } from "./secret_box.js";
import { SessionPinStore } from "./session_pin_store.js";
import { handleSubscriptionRequest, SubscriptionStore } from "./subscriptions/index.js";
import { providerBaseUrls } from "./subscriptions/resets.js";

/** One provider call the gateway made, as the stand-in provider received it. */
export type StubUpstreamCall = {
  // The plan's access token, or the API key.
  token: string;
  // The kind of plan that made the call, or `api_key` for a call on an API key.
  kind: SubscriptionKind | "api_key";
  // For a call on an API key: the provider or gateway the key is for.
  provider?: "anthropic" | "openai" | "openrouter";
  // The provider path, such as `/v1/messages`.
  path: string;
  // The native model the call asks for.
  model: string;
  // The thinking level the call is served at, or null when it names none:
  // OpenAI `reasoning.effort`; for Anthropic, the latest effort marker message
  // on models that take a per-turn effort (their top-level
  // `output_config.effort` stays a fixed "low" to keep the prompt cache), else
  // `output_config.effort`.
  effort: string | null;
  // The call's Anthropic `thinking` or OpenAI `reasoning` settings, or null.
  thinking: unknown;
  // The request headers, lower-cased, without `authorization`.
  headers: Record<string, string>;
};

// The setup runner checks this before starting a disposable fixture.
export const restrictedLinkVersion = 1;

export type StubGatewayOptions = {
  // Provision one confidential app before listening. No HTTP registration.
  restrictedLink?: boolean;
  /** Add a second account per kind to each restricted test user. */
  extraAccounts?: boolean;
  localCli?: string;
  // One plan of the gateway owner's per entry, in order, serving the gateway
  // key. Default: none.
  plans?: Array<"vercel_token_pass" | "anthropic_claude_code" | "openai_codex">;
  // Plans the approval page's user can connect and share with Link apps
  // (`link.plans`), available in all three keep modes (`"device"`, `"app"`,
  // `"dari"`). Default: none (Link offers only API keys).
  linkPlans?: Array<"vercel_token_pass" | "anthropic_claude_code" | "openai_codex">;
  // An API key of the approval page's user for each of these providers.
  // Default: an OpenAI key, which serves `dari/routing` on the OpenAI models.
  keys?: Array<"anthropic" | "openai" | "openrouter">;
  // The default router's models, as canonical `provider/model` ids (a
  // `dari/model/` prefix is dropped). Default: Kimi K3, Claude Sonnet, and GPT-6.2.
  models?: string[];
  upstream?: (call: StubUpstreamCall) => Response;
  // The gateway key. Default: `k`.
  gatewayKey?: string;
  // The gateway's port. Default (or 0): a free one.
  port?: number;
  // Hosts the gateway allows http redirect URIs on (`link.allowHttpRedirectHosts`).
  allowHttpRedirectHosts?: string[];
  // The redirect URI `app` is registered with. Default: `https://app.test/dari/callback`.
  redirectUri?: string;
  // Where `app` lets sign-ins be kept (its `keep_modes`), to test the choice
  // your real app registered with. Default: all three.
  keepModes?: LinkKeep[];
  // What `app` takes (its `inference`). The stub runs no local models, so
  // `"local"` is refused. Default: `"cloud"`, its stand-in plans and keys.
  inference?: "cloud" | "both";
  // Lifetime in seconds for OAuth tokens issued by the stub's stand-in
  // provider on initial sign-in (for example `30` to trigger `401
  // credentials_expired` on the first `app`-kept call). Default: `3600`.
  oauthTokenTtlSeconds?: number;
};

/** A server app on the stub gateway: the settings an app's Dari Link calls take. */
export type StubLinkApp = { gatewayUrl: string; clientId: string; clientSecret: string; redirectUri: string };

export type StubConnectOptions = {
  // The keys the user shares. Default: those the page ticks, every one the
  // app can use (one per provider without `allowPooling`), or in update mode
  // the ones the grant shares now.
  credentialIds?: string[];
  deny?: boolean;
  // In update mode: the user disconnects the app instead of saving.
  disconnect?: boolean;
  // As `DariLink.open` / `createLinkToken` take them.
  plans?: string[];
  keyProviders?: string[];
  allowPooling?: boolean;
  grantId?: string;
  keep?: LinkKeepOption;
};

/** What the approval page handed the app: a `web_message` post, or a redirect's query. */
export type StubLinkMessage = { message: Record<string, string>; targetOrigin: string };

export type StubState = {
  // Every plan is held at its usage limit for an hour, and every provider
  // call is a usage-limit refusal. Unset clears it.
  limited?: boolean;
  // Plan usage each default reply reports, 0 to 1.
  five_hour?: number;
  weekly?: number;
  // Whether the stub's virtual paired computer (for `keep: "device"` plans) is offline.
  deviceOffline?: boolean;
  // Override the lifetime in seconds for OAuth tokens issued by the stub's
  // stand-in provider (including refreshes). Unset restores defaults.
  oauthTokenTtlSeconds?: number;
};

export type StubGateway = {
  baseUrl: string;
  gatewayKey: string;
  // The gateway owner's plans' ids, in the order of `plans`.
  planIds: string[];
  // The ids of the user's `dari`-kept Link plans, in the order of `linkPlans`.
  linkPlanIds: string[];
  secondLinkPlanIds: string[];
  restart(): Promise<void>;
  // The ids of the user's `device`-kept Link plans, in the order of `linkPlans`.
  devicePlanIds: string[];
  // The ids of the user's API keys, in the order of `keys`.
  keyIds: string[];
  // The `Cookie` header that makes a request to the approval page the keys' user's.
  userCookie: string;
  secondUserCookie?: string;
  // The key the gateway's database is encrypted with (`DARI_GATEWAY_ENCRYPTION_KEY`).
  encryptionKey: string;
  // The plan token of each provider call, in order.
  served: string[];
  // Each provider call, in order.
  calls: StubUpstreamCall[];
  // The stand-in provider, which also answers `GET /served` with `calls`.
  controlUrl: string;
  dbPath: string;
  // What each `approve` handed the app, in order.
  messages: StubLinkMessage[];
  approve(authorizeUrl: string, options?: { user?: 1 | 2; credentialIds?: string[]; deny?: boolean; disconnect?: boolean }): Promise<StubLinkMessage>;
  // A server app registered on the gateway, and its user approving it: what
  // `DariLink.open` resolves with.
  app: StubLinkApp;
  connect(options?: StubConnectOptions): Promise<{ code: string; codeVerifier: string; state: string }>;
  setState(state: StubState): void;
  stop(): Promise<void>;
};

// The approval page's user who added the stand-in API keys.
const STUB_USER = "stub-user";

export async function startStubGateway(options: StubGatewayOptions = {}): Promise<StubGateway> {
  const kinds = options.plans ?? [];
  const linkKinds = options.linkPlans ?? [];
  const restricted = options.restrictedLink === true;
  const redirectUri = options.redirectUri ?? "https://app.test/dari/callback";
  if (restricted) {
    validateRestrictedCallback(redirectUri);
    if (options.inference === "both" || (options.keepModes && options.keepModes.join() !== "dari")) {
      throw new Error('Restricted Link requires inference: "cloud" and keepModes: ["dari"].');
    }
    if (linkKinds.length !== 2 || !linkKinds.includes("openai_codex") || !linkKinds.includes("anthropic_claude_code")) {
      throw new Error("Set linkPlans to openai_codex and anthropic_claude_code, once each.");
    }
    if (options.gatewayKey || options.localCli || options.upstream || options.allowHttpRedirectHosts?.length || kinds.length) {
      throw new Error("Restricted Link uses only generated keys and local stand-ins. Remove custom credentials, CLI, plans and upstream.");
    }
  }
  const models = (options.models ?? ["moonshotai/Kimi-K3", "anthropic/claude-sonnet-5-5", "openai/gpt-6.3-astra"]).map((model) => model.replace(/^dari\/model\//, ""));
  const unknown = models.filter((model) => !CANONICAL_MODELS.some((entry) => entry.id === model));
  if (unknown.length > 0) {
    throw new Error(
      `startStubGateway models must be canonical "provider/model" ids, such as "openai/gpt-6.1-sol"; unknown: ${unknown.join(", ")}.`,
    );
  }
  const gatewayKey = restricted ? randomBytes(32).toString("base64url") : options.gatewayKey ?? "k";
  const upstream = options.upstream;
  const served: string[] = [];
  const calls: StubUpstreamCall[] = [];
  const messages: StubLinkMessage[] = [];
  let state: StubState = {};
  let oauthSeq = 0;
  const defaultOauthTtl = options.oauthTokenTtlSeconds ?? 3600;
  // While `limited`: when the forced limit resets.
  let limitedUntil: Date | null = null;
  // Set once the plans and temp dir exist.
  let holdPlans: (until: Date | null) => void = () => {};
  let setDeviceOffline: (offline: boolean) => void = () => {};
  // Vercel Token Pass reports no usage on its replies; each reply records the
  // state's usage on the plan, as the gateway's usage read would.
  let reportPlanUsage: (token: string) => void = () => {};
  // A forced limit holds the plans at once, as a refusal would, until it
  // resets or `limited: false` clears it.
  const setState = (next: StubState) => {
    state = next;
    limitedUntil = next.limited ? new Date(Date.now() + 3_600_000) : null;
    holdPlans(limitedUntil);
    setDeviceOffline(next.deviceOffline === true);
  };
  let approve: StubGateway["approve"] = async () => {
    throw new Error("The gateway is not up yet.");
  };
  let connect: StubGateway["connect"] = async () => {
    throw new Error("The gateway is not up yet.");
  };
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (restricted && ["/served", "/messages", "/state", "/approve", "/connect"].includes(pathname)) {
        return new Response(null, { status: 404 });
      }
      if (pathname === "/served" && request.method === "GET") return Response.json({ calls });
      if (pathname === "/messages" && request.method === "GET") return Response.json({ messages });
      if (pathname === "/state" && request.method === "POST") {
        setState((await request.json()) as StubState);
        return Response.json({ state });
      }
      // Stand-in provider OAuth endpoints so in-popup sign-ins and
      // `/v1/link/credentials/refresh` run with no external network calls.
      if (pathname === "/oauth/codex/usercode" && request.method === "POST") {
        return Response.json({ device_auth_id: "stub_codex_dev", user_code: "STUB-CODE" });
      }
      if (pathname === "/oauth/codex/device-token" && request.method === "POST") {
        return Response.json({ authorization_code: "stub_codex_auth_code", code_verifier: "stub_codex_verifier" });
      }
      if (pathname === "/oauth/codex/token" && request.method === "POST") {
        const raw = await request.text();
        const isRefresh = raw.includes("refresh_token");
        oauthSeq += 1;
        const expiresIn = state.oauthTokenTtlSeconds ?? (isRefresh ? 3600 : defaultOauthTtl);
        return Response.json({
          access_token: codexToken(`acct_stub_${oauthSeq}`),
          refresh_token: `stub-codex-refresh-${oauthSeq}`,
          expires_in: expiresIn,
        });
      }
      if (pathname === "/oauth/claude/token" && request.method === "POST") {
        const raw = await request.text();
        const isRefresh = raw.includes("refresh_token");
        oauthSeq += 1;
        const expiresIn = state.oauthTokenTtlSeconds ?? (isRefresh ? 3600 : defaultOauthTtl);
        return Response.json({
          access_token: `sk-ant-oat01-stub-${oauthSeq}`,
          refresh_token: `stub-claude-refresh-${oauthSeq}`,
          expires_in: expiresIn,
          account: { email_address: `stub-${oauthSeq}@example.com` },
        });
      }
      if (pathname === "/connect" && request.method === "POST") {
        // No body is the user sharing everything the app can use.
        const body = ((await request.json().catch(() => null)) ?? {}) as {
          credential_ids?: string[];
          deny?: boolean;
          disconnect?: boolean;
          plans?: string[];
          key_providers?: string[];
          allow_pooling?: boolean;
          grant_id?: string;
          keep?: LinkKeepOption;
        };
        try {
          const result = await connect({
            ...(body.credential_ids ? { credentialIds: body.credential_ids } : {}),
            ...(body.deny ? { deny: true } : {}),
            ...(body.disconnect ? { disconnect: true } : {}),
            ...(body.plans ? { plans: body.plans } : {}),
            ...(body.key_providers ? { keyProviders: body.key_providers } : {}),
            ...(body.allow_pooling ? { allowPooling: true } : {}),
            ...(body.grant_id ? { grantId: body.grant_id } : {}),
            ...(body.keep !== undefined ? { keep: body.keep } : {}),
          });
          return Response.json({ code: result.code, code_verifier: result.codeVerifier, state: result.state });
        } catch (error) {
          return Response.json({ error: error instanceof LinkError ? error.code : errorMessage(error) }, { status: 400 });
        }
      }
      if (pathname === "/approve" && request.method === "POST") {
        const body = (await request.json()) as { url: string; credential_ids?: string[]; deny?: boolean; disconnect?: boolean };
        try {
          const result = await approve(body.url, {
            ...(body.credential_ids ? { credentialIds: body.credential_ids } : {}),
            ...(body.deny ? { deny: true } : {}),
            ...(body.disconnect ? { disconnect: true } : {}),
          });
          return Response.json({ message: result.message, target_origin: result.targetOrigin });
        } catch (error) {
          return Response.json({ error: errorMessage(error) }, { status: 400 });
        }
      }
      // A provider key check (list models) or Codex usage read: stand-ins are healthy.
      if (pathname.endsWith("/models") && request.method === "GET") return Response.json({ data: [] });
      if (pathname.endsWith("/wham/usage") && request.method === "GET") return Response.json({ rate_limit: {} });
      // Only streamed HTTP calls: a WebSocket attempt falls back to them.
      if (request.method !== "POST") return new Response(null, { status: 404 });
      const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      const chat = pathname.endsWith("/chat/completions");
      // A plan signs in with a bearer token; an Anthropic API key goes in x-api-key.
      const token = bearer || request.headers.get("x-api-key") || "";
      served.push(token);
      // The Codex transport sends zstd-compressed bodies.
      const bytes = new Uint8Array(await request.arrayBuffer());
      const text = request.headers.get("content-encoding") === "zstd"
        ? zstdDecompressSync(bytes).toString("utf8")
        : new TextDecoder().decode(bytes);
      const body = JSON.parse(text) as {
        model?: string;
        thinking?: unknown;
        reasoning?: { effort?: unknown };
        reasoning_effort?: unknown;
        output_config?: { effort?: unknown };
        messages?: unknown;
      };
      const kind: StubUpstreamCall["kind"] = pathname.startsWith("/vercel-token-pass/")
        ? "vercel_token_pass"
        : pathname.startsWith("/chatgpt/")
        ? "openai_codex"
        : chat || bearer === ""
          ? "api_key"
          : "anthropic_claude_code";
      const effort = effortMarker(body.messages) ?? body.output_config?.effort ?? body.reasoning?.effort ?? body.reasoning_effort;
      const headers = Object.fromEntries(request.headers);
      delete headers.authorization;
      delete headers["x-api-key"];
      const call: StubUpstreamCall = {
        token,
        kind,
        ...(kind === "api_key"
          ? { provider: pathname.startsWith("/openrouter/") ? "openrouter" as const : pathname.startsWith("/openai/") ? "openai" as const : "anthropic" as const }
          : {}),
        path: pathname,
        model: body.model ?? "",
        effort: typeof effort === "string" ? effort : null,
        thinking: body.thinking ?? body.reasoning ?? null,
        headers,
      };
      calls.push(call);
      if (upstream !== undefined) return upstream(call);
      if (kind === "vercel_token_pass") {
        if (limitedUntil !== null) return limitRefusal(kind, limitedUntil);
        reportPlanUsage(token);
        return chatReply(call.model);
      }
      if (chat) return chatReply(call.model);
      const plan: SubscriptionKind = kind === "openai_codex" ? kind : "anthropic_claude_code";
      if (limitedUntil !== null) return limitRefusal(plan, limitedUntil);
      return stubReply(plan, call.model, usageHeaders(plan, state));
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "dari-stub-gateway-"));
  const dbPath = join(dir, "gateway.db");
  const offlineFlagPath = join(dir, "device-offline");
  setDeviceOffline = (offline) => {
    if (offline) writeFileSync(offlineFlagPath, "1");
    else rmSync(offlineFlagPath, { force: true });
  };
  const encryptionKey = randomBytes(32).toString("base64");
  const secrets = secretBoxFromEnv(encryptionKey);
  const seedDb = new Database(dbPath);
  if (restricted) chmodSync(dbPath, 0o600);
  const store = new SubscriptionStore(seedDb, secrets);
  const expiresAt = new Date(Date.now() + 86_400_000);
  const planIds = kinds.map((kind, index) => {
    const letter = String.fromCharCode(97 + index);
    const accessToken = kind === "openai_codex"
      ? codexToken(`acct_${letter}`)
      : kind === "vercel_token_pass" ? `vtp-${letter}` : `sk-ant-oat01-${letter}`;
    return store.connect({
      provider: kind,
      accessToken,
      // A ChatGPT plan's is Sign in with ChatGPT's stored form.
      refreshToken: kind === "openai_codex"
        ? `siwc:oaiapp_${letter}:refresh-${letter}`
        : kind === "vercel_token_pass" ? accessToken : `refresh-${letter}`,
      expiresAt,
      accountId: kind === "openai_codex" ? `acct_${letter}` : null,
      accountEmail: `${letter}@example.com`,
    }, null, new Date(), null)!.id;
  });
  const seedLinkPlan = (kind: "vercel_token_pass" | "anthropic_claude_code" | "openai_codex", suffix: string, owner = STUB_USER) => {
    const accessToken = kind === "openai_codex"
      ? codexToken(`acct_link_${suffix}`)
      : kind === "vercel_token_pass" ? `vtp-link-${suffix}` : `sk-ant-oat01-link-${suffix}`;
    return store.connect({
      provider: kind,
      accessToken,
      refreshToken: kind === "vercel_token_pass" ? accessToken : `refresh-link-${suffix}`,
      expiresAt,
      accountId: kind === "openai_codex" ? `acct_link_${suffix}` : null,
      accountEmail: `link-${suffix}@example.com`,
    }, null, new Date(), owner)!.id;
  };
  const linkPlanIds = linkKinds.map((kind, index) => seedLinkPlan(kind, `dari-${index}`));
  const secondUser = "stub-user-2";
  const secondLinkPlanIds = restricted ? linkKinds.map((kind, i) => seedLinkPlan(kind, `second-${i}`, secondUser)) : [];
  if (restricted && options.extraAccounts) {
    linkPlanIds.push(...linkKinds.map((kind, i) => seedLinkPlan(kind, `extra-${i}`)));
    secondLinkPlanIds.push(...linkKinds.map((kind, i) => seedLinkPlan(kind, `second-extra-${i}`, secondUser)));
  }
  const devicePlanIds = restricted ? [] : linkKinds.map((kind, index) => seedLinkPlan(kind, `dev-${index}`));
  const allSeededPlanIds = [...planIds, ...linkPlanIds, ...secondLinkPlanIds, ...devicePlanIds];
  holdPlans = (until) => {
    for (const id of allSeededPlanIds) {
      if (until === null) store.markAvailable(store.get(id)!.name, new Date(), null);
      else store.markUnavailable(id, until, "The stub gateway's forced usage limit.");
    }
  };
  reportPlanUsage = (token) => {
    const now = new Date();
    const usage = subscriptionUsageFromWindows([
      { minutes: 300, used: state.five_hour ?? NaN, resetsAt: new Date(now.getTime() + 300 * 60_000) },
      { minutes: 10080, used: state.weekly ?? NaN, resetsAt: new Date(now.getTime() + 10080 * 60_000) },
    ], now);
    const plan = allSeededPlanIds.map((id) => store.get(id)!).find((credential) => credential.accessToken === token);
    if (usage !== null && plan !== undefined) store.recordUsage(plan.id, usage, now);
  };
  const keys = options.keys ?? (restricted ? [] : ["openai"]);
  const links = new SqliteLinkStore(seedDb, secrets);
  const bootstrap = restricted ? provisionRestrictedLink(links, "Test App", redirectUri) : undefined;
  const keyIds = keys.map((key) => links.addKey(STUB_USER, key, `stub-key-${key}`).id);
  const stubUrl = `http://127.0.0.1:${provider.port}`;
  const configPath = join(dir, "dari-gateway.yaml");
  mkdirSync(join(dir, "routers"));
  writeFileSync(join(dir, "routers", "default.yaml"), `name: Default\nmodels: [${models.join(", ")}]\n`);
  const linkSection = [
    ...(options.allowHttpRedirectHosts?.length
      ? [`  allowHttpRedirectHosts: [${options.allowHttpRedirectHosts.map((host) => JSON.stringify(host)).join(", ")}]`]
      : []),
    ...(linkKinds.length > 0
      ? [`  plans: [${[...new Set(linkKinds)].map((kind) => JSON.stringify(kind)).join(", ")}]`]
      : []),
  ];
  writeFileSync(configPath, `
providers:
  vercel-token-pass:
    baseUrl: ${stubUrl}/vercel-token-pass
  anthropic:
    baseUrl: ${stubUrl}
    api: anthropic-messages
    apiKeyEnv: STUB_ANTHROPIC_API_KEY
  openai:
    baseUrl: ${stubUrl}/openai
    apiKeyEnv: STUB_OPENAI_API_KEY
  chatgpt:
    baseUrl: ${stubUrl}/chatgpt
  openai-codex:
    baseUrl: ${stubUrl}/chatgpt
${keys.filter((key) => key === "openrouter").map((key) => `  ${key}:\n    baseUrl: ${stubUrl}/${key}\n    apiKeyEnv: STUB_${key.toUpperCase().replaceAll("-", "_")}_API_KEY\n`).join("")}${linkSection.length > 0 ? `link:\n${linkSection.join("\n")}\n` : ""}`);
  // 0, like none, is a free one.
  const port = options.port || await freePort();
  const sessionSecret = randomBytes(32).toString("base64url");
  // The stub gateway's own runner, beside this file as source or as built.
  const stubEntrypoint = import.meta.url;
  // The gateway exits once its stdin closes: when this process dies, however
  // it dies, the gateway goes with it.
  const child = `process.stdin.on("end", () => process.exit(0)).resume(); `
    + `await (await import(${JSON.stringify(stubEntrypoint)})).runStubGatewayProcess();`;
  const spawnGateway = () => Bun.spawn([process.execPath, ...(restricted ? ["--no-env-file"] : []), "-e", child], {
    env: {
      PATH: process.env.PATH ?? "",
      DARI_GATEWAY_KEYS: gatewayKey,
      ...(options.localCli ? { DARI_LOCAL_CLI: options.localCli } : {}),
      DARI_GATEWAY_CONFIG: configPath,
      DARI_GATEWAY_DB: dbPath,
      DARI_LINK_SESSION_SECRET: sessionSecret,
      DARI_GATEWAY_ENCRYPTION_KEY: encryptionKey,
      DARI_STUB_CONTROL_URL: stubUrl,
      ...(bootstrap ? { DARI_STUB_RESTRICTED_CLIENT: bootstrap.record.clientId } : {}),
      ...(devicePlanIds.length > 0 ? { DARI_STUB_DEVICE_PLANS: JSON.stringify(devicePlanIds), DARI_STUB_OFFLINE_FLAG: offlineFlagPath } : {}),
      // The operator's own keys for the stand-in providers.
      ...Object.fromEntries(["anthropic", "openai", ...keys].map((key) => [`STUB_${key.toUpperCase().replaceAll("-", "_")}_API_KEY`, "stub-operator-key"])),
      PORT: String(port),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let gateway = spawnGateway();
  let stopped = false;
  const killGateway = () => gateway.kill();
  process.on("exit", killGateway);
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    process.off("exit", killGateway);
    gateway.kill();
    await gateway.exited;
    await provider.stop(true);
    seedDb.close();
    if (restricted) rmSync(dir, { recursive: true, force: true });
  };
  const ready = async () => {
    const stderr = restricted ? new Response(gateway.stderr).text() : echo(gateway.stderr);
    try {
      await waitForLine(gateway.stdout, "dari-gateway listening");
    } catch {
      await stop();
      if (restricted) throw new Error("Restricted Link failed to start. Check the loopback port and fixture configuration.");
      throw new Error(`The stub gateway did not start:\n${(await stderr).trim()}`);
    }
  };
  await ready();
  const baseUrl = `http://127.0.0.1:${port}`;
  const userCookie = linkUserCookie(sessionSecret, STUB_USER);
  approve = async (authorizeUrl, approveOptions = {}) => {
    if (approveOptions.user === 2 && !restricted) throw new Error("Second user requires restricted Link.");
    const cookie = approveOptions.user === 2 ? linkUserCookie(sessionSecret, secondUser) : userCookie;
    const result = await driveApproval(baseUrl, cookie, authorizeUrl, { ...approveOptions, stubKeys: keys, stubLinkPlans: linkKinds });
    messages.push(result);
    return result;
  };
  const registered = bootstrap ? undefined : await fetch(`${baseUrl}/v1/link/apps`, {
    method: "POST",
    headers: { authorization: `Bearer ${gatewayKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Stub App",
      redirect_uris: [options.redirectUri ?? "https://app.test/dari/callback"],
      confidential: true,
      keep_modes: options.keepModes ?? ["device", "app", "dari"],
      inference: options.inference ?? "cloud",
    }),
  });
  if (registered && !registered.ok) throw new Error(`The stub app was not registered:\n${await registered.text()}`);
  const { client_id: clientId, client_secret: clientSecret } = bootstrap
    ? { client_id: bootstrap.record.clientId, client_secret: bootstrap.clientSecret! }
    : (await registered!.json()) as { client_id: string; client_secret: string };
  const app: StubLinkApp = {
    gatewayUrl: baseUrl,
    clientId,
    clientSecret,
    redirectUri,
  };
  connect = async ({ credentialIds, deny, disconnect, keep, ...request } = {}) => {
    const approveOpts = {
      ...(credentialIds ? { credentialIds } : {}),
      ...(deny ? { deny } : {}),
      ...(disconnect ? { disconnect } : {}),
    };
    if (keep !== undefined) {
      const { linkToken } = await createLinkToken({ ...app, ...request, keep });
      const url = `${baseUrl}/v1/link/authorize?link_token=${encodeURIComponent(linkToken)}&response_mode=web_message`;
      const { message } = await approve(url, approveOpts);
      if (message.code === undefined) {
        throw new LinkError(message.error ?? "invalid_request", message.error_description ?? "Dari Link was not approved.", 0);
      }
      return { code: message.code, codeVerifier: "", state: linkToken };
    }
    const { url, codeVerifier, state } = await authorizeUrl({ ...app, ...request, responseMode: "web_message" });
    const { message } = await approve(url, approveOpts);
    if (message.code === undefined) {
      throw new LinkError(message.error ?? "invalid_request", message.error_description ?? "Dari Link was not approved.", 0);
    }
    return { code: message.code, codeVerifier, state };
  };
  return {
    baseUrl,
    gatewayKey: restricted ? "" : gatewayKey,
    secondLinkPlanIds,
    planIds,
    linkPlanIds,
    devicePlanIds,
    keyIds,
    userCookie,
    ...(restricted ? { secondUserCookie: linkUserCookie(sessionSecret, secondUser) } : {}),
    encryptionKey: restricted ? "" : encryptionKey,
    served,
    calls,
    controlUrl: stubUrl,
    dbPath,
    messages,
    approve: (url, approveOptions) => approve(url, approveOptions),
    app,
    connect: (connectOptions) => connect(connectOptions),
    setState,
    stop,
    restart: async () => {
      if (!restricted || stopped) throw new Error("Restart requires a running restricted Link fixture.");
      gateway.kill();
      await gateway.exited;
      gateway = spawnGateway();
      await ready();
    },
  };
}

// Rewrites provider OAuth URLs to the stub's local stand-in server so tests
// never make external network calls.
function mapStubOAuthUrl(url: string, controlUrl: string): string | null {
  if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") return `${controlUrl}/oauth/codex/usercode`;
  if (url === "https://auth.openai.com/api/accounts/deviceauth/token") return `${controlUrl}/oauth/codex/device-token`;
  if (url === "https://auth.openai.com/oauth/token") return `${controlUrl}/oauth/codex/token`;
  if (url === "https://platform.claude.com/v1/oauth/token") return `${controlUrl}/oauth/claude/token`;
  return null;
}

/**
 * Entrypoint for the stub gateway child process. Wraps `fetch` so provider
 * OAuth sign-in and refresh calls hit the stub's local control server, and when
 * `DARI_STUB_DEVICE_PLANS` is set, also exposes a virtual paired computer for
 * `keep: "device"` alongside `"app"` and `"dari"`.
 */
export async function runStubGatewayProcess(): Promise<void> {
  const controlUrl = process.env.DARI_STUB_CONTROL_URL;
  const restrictedClient = process.env.DARI_STUB_RESTRICTED_CLIENT;
  const realFetch = globalThis.fetch;
  const stubFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const mapped = controlUrl ? mapStubOAuthUrl(url, controlUrl) : null;
    if (restrictedClient) {
      if (new URL(mapped ?? url).origin !== controlUrl) throw new Error("Restricted fixture refused an external request.");
      return await realFetch(mapped ?? input, { ...init, redirect: "error" });
    }
    if (mapped !== null) return await realFetch(mapped, init);
    return await realFetch(input, init);
  }) as typeof fetch;
  globalThis.fetch = stubFetch;

  const devicePlanIds = new Set<string>(JSON.parse(process.env.DARI_STUB_DEVICE_PLANS ?? "[]") as string[]);
  if (devicePlanIds.size === 0) {
    const main = await import("./main.js");
    await main.runSelfHostedGateway(restrictedClient ? {
      restrictedLink: { clientId: restrictedClient, issuer: `http://127.0.0.1:${process.env.PORT}`, syntheticUpstream: controlUrl! },
    } : {});
    return;
  }

  const env = process.env as Record<string, string>;
  const offlineFlagPath = env.DARI_STUB_OFFLINE_FLAG ?? "";
  const isDeviceOffline = () => offlineFlagPath !== "" && existsSync(offlineFlagPath);
  const gatewayKeys = (env.DARI_GATEWAY_KEYS ?? "").split(",").map((key) => key.trim()).filter(Boolean);
  const secrets = secretBoxFromEnv(env.DARI_GATEWAY_ENCRYPTION_KEY);
  const configPath = env.DARI_GATEWAY_CONFIG?.trim() || undefined;
  const config = await loadGatewayConfig(configPath);
  const routersDir = join(dirname(configPath ?? DEFAULT_CONFIG_PATH), "routers");
  const specFiles = existsSync(routersDir) ? await loadRouterSpecDirectory(routersDir) : undefined;
  const dbPath = env.DARI_GATEWAY_DB ?? "dari-gateway.db";
  const created = dbPath !== ":memory:" && !existsSync(dbPath);
  const db = new Database(dbPath, { create: true });
  if (created) chmodSync(dbPath, 0o600);
  db.exec("PRAGMA journal_mode = WAL");
  const subscriptions = new SubscriptionStore(db, secrets);
  const prefixes = new PrefixStore(db);
  const sessionPins = new SessionPinStore(db);
  const routerSpecs = new RouterSpecStore(db, specFiles);
  migrateSavedModelLists(db, routerSpecs);
  const links = new SqliteLinkStore(db, secrets);
  const activity = new ActivityStore(db);
  activity.syncDirectory(
    SELF_HOSTED_ORGANIZATION_ID,
    routerSpecs.ids().map((id) => ({ id, zdr: routerSpecs.router(id)!.zdr })),
    gatewayKeys.length,
  );
  const piModels = builtinModels({
    authContext: { env: async (name) => env[name], fileExists: async () => false },
  });
  const providerApiKey = async (provider: string) => (await piModels.getAuth(provider))?.auth.apiKey;
  const basePlatform = createSelfHostedPlatform({
    activity,
    config,
    routers: routerSpecs,
    gatewayKeys,
    subscriptions,
    links,
    prefixes,
    sessionPins,
    providerApiKey,
    autoRouting: false,
    env,
    fetch: stubFetch,
  });

  const tagDevice = (plan: LinkSubscription): LinkSubscription =>
    devicePlanIds.has(plan.id)
      ? { ...plan, keptBy: "device", device: { id: "gw_stub_device", name: "Stub MacBook", online: !isDeviceOffline() } }
      : plan;
  const baseLink = basePlatform.link!;
  const keepsWithDevice: LinkKeeps = { ...baseLink.keeps };
  for (const kind of config.link?.plans ?? []) {
    const existing = keepsWithDevice[kind] ?? [];
    keepsWithDevice[kind] = existing.includes("device") ? existing : (["device", ...existing] as readonly LinkKeep[]);
  }
  const wrappedLink: LinkPlatform = {
    ...baseLink,
    keeps: keepsWithDevice,
    approval: {
      ...baseLink.approval,
      keeps: keepsWithDevice,
      subscriptions: async (subject) => (await baseLink.approval.subscriptions(subject)).map(tagDevice),
      devices: async () => [{ id: "gw_stub_device", name: "Stub MacBook", online: !isDeviceOffline() }],
      connections: async (subject) => (await baseLink.approval.connections(subject)).map((conn) => ({
        ...conn,
        subscriptions: conn.subscriptions.map(tagDevice),
      })),
    },
    grant: async (accessToken) => {
      const detail = await baseLink.grant(accessToken);
      return { ...detail, subscriptions: detail.subscriptions.map(tagDevice) };
    },
    grantForRefreshToken: async (request) => {
      const detail = await baseLink.grantForRefreshToken(request);
      return { ...detail, subscriptions: detail.subscriptions.map(tagDevice) };
    },
    plans: async (apiKey) => (await baseLink.plans(apiKey)).map(tagDevice),
    devices: async () => [{ id: "gw_stub_device", name: "Stub MacBook", online: !isDeviceOffline() }],
  };
  const platform = {
    ...basePlatform,
    link: wrappedLink,
    resolveRouter: async (request: Parameters<typeof basePlatform.resolveRouter>[0]) => {
      const resolved = await basePlatform.resolveRouter(request);
      if (isDeviceOffline()) {
        const creds = resolved.provider_credentials ?? {};
        const offlineModels = new Set<string>();
        const offlineProviders = new Set<string>();
        for (const [model, cred] of Object.entries(creds)) {
          if (cred.credentialId !== undefined && devicePlanIds.has(cred.credentialId)) {
            offlineModels.add(model);
            delete creds[model];
            const provider = model.split("/")[0];
            if (provider) offlineProviders.add(provider);
          }
        }
        if (offlineModels.size > 0) {
          resolved.enabled_models = resolved.enabled_models.filter((model) => !offlineModels.has(model));
          if (resolved.link_models) resolved.link_models = resolved.link_models.filter((model) => !offlineModels.has(model));
          resolved.link_unavailable = { ...(resolved.link_unavailable ?? {}) };
          for (const provider of offlineProviders) {
            resolved.link_unavailable[provider] = devicesOffline(["Stub MacBook"]);
          }
        }
      }
      return resolved;
    },
  };

  const routed = createGateway({ platform, selector: createPrioritySelectorBackend() }).fetch;
  const baseUrls = providerBaseUrls(config.providers);
  const subscriptionApi = (request: Request) => handleSubscriptionRequest(request, { store: subscriptions, fetch: stubFetch, baseUrls });
  const handler = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const manages = pathname === "/v1/organizations/current/credentials"
      || pathname.startsWith("/v1/organizations/current/credentials/")
      || pathname === "/v1/canonical-models"
      || ROUTER_MODELS_ROUTE.test(pathname)
      || ROUTERS_ROUTE.test(pathname);
    if (!manages) return await routed(request);
    try {
      if (gatewayKeyIndex(gatewayKeys, bearerToken(request.headers)) === null) {
        throw new HttpError(401, "Missing or invalid gateway key.", "authentication_error");
      }
    } catch (error) {
      return errorResponse(error);
    }
    if (pathname === "/v1/canonical-models" && request.method === "GET") {
      return Response.json({ data: CANONICAL_MODELS }, { headers: { "Cache-Control": "no-store" } });
    }
    return (await subscriptionApi(request))
      ?? (await handleRouterModelsRequest(request, { routerSpecs, changed: () => {} }))
      ?? (await handleRouterSpecsRequest(request, { routerSpecs, changed: () => {} }))
      ?? errorResponse(new HttpError(404, "Not found", "not_found"));
  };
  const port = Number(env.PORT ?? "8080");
  const server = startServer({ port, hostname: "127.0.0.1", gateway: { fetch: handler } });
  console.info("dari-gateway listening", JSON.stringify({ hostname: "127.0.0.1", port: server.port }));
  installShutdownHandlers(server, async () => db.close(), platform);
}

// Hidden form inputs from an approval page, as a browser posts them.
function hiddenFields(html: string): Array<[string, string]> {
  const unescape = (value: string) =>
    value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [match[1]!, unescape(match[2]!)]);
}

// Merge Set-Cookie headers onto the stub user's Cookie header.
function withCookies(baseCookie: string, response: Response): string {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  if (setCookies.length === 0) return baseCookie;
  const pairs = new Map<string, string>();
  for (const part of baseCookie.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq > 0) pairs.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  for (const raw of setCookies) {
    const first = raw.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq > 0) pairs.set(first.slice(0, eq), first.slice(eq + 1));
  }
  return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

// The approval page as the plans' user goes through it: keep the plans it
// ticks (or tick the given ones), approve, deny or disconnect; then what the page hands the app.
// When the app asked for `keep: "app"` and the stub user has not yet connected
// an `app`-kept credential for this app, connects one of the stub user's
// configured `linkPlans` or `keys` through the popup first so the full (b)
// flow runs with no real subscription.
async function driveApproval(
  baseUrl: string,
  cookie: string,
  authorizeUrl: string,
  options: {
    credentialIds?: string[];
    deny?: boolean;
    disconnect?: boolean;
    stubKeys?: readonly string[];
    stubLinkPlans?: readonly string[];
  },
): Promise<StubLinkMessage> {
  const url = new URL(authorizeUrl);
  const page = `${baseUrl}${url.pathname}${url.search}`;
  const params = [...url.searchParams];
  let activeCookie = cookie;
  let choose = await (await fetch(page, { headers: { cookie: activeCookie } })).text();
  let csrf = /name="csrf" value="([^"]+)"/.exec(choose)?.[1];

  if (csrf === undefined && choose.includes('name="decision" value="select"')) {
    const connected = await connectAppCredentialInPopup(baseUrl, url.pathname, activeCookie, choose, options.stubLinkPlans ?? [], options.stubKeys ?? []);
    if (connected !== null) {
      activeCookie = connected.cookie;
      choose = connected.html;
      csrf = /name="csrf" value="([^"]+)"/.exec(choose)?.[1];
    }
  }

  if (csrf === undefined) {
    throw new Error(
      "The approval page offers this app nothing to approve: none of the stub user's plans or keys serves it. "
        + "Dari Link offers only API keys unless linkPlans is set.",
    );
  }
  const ticked = [...choose.matchAll(/name="credential_id" value="([^"]+)"[^>]*\bchecked(?=[\s>])/g)].map((match) => match[1]!);
  const decided = await fetch(`${baseUrl}${url.pathname}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: activeCookie },
    body: new URLSearchParams([
      ...params,
      ["csrf", csrf],
      ["decision", options.deny ? "deny" : options.disconnect ? "disconnect_confirmed" : "approve"],
      ...(options.credentialIds ?? ticked).map((id) => ["credential_id", id]),
    ]),
  });
  const location = decided.headers.get("location");
  if (location !== null) {
    const back = new URL(location);
    return { message: { type: "dari-link", ...Object.fromEntries(back.searchParams) }, targetOrigin: back.origin };
  }
  const html = await decided.text();
  const posted = /const \[message, origin(?:, fallback)?\] = (.+);\n/.exec(html)?.[1];
  if (posted === undefined) throw new Error(`The approval did not return to the app:\n${html}`);
  const [message, targetOrigin] = JSON.parse(posted) as [Record<string, string>, string];
  return { message, targetOrigin };
}

// Drive the popup's in-page connect flow for an `app`-kept stub plan or API
// key (only when the page offers one of the stub user's configured kinds/keys
// in `app` mode). Returns the resulting choose-page HTML, or null if nothing
// matching is offered in `app` mode.
async function connectAppCredentialInPopup(
  baseUrl: string,
  pathname: string,
  cookie: string,
  introHtml: string,
  stubLinkPlans: readonly string[],
  stubKeys: readonly string[],
): Promise<{ html: string; cookie: string } | null> {
  const postStep = async (html: string, fields: Array<[string, string]>, curCookie: string) => {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie: curCookie },
      body: new URLSearchParams([...hiddenFields(html), ...fields]),
    });
    const nextCookie = withCookies(curCookie, response);
    const loc = response.headers.get("location");
    if (loc !== null) {
      const followed = await fetch(new URL(loc, baseUrl).toString(), { headers: { cookie: nextCookie } });
      return { html: await followed.text(), cookie: withCookies(nextCookie, followed) };
    }
    return { html: await response.text(), cookie: nextCookie };
  };

  // Step 1: Continue from intro page to select page (or straight to a single plan's connect page).
  const select = await postStep(introHtml, [["decision", "select"]], cookie);
  const finishConnectPage = async (connectHtml: string, curCookie: string, kind: string) => {
    let authResponse = "";
    if (kind === "vercel_token_pass") {
      authResponse = "vtp-stub-app-key";
    } else if (kind === "anthropic_claude_code") {
      const state = /[?&amp;]state=([^"&]+)/.exec(connectHtml)?.[1] ?? "";
      authResponse = `stub-claude-code#${decodeURIComponent(state)}`;
    }
    return await postStep(connectHtml, [["decision", "complete"], ["authorization_response", authResponse]], curCookie);
  };

  // If intro jumped directly to a single plan's connect page (only 1 kind offered, no keys).
  if (select.html.includes('name="decision" value="complete"') && select.html.includes("Kept By ") && !select.html.includes("Kept By Dari")) {
    const kind = stubLinkPlans[0];
    if (kind) return await finishConnectPage(select.html, select.cookie, kind);
  }

  // Try connecting the first stub linkPlan offered on the select page in `app` mode.
  for (const kind of stubLinkPlans) {
    const pattern = new RegExp(`name="connect" value="${kind}"[^>]*>[\\s\\S]*?</button>`);
    const button = pattern.exec(select.html)?.[0];
    if (button && button.includes("Kept By ") && !button.includes("Kept By Dari")) {
      const connectPage = await postStep(select.html, [["connect", kind]], select.cookie);
      return await finishConnectPage(connectPage.html, connectPage.cookie, kind);
    }
  }

  // Otherwise try adding the first stub API key offered in `app` mode.
  let keysHtml = select.html;
  let keysCookie = select.cookie;
  if (keysHtml.includes('name="decision" value="keys"')) {
    const opened = await postStep(keysHtml, [["decision", "keys"]], keysCookie);
    keysHtml = opened.html;
    keysCookie = opened.cookie;
  }
  for (const key of stubKeys) {
    if (!keysHtml.includes(`name="key" value="${key}"`)) continue;
    const keyPage = await postStep(keysHtml, [["key", key]], keysCookie);
    if (!keyPage.html.includes("Kept By ") || keyPage.html.includes("Kept By Dari")) continue;
    return await postStep(keyPage.html, [["decision", "add_key"], ["api_key", `stub-key-${key}`]], keyPage.cookie);
  }

  return null;
}

// A usage-limit refusal in the plan's provider protocol, resetting at `until`.
function limitRefusal(kind: SubscriptionKind, until: Date): Response {
  const reset = String(Math.floor(until.getTime() / 1000));
  if (kind === "vercel_token_pass") {
    return Response.json(
      { type: "error", error: { type: "rate_limit_error", message: "Token Pass limit reached" } },
      { status: 429, headers: { "retry-after": String(Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000))) } },
    );
  }
  if (kind === "openai_codex") {
    return Response.json(
      { error: { type: "rate_limit_error", code: "subscription_sharing_usage_limit_exceeded", message: "You've reached your ChatGPT usage limit." } },
      { status: 429, headers: { "retry-after": String(Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000))) } },
    );
  }
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "usage limit" } },
    {
      status: 429,
      headers: {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": reset,
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
      },
    },
  );
}

// The plan usage a reply reports, in the plan's provider headers.
function usageHeaders(kind: SubscriptionKind, state: StubState): Record<string, string> {
  const windows: Array<[number | undefined, string, string, number]> = [
    [state.five_hour, "5h", "primary", 300],
    [state.weekly, "7d", "secondary", 10080],
  ];
  const headers: Record<string, string> = {};
  for (const [used, claude, codex, minutes] of windows) {
    if (used === undefined) continue;
    const reset = String(Math.floor(Date.now() / 1000) + minutes * 60);
    if (kind === "openai_codex") {
      headers[`x-codex-${codex}-used-percent`] = String(used * 100);
      headers[`x-codex-${codex}-reset-at`] = reset;
      headers[`x-codex-${codex}-window-minutes`] = String(minutes);
    } else {
      headers[`anthropic-ratelimit-unified-${claude}-utilization`] = String(used);
      headers[`anthropic-ratelimit-unified-${claude}-reset`] = reset;
    }
  }
  return headers;
}

/** A short streamed reply in the plan's provider protocol. */
export function stubReply(kind: SubscriptionKind, model: string, headers: Record<string, string> = {}): Response {
  return kind === "openai_codex" ? codexReply(model, headers) : anthropicReply(headers);
}

/** A streamed Anthropic reply with the given response headers. */
export function anthropicReply(headers: Record<string, string> = {}): Response {
  return sse([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ], headers);
}

/** A streamed OpenAI chat completions reply, as an OpenAI or gateway API key gets. */
export function chatReply(model: string): Response {
  const chunk = (fields: Record<string, unknown>) =>
    `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model, ...fields })}\n\n`;
  const text = [
    chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] }),
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    chunk({ choices: [], usage: { prompt_tokens: 14, completion_tokens: 2, total_tokens: 16 } }),
    "data: [DONE]\n\n",
  ].join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

/** A streamed OpenAI Responses reply, as a ChatGPT plan gets. */
export function codexReply(model: string, headers: Record<string, string> = {}): Response {
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "hi", annotations: [] }],
  };
  const response = { id: "resp_1", object: "response", model, status: "in_progress", output: [] };
  return sse([
    { type: "response.created", sequence_number: 0, response },
    { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...message, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", sequence_number: 2, output_index: 0, item_id: "msg_1", content_index: 0, delta: "hi" },
    { type: "response.output_item.done", sequence_number: 3, output_index: 0, item: message },
    {
      type: "response.completed",
      sequence_number: 4,
      response: {
        ...response,
        status: "completed",
        output: [message],
        // The Responses API counts cached tokens inside input_tokens.
        usage: { input_tokens: 14, input_tokens_details: { cached_tokens: 4 }, output_tokens: 2, total_tokens: 16 },
      },
    },
  ], headers);
}

function sse(events: Array<Record<string, unknown>>, headers: Record<string, string>): Response {
  const text = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream", ...headers } });
}

// A ChatGPT access token is a JWT naming its account; the stand-in is unsigned.
function codexToken(accountId: string): string {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: accountId } };
  return ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  return port!;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Copy the gateway's stderr to this process's, and resolve with all of it once it closes.
async function echo(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let output = "";
  for await (const chunk of stream) {
    process.stderr.write(chunk);
    output += decoder.decode(chunk, { stream: true });
  }
  return output;
}

async function waitForLine(stream: ReadableStream<Uint8Array>, marker: string): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  while (!output.includes(marker)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`Gateway exited before "${marker}":\n${output}`);
    output += decoder.decode(value);
  }
  reader.releaseLock();
  void stream.pipeTo(new WritableStream());
}

// Anthropic models with a per-turn effort carry it in system messages with
// `output_config.effort`; the latest one is the level this call is served at.
function effortMarker(messages: unknown): unknown {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; output_config?: { effort?: unknown } } | null;
    if (message?.role === "system" && message.output_config?.effort !== undefined) return message.output_config.effort;
  }
  return undefined;
}
