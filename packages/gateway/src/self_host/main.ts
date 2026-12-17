#!/usr/bin/env bun
import { localChatGPTRequest } from "./local_chatgpt.js";
import { createHash } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname as hostName } from "node:os";
import { Database } from "bun:sqlite";
import { builtinModels } from "@mupt-ai/pi-ai/providers/all";

import { bearerToken } from "../http/auth.js";
import { errorResponse, HttpError } from "../http/errors.js";
import { createPrepaidGateway } from "../prepaid.js";
import { isPrepaidRequest } from "../http/handler.js";
import { sqlitePrepaidStore } from "./prepaid_store.js";
import { createGateway } from "../gateway.js";
import { installShutdownHandlers, startServer, stopServerForShutdown } from "../http/serve.js";
import { createAutoRoutingSelectorBackend } from "../strategies/auto_routing_selector.js";
import { createPrioritySelectorBackend } from "../strategies/priority_selector.js";
import type { SelectorBackend } from "../strategies/routing.js";
import { ActivityStore } from "./activity_store.js";
import { LinkCredentialVault, type CredentialStore } from "./credential_store.js";
import { checkForUpdate, claimUpdate } from "./updates.js";
import { drainBackgroundTelemetryFor } from "../telemetry/background.js";
import { DeviceRelay } from "./device_relay.js";
import { devicePlatform } from "./device_plan.js";
import { orderedOptions } from "./ordered.js";
import { CLIENT_HARNESSES, type ClientHarness } from "../harnesses/index.js";
import { connectedHandler, createConnectedPlatform, hostedConnectionFromEnv, hostedRouters, type HostedConnection } from "./connected.js";
import { HostedSync } from "./hosted_sync.js";
import { restrictLink, type RestrictedLink } from "./restricted_link.js";
import { createSelfHostedPlatform } from "./platform.js";
import { checkProviderKey } from "../providers/key_check.js";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { allRouterModels, DEFAULT_CONFIG_PATH, keyProviders, loadGatewayConfig, type GatewayConfig, type RouterConfig } from "./config.js";
import {
  configuredProviderApiKey,
  gatewayKeyIndex,
  providersWithoutCredentials,
  SELF_HOSTED_ORGANIZATION_ID,
} from "./resolve.js";
import { SqliteLinkStore } from "../link/sqlite_store.js";
import { secretBoxFromEnv } from "./secret_box.js";
import { PrefixStore } from "./prefix_store.js";
import { handleRouterModelsRequest, migrateSavedModelLists, ROUTER_MODELS_ROUTE } from "./router_models.js";
import { handleRouterSpecsRequest, loadRouterSpecDirectory, ROUTERS_ROUTE, RouterSpecStore } from "./router_specs.js";
import { handlePrivateModeRequest, PRIVATE_MODE_ROUTE, PrivateMode } from "./private_mode.js";
import { SessionPinStore } from "./session_pin_store.js";
import { handleSubscriptionRequest, SubscriptionStore } from "./subscriptions/index.js";
import { providerBaseUrls } from "./subscriptions/resets.js";
import { refreshStaleUsage } from "./subscriptions/usage.js";

const SUBSCRIPTION_ROUTES = "/v1/organizations/current/credentials";
// The models Dari serves, which the Dari CLI's model picker offers.
const CANONICAL_MODELS_ROUTE = "/v1/canonical-models";
// This computer's Dari Link relay connection, for the menu bar app.
const DEVICE_STATUS_ROUTE = "/v1/device/status";
// How often a connected gateway reads idle plans' usage, so their meters move
// without a request here.
const IDLE_USAGE_INTERVAL_MS = 5 * 60_000;
// How long Activity and unsent outbox rows are kept, unless
// DARI_GATEWAY_RETENTION_DAYS says otherwise, and how often old ones go.
const DEFAULT_RETENTION_DAYS = 7;
const PRUNE_INTERVAL_MS = 60 * 60_000;

