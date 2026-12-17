/* Dari Link on the self-hosted gateway: users are subjects the approval page
   remembers in a signed cookie, what they share is the API keys they add and
   the plans they connect (of the kinds the config's `link.plans` lists, which
   the gateway then keeps), and a gateway key manages every grant. */

import { randomBytes, randomUUID } from "node:crypto";

import { HttpError } from "../http/errors.js";
import { linkHash } from "./grants.js";
import type { BoundChildPlan, LinkChildPlan, LinkKeeps, LinkPlatform, LinkSubscription } from "./contracts.js";
import { checkProviderKey } from "../providers/key_check.js";
import { subscriptionUsageFromWindows, type SubscriptionUsage } from "../providers/subscription_limits.js";
import { gatewayKeyIndex, type SelfHostedResolverDeps } from "../self_host/resolve.js";
import {
  SubscriptionAccountConnectedError,
  SubscriptionOAuthInputError,
  SubscriptionOAuthProviderError,
  completeOAuth,
  isApprovalPending,
  startOAuth,
  type SubscriptionCredential,
} from "../self_host/subscriptions/index.js";
import { SUBSCRIPTION_PLAN_LABELS } from "./errors.js";
import { linkCompleteThrough } from "./in_flight.js";
import { LINK_KEY_PROVIDERS, linkKeyProviderName } from "./key_providers.js";
import { linkPlatform } from "./service.js";
import type { LinkApiKey, LinkAppCredential } from "./sqlite_store.js";

type LinkDeps = Pick<SelfHostedResolverDeps, "gatewayKeys" | "subscriptions" | "links" | "env" | "config" | "fetch" | "vault">;

