/* Dari Link on the self-hosted gateway: users are subjects the approval page
   remembers in a signed cookie, what they share is the API keys they add, and
   a gateway key manages every grant. */

import { randomBytes, randomUUID } from "node:crypto";

import { HttpError } from "../http/errors.js";
import type { LinkPlatform, LinkSubscription } from "../platform/platform.js";
import { checkProviderKey } from "../providers/key_check.js";
import { gatewayKeyIndex, type SelfHostedResolverDeps } from "../self_host/resolve.js";
import { linkCompleteThrough } from "./in_flight.js";
import { LINK_KEY_PROVIDERS, linkKeyProviderName } from "./key_providers.js";
import { linkPlatform } from "./service.js";
import type { LinkApiKey } from "./sqlite_store.js";

// A user of the approval page adds their own API keys there, which serve only
// the grants they approve; a gateway key manages every grant, and apps
// register with one or openly.
export function selfHostedLink(
  deps: Pick<SelfHostedResolverDeps, "gatewayKeys" | "subscriptions" | "links" | "env" | "config" | "fetch">,
): LinkPlatform {
  // A provider the operator points at its own endpoint takes users' keys only
  // when that endpoint takes a key too: one without (a proxy that adds its own
  // credential) would serve anyone's "key" on the operator's account.
  const keyProviders = LINK_KEY_PROVIDERS.filter((provider) => {
    const endpoint = deps.config.providers[provider.id];
    return endpoint === undefined || endpoint.apiKeyEnv !== undefined;
  });
  const requireGatewayKey = (apiKey: string) => {
    if (gatewayKeyIndex(deps.gatewayKeys, apiKey) === null) {
      throw new HttpError(401, "Missing or invalid gateway key.", "authentication_error");
    }
  };
  // The cookie that remembers an approval page's user is signed with
  // DARI_LINK_SESSION_SECRET; without it a process signs with a secret of its
  // own, and a restart forgets who connected which plans.
  const sessionSecret = deps.env.DARI_LINK_SESSION_SECRET?.trim() || randomBytes(32).toString("base64url");
  // Other people's keys are taken only by a gateway that encrypts what it stores.
  const requireEncryption = () => {
    if (!deps.subscriptions.encrypted) {
      throw new HttpError(
        503,
        "This gateway cannot keep API keys safely yet. Its operator must set DARI_GATEWAY_ENCRYPTION_KEY.",
        "link_not_configured",
      );
    }
  };
  const newSubject = () => `lu_${randomUUID().replaceAll("-", "")}`;
  return linkPlatform(deps.links, {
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
      return deps.links.keys(subject).map(linkKey);
    },
    plansWithIds: async (ids) => linkPlansWithIds(deps, ids),
    async addKey(subject, provider, apiKey) {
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
      return { subject: owner, credentialId: deps.links.addKey(owner, provider, apiKey).id };
    },
    // Plans live on users' own computers, which a self-hosted gateway does
    // not reach: its Link offers API keys only.
    connectable: [],
    async removePlan(subject, credentialId) {
      return deps.links.removeKey(subject, credentialId);
    },
  });
}

/** The API keys with these ids, as Dari Link shows them. */
export function linkPlansWithIds(deps: Pick<SelfHostedResolverDeps, "links">, ids: Iterable<string>): LinkSubscription[] {
  return deps.links.keysWithIds(new Set(ids)).map(linkKey);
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
    unavailableUntil: null,
    usage: [],
  };
}