/**
 * Start a self-hosted Dari Gateway from environment variables:
 *
 * - `DARI_GATEWAY_KEYS` (required): comma-separated bearer keys clients use.
 * - `DARI_GATEWAY_CONFIG`: config file (providers, Dari Link). Unset,
 *   `dari-gateway.yaml` is read when present.
 * - `DARI_GATEWAY_ROUTERS_DIR`: a directory of router specs, read at startup:
 *   each `<id>.yaml` (or `.yml`) is router `<id>`. Unset, `routers/` beside the
 *   config file is read when present. Specs saved through
 *   `PUT /v1/routers/<id>` are served in place of a file's, and without either
 *   `default` serves the built-in default router.
 * - `DARI_GATEWAY_LOCAL_MODELS`: a directory the Dari CLI registers the models
 *   engines on this computer serve in (local_models.ts); every router lists
 *   them after its own models.
 * - `DARI_GATEWAY_PRIVATE_SESSIONS`: a directory the Dari CLI registers its
 *   launches with --private in (private_sessions.ts), on a gateway connected
 *   to hosted Dari.
 * - `DARI_GATEWAY_DB`: SQLite database for subscriptions, Dari Link grants,
 *   saved router specs, prefix-cache state, and Activity: each request's log
 *   row and its request and response bodies, none for a private request, as
 *   every request on a ZDR router is (default `dari-gateway.db`). It holds
 *   subscription tokens.
 * - `DARI_GATEWAY_RETENTION_DAYS`: how many days of Activity, and of requests
 *   waiting to sync to hosted Dari, the database keeps (default 7).
 * - `DARI_GATEWAY_ENCRYPTION_KEY`: encrypts the subscription tokens and API
 *   keys in the database (`openssl rand -base64 32`; see secret_box.ts for
 *   rotation). Unset, they are stored as they are, and the Dari Link approval
 *   page takes nobody's subscriptions or keys.
 * - `DARI_LINK_SESSION_SECRET`: signs the cookie that remembers a Dari Link
 *   approval page's user. Unset, each process makes its own, so a restart
 *   forgets who connected which plans.
 * - `DARI_AUTO_ROUTING_API_KEY`: choose among a router's models with Dari
 *   Auto Routing; without it, `dari/routing` serves the first listed model.
 * - `PORT` (default 8080), `DARI_GATEWAY_HOST` (default 127.0.0.1; the container
 *   image sets 0.0.0.0), and each provider's standard API key variable.
 * - `DARI_HOSTED_URL` and `DARI_HOSTED_API_KEY`: connect the gateway to hosted
 *   Dari (connected.ts), with `DARI_GATEWAY_ID`, `DARI_GATEWAY_NAME`, and
 *   `DARI_GATEWAY_ENCRYPTION_KEY`. It then serves the user's hosted routers on
 *   its own plans and then on hosted Dari, and syncs its requests there unless
 *   private mode is on (`/v1/gateway/private`); Dari Link and Activity are
 *   hosted's.
 * - `DARI_LINK_RELAY_URL` and `DARI_LINK_DEVICE_TOKEN` (a computer paired to
 *   Dari Link), with `DARI_GATEWAY_ID`; or a gateway connected to hosted Dari,
 *   which asks hosted for the relay: keep this computer's plans reachable by
 *   Dari Link apps through the relay (device_relay.ts).
 *   `DARI_GATEWAY_VERSION` names the build to it; `DARI_LINK_USER_EMAIL` is
 *   who paired it, for `/v1/device/status`.
 *
 * `options.credentialStore` keeps Dari Link users' plans and API keys in the
 * operator's own storage (credential_store.ts).
 */
