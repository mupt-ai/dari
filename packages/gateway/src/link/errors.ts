/* The errors a Dari Link token gets, each with its own code so an app can
   tell its user what to do.

   401, the token itself is dead:
   - `authentication_error`: the gateway knows no such token (malformed,
     never issued, or deleted). The app must link again.
   - `link_token_expired`: refresh the access token (or mint a new child
     token) and retry.
   - `grant_revoked`: the grant is gone; `revoked_by` says who ended it
     (`user`, `app`, or `reuse_detected`) and `revoked_at` when. The user must
     link again.

   - `credentials_expired`: the provider access token sent in `Dari-Credentials`
     is expired or within 60 seconds of expiry (401); `plans` lists the plan
     ids so the app can call `POST /v1/link/credentials/refresh` and retry.

   424, the grant's subscriptions cannot serve the request:
   - `subscription_exhausted`: the plans that can serve the request are at
     their usage limits, whether the gateway knew before the request or the
     provider refused it; `resets_at` (ISO 8601, and Retry-After) says when the
     first one is back, when that is known.
   - `grant_budget_exhausted`: the grant used the most tokens the user
     allowed it in a window (per five hours or per week), or the plans and
     keys that serve the request are at the limits the user set for the app;
     `resets_at` (and Retry-After) says when it serves again.
   - `link_device_offline`: the plans that can serve the request live on the
     user's computers, and none of those is online; the user opens Dari there.
     A request also ends with it when the computer serving it goes offline
     before it finishes: as this error when nothing was sent yet, or as the
     stream's error event mid-stream.
   - `credentials_missing`: the plans or keys that can serve the request are
     kept by the app, and their entries are missing from `Dari-Credentials`;
     `plans` lists those ids.
   - `plan_moved`: the plans or keys that can serve the request are kept in a
     mode the platform no longer allows for their kind; `plans` lists those ids
     so the app can open Link (update mode) to reconnect them.
   - `model_not_granted`: no granted plan serves the model the request named,
     or any model the router lists. */

import { providerForModel } from "@mupt-ai/dari-router/policy-engine";

import { HttpError } from "../http/errors.js";
import { providerLabel } from "../models/provider_defaults.js";
import { subscriptionModelProvider } from "../models/subscriptions.js";
import type { LinkSpend, LinkSubscription } from "../platform/platform.js";
import type { LinkUnavailable, ResolvedRouter, SubscriptionKind } from "../types.js";

export const LINK_GRANT_ERROR_CODES = [
  "subscription_exhausted",
  "grant_budget_exhausted",
  "link_device_offline",
  "credentials_expired",
  "credentials_missing",
  "provider_error",
  "plan_moved",
  "model_not_granted",
] as const;

export type LinkGrantErrorCode = (typeof LINK_GRANT_ERROR_CODES)[number];

export const LINK_TOKEN_ERROR_CODES = ["link_token_expired", "grant_revoked"] as const;

/** Who ended a grant. */
export const LINK_REVOKERS = ["user", "app", "reuse_detected"] as const;

export type LinkRevoker = (typeof LINK_REVOKERS)[number];

export const SUBSCRIPTION_PLAN_LABELS: Record<SubscriptionKind, string> = {
  anthropic_claude_code: "Claude Pro/Max/Ultra",
  openai_codex: "ChatGPT Plus/Pro",
  meta_muse: "Meta Muse",
  opencode_go: "OpenCode Go",
  xai_grok: "Grok",
  vercel_token_pass: "Vercel Token Pass",
};

export function linkTokenExpired(): HttpError {
  return new HttpError(401, "This Dari Link token expired. Refresh it and retry.", "link_token_expired");
}

export function linkGrantRevoked(revokedBy: string | null, revokedAt: string | null): HttpError {
  const who = revokedBy === "user"
    ? "The user revoked this Dari Link grant."
    : revokedBy === "app"
      ? "The app revoked this Dari Link grant."
      : revokedBy === "reuse_detected"
        ? "This Dari Link grant was revoked because a rotated refresh token was used again."
        : "This Dari Link grant was revoked.";
  return new HttpError(401, `${who} The user must link again.`, "grant_revoked", undefined, undefined, {
    ...(revokedBy === null ? {} : { revoked_by: revokedBy }),
    ...(revokedAt === null ? {} : { revoked_at: revokedAt }),
  });
}

