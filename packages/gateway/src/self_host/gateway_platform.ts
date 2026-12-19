import { activityError } from "../activity/params.js";
import { bearerToken } from "../http/auth.js";
import type { GatewayPlatform } from "../platform/platform.js";
import { SELF_HOSTED_BLOB_BUCKET, type ActivityStore } from "./activity_store.js";
import { configuredProviderApiKey, type GatewayConfig } from "./config.js";
import { gatewayKeyId, gatewayKeyIndex, SELF_HOSTED_ORGANIZATION_ID, SELF_HOSTED_USER_ID } from "./gateway_keys.js";
import { localEngine } from "./local_engine.js";
import { readLocalModels } from "./local_models.js";
import type { PrefixStore } from "./prefix_store.js";
import { createRouterPlatform, type RouterPlatformDeps } from "../sdk/router/platform.js";
import type { HostedConnection, RouterResolverDeps } from "../sdk/router/resolve.js";
import type { SessionPinStore } from "./session_pin_store.js";
import type { SubscriptionStore } from "./subscriptions/index.js";

/** What the Dari CLI's gateway runs on: its config, environment and SQLite stores. */
export type SelfHostedDeps = {
  activity: ActivityStore;
  config: GatewayConfig;
  // The router served for each id (router_specs.ts), or the hosted router
  // of a connected gateway.
  router: RouterResolverDeps["router"];
  gatewayKeys: readonly string[];
  subscriptions: SubscriptionStore;
  prefixes: PrefixStore;
  sessionPins: SessionPinStore;
  // The provider's API key from its standard environment variable.
  providerApiKey: (provider: string) => Promise<string | undefined>;
  autoRouting: boolean;
  env: Record<string, string | undefined>;
  fetch: RouterResolverDeps["fetch"];
  // Set on a gateway connected to hosted Dari (connected.ts).
  hosted?: HostedConnection;
  // A directory of the models engines on this computer serve (local_models.ts).
  localModels?: string;
};

/** The SDK's router platform dependencies, from the CLI's. */
export function routerPlatformDeps(deps: SelfHostedDeps): RouterPlatformDeps {
  const cli = deps.env.DARI_LOCAL_CLI;
  const { localModels } = deps;
  return {
    organizationId: SELF_HOSTED_ORGANIZATION_ID,
    userId: SELF_HOSTED_USER_ID,
    authenticate: (apiKey) => gatewayKeyId(deps.gatewayKeys, apiKey),
    router: deps.router,
    subscriptions: deps.subscriptions,
    providers: deps.config.providers,
    providerApiKey: (provider) => configuredProviderApiKey(deps, provider),
    autoRouting: deps.autoRouting,
    fetch: deps.fetch,
    ...(deps.hosted === undefined ? {} : { hosted: deps.hosted }),
    ...(localModels === undefined ? {} : { localModels: () => readLocalModels(localModels) }),
    ...(cli === undefined || process.platform === "win32" ? {} : { startLocalEngine: (model: string) => localEngine(cli, model) }),
    prefixes: deps.prefixes,
    sessionPins: deps.sessionPins,
    ...(deps.config.planConcurrency === undefined ? {} : { planConcurrency: deps.config.planConcurrency }),
  };
}

/**
 * The self-hosted platform: the SDK's router platform on router specs,
 * subscriptions, prefix-cache state and session pins in the gateway's SQLite
 * database, with Activity there too and one content-free log line per request.
 */
export function createSelfHostedPlatform(deps: SelfHostedDeps): GatewayPlatform {
  return {
    ...createRouterPlatform(routerPlatformDeps(deps)),
    recordRequest(record) {
      if (!record.private && record.row.zdr !== true) {
        console.info("routing request", JSON.stringify(record.summary));
        try {
          deps.activity.record(record.row);
        } catch (error) {
          console.error("activity record failed", error instanceof Error ? error.message : String(error));
        }
      }
    },
    // Any gateway key reads the gateway's Activity, as the one organization
    // it serves (`current`).
    activity: {
      db: deps.activity.reads,
      saveSessionGitEvents: (write) => deps.activity.saveSessionGitEvents(write),
      async authorize(request, organizationRef) {
        let key: string;
        try {
          key = bearerToken(request.headers);
        } catch {
          throw activityError(401, "Missing or invalid API key");
        }
        if (gatewayKeyIndex(deps.gatewayKeys, key) === null) throw activityError(401, "Missing or invalid API key");
        if (organizationRef !== "current" && organizationRef !== SELF_HOSTED_ORGANIZATION_ID) {
          throw activityError(404, `Unknown organization ${organizationRef}.`);
        }
        return { organizationId: SELF_HOSTED_ORGANIZATION_ID };
      },
      async readBlob(bucket, key) {
        return bucket === SELF_HOSTED_BLOB_BUCKET ? deps.activity.readBlob(key) : null;
      },
      async importRequest({ organizationId }, report) {
        return deps.activity.importRequest(organizationId, report);
      },
    },
  };
}