export async function startSelfHostedGateway(
  env: Record<string, string> = process.env as Record<string, string>,
  options: SelfHostedGatewayOptions = {},
) {
  const hosted = hostedConnectionFromEnv(env);
  if (hosted !== null && options.credentialStore !== undefined) {
    throw new Error("A credential store is for a gateway that serves its own Dari Link, not one connected to hosted Dari.");
  }
  const gatewayKeys = (env.DARI_GATEWAY_KEYS ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
  if (gatewayKeys.length === 0) {
    throw new Error("Set DARI_GATEWAY_KEYS to the comma-separated keys clients authenticate with.");
  }
  const prepaidKey = env.DARI_GATEWAY_PREPAID_KEY?.trim();
  if (prepaidKey && (hosted || options.restrictedLink || gatewayKeys.includes(prepaidKey))) {
    throw new Error("Prepaid inference requires an unrestricted standalone gateway and a separate key outside DARI_GATEWAY_KEYS.");
  }
  const secrets = secretBoxFromEnv(env.DARI_GATEWAY_ENCRYPTION_KEY);
  let vault: LinkCredentialVault | null = null;
  if (options.credentialStore !== undefined) {
    if (secrets === null) {
      throw new Error("A credential store needs DARI_GATEWAY_ENCRYPTION_KEY (openssl rand -base64 32): it holds only encrypted credentials.");
    }
    vault = new LinkCredentialVault(options.credentialStore, secrets);
  }
  const restricted = options.restrictedLink;
  if (restricted && (vault || !secrets || !env.DARI_GATEWAY_DB || !env.DARI_GATEWAY_CONFIG || !env.DARI_LINK_SESSION_SECRET?.trim() || hosted || env.DARI_LINK_RELAY_URL
    || env.DARI_AUTO_ROUTING_API_KEY || (env.DARI_GATEWAY_HOST?.trim() || "127.0.0.1") !== "127.0.0.1"
    || restricted.issuer !== `http://127.0.0.1:${Number(env.PORT ?? "8080")}` || Number(env.PORT ?? "8080") === 0)) {
    throw new Error("Restricted Link needs an exact loopback issuer, fixed port, encryption and session secrets, without a relay or hosted routing.");
  }
  const retentionDays = retentionDaysFromEnv(env.DARI_GATEWAY_RETENTION_DAYS);
  const configPath = env.DARI_GATEWAY_CONFIG?.trim() || undefined;
  const config = await loadGatewayConfig(configPath);
  const namedRoutersDir = env.DARI_GATEWAY_ROUTERS_DIR?.trim();
  const routersDir = namedRoutersDir || join(dirname(configPath ?? DEFAULT_CONFIG_PATH), "routers");
  const specFiles = namedRoutersDir || existsSync(routersDir) ? await loadRouterSpecDirectory(routersDir) : undefined;
  const databasePath = env.DARI_GATEWAY_DB ?? "dari-gateway.db";
  const created = databasePath !== ":memory:" && !existsSync(databasePath);
  const db = new Database(databasePath, { create: true });
  if (created) chmodSync(databasePath, 0o600);
  db.exec("PRAGMA journal_mode = WAL");
  if (secrets === null) {
    console.warn(
      "dari-gateway stores subscription tokens unencrypted; set DARI_GATEWAY_ENCRYPTION_KEY (openssl rand -base64 32) to encrypt them",
    );
  }
  const prepaid = prepaidKey ? createPrepaidGateway({
    store: sqlitePrepaidStore(db),
    providerKey: env.DARI_GATEWAY_PREPAID_OPENAI_KEY,
    async authenticate(token) {
      if (gatewayKeyIndex([prepaidKey], token) === null) return null;
      // The database belongs to one tenant. Rotating its key must not reset the operation namespace.
      return { organizationId: SELF_HOSTED_ORGANIZATION_ID, apiKeyId: createHash("sha256").update(token).digest("hex") };
    },
  }) : null;
  const subscriptions = new SubscriptionStore(db, secrets, vault);
  const privateMode = new PrivateMode(db);
  // Plans marked private before private mode kept their requests out of
  // Activity; the gateway now keeps all of them out instead.
  if (subscriptions.clearLegacyPrivate()) privateMode.set(true);
  const prefixes = new PrefixStore(db);
  const sessionPins = new SessionPinStore(db);
  const routerSpecs = new RouterSpecStore(db, specFiles);
  migrateSavedModelLists(db, routerSpecs);
  const links = new SqliteLinkStore(db, secrets);
  await vault?.load(subscriptions, links);
  const activity = new ActivityStore(db);
  // Activity lists the routers served, so it follows each saved spec.
  const syncActivityRouters = () => activity.syncDirectory(
    SELF_HOSTED_ORGANIZATION_ID,
    routerSpecs.ids().map((id) => ({ id, zdr: routerSpecs.router(id)!.zdr })),
    gatewayKeys.length,
  );
  syncActivityRouters();
  // Pi's provider auth reads each provider's standard key variable, such as
  // OPENAI_API_KEY, from this environment only.
  const piModels = builtinModels({
    authContext: { env: async (name) => env[name], fileExists: async () => false },
  });

  const providerApiKey = async (provider: string) => (await piModels.getAuth(provider))?.auth.apiKey;
  const autoRoutingKey = hosted?.apiKey ?? env.DARI_AUTO_ROUTING_API_KEY?.trim();
  const sync = hosted === null ? null : new HostedSync(db, hosted, fetch);
  // The hosted router, read once a minute, for both serving and routing calls.
  const hostedRouter = hosted === null ? null : hostedRouters(hosted, fetch);
  const baseUrls = providerBaseUrls(config.providers);
  const platformDeps = {
    ...(restricted ? { restrictedClient: restricted.clientId } : {}),
    activity,
    config,
    routers: routerSpecs,
    gatewayKeys,
    subscriptions,
    links,
    prefixes,
    sessionPins,
    providerApiKey,
    autoRouting: Boolean(autoRoutingKey),
    ...(env.DARI_GATEWAY_LOCAL_MODELS?.trim() ? { localModels: env.DARI_GATEWAY_LOCAL_MODELS.trim() } : {}),
    env,
    fetch,
    ...(vault === null ? {} : { vault }),
  };
  const platform = hosted === null || sync === null || hostedRouter === null
    ? createSelfHostedPlatform(platformDeps)
    : createConnectedPlatform({ ...platformDeps, hosted, sync, hostedRouter });
  const restriction = restricted ? restrictLink(platform.link!, restricted, links, config) : null;
  if (restriction) platform.link = restriction.link;
  // A model without a credential is dropped at request time, so a missing key
  // would otherwise surface only as a 424 on the first request.
  const warnWithoutCredentials = async (routerId: string, router: RouterConfig) => {
    if (router.ordered) return;
    const missing = await providersWithoutCredentials({ config, subscriptions, providerApiKey, env }, router);
    if (missing.length > 0) {
      console.warn(
        "dari-gateway router has providers without credentials; their models are not served",
        JSON.stringify({ router: routerId, providers: missing }),
      );
    }
  };
  const served = routerSpecs.ids().map((routerId) => [routerId, routerSpecs.router(routerId)!] as const);
  // A connected gateway serves hosted routers, not these.
  if (hosted === null) for (const [routerId, router] of served) await warnWithoutCredentials(routerId, router);
  await checkConfiguredProviderKeys(config, served.map(([, router]) => router), (provider) =>
    configuredProviderApiKey({ config, providerApiKey, env }, provider));
  // A saved or removed spec changes what is served at once.
  const routersChanged = (routerId: string) => {
    syncActivityRouters();
    const router = routerSpecs.router(routerId);
    if (router !== undefined) void warnWithoutCredentials(routerId, router);
  };
  const selectorBackend: SelectorBackend = autoRoutingKey
    ? createAutoRoutingSelectorBackend({
        apiKey: autoRoutingKey,
        ...(hosted !== null
          ? { connectedGatewayUrl: hosted.url }
          : env.DARI_AUTO_ROUTING_URL ? { endpoint: env.DARI_AUTO_ROUTING_URL } : {}),
      })
    : createPrioritySelectorBackend();
  const routed = createGateway({ platform, selector: selectorBackend }).fetch;
  const gateway = hosted === null || sync === null || hostedRouter === null
    ? routed
    : connectedHandler({
      gateway: routed,
      gatewayKeys,
      hosted,
      hostedRouter,
      privateMode,
      ...(env.DARI_GATEWAY_PRIVATE_SESSIONS?.trim() ? { privateSessions: env.DARI_GATEWAY_PRIVATE_SESSIONS.trim() } : {}),
      fetch,
    });

  const subscriptionApi = (request: Request) => handleSubscriptionRequest(request, {
    store: subscriptions,
    fetch,
    baseUrls,
  });
  function serve(request: Request, plan: string, model: string, binding?: string) {
    const attemptKey = crypto.randomUUID();
    request.headers.set("authorization", `Bearer ${attemptKey}`);
    request.headers.set("x-api-key", attemptKey);
    const delegate = devicePlatform(platform, {
      attemptKey, subscriptions, resolver: { ...platformDeps, prefixHits: (args) => prefixes.hits(args) },
    }, plan, model, binding);
    return createGateway({ platform: delegate, selector: selectorBackend }).fetch(request);
  }
  const deviceId = hosted?.gatewayId ?? env.DARI_GATEWAY_ID?.trim();
  const relay = deviceRelayFromEnv(env, hosted);
  const deviceRelay = new DeviceRelay({
    relay,
    ...(env.DARI_GATEWAY_LOCAL_MODELS?.trim() ? { localModels: env.DARI_GATEWAY_LOCAL_MODELS.trim() } : {}),
    ...(env.DARI_LINK_USER_EMAIL?.trim() ? { userEmail: env.DARI_LINK_USER_EMAIL.trim() } : {}),
    gateway: {
      id: deviceId || null,
      name: hosted?.gatewayName ?? (env.DARI_GATEWAY_NAME?.trim() || hostName()),
      version: env.DARI_GATEWAY_VERSION?.trim() || "dev",
    },
    subscriptions,
    // Only this in-process handler accepts the key, for this one verified attempt.
    serve,
    manage: subscriptionApi,
  });

  // Subscriptions, model lists, and router specs are managed with any gateway
  // key; every other path is the gateway's own.
  const handler = async (request: Request): Promise<Response> => {
    if (prepaid && isPrepaidRequest(request)) return prepaid.fetch(request);
    const { pathname } = new URL(request.url);
    if (pathname === "/v1/link/local/responses") {
      if (restriction || hostname !== "127.0.0.1" || !deviceId || !relay || config.providers.chatgpt?.baseUrl) {
        return Response.json({ error: "local_chatgpt_disabled" }, { status: 403 });
      }
      return localChatGPTRequest(request, subscriptions, deviceId, serve);
    }
    if (restriction && pathname === "/v1/link/check" && request.method === "POST") return restriction.check(request);
    if (restriction && ["/v1/link/apps", "/v1/link/register"].includes(pathname)) {
      return Response.json({ error: "registration_closed" }, { status: 403 });
    }
    const manages = pathname === SUBSCRIPTION_ROUTES
      || pathname.startsWith(`${SUBSCRIPTION_ROUTES}/`)
      || pathname === "/v1/ordered-options"
      || pathname === CANONICAL_MODELS_ROUTE
      || ROUTER_MODELS_ROUTE.test(pathname)
      || ROUTERS_ROUTE.test(pathname)
      || pathname === PRIVATE_MODE_ROUTE
      || pathname === DEVICE_STATUS_ROUTE;
    if (!manages) return await gateway(request);
    if (restriction) return Response.json({ error: "management_disabled" }, { status: 403 });
    try {
      if (gatewayKeyIndex(gatewayKeys, bearerToken(request.headers)) === null) {
        throw new HttpError(401, "Missing or invalid gateway key.", "authentication_error");
      }
    } catch (error) {
      return errorResponse(error);
    }
    if (pathname === DEVICE_STATUS_ROUTE) {
      return request.method === "GET"
        ? Response.json(deviceRelay.status(), { headers: { "Cache-Control": "no-store" } })
        : errorResponse(new HttpError(405, "Method not allowed", "method_not_allowed"));
    }
    if (pathname === PRIVATE_MODE_ROUTE) return await handlePrivateModeRequest(request, privateMode).catch(errorResponse);
    if (pathname === "/v1/ordered-options" && request.method === "GET") {
      const name = new URL(request.url).searchParams.get("harness");
      const harness = CLIENT_HARNESSES.find((client): client is ClientHarness => client === name);
      return Response.json({ models: orderedOptions(subscriptions, harness) }, { headers: { "Cache-Control": "no-store" } });
    }
    if (pathname === CANONICAL_MODELS_ROUTE && request.method === "GET") {
      return Response.json({ data: CANONICAL_MODELS }, { headers: { "Cache-Control": "no-store" } });
    }
    return (await subscriptionApi(request))
      ?? (await handleRouterModelsRequest(request, { routerSpecs, changed: routersChanged }))
      ?? (await handleRouterSpecsRequest(request, { routerSpecs, changed: routersChanged }))
      ?? errorResponse(new HttpError(404, "Not found", "not_found"));
  };

  const port = Number(env.PORT ?? "8080");
  // Loopback unless DARI_GATEWAY_HOST says otherwise (see the doc comment).
  const hostname = (env.DARI_GATEWAY_HOST ?? "").trim() || "127.0.0.1";
  const server = startServer({ port, hostname, gateway: { fetch: handler } });
  console.info(
    "dari-gateway listening",
    JSON.stringify({
      hostname,
      // The bound port, so PORT=0 reports the port the OS assigned.
      port: server.port,
      routers: routerSpecs.ids(),
      // These serve router specs saved through the API.
      saved_routers: routerSpecs.savedIds(),
      auto_routing: autoRoutingKey ? "dari" : "priority",
      ...(hosted === null ? {} : { connected: { hosted_url: hosted.url, gateway_id: hosted.gatewayId } }),
    }),
  );
  if (env.DARI_SESSION_PORT_FILE) await Bun.write(env.DARI_SESSION_PORT_FILE, String(server.port));
  sync?.start();
  deviceRelay.start();
  // A batch at a time, so a large backlog never holds up requests.
  let closed = false;
  let pruned: Promise<void> | null = null;
  const prune = () => {
    pruned ??= (async () => {
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60_000);
      sync?.prune(cutoff);
      while (!closed && activity.prune(cutoff) > 0) await Bun.sleep(0);
    })().catch((error: unknown) => {
      console.error("Activity retention failed", error instanceof Error ? error.message : String(error));
    }).finally(() => {
      pruned = null;
    });
  };
  prune();
  const pruning = setInterval(prune, PRUNE_INTERVAL_MS);
  pruning.unref?.();
  const idleUsage = sync === null ? null : setInterval(() => {
    void refreshStaleUsage(subscriptions, { fetch, baseUrls });
  }, IDLE_USAGE_INTERVAL_MS);
  idleUsage?.unref?.();
  const request = env.DARI_GATEWAY_UPDATE_REQUEST;
  const cli = env.DARI_UPDATE_CLI;
  const checks = request && cli ? setInterval(() => checkForUpdate(cli, env), 60 * 60_000) : null;
  checks?.unref?.();
  async function yieldToUpdater() {
    // No requests remain, but idle keep-alive sockets can live indefinitely.
    // Bound both stops and the drain well inside the CLI's 20 second wait.
    try {
      stopBackgroundWork();
      await stopServerForShutdown(server, 2_000, 1_000, platform);
      await drainBackgroundTelemetryFor(5_000);
      db.close();
    } finally {
      process.exit(0);
    }
  }
  // pendingRequests includes streaming HTTP responses. Link requests arrive
  // on a separate socket. Stop both listeners in this same event-loop turn.
  const handoff = request ? setInterval(() => {
    if (!("pendingRequests" in server) || !claimUpdate(request, server.pendingRequests, () => deviceRelay.activeRequests())) return;
    void yieldToUpdater();
  }, 1_000) : null;
  handoff?.unref?.();
  function stopBackgroundWork() {
    closed = true;
    clearInterval(pruning);
    if (handoff) clearInterval(handoff);
    if (checks) clearInterval(checks);
    if (idleUsage !== null) clearInterval(idleUsage);
    sync?.stop();
    deviceRelay.stop();
  }
  const close = () => {
    stopBackgroundWork();
    db.close();
  };
  return {
    server,
    close,
    installShutdown: () => installShutdownHandlers(server, async () => close(), platform),
  };
}