/** The granted plans for a provider are all at their usage limits. */
export function plansExhausted(plans: readonly SubscriptionKind[], resetsAt: Date | null): LinkUnavailable {
  const until = resetsAt === null ? "" : ` The first is back at ${resetsAt.toISOString()}.`;
  return {
    code: "subscription_exhausted",
    message: `The ${names(plans)} subscriptions this Dari Link grant may use are at their usage limits.${until}`,
    resets_at: resetsAt?.toISOString() ?? null,
  };
}

/** The granted plans that can serve live on these computers, none of them online. */
export function devicesOffline(computers: readonly string[]): LinkUnavailable {
  const which = [...new Set(computers)].join(" and ");
  const are = computers.length > 1 ? "are" : "is";
  return {
    code: "link_device_offline",
    message: `${which} ${are} offline; open Dari on it to serve this Dari Link grant's plans.`,
  };
}

/** The computer serving a request went offline before the request finished. */
export function deviceWentOffline(computer: string | null): LinkUnavailable {
  return {
    code: "link_device_offline",
    message: `${computer ?? "The computer serving this request"} went offline before the request finished; open Dari on it to serve this Dari Link grant's plans.`,
  };
}

/** The `app`-kept plans' credentials in `Dari-Credentials` expired (or are within 60 s of expiry). */
export function credentialsExpired(plans: readonly string[]): LinkUnavailable {
  const unique = [...new Set(plans)];
  return {
    code: "credentials_expired",
    message: "The credentials sent in Dari-Credentials for this Dari Link grant have expired. Refresh them at POST /v1/link/credentials/refresh and retry.",
    ...(unique.length === 0 ? {} : { plans: unique }),
  };
}

/** The `app`-kept plans or keys that can serve this request are absent from `Dari-Credentials`. */
export function credentialsMissing(plans: readonly string[]): LinkUnavailable {
  const unique = [...new Set(plans)];
  return {
    code: "credentials_missing",
    message: "This Dari Link grant's app-kept plans require their credentials in the Dari-Credentials header.",
    ...(unique.length === 0 ? {} : { plans: unique }),
  };
}

/** The `dari`-kept plans that can serve this request were revoked at their provider and must be reconnected. */
export function planNeedsReconnect(plans: readonly string[]): LinkUnavailable {
  const unique = [...new Set(plans)];
  return {
    code: "credentials_missing",
    message: "The sign-in for one or more plans on this Dari Link grant was revoked by the provider. Open Link to reconnect them.",
    ...(unique.length === 0 ? {} : { plans: unique }),
  };
}

/** A `dari`-kept plan's provider refresh failed transiently (e.g. 408/429/5xx); retry shortly. */
export function providerRefreshFailed(plans: readonly string[]): LinkUnavailable {
  const unique = [...new Set(plans)];
  return {
    code: "provider_error",
    message: "The provider could not refresh that sign-in right now. Retry shortly.",
    ...(unique.length === 0 ? {} : { plans: unique }),
  };
}

/** The granted plans or keys are kept in a mode the platform no longer allows for their kind. */
export function planMoved(plans: readonly string[]): LinkUnavailable {
  const unique = [...new Set(plans)];
  return {
    code: "plan_moved",
    message: "This Dari Link grant's plans can no longer be served in their current keep mode. Open Link to reconnect them.",
    ...(unique.length === 0 ? {} : { plans: unique }),
  };
}

/** The grant used the most tokens the user allowed it in a window. */
export function budgetExhausted(resetsAt: Date): LinkUnavailable {
  return {
    code: "grant_budget_exhausted",
    message: `This Dari Link grant used the most tokens the user allowed this app. It is back at ${resetsAt.toISOString()}.`,
    resets_at: resetsAt.toISOString(),
  };
}

/** Every plan and key of the grant is at the monthly spend limit its user set. */
export function limitsReached(resetsAt: Date): LinkUnavailable {
  return {
    code: "grant_budget_exhausted",
    message: `Every plan and API key of this Dari Link grant is at the limit the user set. The first is back at ${resetsAt.toISOString()}.`,
    resets_at: resetsAt.toISOString(),
  };
}

/**
 * Why each model provider whose granted plans or keys are at the limits the
 * user set for the app is not served: keyed by the provider whose models the
 * plan or key serves, as `link_unavailable` is.
 */
