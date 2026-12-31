import { HttpError } from "../../http/errors.js";
import { SUBSCRIPTION_PLAN_LABELS } from "../../models/subscriptions.js";
import {
  freshPlanAccessToken,
  type PlanTokenRecord,
  type PlanTokenStore,
} from "./refresh.js";
import { SubscriptionOAuthProviderError, type OAuthFetch } from "../oauth.js";
import type { PlanRecord, PlanStore } from "./store.js";

// How long a plan whose refresh the provider refused sits out, as long as a
// plan whose sign-in ChatGPT refused on a call (providers/execution.ts).
const REFRESH_REFUSED_HOLD_MS = 10 * 60_000;

/**
 * A usable access token for a subscription, refreshed and persisted first
 * when it expires within five minutes. Records the credential as used.
 */
export async function freshAccessToken(
  store: PlanStore,
  credential: PlanRecord,
  options: { fetch: OAuthFetch; now?: Date },
): Promise<string> {
  return await planAccessToken(store, credential, { ...options, touch: true });
}

/** A usable access token without recording a use. */
export async function refreshedAccessToken(
  store: PlanStore,
  credential: PlanRecord,
  options: { fetch: OAuthFetch; now?: Date },
): Promise<string> {
  return await planAccessToken(store, credential, { ...options, touch: false });
}

// When each plan was last refreshed because the provider refused its access
// token. One refused again within a hold's length is held instead: a new token
// did not help.
const refreshedAfterRefusal = new Map<string, number>();

/**
 * The provider refused a plan's access token on a call though its stored
 * expiry is still ahead, as ChatGPT does for one it ended early
 * (`token_expired`). Refresh it now: held with that token, the plan would be
 * refused again after every hold until the stored expiry. True when the plan
 * has a new token to serve on. A refresh the provider refuses holds the plan
 * (`planAccessToken`); one that fails otherwise leaves the token expired, so
 * the plan's next use tries again.
 */
export async function refreshRefusedToken(
  store: PlanStore,
  id: string,
  options: { fetch: OAuthFetch; now?: Date },
): Promise<boolean> {
  const now = options.now ?? new Date();
  const last = refreshedAfterRefusal.get(id);
  if (last !== undefined && now.getTime() - last < REFRESH_REFUSED_HOLD_MS) return false;
  const credential = store.expireAccessToken(id);
  if (credential === null) return false;
  refreshedAfterRefusal.set(id, now.getTime());
  try {
    await refreshedAccessToken(store, credential, options);
    return true;
  } catch (error) {
    console.error("refresh of a refused subscription token failed", error instanceof Error ? error.message : String(error));
    return false;
  }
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
  store: PlanStore,
  credential: PlanRecord,
  options: { fetch: OAuthFetch; now?: Date; touch: boolean },
): Promise<string> {
  try {
    return await freshPlanAccessToken(subscriptionTokenStore(store), toRecord(credential), options);
  } catch (error) {
    if (!(error instanceof SubscriptionOAuthProviderError) || (error.status !== 400 && error.status !== 401)) throw error;
    const message = `This ${SUBSCRIPTION_PLAN_LABELS[credential.provider]} plan's sign-in no longer works. Sign in to it again.`;
    const at = options.now ?? new Date();
    console.warn("subscription refresh refused", JSON.stringify({
      provider: credential.provider,
      credential_id: credential.id,
      status: error.status,
      error_code: error.errorCode ?? null,
      sign_in_expires_at: credential.signInExpiresAt?.toISOString() ?? null,
    }));
    store.markSignInRefused(credential.id, new Date(at.getTime() + REFRESH_REFUSED_HOLD_MS), message, at);
    throw new HttpError(403, message, "subscription_sign_in_refused");
  }
}

function toRecord(credential: PlanRecord): PlanTokenRecord {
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

function subscriptionTokenStore(store: PlanStore): PlanTokenStore {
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
