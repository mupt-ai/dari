/* Serving a Dari Link request on one plan of this computer, which came over
   the device relay (device_relay.ts). Hosted Dari chose the plan; this gateway
   serves exactly that plan, with no router, no API key, no hosted Dari
   fallback, and no Activity. */

import { randomBytes, timingSafeEqual } from "node:crypto";

import type { ActiveLinkGrant } from "../link/grants.js";
import type { GatewayPlatform } from "../platform/platform.js";
import { resolveSelfHostedRouter, type SelfHostedResolverDeps } from "./resolve.js";
import { refreshRefusedToken } from "./subscriptions/access.js";
import type { SubscriptionStore } from "./subscriptions/index.js";

// A relayed request's grant, so the runtime serves it as a Link request: a
// named model, on its plans only.
const GRANT_PREFIX = "device:";

/** The grant of a request that must be served on exactly this local plan. */
export function deviceGrant(planId: string): ActiveLinkGrant {
  return { id: `${GRANT_PREFIX}${planId}`, clientId: "device", credentialIds: new Set([planId]), budget: [], limits: [] };
}

function devicePlanOf(grantId: string | undefined): string | null {
  return grantId?.startsWith(GRANT_PREFIX) ? grantId.slice(GRANT_PREFIX.length) : null;
}

/**
 * The keys of requests the relay hands the gateway in process. The secret
 * exists only in this process, so no request that arrives over the network
 * can name a plan to serve: a header is never trusted, only a key it cannot
 * make.
 */
export type DeviceKeys = {
  /** The key the relay gives a request that is for this local plan. */
  issue(planId: string): string;
  /** The plan a key was issued for; null for any other key. */
  planOf(key: string): string | null;
};

export function deviceKeys(): DeviceKeys {
  const secret = randomBytes(24).toString("base64url");
  const prefix = `dvc_${secret}.`;
  return {
    issue: (planId) => `${prefix}${planId}`,
    planOf(key) {
      if (key.length <= prefix.length) return null;
      const head = Buffer.from(key.slice(0, prefix.length));
      const expected = Buffer.from(prefix);
      return head.length === expected.length && timingSafeEqual(head, expected) ? key.slice(prefix.length) : null;
    },
  };
}

/**
 * The platform, serving a relayed request on its one plan and anything else as
 * `platform` does.
 */
export function withDevicePlans(
  platform: GatewayPlatform,
  deps: { keys: DeviceKeys; resolver: SelfHostedResolverDeps; subscriptions: SubscriptionStore },
): GatewayPlatform {
  return {
    ...platform,
    resolveRouter(request) {
      const devicePlan = deps.keys.planOf(request.apiKey);
      if (devicePlan === null) return platform.resolveRouter(request);
      // Not the hosted connection: hosted Dari already chose this computer.
      const { hosted: _, ...local } = deps.resolver;
      return resolveSelfHostedRouter({ ...local, devicePlan }, request);
    },
    // The one plan has no other to move to: a limit only holds it.
    async markSubscriptionUnavailable(hold) {
      if (devicePlanOf(hold.linkGrantId) === null || hold.credentialId === undefined) {
        return await platform.markSubscriptionUnavailable?.(hold) ?? false;
      }
      if (hold.limit.model !== undefined) {
        return deps.subscriptions.holdModel(hold.credentialId, hold.limit.model, hold.limit.resetsAt, hold.limit.reason);
      }
      // A refused access token is refreshed for the plan's next request.
      if (hold.signInRefused && await refreshRefusedToken(deps.subscriptions, hold.credentialId, { fetch: deps.resolver.fetch })) {
        return false;
      }
      deps.subscriptions.markUnavailable(hold.credentialId, hold.limit.resetsAt, hold.limit.reason);
      return false;
    },
    async nextSubscription(request) {
      return devicePlanOf(request.linkGrantId) === null ? await platform.nextSubscription?.(request) : undefined;
    },
    recordRequest(record) {
      // Hosted Dari records the request; nothing here syncs or stores it.
      if (devicePlanOf(record.link?.grantId) === null) platform.recordRequest(record);
      else console.info("device request", JSON.stringify(record.summary));
    },
  };
}
