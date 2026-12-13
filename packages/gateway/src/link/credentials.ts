/* Plain credentials bundle for `keep: "app"` (mode b):
   `dcr_` + base64url(JSON.stringify({ v: 1, plans: { ... } })).

   The developer stores this string per user and sends it back on each model
   request in the `Dari-Credentials` header. Entries stay minimal (header size):
   only what the gateway needs to serve or refresh the plan or key. Never log
   or include credential values in errors. */

import { HttpError } from "../http/errors.js";
import type { SubscriptionKind } from "../types.js";

export const LINK_CREDENTIALS_PREFIX = "dcr_";
export const LINK_CREDENTIALS_HEADER = "Dari-Credentials";
export const LINK_CREDENTIALS_VERSION = 1;

export const SUBSCRIPTION_KINDS: ReadonlySet<string> = new Set<SubscriptionKind>([
  "openai_codex",
  "anthropic_claude_code",
  "meta_muse",
  "opencode_go",
  "xai_grok",
  "vercel_token_pass",
]);

const BASE64URL = /^[A-Za-z0-9_-]+$/;
// Generous cap well above typical HTTP header limits.
const MAX_CREDENTIALS_BYTES = 64 * 1024;

export type LinkPlanSecret = {
  kind: SubscriptionKind;
  access_token: string;
  refresh_token: string;
  expires_at: string;
  account_id?: string;
};

export type LinkKeySecret = {
  kind: "api_key";
  provider: string;
  key: string;
};

export type LinkCredentialEntry = LinkPlanSecret | LinkKeySecret;

export type LinkCredentialMap = Record<string, LinkCredentialEntry>;

/**
 * Credential entry passed into router resolution (from `Dari-Credentials` or a
 * child token): never carries `refresh_token`, since resolve only serves calls.
 */
export type LinkRequestCredential = Omit<LinkPlanSecret, "refresh_token"> | LinkKeySecret;

export type LinkRequestCredentialMap = Record<string, LinkRequestCredential>;

/** Strip refresh tokens from a decoded bundle before passing it to `resolveRouter`. */
export function toRequestCredentials(plans: LinkCredentialMap): LinkRequestCredentialMap {
  const result: LinkRequestCredentialMap = {};
  for (const [id, entry] of Object.entries(plans)) {
    if (entry.kind === "api_key") {
      result[id] = { kind: "api_key", provider: entry.provider, key: entry.key };
    } else {
      result[id] = {
        kind: entry.kind,
        access_token: entry.access_token,
        expires_at: entry.expires_at,
        ...(entry.account_id ? { account_id: entry.account_id } : {}),
      };
    }
  }
  return result;
}

/** Encode a map of `app`-kept credential entries into a `dcr_...` bundle. */
export function encodeCredentials(plans: LinkCredentialMap): string {
  const minimal: LinkCredentialMap = {};
  for (const [id, entry] of Object.entries(plans)) {
    if (entry.kind === "api_key") {
      minimal[id] = { kind: "api_key", provider: entry.provider, key: entry.key };
    } else {
      minimal[id] = {
        kind: entry.kind,
        access_token: entry.access_token,
        refresh_token: entry.refresh_token,
        expires_at: entry.expires_at,
        ...(entry.account_id ? { account_id: entry.account_id } : {}),
      };
    }
  }
  const payload = Buffer.from(JSON.stringify({ v: LINK_CREDENTIALS_VERSION, plans: minimal }), "utf8").toString("base64url");
  return `${LINK_CREDENTIALS_PREFIX}${payload}`;
}

/**
 * Decode and validate a `dcr_...` credentials bundle into a typed map.
 * Throws `HttpError(400, ..., "invalid_request")` for any malformed value;
 * error messages never include credential contents.
 */
export function decodeCredentials(raw: string): LinkCredentialMap {
  if (typeof raw !== "string" || raw.length > MAX_CREDENTIALS_BYTES || !raw.startsWith(LINK_CREDENTIALS_PREFIX)) {
    throw malformed("Dari-Credentials must start with dcr_.");
  }
  const encoded = raw.slice(LINK_CREDENTIALS_PREFIX.length);
  if (!encoded || !BASE64URL.test(encoded)) {
    throw malformed("Dari-Credentials is not valid base64url.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw malformed("Dari-Credentials is not valid JSON.");
  }
  if (!isPlainObject(parsed) || parsed.v !== LINK_CREDENTIALS_VERSION || !isPlainObject(parsed.plans)) {
    throw malformed("Dari-Credentials must be a version 1 credentials object.");
  }
  const plans: LinkCredentialMap = {};
  for (const [id, value] of Object.entries(parsed.plans)) {
    if (!id) throw malformed("Dari-Credentials contains an empty plan id.");
    plans[id] = parseEntry(value);
  }
  return plans;
}

/**
 * Merge `updates` onto `base` (with `updates` winning on the same plan id).
 * When `keepIds` is given, entries outside it are dropped.
 */
export function mergeCredentials(
  base: LinkCredentialMap,
  updates: LinkCredentialMap,
  keepIds?: ReadonlySet<string>,
): LinkCredentialMap {
  const merged: LinkCredentialMap = {};
  for (const [id, entry] of Object.entries(base)) {
    if (keepIds === undefined || keepIds.has(id)) merged[id] = entry;
  }
  for (const [id, entry] of Object.entries(updates)) {
    if (keepIds === undefined || keepIds.has(id)) merged[id] = entry;
  }
  return merged;
}

function parseEntry(value: unknown): LinkCredentialEntry {
  if (!isPlainObject(value) || typeof value.kind !== "string") {
    throw malformed("Each Dari-Credentials entry must be an object with a valid kind.");
  }
  if (value.kind === "api_key") {
    if (!nonEmptyString(value.provider) || !nonEmptyString(value.key)) {
      throw malformed("An api_key entry in Dari-Credentials must carry provider and key.");
    }
    return { kind: "api_key", provider: value.provider, key: value.key };
  }
  if (!SUBSCRIPTION_KINDS.has(value.kind)) {
    throw malformed("Dari-Credentials contains an unknown plan kind.");
  }
  if (
    !nonEmptyString(value.access_token)
    || !nonEmptyString(value.refresh_token)
    || !nonEmptyString(value.expires_at)
    || Number.isNaN(Date.parse(value.expires_at))
  ) {
    throw malformed("A plan entry in Dari-Credentials must carry access_token, refresh_token, and an ISO expires_at.");
  }
  if (value.account_id !== undefined && !nonEmptyString(value.account_id)) {
    throw malformed("A plan entry's account_id in Dari-Credentials must be a non-empty string.");
  }
  return {
    kind: value.kind as SubscriptionKind,
    access_token: value.access_token,
    refresh_token: value.refresh_token,
    expires_at: value.expires_at,
    ...(value.account_id !== undefined ? { account_id: value.account_id } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function malformed(message: string): HttpError {
  return new HttpError(400, message, "invalid_request");
}