/**
 * Where this computer's relay connection goes, and with what credential. A
 * paired computer has `DARI_LINK_RELAY_URL` and its device token, which wins
 * over a Dari key. A gateway connected to hosted Dari otherwise connects with
 * its Dari key, at `DARI_LINK_RELAY_URL` or the relay hosted Dari names
 * (`GET /v1/link/devices/relay`). Null for neither.
 */
function deviceRelayFromEnv(
  env: Record<string, string | undefined>,
  hosted: HostedConnection | null,
): { url: string | (() => Promise<string>); credential: string } | null {
  const url = env.DARI_LINK_RELAY_URL?.trim();
  const token = env.DARI_LINK_DEVICE_TOKEN?.trim();
  if (token) {
    if (!url) throw new Error("DARI_LINK_DEVICE_TOKEN needs DARI_LINK_RELAY_URL.");
    if (!hosted && !env.DARI_GATEWAY_ID?.trim()) throw new Error("DARI_LINK_DEVICE_TOKEN needs DARI_GATEWAY_ID.");
    return { url, credential: token };
  }
  if (hosted !== null) return { url: url || (() => hostedRelayUrl(hosted)), credential: hosted.apiKey };
  if (url) throw new Error("DARI_LINK_RELAY_URL needs DARI_LINK_DEVICE_TOKEN or a gateway connected to hosted Dari.");
  return null;
}

