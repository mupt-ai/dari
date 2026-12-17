/* Serving a Dari Link request on one plan of this computer, which came over
   the device relay (device_relay.ts). Hosted Dari chose the plan; this gateway
   serves exactly that plan, with no router, no API key, no hosted Dari
   fallback, and no Activity. */

import { HttpError } from "../http/errors.js";
import type { ActiveLinkGrant } from "../link/grants.js";
import type { GatewayPlatform } from "../platform/platform.js";
import { resolveSelfHostedRouter, type SelfHostedResolverDeps } from "./resolve.js";
import { refreshRefusedToken } from "./subscriptions/access.js";
import type { SubscriptionStore } from "./subscriptions/index.js";

// A relayed request's grant, so the runtime serves it as a Link request: a
// named model, on its plans only.
const GRANT_PREFIX = "device:";

/** The grant of a request that must be served on exactly this local plan. */
export function deviceGrant({ plan, model }: { plan: string; model: string }): ActiveLinkGrant {
  return {
    id: `${GRANT_PREFIX}${plan}`, clientId: "device", credentialIds: new Set([plan]),
    pins: [{ model, thinking: null }], budget: [], limits: [],
  };
}

/** Only installed in the async scope of a paired relay attempt. */
export function devicePlatform(
  platform: GatewayPlatform,
  deps: { attemptKey: string; resolver: SelfHostedResolverDeps; subscriptions: SubscriptionStore },
  plan: string,
  model: string,
  binding?: string,
): GatewayPlatform {
  return {
    // Allowlist shared runtime services. Never inherit account selection,
    // Activity, or any owner-side accounting callback from a connected host.
    ...(platform.planConcurrency === undefined ? {} : { planConcurrency: platform.planConcurrency }),
    writePrefixState: platform.writePrefixState,
    writePendingLease: platform.writePendingLease,
    readSessionPin: platform.readSessionPin,
    writeSessionPin: platform.writeSessionPin,
    captureRequestError: platform.captureRequestError,
    captureOperationalError: platform.captureOperationalError,
    async recordSubscriptionUsage(report) {
      if (report.credentialId === plan) deps.subscriptions.recordUsage(plan, report.usage);
    },
    async resolveRouter(request) {
      if (request.apiKey !== deps.attemptKey) {
        throw new HttpError(403, "Invalid device attempt.", "permission_denied");
      }
      const { hosted: _, ...local } = deps.resolver;
      return resolveSelfHostedRouter({ ...local, devicePlan: { plan, model, ...(binding && { binding }) } }, request);
    },
    async markSubscriptionUnavailable(hold) {
      if (hold.credentialId !== plan) return false;
      if (hold.limit.model !== undefined) {
        deps.subscriptions.holdModel(plan, hold.limit.model, hold.limit.resetsAt, hold.limit.reason);
        return false;
      }
      // A refused access token is refreshed for the plan's next request.
      if (hold.signInRefused && await refreshRefusedToken(deps.subscriptions, plan, { fetch: deps.resolver.fetch })) {
        return false;
      }
      deps.subscriptions.markUnavailable(plan, hold.limit.resetsAt, hold.limit.reason);
      return false;
    },
    async recordUsage() {
      throw new Error("A delegated attempt cannot spend managed credits.");
    },
    // The owner records usage from the response, even on a private request.
    // Never enqueue Activity or charge a local grant, including on failure.
    recordRequest() {},
  };
}
