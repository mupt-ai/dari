/* Kept-credential runtime helpers for Dari Link `keep` modes:
   - `freshKeptPlanAccessToken`: the one shared refresh-with-CAS helper for
     `dari`-kept plans (and self-hosted stored plans), deduplicating refreshes
     in-process and guarding multi-instance rotations via compare-and-swap.
   - `refreshKeptCredentials`: server logic for `POST /v1/link/credentials/refresh`
     (refreshing `app`-kept plans expiring within 5 minutes, dropping plans no
     longer in the grant or refused by their provider, and detecting concurrent
     rotations with `409 refresh_race`).
   - `sealChildTokenCredentials` / `openChildTokenCredentials`: AES-256-GCM
     sealing of `app`-kept access tokens inside `dlk_ct_<random>.<sealed>` child
     tokens using an HKDF-derived key from the platform's `sessionSecret`.
   - `parseRequestCredentials`: gateway ingress parsing of `Dari-Credentials`
     (and sealed child tokens) for Link access/child tokens only, stripping
     refresh tokens so resolve never sees them. */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";

import { HttpError } from "../http/errors.js";
import type { LinkClient, LinkPlatform } from "../platform/platform.js";
import {
  LINK_ACCESS_TOKEN_PREFIX,
  LINK_CHILD_TOKEN_PREFIX,
} from "../protocol/input/router_model.js";
import {
  refreshOAuth,
  SubscriptionOAuthProviderError,
  type OAuthFetch,
  type OAuthTokens,
  type SubscriptionProvider,
} from "../self_host/subscriptions/oauth.js";
import type { SubscriptionKind } from "../types.js";
import {
  decodeCredentials,
  encodeCredentials,
  LINK_CREDENTIALS_HEADER,
  toRequestCredentials,
  type LinkCredentialMap,
  type LinkPlanSecret,
  type LinkRequestCredentialMap,
} from "./credentials.js";
import { linkHash } from "./grants.js";

// Refresh `dari`-kept plans and `/v1/link/credentials/refresh` entries when
// their access token expires within 5 minutes.
export const KEPT_REFRESH_MARGIN_MS = 5 * 60_000;

// An `app`-kept plan in `Dari-Credentials` is unserved with `credentials_expired`
// once it expires within 60 seconds, giving the SDK time to refresh and retry.
export const APP_CREDENTIAL_EXPIRY_MARGIN_MS = 60_000;

const CHILD_TOKEN_HKDF_INFO = Buffer.from("dari-link-child-token", "utf8");
const CHILD_TOKEN_AAD = Buffer.from("dari-link-child-token:v1", "utf8");
const CHILD_TOKEN_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const PENDING_CLAIM_PREFIX = "pending:";
const PENDING_CLAIM_TTL_MS = 60_000;

const SUBSCRIPTION_KINDS: ReadonlySet<string> = new Set<SubscriptionKind>([
  "openai_codex",
  "anthropic_claude_code",
  "meta_muse",
  "opencode_go",
  "xai_grok",
  "vercel_token_pass",
]);