// A user of the approval page adds their own API keys and connects their own
// plans there, which serve only the grants they approve; a gateway key
// manages every grant, and apps register with one or openly.
export function selfHostedLink(deps: LinkDeps): LinkPlatform {
  // A provider the operator points at its own endpoint takes users' keys only
  // when that endpoint takes a key too: one without (a proxy that adds its own
  // credential) would serve anyone's "key" on the operator's account.
  const keyProviders = LINK_KEY_PROVIDERS.filter((provider) => {
    const endpoint = deps.config.providers[provider.id];
    return endpoint === undefined || endpoint.apiKeyEnv !== undefined;
  });
  const planKinds = deps.config.link?.plans ?? [];
  const keeps: LinkKeeps = {
    ...Object.fromEntries(planKinds.map((kind) => [kind, ["dari", "app"] as const])),
    api_key: ["dari", "app"] as const,
  };
  const requireGatewayKey = (apiKey: string) => {
    if (gatewayKeyIndex(deps.gatewayKeys, apiKey) === null) {
      throw new HttpError(401, "Missing or invalid gateway key.", "authentication_error");
    }
  };
  // The cookie that remembers an approval page's user is signed with
  // DARI_LINK_SESSION_SECRET; without it a process signs with a secret of its
  // own, and a restart forgets who connected which plans.
  const sessionSecret = deps.env.DARI_LINK_SESSION_SECRET?.trim() || randomBytes(32).toString("base64url");
  // Other people's plans and keys are taken only by a gateway that encrypts
  // what it stores.
  const requireEncryption = () => {
    if (!deps.subscriptions.encrypted) {
      throw new HttpError(
        503,
        "This gateway cannot keep plans or API keys safely yet. Its operator must set DARI_GATEWAY_ENCRYPTION_KEY.",
        "link_not_configured",
      );
    }
  };
  const newSubject = () => `lu_${randomUUID().replaceAll("-", "")}`;
  const link = linkPlatform(deps.links, {
    httpRedirectHosts: deps.config.link?.allowHttpRedirectHosts ?? [],
    // A self-hosted gateway's operator owns its apps; registration stays open.
    openRegistration: true,
    sessionSecret: () => sessionSecret,
    keyProviders,
    async registerApp(app, apiKey) {
      if (apiKey !== undefined) requireGatewayKey(apiKey);
      deps.links.addApp(app);
    },
    async manager(apiKey) {
      requireGatewayKey(apiKey);
      return null;
    },
    completeThrough: (grantId) => linkCompleteThrough(grantId).toISOString(),
    async plans(subject) {
      return [
        ...deps.subscriptions.owned(subject).map(linkSubscription),
        ...deps.links.keys(subject).map(linkKey),
        ...deps.links.appCredentials(subject).map(linkAppSubscription),
      ];
    },
    plansWithIds: async (ids) => linkPlansWithIds(deps, ids),
    async addKey(subject, provider, apiKey, options) {
      requireEncryption();
      const name = keyProviders.find((candidate) => candidate.id === provider)!.name;
      const check = await checkProviderKey({
        provider,
        key: apiKey,
        ...(deps.config.providers[provider] ? { endpoint: deps.config.providers[provider] } : {}),
        fetch: deps.fetch as typeof fetch,
      });
      if (check.result === "rejected") {
        throw new HttpError(400, `${name} did not accept that key. Check it and try again.`, "invalid_request");
      }
      const owner = subject ?? newSubject();
      if (options.keep === "app") {
        if (options.clientId === null) {
          throw new HttpError(400, "App-kept API keys require an app.", "invalid_request");
        }
        const added = deps.links.addAppCredential({
          subject: owner,
          appClientId: options.clientId,
          kind: "api_key",
          apiKeyProvider: provider,
          name,
          label: `Key ending ${apiKey.slice(-4)}`,
          accountEmail: null,
          accountId: null,
          secret: { kind: "api_key", provider, key: apiKey },
        });
        return { subject: owner, credentialId: added.id };
      }
      const before = deps.links.keys(owner).find((key) => key.provider === provider);
      const added = deps.links.addKey(owner, provider, apiKey);
      try {
        await deps.vault?.saveKey(added, before ?? null);
      } catch (error) {
        // A key the credential store did not take is not added here either.
        if (before === undefined) deps.links.removeKey(owner, added.id);
        else deps.links.addKey(owner, provider, before.apiKey);
        throw error;
      }
      return { subject: owner, credentialId: added.id };
    },
    oauthFetch: deps.fetch,
    keeps,
    // A ChatGPT plan signs in with Codex's sign-in whatever the app chose:
    // Sign in with ChatGPT returns to the user's own computer, not to a
    // gateway elsewhere.
    async startConnect(kind, subject, options) {
      requireEncryption();
      let authorization;
      try {
        authorization = await startOAuth(kind, { fetch: deps.fetch });
      } catch (error) {
        if (error instanceof SubscriptionOAuthProviderError) {
          throw new HttpError(502, "The provider did not start a sign-in.", "provider_error");
        }
        throw error;
      }
      // A Link sign-in's owner is set; one with none is the gateway owner's.
      // A user without a subject yet becomes this one when it completes.
      const session = deps.subscriptions.createSession({
        provider: kind,
        flow: {
          ...authorization.flow,
          __link_keep: options.keep,
          ...(options.clientId === null ? {} : { __link_app_client_id: options.clientId }),
        },
        credentialName: null,
        owner: subject ?? newSubject(),
        expiresAt: authorization.expiresAt,
      });
      return { session: session.token, authorizationUrl: authorization.authorizationUrl, userCode: authorization.userCode };
    },
    async completeConnect(subject, token, authorizationResponse) {
      const session = deps.subscriptions.getSession(token);
      if (session === null || session.owner === null || !planKinds.includes(session.provider) || session.expiresAt <= new Date()) {
        throw new HttpError(400, "That sign-in ended. Start again.", "invalid_request");
      }
      let tokens;
      try {
        tokens = await completeOAuth(session.provider, session.flow, authorizationResponse, { fetch: deps.fetch });
      } catch (error) {
        if (error instanceof SubscriptionOAuthInputError) {
          // The provider still waits on the user to approve its code.
          if (isApprovalPending(error.message)) return null;
          throw new HttpError(400, error.message, "invalid_request");
        }
        if (error instanceof SubscriptionOAuthProviderError) {
          throw new HttpError(400, "The provider did not accept that sign-in. Try again.", "invalid_request");
        }
        throw error;
      }
      const owner = subject ?? session.owner;
      if (session.flow.__link_keep === "app") {
        const appClientId = session.flow.__link_app_client_id ?? null;
        if (appClientId === null) {
          throw new HttpError(400, "App-kept plans require an app.", "invalid_request");
        }
        const added = deps.links.addAppCredential({
          subject: owner,
          appClientId,
          kind: tokens.provider,
          name: SUBSCRIPTION_PLAN_LABELS[tokens.provider] ?? tokens.provider,
          label: null,
          accountEmail: tokens.accountEmail,
          accountId: tokens.accountId,
          secret: {
            kind: tokens.provider,
            access_token: tokens.accessToken,
            refresh_token: tokens.refreshToken,
            expires_at: tokens.expiresAt.toISOString(),
            ...(tokens.accountId === null ? {} : { account_id: tokens.accountId }),
          },
        });
        deps.subscriptions.deleteSession(token);
        return { subject: owner, credentialId: added.id };
      }
      let plan: SubscriptionCredential;
      try {
        plan = deps.subscriptions.connect(tokens, null, new Date(), owner)!;
      } catch (error) {
        if (error instanceof SubscriptionAccountConnectedError) throw new HttpError(409, error.message, "conflict_error");
        throw error;
      }
      try {
        await deps.vault?.addPlan(plan);
      } catch (error) {
        // A plan the credential store did not take is not connected here either.
        deps.subscriptions.disconnect(plan.name, owner);
        throw error;
      }
      deps.subscriptions.deleteSession(token);
      return { subject: owner, credentialId: plan.id };
    },
    async removePlan(subject, credentialId) {
      const plan = deps.subscriptions.owned(subject).find((credential) => credential.id === credentialId);
      const key = plan === undefined ? deps.links.keys(subject).find((candidate) => candidate.id === credentialId) : undefined;
      if (plan !== undefined || key !== undefined) {
        // From the credential store first, so one it could not remove stays here too.
        await deps.vault?.remove((plan ?? key)!);
        return plan !== undefined
          ? deps.subscriptions.disconnect(plan.name, subject) !== null
          : deps.links.removeKey(subject, credentialId);
      }
      return deps.links.removeAppCredential(subject, credentialId);
    },
    takePendingCredentials: async (clientId, credentialIds) =>
      deps.links.takePendingCredentials(clientId, credentialIds),
    deliveredRefreshHash: async (credentialId) => deps.links.deliveredRefreshHash(credentialId),
    compareAndSwapRefreshHash: async (credentialId, expectedHash, nextHash) =>
      deps.links.compareAndSwapRefreshHash(credentialId, expectedHash, nextHash),
  });
  return { ...link, bindChildPlan: (grantId, plan) => bindChildPlan(deps, grantId, plan) };
}

