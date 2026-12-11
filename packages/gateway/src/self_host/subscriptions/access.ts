import { HttpError } from "../../http/errors.js";
import { SUBSCRIPTION_PLAN_LABELS } from "../../link/errors.js";
import {
  freshKeptPlanAccessToken,
  type KeptPlanTokenRecord,
  type KeptPlanTokenStore,
} from "../../link/kept_credentials.js";
import { SubscriptionOAuthProviderError, type OAuthFetch } from "./oauth.js";
import type { SubscriptionCredential, SubscriptionStore } from "./store.js";

// How long a plan whose refresh the provider refused sits out, as long as a
// plan whose sign-in ChatGPT refused on a call (providers/execution.ts).
const REFRESH_REFUSED_HOLD_MS = 10 * 60_000;

/**
 * A usable access token for a subscription, refreshed and persisted first
 * when it expires within five minutes. Records the credential as used.
 */
export async function freshAccessToken(
  store: SubscriptionStore,
  credential: SubscriptionCredential,
  options: { fetch: OAuthFetch; now?: Date },
): Promise<string> {
  return await planAccessToken(store, credential, { ...options, touch: true });
}

/** A usable access token without recording a use. */
export async function refreshedAccessToken(
  store: SubscriptionStore,
  credential: SubscriptionCredential,
  options: { fetch: OAuthFetch; now?: Date },
): Promise<string> {
  return await planAccessToken(store, credential, { ...options, touch: false });
}

/**
 * The provider refused the plan's refresh token (400/401): the sign-in is
 * gone, not slow, so every call would fail the same way. The plan is held, so
 * the next plan of its kind serves and a computer reports it held to hosted
 * Dari, and the caller gets a 403 that says to sign in again rather than a
 * 500. Not a 401: a Link client takes any other 401 for its own expired token.
 * Hosted Dari moves a call a plan refused (401/403) to the model's next source.
 */
async function planAccessToken(
  store: SubscriptionStore,
  credential: SubscriptionCredential,
  options: { fetch: OAuthFetch; now?: Date; touch: boolean },
): Promise<string> {
  try {
    return await freshKeptPlanAccessToken(subscriptionTokenStore(store), toRecord(credential), options);
  } catch (error) {
    if (!(error instanceof SubscriptionOAuthProviderError) || (error.status !== 400 && error.status !== 401)) throw error;
    const message = `This ${SUBSCRIPTION_PLAN_LABELS[credential.provider]} plan's sign-in no longer works. Sign in to it again.`;
    const at = options.now ?? new Date();
    store.markSignInRefused(credential.id, new Date(at.getTime() + REFRESH_REFUSED_HOLD_MS), message, at);
    throw new HttpError(403, message, "subscription_sign_in_refused");
  }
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