export function userLimitsReached(
  reached: readonly { plan: LinkSubscription; spend: LinkSpend }[],
): Record<string, LinkUnavailable> {
  const byProvider = new Map<string, { plan: LinkSubscription; spend: LinkSpend }[]>();
  for (const entry of reached) {
    const provider = entry.plan.apiKeyProvider ?? subscriptionModelProvider(entry.plan.provider as SubscriptionKind);
    byProvider.set(provider, [...(byProvider.get(provider) ?? []), entry]);
  }
  return Object.fromEntries([...byProvider].map(([provider, entries]) => {
    const resetsAt = new Date(Math.min(...entries.map(({ spend }) => Date.parse(spend.resetsAt!))));
    const which = entries.map(({ plan, spend }) => {
      const what = plan.apiKeyProvider === undefined
        ? `${SUBSCRIPTION_PLAN_LABELS[plan.provider as SubscriptionKind] ?? plan.name} plan`
        : `${providerLabel(plan.apiKeyProvider)} API key`;
      const limit = spend.monthlyUsd !== null ? `${usd(spend.monthlyUsd)} monthly` : `${spend.maxPercent}% usage`;
      return `${what} is at the ${limit} limit`;
    });
    return [provider, {
      code: "grant_budget_exhausted",
      message: `This Dari Link grant's ${which.join(" and its ")} the user set for this app. It is back at ${resetsAt.toISOString()}.`,
      resets_at: resetsAt.toISOString(),
    }];
  }));
}