// The browser subject owns the subscription, not the registered app or the
// gateway operator. A child cannot inherit a replacement or a second plan.
export function bindChildPlan(deps: Pick<LinkDeps, "links" | "subscriptions" | "config">, grantId: string, plan: LinkChildPlan): BoundChildPlan {
  const grant = deps.links.grant(grantId);
  const app = grant && deps.links.appRecord(grant.clientId);
  const current = deps.subscriptions.get(plan.id);
  if (!grant || !app || app.inference === "local" || !app.keepModes.includes("dari")
    || grant.credentialIds.length !== 1 || grant.credentialIds[0] !== plan.id
    || !current || current.owner === null || current.owner !== grant.subject || current.provider !== plan.kind
    || (!current.accountId && !current.accountEmail) || !deps.config.link?.plans.includes(plan.kind)) {
    throw new HttpError(403, "The authorized subscription is no longer available.", "plan_not_granted");
  }
  // A reconnect can retain the credential id. Bind the actual account and
  // subject, not its mutable display label or a rotating access token.
  const accountHash = linkHash(JSON.stringify([current.owner, current.id, current.accountId, current.accountEmail?.toLowerCase()]));
  return { ...plan, accountHash };
}

/**
 * The plans with these ids that Link serves: those a Link user connected, of a
 * kind the config's `link.plans` still lists. Never the gateway owner's own.
 */
