import {
  freshKeptPlanAccessToken,
  type KeptPlanTokenRecord,
  type KeptPlanTokenStore,
} from "../../link/kept_credentials.js";
import type { OAuthFetch } from "./oauth.js";
import type { SubscriptionCredential, SubscriptionStore } from "./store.js";

/**
 * A usable access token for a subscription, refreshed and persisted first
 * when it expires within five minutes. Records the credential as used.
 */
export async function freshAccessToken(
  store: SubscriptionStore,
  credential: SubscriptionCredential,
  options: { fetch: OAuthFetch; now?: Date },
): Promise<string> {
  return await freshKeptPlanAccessToken(subscriptionTokenStore(store), toRecord(credential), {
    ...options,
    touch: true,
  });
}

/** A usable access token without recording a use. */
export async function refreshedAccessToken(
  store: SubscriptionStore,
  credential: SubscriptionCredential,
  options: { fetch: OAuthFetch; now?: Date },
): Promise<string> {
  return await freshKeptPlanAccessToken(subscriptionTokenStore(store), toRecord(credential), {
    ...options,
    touch: false,
  });
}

function toRecord(credential: SubscriptionCredential): KeptPlanTokenRecord {
  return {
    id: credential.id,
    provider: credential.provider,
    accessToken: credential.accessToken,
    refreshToken: credential.refreshToken,
    expiresAt: credential.expiresAt,
    accountId: credential.accountId,
    version: String(credential.tokenVersion),
  };
}

function subscriptionTokenStore(store: SubscriptionStore): KeptPlanTokenStore {
  return {
    read(id) {
      const current = store.get(id);
      return current === null ? null : toRecord(current);
    },
    compareAndSwap(id, expectedVersion, tokens, now) {
      const parsed = Number(expectedVersion);
      if (!Number.isInteger(parsed)) return false;
      return store.compareAndSwapTokens(id, parsed, tokens, now);
    },
    touch(id, now) {
      store.touch(id, now);
    },
  };
}