function usd(amount: number): string {
  return `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
}

/** A granted subscription, as a platform's resolve found it. */
export type LinkGrantedPlan = { kind: SubscriptionKind; unavailableUntil: Date | null };

/**
 * Why a grant serves nothing for each provider in `unserved` (the request
 * wanted it, the grant holds a plan for it, and no plan served): its plans
 * are all at their usage limits. Every platform's resolve says it this way.
 */
export function providersUnavailable(
  granted: readonly LinkGrantedPlan[],
  unserved: Iterable<string>,
  now: Date,
): Record<string, LinkUnavailable> {
  const unavailable: Record<string, LinkUnavailable> = {};
  for (const provider of unserved) {
    const plans = granted.filter((plan) => subscriptionModelProvider(plan.kind) === provider);
    if (plans.length === 0) continue;
    const held = plans.flatMap((plan) =>
      plan.unavailableUntil !== null && plan.unavailableUntil > now ? [plan.unavailableUntil] : []
    );
    unavailable[provider] = plansExhausted(
      plans.map((plan) => plan.kind),
      held.length === plans.length ? new Date(Math.min(...held.map((date) => date.getTime()))) : null,
    );
  }
  return unavailable;
}

/**
 * The error a grant that serves the request nothing gets: why its one pinned
 * model is not served, or why none is.
 */
export function linkNothingServed(
  unavailable: Record<string, LinkUnavailable>,
  pins: readonly { model: string }[] | null | undefined,
): HttpError {
  return pins?.length === 1
    ? modelNotServed({ link_unavailable: unavailable }, pins[0]!.model)
    : linkGrantUnavailableError(unavailable);
}

// Of several reasons, the one that says most: expired app-kept credentials win
// (401) so the SDK refreshes and retries once; a plan at its own usage limit is
// back soonest, a plan or key at the user's limit next, an offline computer
// waits on the user, missing credentials need the app's bundle, and a moved
// plan needs reconnecting in Link.
const LINK_UNAVAILABLE_ORDER: readonly string[] = [
  "credentials_expired",
  "subscription_exhausted",
  "grant_budget_exhausted",
  "link_device_offline",
  "credentials_missing",
  "provider_error",
  "plan_moved",
];

export function mostTelling<T extends { code?: string }>(causes: readonly T[]): T | undefined {
  const rank = (cause: T) => {
    const at = LINK_UNAVAILABLE_ORDER.indexOf(cause.code ?? "");
    return at < 0 ? LINK_UNAVAILABLE_ORDER.length : at;
  };
  return [...causes].sort((a, b) => rank(a) - rank(b))[0];
}

/** Merge several per-provider/per-model unavailability maps, keeping each key's most telling cause (and unioning `plans` on ties). */
export function mergeLinkUnavailable(
  ...maps: ReadonlyArray<Record<string, LinkUnavailable> | undefined>
): Record<string, LinkUnavailable> {
  const keys = new Set<string>();
  for (const map of maps) {
    if (map === undefined) continue;
    for (const key of Object.keys(map)) keys.add(key);
  }
  const merged: Record<string, LinkUnavailable> = {};
  for (const key of keys) {
    const causes = maps.flatMap((map) => (map?.[key] === undefined ? [] : [map[key]!]));
    const winner = mostTelling(causes);
    if (winner === undefined) continue;
    const samePlans = causes
      .filter((cause) => cause.code === winner.code)
      .flatMap((cause) => cause.plans ?? []);
    merged[key] = samePlans.length > 0 ? { ...winner, plans: [...new Set(samePlans)] } : winner;
  }
  return merged;
}

/** The granted plans' reasons with the user's limits, each key's most telling. */
export function withUserLimits(
  unavailable: Record<string, LinkUnavailable>,
  limited: Record<string, LinkUnavailable> = {},
): Record<string, LinkUnavailable> {
  return mergeLinkUnavailable(unavailable, limited);
}

/**
 * Why a grant serves nothing at all: its plans are expired, at their limits
 * (their own or the user's), offline, missing credentials, moved, or serve no
 * model.
 */
export function linkGrantUnavailableError(unavailable: Record<string, LinkUnavailable>): HttpError {
  const causes = Object.values(unavailable);
  const cause = mostTelling(causes);
  if (cause !== undefined) {
    const samePlans = causes
      .filter((entry) => entry.code === cause.code)
      .flatMap((entry) => entry.plans ?? []);
    return linkUnavailableError(
      samePlans.length > 0 ? { ...cause, plans: [...new Set(samePlans)] } : cause,
    );
  }
  return linkGrantError(
    "model_not_granted",
    "No subscription this Dari Link grant may use serves a model. GET /v1/link/grant shows the grant's plans and models.",
  );
}

/**
 * Why a grant cannot serve one model: its plan is at its limit or serves only
 * another client, or no granted plan serves the model at all.
 */
export function modelNotServed(
  credentials: Pick<ResolvedRouter, "link_unavailable">,
  modelId: string,
): HttpError {
  const cause = credentials.link_unavailable?.[modelId] ?? credentials.link_unavailable?.[providerForModel(modelId)];
  return cause === undefined ? modelNotGranted(modelId) : linkUnavailableError(cause);
}

export function modelNotGranted(modelId: string): HttpError {
  return linkGrantError(
    "model_not_granted",
    `No plan or API key on this Dari Link grant serves '${modelId}'. GET /v1/link/grant lists the models it can use.`,
  );
}

/** A name no catalog model has, and no granted gateway key serves. */
export function noSuchModel(name: string): HttpError {
  return linkGrantError(
    "model_not_granted",
    `No catalog model is named '${name}'. GET /v1/link/grant lists the models this Dari Link grant can use.`,
  );
}

export function linkUnavailableError(cause: LinkUnavailable): HttpError {
  const resetsAt = typeof cause.resets_at === "string" ? new Date(cause.resets_at) : null;
  return linkGrantError(
    cause.code,
    cause.message,
    resetsAt !== null && !Number.isNaN(resetsAt.getTime()) ? resetsAt : null,
    cause.plans,
  );
}

export function linkGrantError(
  code: LinkGrantErrorCode,
  message: string,
  resetsAt: Date | null = null,
  plans?: readonly string[],
): HttpError {
  const status = code === "credentials_expired" ? 401 : code === "provider_error" ? 502 : 424;
  const headers = resetsAt === null
    ? undefined
    : { "Retry-After": String(Math.max(1, Math.ceil((resetsAt.getTime() - Date.now()) / 1000))) };
  const body: Record<string, unknown> = {
    ...(resetsAt === null ? {} : { resets_at: resetsAt.toISOString() }),
    ...(plans !== undefined && plans.length > 0 ? { plans: [...new Set(plans)] } : {}),
  };
  return new HttpError(
    status,
    message,
    code,
    undefined,
    headers,
    Object.keys(body).length === 0 ? undefined : body,
  );
}

function names(plans: readonly SubscriptionKind[]): string {
  return [...new Set(plans.map((plan) => SUBSCRIPTION_PLAN_LABELS[plan]))].join(" and ");
}