async function hostedRelayUrl(hosted: HostedConnection): Promise<string> {
  const response = await fetch(`${hosted.url}/v1/link/devices/relay`, {
    headers: { authorization: `Bearer ${hosted.apiKey}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { relay_url: relayUrl } = await response.json() as { relay_url?: unknown };
  if (typeof relayUrl !== "string" || !relayUrl) throw new Error("hosted Dari named no relay");
  return relayUrl;
}

/** DARI_GATEWAY_RETENTION_DAYS as a whole number of days; unset, the default. */
function retentionDaysFromEnv(raw: string | undefined): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_RETENTION_DAYS;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(`DARI_GATEWAY_RETENTION_DAYS must be a whole number of days, at least 1; got ${JSON.stringify(raw)}.`);
  }
  return days;
}

/**
 * Check each provider API key the routers use before serving: a key its
 * provider rejects fails startup, and one no check could answer is reported.
 */
async function checkConfiguredProviderKeys(
  config: GatewayConfig,
  routers: readonly RouterConfig[],
  providerApiKey: (provider: string) => Promise<string | undefined>,
): Promise<void> {
  const providers = new Set(
    routers.flatMap((router) => router.ordered ? [] : allRouterModels(router).flatMap(keyProviders)),
  );
  const checks = await Promise.all([...providers].map(async (provider) => {
    const endpoint = config.providers[provider];
    // Endpoints configured without a key variable take no key.
    if (endpoint !== undefined && endpoint.apiKeyEnv === undefined) return null;
    const key = await providerApiKey(provider);
    if (key === undefined) return null;
    return { provider, ...(await checkProviderKey({ provider, key, ...(endpoint ? { endpoint } : {}), fetch })) };
  }));
  const rejected = checks.flatMap((check) => check?.result === "rejected" ? [`${check.provider} (${check.status})`] : []);
  if (rejected.length > 0) {
    throw new Error(
      `Provider API keys were rejected: ${rejected.join(", ")}. Fix or unset each key before starting the gateway.`,
    );
  }
  const unchecked = checks.flatMap((check) => check?.result === "unchecked" ? [check.provider] : []);
  if (unchecked.length > 0) {
    console.warn("dari-gateway could not check these provider API keys", JSON.stringify({ providers: unchecked }));
  }
}

export type SelfHostedGatewayOptions = {
  // Dedicated local integration tests only, with a loopback stand-in.
  restrictedLink?: RestrictedLink;
  // Where Dari Link users' plans and API keys are kept, in place of only the
  // gateway's database file.
  credentialStore?: CredentialStore;
};

/** Run the gateway as a process: the `dari-gateway` bin and compiled binary. */
export async function runSelfHostedGateway(options: SelfHostedGatewayOptions = {}): Promise<void> {
  // Startup errors are configuration mistakes: print the message, not a stack.
  const started = await startSelfHostedGateway(undefined, options).catch((error: unknown) => {
    console.error(`dari-gateway: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
  started.installShutdown();
}

if (import.meta.main) await runSelfHostedGateway();
