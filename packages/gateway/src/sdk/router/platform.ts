import { errorCode } from "../../http/errors.js";
import type { GatewayPlatform, PendingLeaseWrite, PrefixStateWrite, SessionPin, SessionPinKey } from "../../platform/platform.js";
import { subscriptionOAuthProviderFor } from "../../providers/subscription_limits.js";
import { resolveRouter, type RouterResolverDeps } from "./resolve.js";
import { isChatGPTSignIn } from "../oauth.js";
import { planAccount } from "../plans/store.js";
import { refreshedAccessToken, refreshRefusedToken } from "../plans/access.js";
import { hasBankedResets, providerBaseUrls, recoverHeldPlans } from "../plans/resets.js";

/** The prefix-cache evidence the gateway remembers between requests. */
export type PrefixMemory = {
  hits: RouterResolverDeps["prefixHits"];
  write(write: PrefixStateWrite): unknown;
  writePendingLease(write: PendingLeaseWrite, zdr: boolean): unknown;
};

/** The session pins the gateway remembers between requests. */
export type SessionPins = {
  read(key: SessionPinKey): SessionPin | null;
  write(write: SessionPinKey & SessionPin): unknown;
};

export type RouterPlatformDeps = Omit<RouterResolverDeps, "prefixHits"> & {
  prefixes: PrefixMemory;
  sessionPins: SessionPins;
  planConcurrency?: GatewayPlatform["planConcurrency"];
};

/**
 * The platform behind a routed gateway: routers resolved with
 * resolveRouter, plans served and held, and routing memory (prefix leases,
 * session pins). The embedder adds what records requests (`recordRequest`)
 * and any Activity.
 */
export function createRouterPlatform(deps: RouterPlatformDeps): Omit<GatewayPlatform, "recordRequest" | "activity"> {
  const resolver: RouterResolverDeps = { ...deps, prefixHits: (args) => deps.prefixes.hits(args) };
  return {
    ...(deps.planConcurrency === undefined ? {} : { planConcurrency: deps.planConcurrency }),
    resolveRouter: (request) => resolveRouter(resolver, request),
    writePrefixState: async (write) => {
      deps.prefixes.write(write);
    },
    writePendingLease: async (write) => {
      deps.prefixes.writePendingLease(write, (await deps.router(write.router_id))?.zdr ?? false);
    },
    readSessionPin: async (key) => deps.sessionPins.read(key),
    writeSessionPin: async (write) => {
      deps.sessionPins.write(write);
    },
    recordSubscriptionUsage: async (report) => {
      deps.subscriptions.recordUsage(report.credentialId, report.usage);
    },
    async nextSubscription(request) {
      const plan = subscriptionOAuthProviderFor(request.provider, "subscription");
      let only: Set<string> | undefined;
      if (plan === "openai_codex") {
        // The retry is built for one sign-in's endpoint, OpenAI's API or the
        // Codex backend, so only a plan signed in the same way can take it over.
        const pool = deps.subscriptions.list(plan);
        only = new Set(pool.filter((credential) => isChatGPTSignIn(credential.refreshToken) === (request.provider === "openai"))
          .map((credential) => credential.id));
      }
      const next = plan === null
        ? null
        : deps.subscriptions.selectCredential(plan, request.conversationId, new Date(), only, request.model);
      if (next === null) return undefined;
      return {
        credentialId: next.id,
        ...planAccount(next),
        ...(next.accountId === null ? {} : { accountId: next.accountId }),
        apiKey: await refreshedAccessToken(deps.subscriptions, next, { fetch: deps.fetch }),
      };
    },
    async markSubscriptionUnavailable({ credentialId, limit, sources, resetMinHours, signInRefused }) {
      if (credentialId === undefined) return false;
      if (limit.model !== undefined) {
        return deps.subscriptions.holdModel(credentialId, limit.model, limit.resetsAt, limit.reason);
      }
      // Claude's organization policy cannot be fixed by refreshing a token or spending a reset.
      if (signInRefused && limit.oauthProvider === "anthropic_claude_code") {
        // The sign-in itself is still valid; only the current hold should block resets.
        return deps.subscriptions.markUnavailable(credentialId, limit.resetsAt, limit.reason);
      }
      // A refused access token may only need a refresh: the plan then serves
      // the retry on its new token, unheld.
      if (signInRefused && await refreshRefusedToken(deps.subscriptions, credentialId, { fetch: deps.fetch })) return true;
      const another = deps.subscriptions.markUnavailable(credentialId, limit.resetsAt, limit.reason);
      // The owner's plans may come back early: from the provider's own
      // report, or by spending a banked reset (resets.ts).
      const held = deps.subscriptions.get(credentialId);
      if (held === null || held.owner !== null || !hasBankedResets(held)) return another;
      if (held.provider === "anthropic_claude_code" && another) return another;
      return await recoverHeldPlans({
        store: deps.subscriptions,
        fetch: deps.fetch,
        baseUrls: providerBaseUrls(deps.providers),
      }, held, { sources, resetMinHours });
    },
    async recordUsage() {
      // Resolution never reports a "managed" key source here.
      throw new Error("This gateway has no managed provider keys to account.");
    },
    captureRequestError(error, context) {
      if (context.status < 500) return;
      console.error(
        "routing request error",
        JSON.stringify({
          router_id: context.routerId,
          request_id: context.requestId ?? null,
          source_protocol: context.sourceProtocol,
          status: context.status,
          error_code: errorCode(error, "internal_error"),
        }),
      );
    },
    captureOperationalError(error, context) {
      console.error(
        "gateway operational error",
        JSON.stringify({
          code: context.code,
          request_id: context.requestId ?? null,
          router_id: context.routerId ?? null,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    },
  };
}
