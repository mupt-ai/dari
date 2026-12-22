#!/usr/bin/env bun
import { localChatGPTRequest } from "./local_chatgpt.js";
import { chmodSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname as hostName } from "node:os";
import { Database } from "bun:sqlite";
import { builtinModels } from "@mupt-ai/pi-ai/providers/all";

import { bearerToken } from "../http/auth.js";
import { errorResponse, HttpError } from "../http/errors.js";
import { createRequestHandler } from "../http/handler.js";
import { installShutdownHandlers, startServer, stopServerForShutdown } from "../http/serve.js";
import { createAutoRoutingSelectorBackend } from "../strategies/auto_routing_selector.js";
import { createPrioritySelectorBackend } from "../strategies/priority_selector.js";
import type { SelectorBackend } from "../strategies/routing.js";
import { ActivityStore } from "./activity_store.js";
import { checkForUpdate, claimUpdate, limitStart, takeOver } from "./updates.js";
import { drainBackgroundTelemetryFor } from "../telemetry/background.js";
import { DeviceRelay } from "./device_relay.js";
import { serveDevicePlan } from "./device_plan.js";
import { CLIENT_HARNESSES, type ClientHarness } from "../harnesses/index.js";
import { connectedHandler, createConnectedPlatform, hostedConnectionFromEnv, hostedRouters, type HostedConnection } from "./connected.js";
import { HostedSync } from "./hosted_sync.js";
import { createSelfHostedPlatform } from "./gateway_platform.js";
import { checkProviderKey } from "../providers/key_check.js";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { allRouterModels, keyProviders, type RouterConfig } from "../router_spec.js";
import { configuredProviderApiKey, loadGatewayConfig, type GatewayConfig } from "./config.js";
import { gatewayKeyIndex, SELF_HOSTED_ORGANIZATION_ID } from "./gateway_keys.js";
import { providersWithoutCredentials } from "../sdk/router/resolve.js";
import { secretBoxFromEnv } from "./secret_box.js";
import { PrefixStore } from "./prefix_store.js";
import { handleRouterSpecsRequest, loadRouterSpecDirectory, ROUTERS_ROUTE, RouterSpecStore } from "./router_specs.js";
import { handlePrivateModeRequest, PRIVATE_MODE_ROUTE, PrivateMode } from "./private_mode.js";
import { SessionPinStore } from "./session_pin_store.js";
import { handleSubscriptionRequest, SubscriptionStore } from "./subscriptions/index.js";
import { providerBaseUrls } from "../sdk/plans/resets.js";
import { refreshStaleUsage } from "../sdk/plans/usage.js";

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
// How often a gateway looks for the one that replaces it.
const HANDOVER_CHECK_MS = 250;
// A replaced gateway finishes its requests however long they stream, short of
// one that never ends.
const HANDOVER_LIMIT_MS = 60 * 60_000;

type RuntimeSettings = {
  gatewayKeys: string[];
  databasePath: string;
  port: number;
};

