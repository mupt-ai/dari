/* A plan's access token, refreshed when it is about to expire: the one refresh
   every stored plan goes through, on this computer or in a hosted store. */

import { refreshOAuth, SubscriptionOAuthProviderError, type OAuthFetch, type OAuthTokens, type SubscriptionProvider } from "../oauth.js";

/** A stored plan is refreshed once its access token expires within this long. */
export const PLAN_REFRESH_MARGIN_MS = 5 * 60_000;

/** Stored token state for one subscription plan. */
export type PlanTokenRecord = {
  id: string;
  provider: SubscriptionProvider;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  accountId: string | null;
  // Opaque CAS guard returned by `read` and passed back to `compareAndSwap`
  // (e.g. `String(secret_version)` on hosted, `String(tokenVersion)` on self-hosted).
  version: string;
};

/** Compare-and-swap persistence seam for `freshPlanAccessToken`. */
export type PlanTokenStore = {
  /** Re-read the plan's current tokens; null when the plan is gone. */
  read(id: string): Promise<PlanTokenRecord | null> | PlanTokenRecord | null;
  /**
   * Persist refreshed tokens only if the stored row still carries `expectedVersion`.
   * Return true if the swap committed, false if another instance rotated it first.
   */
  compareAndSwap(
    id: string,
    expectedVersion: string,
    next: OAuthTokens,
    now: Date,
  ): Promise<boolean> | boolean;
  /** Optional: stamp `last_used_at` when serving a request. */
  touch?(id: string, now: Date): Promise<void> | void;
};

// One refresh per plan id at a time in this process. Providers rotate refresh
// tokens, so a second concurrent refresh with the old token would fail.
const inFlight = new Map<string, Promise<string>>();

/**
 * A usable access token for a stored plan, refreshed and
 * persisted through a compare-and-swap when it expires within five minutes.
 * Concurrent callers in this process share one refresh; concurrent instances
 * racing on the store observe the CAS mismatch (or provider refusal after a
 * single-use rotation) and return the winner's token.
 */
export async function freshPlanAccessToken(
  store: PlanTokenStore,
  credential: PlanTokenRecord,
  options: { fetch: OAuthFetch; now?: Date; touch?: boolean },
): Promise<string> {
  const now = options.now ?? new Date();
  if (options.touch) await store.touch?.(credential.id, now);
  if (!expiresWithin(credential.expiresAt, now, PLAN_REFRESH_MARGIN_MS)) {
    return credential.accessToken;
  }

  const pending = inFlight.get(credential.id);
  if (pending !== undefined) return pending;
  const refresh = (async () => {
    // Another caller or instance may have refreshed since `credential` was read.
    const current = await store.read(credential.id);
    if (current === null) {
      throw new Error("Connected subscription credential is no longer available.");
    }
    if (!expiresWithin(current.expiresAt, now, PLAN_REFRESH_MARGIN_MS)) {
      return current.accessToken;
    }

    let active = current;
    let tokens: OAuthTokens;
    try {
      tokens = await refreshOAuth(active, { fetch: options.fetch, now });
    } catch (error) {
      if (!(error instanceof SubscriptionOAuthProviderError)) throw error;
      // Another writer may have rotated the tokens after our read. Re-read:
      // adopt if already fresh, or retry once if the stored tokens changed.
      const latest = await store.read(active.id);
      if (latest === null) throw error;
      if (!expiresWithin(latest.expiresAt, now, PLAN_REFRESH_MARGIN_MS)) {
        return latest.accessToken;
      }
      if (!tokensChanged(active, latest)) throw error;
      active = latest;
      try {
        tokens = await refreshOAuth(active, { fetch: options.fetch, now });
      } catch (retryError) {
        if (retryError instanceof SubscriptionOAuthProviderError) {
          const afterRetry = await store.read(active.id);
          if (afterRetry !== null && !expiresWithin(afterRetry.expiresAt, now, PLAN_REFRESH_MARGIN_MS)) {
            return afterRetry.accessToken;
          }
        }
        throw retryError;
      }
    }

    if (tokens.provider !== active.provider) {
      throw new Error("Subscription OAuth provider returned a mismatched credential.");
    }

    if (await store.compareAndSwap(active.id, active.version, tokens, now)) return tokens.accessToken;
    // Another write landed first. If it still holds the refresh token we just
    // rotated (that token is now dead), ours is the only live one: store it over
    // that write. If it holds different tokens (a refresh or reconnect of its
    // own), keep them, and serve this request on our access token if theirs is stale.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const winner = await store.read(active.id);
      if (winner === null) return tokens.accessToken;
      if (winner.refreshToken !== active.refreshToken) {
        return expiresWithin(winner.expiresAt, now, PLAN_REFRESH_MARGIN_MS) ? tokens.accessToken : winner.accessToken;
      }
      if (await store.compareAndSwap(active.id, winner.version, tokens, now)) return tokens.accessToken;
    }
    return tokens.accessToken;
  })().finally(() => inFlight.delete(credential.id));
  inFlight.set(credential.id, refresh);
  return refresh;
}

export function expiresWithin(expiresAt: Date, now: Date, marginMs: number): boolean {
  return expiresAt.getTime() <= now.getTime() + marginMs;
}

function tokensChanged(a: PlanTokenRecord, b: PlanTokenRecord): boolean {
  return a.version !== b.version || a.refreshToken !== b.refreshToken || a.accessToken !== b.accessToken;
}