export function linkPlanCredentials(
  deps: Pick<SelfHostedResolverDeps, "subscriptions" | "config">,
  ids: ReadonlySet<string>,
): SubscriptionCredential[] {
  const kinds = deps.config.link?.plans ?? [];
  return deps.subscriptions.withIds(ids).filter((credential) => credential.owner !== null && kinds.includes(credential.provider));
}

/** The users' plans and API keys with these ids, as Dari Link shows them. */
export function linkPlansWithIds(
  deps: Pick<SelfHostedResolverDeps, "subscriptions" | "links" | "config">,
  ids: Iterable<string>,
): LinkSubscription[] {
  const wanted = new Set(ids);
  return [
    ...linkPlanCredentials(deps, wanted).map(linkSubscription),
    ...deps.links.keysWithIds(wanted).map(linkKey),
    ...deps.links.appCredentialsWithIds(wanted).map(linkAppSubscription),
  ];
}

// An API key as the approval page and the app see it: never the key itself.
function linkKey(key: LinkApiKey): LinkSubscription {
  return {
    id: key.id,
    provider: "api_key",
    apiKeyProvider: key.provider,
    name: linkKeyProviderName(key.provider),
    label: `Key ending ${key.apiKey.slice(-4)}`,
    accountEmail: null,
    keptBy: "dari",
    unavailableUntil: null,
    usage: [],
    usageObservedAt: null,
    lastUsedAt: null,
  };
}

// A plan as the approval page and the app see it: never its tokens.
function linkSubscription(credential: SubscriptionCredential): LinkSubscription {
  const now = new Date();
  const windows = usageWindows(credential.usage, now);
  return {
    id: credential.id,
    provider: credential.provider,
    name: credential.name,
    label: credential.label,
    accountEmail: credential.accountEmail,
    ...(credential.accountId === null ? {} : { accountId: credential.accountId }),
    keptBy: "dari",
    unavailableUntil: credential.unavailableUntil !== null && credential.unavailableUntil > now
      ? credential.unavailableUntil.toISOString()
      : null,
    usage: windows,
    usageObservedAt: windows.length === 0 ? null : credential.usage?.observedAt.toISOString() ?? null,
    lastUsedAt: credential.lastUsedAt?.toISOString() ?? null,
  };
}

// An `app`-kept plan or API key's metadata as Link shows it: never any secret.
function linkAppSubscription(credential: LinkAppCredential): LinkSubscription {
  const now = new Date();
  const windows = usageWindows(credential.usage, now);
  return {
    id: credential.id,
    provider: credential.kind,
    ...(credential.apiKeyProvider === null ? {} : { apiKeyProvider: credential.apiKeyProvider }),
    name: credential.name,
    label: credential.label,
    accountEmail: credential.accountEmail,
    ...(credential.accountId === null ? {} : { accountId: credential.accountId }),
    keptBy: "app",
    appClientId: credential.appClientId,
    unavailableUntil: credential.unavailableUntil !== null && credential.unavailableUntil > now
      ? credential.unavailableUntil.toISOString()
      : null,
    usage: windows,
    usageObservedAt: windows.length === 0 ? null : credential.usage?.observedAt.toISOString() ?? null,
    lastUsedAt: credential.lastUsedAt?.toISOString() ?? null,
  };
}

function usageWindows(usage: (SubscriptionUsage & { observedAt: Date }) | null, now: Date) {
  if (usage === null) return [];
  const active = usage.windows.length === 0
    ? (usage.resetsAt > now ? usage : null)
    : subscriptionUsageFromWindows(usage.windows.map((window) => ({ ...window, used: window.utilization })), now);
  if (active === null) return [];
  // Usage reported without per-window detail has only its binding window; it
  // still counts against a plan's share limit, so it is one window here.
  const windows = active.windows.length > 0 ? active.windows : [{
    minutes: Math.max(1, Math.ceil((active.resetsAt.getTime() - now.getTime()) / 60_000)),
    utilization: active.utilization,
    resetsAt: active.resetsAt,
  }];
  return windows.map((window) => ({
    ...("modelFamily" in window && window.modelFamily !== undefined ? { modelFamily: window.modelFamily } : {}),
    minutes: window.minutes,
    utilization: window.utilization,
    resetsAt: window.resetsAt.toISOString(),
  }));
}