export async function startServerRuntime(
  env: Record<string, string>,
  { gatewayKeys, databasePath, port }: RuntimeSettings,
) {
  const updateRequest = env.DARI_GATEWAY_UPDATE_REQUEST;
  const replaces = env.DARI_GATEWAY_REPLACES;
  const ready = replaces ? limitStart() : null;
  const hosted = hostedConnectionFromEnv(env);
  const secrets = secretBoxFromEnv(env.DARI_GATEWAY_ENCRYPTION_KEY);
  const retentionDays = retentionDaysFromEnv(env.DARI_GATEWAY_RETENTION_DAYS);
  const configPath = env.DARI_GATEWAY_CONFIG?.trim() || undefined;
  const config = await loadGatewayConfig(configPath);
  const routersDir = join(dirname(configPath ?? databasePath), "routers");
  const specFiles = existsSync(routersDir) ? await loadRouterSpecDirectory(routersDir) : undefined;
  const created = databasePath !== ":memory:" && !existsSync(databasePath);
  const db = new Database(databasePath, { create: true });
  if (created) chmodSync(databasePath, 0o600);
  // The gateway this one replaces finishes its requests on the same database,
  // so a schema change must leave the version before it able to write.
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  if (secrets === null) {
    console.warn(
      "dari-gateway stores subscription tokens unencrypted; set DARI_GATEWAY_ENCRYPTION_KEY (openssl rand -base64 32) to encrypt them",
    );
  }
  const subscriptions = new SubscriptionStore(db, secrets);
  const privateMode = new PrivateMode(db);
  // Plans marked private before private mode kept their requests out of
  // Activity; the gateway now keeps all of them out instead.
  if (subscriptions.clearLegacyPrivate()) privateMode.set(true);
  const prefixes = new PrefixStore(db);
  const sessionPins = new SessionPinStore(db);
  const routerSpecs = new RouterSpecStore(db, specFiles);
  const activity = new ActivityStore(db);
  // Activity lists the routers served, so it follows each saved spec.
  const syncActivityRouters = () => activity.syncDirectory(
    SELF_HOSTED_ORGANIZATION_ID,
    routerSpecs.ids().map((id) => ({ id, private: routerSpecs.router(id)!.zdr })),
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
    activity,
    config,
    router: (routerId: string) => routerSpecs.router(routerId),
    gatewayKeys,
    subscriptions,
    prefixes,
    sessionPins,
    providerApiKey,
    autoRouting: Boolean(autoRoutingKey),
    ...(env.DARI_GATEWAY_LOCAL_MODELS?.trim() ? { localModels: env.DARI_GATEWAY_LOCAL_MODELS.trim() } : {}),
    env,
    fetch,
  };
  const platform = hosted === null || sync === null || hostedRouter === null
    ? createSelfHostedPlatform(platformDeps)
    : createConnectedPlatform({ ...platformDeps, hosted, sync, hostedRouter });
  // A model without a credential is dropped at request time, so a missing key
  // would otherwise surface only as a 424 on the first request.
  const warnWithoutCredentials = async (routerId: string, router: RouterConfig) => {
    const missing = await providersWithoutCredentials({ subscriptions, providerApiKey: (provider) => configuredProviderApiKey({ config, providerApiKey, env }, provider) }, router);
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
  const routed = createRequestHandler({ platform, selectorBackend });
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
  const serve = (request: Request, plan: string, model: string, binding?: string) => serveDevicePlan({
    subscriptions, fetch, providers: config.providers,
    ...(platformDeps.localModels === undefined ? {} : { localModels: platformDeps.localModels }),
    ...(config.planConcurrency === undefined ? {} : { planConcurrency: config.planConcurrency }),
  }, request, plan, model, binding);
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
    const { pathname } = new URL(request.url);
    if (pathname === "/v1/link/local/responses") {
      if (!deviceId || !relay || config.providers.chatgpt?.baseUrl) {
        return Response.json({ error: "local_chatgpt_disabled" }, { status: 403 });
      }
      return localChatGPTRequest(request, subscriptions, deviceId, serve);
    }
    const manages = pathname === SUBSCRIPTION_ROUTES
      || pathname.startsWith(`${SUBSCRIPTION_ROUTES}/`)
      || pathname === CANONICAL_MODELS_ROUTE
      || ROUTERS_ROUTE.test(pathname)
      || pathname === PRIVATE_MODE_ROUTE
      || pathname === DEVICE_STATUS_ROUTE;
    if (!manages) return await gateway(request);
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
    if (pathname === CANONICAL_MODELS_ROUTE && request.method === "GET") {
      return Response.json({ data: CANONICAL_MODELS }, { headers: { "Cache-Control": "no-store" } });
    }
    return (await subscriptionApi(request))
      ?? (await handleRouterSpecsRequest(request, { routerSpecs, changed: routersChanged }))
      ?? errorResponse(new HttpError(404, "Not found", "not_found"));
  };

  const hostname = "127.0.0.1";
  let leaving = false;
  const listen = () => startServer({
    port,
    hostname,
    gateway: {
      async fetch(request) {
        const response = await handler(request);
        // An agent's next call opens a connection, which the new gateway has.
        if (leaving) response.headers.set("connection", "close");
        return response;
      },
    },
  });
  ready?.();
  const server = updateRequest && replaces ? await takeOver(updateRequest, replaces, listen) : listen();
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
  // The CLI replaces a gateway that names itself here without waiting for it to
  // be idle.
  if (updateRequest) await Bun.write(`${updateRequest}.now`, String(process.pid));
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
  const cli = env.DARI_UPDATE_CLI;
  const checks = updateRequest && cli ? setInterval(() => checkForUpdate(cli, env), 60 * 60_000) : null;
  checks?.unref?.();
  const busy = () => ("pendingRequests" in server && server.pendingRequests > 0) || deviceRelay.activeRequests() > 0;
  // Leaves the port to the gateway replacing this one, finishes the requests
  // already here, and exits.
  async function handOver() {
    const deadline = Date.now() + HANDOVER_LIMIT_MS;
    try {
      leaving = true;
      void server.stop(false);
      stopBackgroundWork();
      deviceRelay.leave();
      do {
        while (busy() && Date.now() < deadline) await Bun.sleep(100);
        // An agent may still send its next call on a connection it kept open:
        // they go first, then whatever arrived just before.
        if ("closeIdleConnections" in server) server.closeIdleConnections();
        await Bun.sleep(100);
      } while (busy() && Date.now() < deadline);
      deviceRelay.stop();
      await stopServerForShutdown(server, 2_000, 1_000, platform);
      await drainBackgroundTelemetryFor(5_000);
      db.close();
    } finally {
      process.exit(0);
    }
  }
  const handover = updateRequest ? setInterval(() => {
    if (!deviceRelay.connecting() && claimUpdate(updateRequest, () => !busy())) void handOver();
  }, HANDOVER_CHECK_MS) : null;
  handover?.unref?.();
  function stopBackgroundWork() {
    closed = true;
    clearInterval(pruning);
    if (handover) clearInterval(handover);
    if (checks) clearInterval(checks);
    if (idleUsage !== null) clearInterval(idleUsage);
    sync?.stop();
  }
  const close = () => {
    stopBackgroundWork();
    deviceRelay.stop();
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
    routers.flatMap((router) => allRouterModels(router).flatMap(keyProviders)),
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

export async function runRuntime(start: Promise<Awaited<ReturnType<typeof startServerRuntime>>>): Promise<void> {
  const started = await start.catch((error: unknown) => {
    console.error(`dari-gateway: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
  started.installShutdown();
}