/** Stored token state for one `dari`-kept (or self-hosted) subscription plan. */
export type KeptPlanTokenRecord = {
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

/** Compare-and-swap persistence seam for `freshKeptPlanAccessToken`. */
export type KeptPlanTokenStore = {
  /** Re-read the plan's current tokens; null when the plan is gone. */
  read(id: string): Promise<KeptPlanTokenRecord | null> | KeptPlanTokenRecord | null;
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
 * A usable access token for a `dari`-kept (or self-hosted) plan, refreshed and
 * persisted through a compare-and-swap when it expires within five minutes.
 * Concurrent callers in this process share one refresh; concurrent instances
 * racing on the store observe the CAS mismatch (or provider refusal after a
 * single-use rotation) and return the winner's token.
 */
export async function freshKeptPlanAccessToken(
  store: KeptPlanTokenStore,
  credential: KeptPlanTokenRecord,
  options: { fetch: OAuthFetch; now?: Date; touch?: boolean },
): Promise<string> {
  const now = options.now ?? new Date();
  if (options.touch) await store.touch?.(credential.id, now);
  if (!expiresWithin(credential.expiresAt, now, KEPT_REFRESH_MARGIN_MS)) {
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
    if (!expiresWithin(current.expiresAt, now, KEPT_REFRESH_MARGIN_MS)) {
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
      if (!expiresWithin(latest.expiresAt, now, KEPT_REFRESH_MARGIN_MS)) {
        return latest.accessToken;
      }
      if (!tokensChanged(active, latest)) throw error;
      active = latest;
      try {
        tokens = await refreshOAuth(active, { fetch: options.fetch, now });
      } catch (retryError) {
        if (retryError instanceof SubscriptionOAuthProviderError) {
          const afterRetry = await store.read(active.id);
          if (afterRetry !== null && !expiresWithin(afterRetry.expiresAt, now, KEPT_REFRESH_MARGIN_MS)) {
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
        return expiresWithin(winner.expiresAt, now, KEPT_REFRESH_MARGIN_MS) ? tokens.accessToken : winner.accessToken;
      }
      if (await store.compareAndSwap(active.id, winner.version, tokens, now)) return tokens.accessToken;
    }
    return tokens.accessToken;
  })().finally(() => inFlight.delete(credential.id));
  inFlight.set(credential.id, refresh);
  return refresh;
}

/** Whether an `app`-kept credential entry is expired (or within 60 s of expiry). */
export function isAppCredentialExpired(entry: Pick<LinkPlanSecret, "expires_at">, now = new Date()): boolean {
  const expiresAt = Date.parse(entry.expires_at);
  return Number.isNaN(expiresAt) || expiresAt <= now.getTime() + APP_CREDENTIAL_EXPIRY_MARGIN_MS;
}

/**
 * Refresh every `app`-kept plan entry of `refreshToken`'s grant whose access
 * token expires within 5 minutes, and drop entries whose plan is no longer in
 * the grant or whose provider refuses the refresh. Throws `409 refresh_race`
 * if another process rotated a plan's refresh token first.
 */
export async function refreshKeptCredentials(
  link: LinkPlatform,
  request: LinkClient & { refreshToken: string; credentials: string },
  options: { now?: Date } = {},
): Promise<{ credentials: string; dropped: string[] }> {
  const now = options.now ?? new Date();
  const grant = await link.grantForRefreshToken({
    clientId: request.clientId,
    ...(request.clientSecret === undefined ? {} : { clientSecret: request.clientSecret }),
    refreshToken: request.refreshToken,
  });
  const incoming = decodeCredentials(request.credentials);
  const appPlans = new Map(
    grant.subscriptions
      .filter((plan) => plan.keptBy === "app" && plan.appClientId === request.clientId)
      .map((plan) => [plan.id, plan]),
  );
  const oauthFetch: OAuthFetch = link.oauthFetch ?? (fetch as OAuthFetch);

  const kept: LinkCredentialMap = {};
  const dropped: string[] = [];
  const claimed: Array<{
    id: string;
    entry: LinkPlanSecret;
    presentedHash: string;
    claim: string;
  }> = [];

  const releaseClaim = async (item: (typeof claimed)[number]): Promise<void> => {
    await link.compareAndSwapRefreshHash(item.id, item.claim, item.presentedHash).catch(() => {});
  };
  const releaseAllClaims = async (items: readonly (typeof claimed)[number][]): Promise<void> => {
    for (const item of items) await releaseClaim(item);
  };

  // Phase 1: check every entry and claim every expiring plan via CAS before
  // calling any provider, so concurrent callers cannot both rotate a single-use
  // refresh token and a race on a later plan cannot discard an earlier rotation.
  try {
    for (const [id, entry] of Object.entries(incoming).sort(([a], [b]) => a.localeCompare(b))) {
      const plan = appPlans.get(id);
      if (plan === undefined) {
        dropped.push(id);
        continue;
      }
      if (entry.kind === "api_key") {
        if (plan.apiKeyProvider !== entry.provider) {
          dropped.push(id);
          continue;
        }
        kept[id] = entry;
        continue;
      }
      if (plan.apiKeyProvider !== undefined || plan.provider !== entry.kind) {
        dropped.push(id);
        continue;
      }

      const expectedHash = await link.deliveredRefreshHash(id);
      const presentedHash = linkHash(entry.refresh_token);
      assertRefreshHashMatches(expectedHash, presentedHash, now);

      const expiresAt = new Date(entry.expires_at);
      if (!expiresWithin(expiresAt, now, KEPT_REFRESH_MARGIN_MS)) {
        kept[id] = entry;
        continue;
      }

      const claim = makePendingClaim(now, presentedHash);
      const won = await link.compareAndSwapRefreshHash(id, expectedHash, claim);
      if (!won) throw refreshRaceError();
      claimed.push({ id, entry, presentedHash, claim });
    }
  } catch (error) {
    await releaseAllClaims(claimed);
    throw error;
  }

  // Phase 2: refresh each exclusively claimed plan and commit its rotated hash.
  let rotatedAny = false;
  for (let index = 0; index < claimed.length; index += 1) {
    const item = claimed[index]!;
    let tokens: OAuthTokens;
    try {
      tokens = await refreshOAuth(
        {
          provider: item.entry.kind,
          refreshToken: item.entry.refresh_token,
          accountId: item.entry.account_id ?? null,
        },
        { fetch: oauthFetch, now },
      );
    } catch (error) {
      await releaseClaim(item);
      if (error instanceof SubscriptionOAuthProviderError) {
        // Transient provider errors (408/429) keep the entry unchanged.
        if (error.status === 408 || error.status === 429) {
          kept[item.id] = item.entry;
          continue;
        }
        // Only a real revocation (invalid_grant-style 400/401) drops the plan.
        if (error.status === 400 || error.status === 401) {
          dropped.push(item.id);
          continue;
        }
        // 5xx or network errors never drop the plan. If an earlier plan in this
        // bundle already rotated, keep this entry unchanged so the caller still
        // receives the rotated tokens instead of losing them to a 502.
        if (rotatedAny) {
          kept[item.id] = item.entry;
          continue;
        }
        await releaseAllClaims(claimed.slice(index + 1));
        throw new HttpError(502, "The provider could not refresh that sign-in right now. Retry shortly.", "provider_error");
      }
      if (rotatedAny) {
        kept[item.id] = item.entry;
        continue;
      }
      await releaseAllClaims(claimed.slice(index + 1));
      throw error;
    }

    // The provider accepted our refresh token, so the rotated one is the only
    // live one: record it even if another caller took over our claim meanwhile.
    await commitRefreshHash(link, item.id, item.claim, item.presentedHash, linkHash(tokens.refreshToken));

    const accountId = tokens.accountId ?? item.entry.account_id;
    kept[item.id] = {
      kind: item.entry.kind,
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      expires_at: tokens.expiresAt.toISOString(),
      ...(accountId ? { account_id: accountId } : {}),
    };
    rotatedAny = true;
  }

  return { credentials: encodeCredentials(kept), dropped };
}

// Record `nextHash` as the delivered refresh-token hash. Our claim is normally
// still there; it can only have been taken over as stale by a caller presenting
// the same refresh token we just rotated (whose provider call then fails and
// releases it back to that token's hash), and then ours still wins. Another
// caller's committed rotation is kept.
async function commitRefreshHash(
  link: LinkPlatform,
  id: string,
  claim: string,
  presentedHash: string,
  nextHash: string,
): Promise<void> {
  let expected: string | null = claim;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await link.compareAndSwapRefreshHash(id, expected, nextHash)) return;
    expected = await link.deliveredRefreshHash(id);
    // Still about the token we rotated: our claim taken over as stale, or that
    // takeover released back to the token's own hash. Anything else is kept.
    if (expected === null || (expected !== presentedHash && pendingClaimHash(expected) !== presentedHash)) return;
  }
}

// The refresh-token hash a pending claim was taken for; null for a committed hash.
function pendingClaimHash(value: string): string | null {
  if (!value.startsWith(PENDING_CLAIM_PREFIX)) return null;
  return value.slice(PENDING_CLAIM_PREFIX.length).split(":")[1] ?? null;
}

type ChildTokenPlanEntry = {
  kind: SubscriptionKind;
  access_token: string;
  expires_at: string;
  account_id?: string;
};

type ChildTokenEntry = ChildTokenPlanEntry | { kind: "api_key"; provider: string; key: string };

/**
 * Seal `app`-kept access tokens (never refresh tokens) for carrying inside a
 * child token string (`dlk_ct_<random>.<sealed>`). Returns the base64url suffix.
 */
export function sealChildTokenCredentials(
  sessionSecret: string,
  credentials: LinkCredentialMap | LinkRequestCredentialMap,
): string {
  const plans: Record<string, ChildTokenEntry> = {};
  for (const [id, entry] of Object.entries(credentials)) {
    if (entry.kind === "api_key") {
      plans[id] = { kind: "api_key", provider: entry.provider, key: entry.key };
    } else {
      plans[id] = {
        kind: entry.kind,
        access_token: entry.access_token,
        expires_at: entry.expires_at,
        ...(entry.account_id ? { account_id: entry.account_id } : {}),
      };
    }
  }
  const key = childTokenKey(sessionSecret);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(CHILD_TOKEN_AAD);
  const plaintext = JSON.stringify({ v: CHILD_TOKEN_VERSION, plans });
  const sealed = Buffer.concat([nonce, cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return sealed.toString("base64url");
}

/**
 * Unseal `app`-kept access tokens carried inside `dlk_ct_<random>.<sealed>`.
 * Returns `null` when `token` is not a child token with a sealed suffix; throws
 * `HttpError(401, ..., "authentication_error")` if the sealed suffix is invalid
 * or tampered with. Refresh tokens are never carried.
 */
export function openChildTokenCredentials(sessionSecret: string, token: string): LinkRequestCredentialMap | null {
  if (!token.startsWith(LINK_CHILD_TOKEN_PREFIX)) return null;
  const dot = token.indexOf(".");
  if (dot < 0) return null;
  const suffix = token.slice(dot + 1);
  if (!suffix) throw invalidChildToken();
  const sealed = Buffer.from(suffix, "base64url");
  if (sealed.length < NONCE_BYTES + TAG_BYTES) throw invalidChildToken();
  const key = childTokenKey(sessionSecret);
  let parsed: unknown;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(CHILD_TOKEN_AAD);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    const plaintext = Buffer.concat([
      decipher.update(sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
    parsed = JSON.parse(plaintext);
  } catch {
    throw invalidChildToken();
  }
  if (!isPlainObject(parsed) || parsed.v !== CHILD_TOKEN_VERSION || !isPlainObject(parsed.plans)) {
    throw invalidChildToken();
  }
  const plans: LinkRequestCredentialMap = {};
  for (const [id, value] of Object.entries(parsed.plans)) {
    if (!id || !isPlainObject(value) || typeof value.kind !== "string") throw invalidChildToken();
    if (value.kind === "api_key") {
      if (!nonEmptyString(value.provider) || !nonEmptyString(value.key)) throw invalidChildToken();
      plans[id] = { kind: "api_key", provider: value.provider, key: value.key };
      continue;
    }
    if (
      !SUBSCRIPTION_KINDS.has(value.kind)
      || !nonEmptyString(value.access_token)
      || !nonEmptyString(value.expires_at)
      || Number.isNaN(Date.parse(value.expires_at))
      || (value.account_id !== undefined && !nonEmptyString(value.account_id))
    ) {
      throw invalidChildToken();
    }
    plans[id] = {
      kind: value.kind as SubscriptionKind,
      access_token: value.access_token,
      expires_at: value.expires_at,
      ...(value.account_id !== undefined ? { account_id: value.account_id } : {}),
    };
  }
  return plans;
}

/** Earliest `expires_at` among subscription plan entries, or null if none (API keys only). */
export function earliestCredentialExpiry(credentials: LinkCredentialMap | LinkRequestCredentialMap): Date | null {
  let earliest: number | null = null;
  for (const entry of Object.values(credentials)) {
    if (entry.kind === "api_key") continue;
    const ms = Date.parse(entry.expires_at);
    if (Number.isNaN(ms)) continue;
    if (earliest === null || ms < earliest) earliest = ms;
  }
  return earliest === null ? null : new Date(earliest);
}

/** Whether `token` is a Link access or child token (the only tokens that carry `Dari-Credentials`). */
export function isLinkCredentialsToken(token: string): boolean {
  return token.startsWith(LINK_ACCESS_TOKEN_PREFIX) || token.startsWith(LINK_CHILD_TOKEN_PREFIX);
}

/**
 * Parse `Dari-Credentials` (and any sealed child-token payload) for a model
 * request at gateway ingress. Ignored for non-Link tokens; malformed headers
 * throw `400 invalid_request`. Strips `refresh_token` from plan entries so
 * router resolution never receives a refresh token.
 */
export function parseRequestCredentials(
  headers: Headers,
  apiKey: string,
  sessionSecret?: () => string,
): LinkRequestCredentialMap | undefined {
  if (!isLinkCredentialsToken(apiKey)) return undefined;
  const raw = headers.get(LINK_CREDENTIALS_HEADER);
  let merged: LinkRequestCredentialMap | undefined;
  if (raw !== null) {
    merged = toRequestCredentials(decodeCredentials(raw));
  }
  if (apiKey.startsWith(LINK_CHILD_TOKEN_PREFIX) && apiKey.includes(".") && sessionSecret !== undefined) {
    const carried = openChildTokenCredentials(sessionSecret(), apiKey);
    if (carried !== null) {
      merged = merged === undefined ? carried : { ...merged, ...carried };
    }
  }
  return merged;
}

function childTokenKey(sessionSecret: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(sessionSecret, "utf8"), Buffer.alloc(0), CHILD_TOKEN_HKDF_INFO, 32),
  );
}

function expiresWithin(expiresAt: Date, now: Date, marginMs: number): boolean {
  return expiresAt.getTime() <= now.getTime() + marginMs;
}

function tokensChanged(a: KeptPlanTokenRecord, b: KeptPlanTokenRecord): boolean {
  return a.version !== b.version || a.refreshToken !== b.refreshToken || a.accessToken !== b.accessToken;
}

function makePendingClaim(now: Date, presentedHash: string): string {
  return `${PENDING_CLAIM_PREFIX}${now.getTime()}:${presentedHash}:${randomUUID()}`;
}

function assertRefreshHashMatches(expectedHash: string | null, presentedHash: string, now: Date): void {
  if (expectedHash === null) return;
  if (expectedHash.startsWith(PENDING_CLAIM_PREFIX)) {
    const parts = expectedHash.slice(PENDING_CLAIM_PREFIX.length).split(":");
    const claimedAt = Number(parts[0]);
    const claimedHash = parts[1];
    if (
      parts.length === 3
      && Number.isFinite(claimedAt)
      && now.getTime() - claimedAt >= PENDING_CLAIM_TTL_MS
      && claimedHash === presentedHash
    ) {
      return;
    }
    throw refreshRaceError();
  }
  if (expectedHash !== presentedHash) {
    throw refreshRaceError();
  }
}

function refreshRaceError(): HttpError {
  return new HttpError(
    409,
    "These credentials were just refreshed by another process. Reload your saved credentials and retry.",
    "refresh_race",
  );
}

function invalidChildToken(): HttpError {
  return new HttpError(401, "Missing or invalid Dari Link token.", "authentication_error");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
