/**
 * The subscription endpoints the Dari CLI calls, with the same paths and JSON
 * shapes as the hosted API. The gateway is single-tenant: `current` is the
 * only organization, and every caller that passes the gateway's own auth owns
 * every subscription. Errors are `{"detail": "..."}`, which the CLI prints.
 */
import {
  SUBSCRIPTION_PROVIDERS,
  SubscriptionOAuthInputError,
  SubscriptionOAuthProviderError,
  completeOAuth,
  isChatGPTSignIn,
  startOAuth,
  type OAuthFetch,
  type SubscriptionProvider,
} from "../../sdk/oauth.js";
import { canonicalModelName } from "../../models/canonical.js";
import type { SubscriptionUsageWindow } from "../../providers/subscription_limits.js";
import { activeModelHolds, currentUsage, holdIsSignIn, isHeld, type PlanRecord } from "../../sdk/plans/store.js";
import { hasBankedResets, listResets, useReset, type ProviderBaseUrls } from "../../sdk/plans/resets.js";
import { refreshStaleUsage } from "../../sdk/plans/usage.js";
import { SubscriptionAccountConnectedError, type SubscriptionStore } from "./store.js";

export type SubscriptionHttpDeps = {
  store: SubscriptionStore;
  fetch: OAuthFetch;
  // Where Claude and ChatGPT are reached for usage and banked resets.
  baseUrls?: ProviderBaseUrls;
  now?: () => Date;
};

const BASE = "/v1/organizations/current/credentials";
// Subscription names are env-var-style, which keeps other credential routes
// such as `provider-credentials/...` out of these matches.
const NAMED = /^\/([A-Za-z_][A-Za-z0-9_]*)(\/label|\/mark-available|\/resets|\/resets\/[^/]+\/use)?$/;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Handle a subscription route, or return null when the request is not one. */
export async function handleSubscriptionRequest(
  request: Request,
  deps: SubscriptionHttpDeps,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return null;
  const path = url.pathname.slice(BASE.length);
  const now = deps.now?.() ?? new Date();
  try {
    if (path === "" && request.method === "GET") {
      // Plans whose usage is read only when asked, or idle since their last response.
      if (url.searchParams.get("refresh_usage") === "true") {
        await refreshStaleUsage(deps.store, { fetch: deps.fetch, now, onDemand: true, ...(deps.baseUrls ? { baseUrls: deps.baseUrls } : {}) });
      }
      return json(200, listBody(deps.store, now, url.searchParams.get("reported_only") === "true"));
    }
    if (path === "/oauth/sessions" && request.method === "POST") {
      return json(201, await startSession(deps, await readBody(request), now));
    }
    if (path === "/oauth/sessions/complete" && request.method === "POST") {
      return json(200, await completeSession(deps, await readBody(request), now));
    }
    if (path === "/plan-order" && request.method === "PUT") {
      // `dari accounts order`: the order a provider's plans serve in.
      const body = await readBody(request);
      const provider = body.provider;
      if (typeof provider !== "string" || !SUBSCRIPTION_PROVIDERS.includes(provider as SubscriptionProvider)) {
        throw new HttpError(400, `provider must be one of: ${SUBSCRIPTION_PROVIDERS.join(", ")}.`);
      }
      if (!Array.isArray(body.names) || !body.names.every((name) => typeof name === "string")) {
        throw new HttpError(400, "names must list the provider's plan names.");
      }
      try {
        deps.store.setPlanOrder(provider as SubscriptionProvider, body.names as string[]);
      } catch (error) {
        if (error instanceof RangeError) throw new HttpError(400, error.message);
        throw error;
      }
      return json(200, listBody(deps.store, now));
    }
    const named = NAMED.exec(path);
    if (named === null) return null;
    const name = named[1]!;
    const action = named[2];
    if (action === undefined && request.method === "DELETE") {
      // The hosted API requires `scope=user` so an old client deleting an
      // organization secret by name never disconnects a subscription.
      if (url.searchParams.get("scope") !== "user") throw new HttpError(400, "scope=user is required.");
      const removed = deps.store.disconnect(name);
      return json(200, credentialBody(found(removed, name), false, now));
    }
    if (action === "/label" && request.method === "PUT") {
      const body = await readBody(request);
      const label = body.label ?? null;
      if (label !== null && typeof label !== "string") throw new HttpError(400, "label must be a string.");
      let renamed: PlanRecord | null;
      try {
        renamed = deps.store.rename(name, label, now);
      } catch (error) {
        if (error instanceof RangeError) throw new HttpError(400, error.message);
        throw error;
      }
      return json(200, summary(deps.store, found(renamed, name), now));
    }
    if (action === "/mark-available" && request.method === "POST") {
      return json(200, summary(deps.store, found(deps.store.markAvailable(name, now), name), now));
    }
    if (action === "/resets" && request.method === "GET") {
      const credential = resettable(found(deps.store.getByName(name), name));
      const resets = await fromProvider(() => listResets({ ...deps, now }, credential));
      return json(200, {
        resets: resets.map((reset) => ({
          id: reset.id,
          label: reset.label,
          expires_at: reset.expiresAt?.toISOString() ?? null,
          usable: reset.usable,
        })),
        // Always read live here; hosted Dari may show an earlier list.
        read_at: null,
      });
    }
    if (action?.startsWith("/resets/") && request.method === "POST") {
      const credential = resettable(found(deps.store.getByName(name), name));
      const resetId = decodeURIComponent(action.slice("/resets/".length, -"/use".length));
      return json(200, { result: await fromProvider(() => useReset({ ...deps, now }, credential, resetId)) });
    }
    return null;
  } catch (error) {
    if (error instanceof HttpError) return json(error.status, { detail: error.message });
    if (error instanceof SubscriptionAccountConnectedError) {
      // Names the plan here that holds the account, for a caller that only
      // wanted the account connected.
      return json(409, { detail: error.message, connected: summary(deps.store, error.existing, now) });
    }
    if (error instanceof SubscriptionOAuthInputError) return json(400, { detail: error.message });
    if (error instanceof SubscriptionOAuthProviderError) return json(502, { detail: error.message });
    throw error;
  }
}

function listBody(store: SubscriptionStore, now: Date, reportedOnly = false) {
  const active = new Set(
    SUBSCRIPTION_PROVIDERS.map((provider) => store.activeCredential(provider, now)?.id),
  );
  return {
    credentials: store.list().map((credential) => credentialBody(credential, active.has(credential.id), now, reportedOnly)),
    // Plan gating is hosted-only; a self-hosted gateway always allows routing.
    autorouting_allowed: true,
  };
}

async function startSession(deps: SubscriptionHttpDeps, body: Record<string, unknown>, now: Date) {
  const provider = body.provider;
  if (typeof provider !== "string" || !SUBSCRIPTION_PROVIDERS.includes(provider as SubscriptionProvider)) {
    throw new HttpError(400, `provider must be one of: ${SUBSCRIPTION_PROVIDERS.join(", ")}.`);
  }
  const credentialName = body.credential_name ?? null;
  if (credentialName !== null && (typeof credentialName !== "string" || !credentialName.trim())) {
    throw new HttpError(400, "credential_name must be a non-empty string.");
  }
  const reconnecting = credentialName === null ? null : deps.store.getByName(credentialName);
  if (credentialName !== null && reconnecting?.provider !== provider) {
    throw new HttpError(404, `Unknown subscription credential ${JSON.stringify(credentialName)}.`);
  }
  // A ChatGPT plan signs in with the Codex CLI's sign-in, whose plans report
  // usage and bank limit resets, or with Sign in with ChatGPT, whose do not.
  const signIn = body.sign_in ?? "codex";
  if (signIn !== "chatgpt" && signIn !== "codex") throw new HttpError(400, "sign_in must be chatgpt or codex.");
  const authorization = await startOAuth(provider as SubscriptionProvider, {
    fetch: deps.fetch,
    now,
    ...(signIn === "chatgpt" ? { agentHostId: deps.store.agentHostId() } : {}),
  });
  const session = deps.store.createSession(
    {
      provider: provider as SubscriptionProvider,
      flow: authorization.interval === undefined ? authorization.flow
        : { ...authorization.flow, interval: String(authorization.interval) },
      credentialName,
      owner: null,
      expiresAt: authorization.expiresAt,
    },
    now,
  );
  return {
    provider,
    session_token: session.token,
    authorization_url: authorization.authorizationUrl,
    expires_at: authorization.expiresAt.toISOString(),
    user_code: authorization.userCode,
    interval: authorization.interval,
  };
}

async function completeSession(deps: SubscriptionHttpDeps, body: Record<string, unknown>, now: Date) {
  const token = body.session_token;
  const authorizationResponse = body.authorization_response ?? "";
  if (typeof token !== "string" || !token || typeof authorizationResponse !== "string") {
    throw new HttpError(400, "session_token and authorization_response must be strings.");
  }
  const session = deps.store.getSession(token);
  if (session === null) throw new HttpError(400, "Invalid subscription authorization session.");
  if (session.expiresAt <= now) {
    deps.store.deleteSession(token);
    throw new HttpError(400, "Subscription authorization session has expired. Start again.");
  }
  // The CLI recognizes the pending message and may retry before the provider allows it.
  const { flow } = session;
  if (flow.pending && Number(flow.nextPoll) > now.getTime()) {
    throw new SubscriptionOAuthInputError(flow.pending, "authorization_pending");
  }
  const tokens = await completeOAuth(session.provider, flow, authorizationResponse, {
    fetch: deps.fetch,
    now,
  }).catch(error => {
    if (error instanceof SubscriptionOAuthInputError) {
      if (error.code === "authorization_pending" || error.code === "slow_down") {
        const interval = Number(flow.interval ?? 5) + (error.code === "slow_down" ? 5 : 0);
        deps.store.updateSessionFlow(token, {
          ...flow, pending: error.message, interval: String(interval),
          nextPoll: String((deps.now?.() ?? new Date()).getTime() + interval * 1000),
        });
      } else if (error.code === "authorization_denied" || error.code === "authorization_expired") {
        deps.store.deleteSession(token);
      }
    }
    throw error;
  });
  deps.store.deleteSession(token);
  const stored = deps.store.connect(tokens, session.credentialName, now);
  if (stored === null) {
    throw new HttpError(404, `Unknown subscription credential ${JSON.stringify(session.credentialName)}.`);
  }
  return summary(deps.store, stored, now);
}

function summary(store: SubscriptionStore, credential: PlanRecord, now: Date) {
  return credentialBody(credential, store.activeCredential(credential.provider, now)?.id === credential.id, now);
}

const FIVE_HOURS = 5 * 60;
const ONE_WEEK = 7 * 24 * 60;
const ONE_MONTH = 30 * 24 * 60;

// A model family's own window is named for the family's catalog models.
const MODEL_FAMILY_NAMES = { fable: "Claude Fable" } as const;

/** What to call a window: 5 Hour, Weekly, Monthly, Claude Fable Weekly. */
function usageWindowLabel(window: SubscriptionUsageWindow): string {
  const minutes = window.minutes;
  const length = minutes === ONE_WEEK ? "Weekly"
    : minutes === ONE_MONTH ? "Monthly"
    : minutes % (24 * 60) === 0 ? `${minutes / (24 * 60)} Day`
    : minutes % 60 === 0 ? `${minutes / 60} Hour`
    : `${minutes} Minute`;
  return window.modelFamily === undefined ? length : `${MODEL_FAMILY_NAMES[window.modelFamily]} ${length}`;
}

/**
 * The usage to show, as the hosted API shows it: every running window, a
 * held plan's window full. A hold ends when the window that ran out resets,
 * so the shared window resetting with it shows full; a hold for a refused
 * sign-in is no limit and fills none. Usage reported without
 * per-window detail, and holds without a matching window, are named by how
 * far off their reset is: only a weekly or monthly window resets more than
 * five hours out, and only OpenCode Go's monthly one more than a week.
 */
export function usageBody(credential: PlanRecord, now: Date, reportedOnly: boolean) {
  const inferred = (resetsAt: Date) => {
    const left = resetsAt.getTime() - now.getTime();
    if (left > ONE_WEEK * 60_000) return ONE_MONTH;
    return left > FIVE_HOURS * 60_000 ? ONE_WEEK : FIVE_HOURS;
  };
  const usage = currentUsage(credential, now);
  // The limits command displays holds separately and needs real durations for pace.
  let windows = usage?.windows ?? [];
  if (!reportedOnly && usage !== null && windows.length === 0) {
    windows = [{ minutes: inferred(usage.resetsAt), utilization: usage.utilization, resetsAt: usage.resetsAt }];
  }
  if (!reportedOnly && isHeld(credential, now) && !holdIsSignIn(credential)) {
    const held = credential.unavailableUntil!;
    const gap = (window: SubscriptionUsageWindow) => Math.abs(window.resetsAt.getTime() - held.getTime());
    // The hold is the plan's; it never fills a model family's window.
    const closest = windows.filter((window) => window.modelFamily === undefined)
      .reduce<SubscriptionUsageWindow | null>((best, window) => best === null || gap(window) < gap(best) ? window : best, null);
    const minutes = closest !== null && gap(closest) < 15 * 60_000 ? closest.minutes : inferred(held);
    windows = [
      ...windows.filter((window) => window.modelFamily !== undefined || window.minutes !== minutes),
      { minutes, utilization: 1, resetsAt: held },
    ].sort((a, b) => a.minutes - b.minutes || (a.modelFamily ?? "").localeCompare(b.modelFamily ?? ""));
  }
  if (windows.length === 0) return null;
  return {
    utilization: usage?.utilization ?? 1,
    resets_at: (usage?.resetsAt ?? windows[0]!.resetsAt).toISOString(),
    // When the plan's usage was last read; null for a hold with no reading.
    observed_at: usage === null ? null : credential.usage?.observedAt.toISOString() ?? null,
    windows: windows.map((window) => ({
      label: usageWindowLabel(window),
      ...(reportedOnly ? { observed_at: window.observedAt ?? credential.usage?.observedAt.toISOString() } : {}),
      ...(window.modelFamily === undefined ? {} : { model_family: window.modelFamily }),
      minutes: window.minutes,
      utilization: window.utilization,
      resets_at: window.resetsAt.toISOString(),
    })),
  };
}

function safeMetadata(credential: PlanRecord): Record<string, string> {
  const metadata: Record<string, string> = {};
  if (credential.accountEmail !== null) metadata.account_email = credential.accountEmail;
  if (credential.accountId !== null) metadata.account_id = credential.accountId;
  // How a ChatGPT plan signed in: only Codex's sign-in reports usage and banks resets.
  if (credential.provider === "openai_codex") metadata.sign_in = isChatGPTSignIn(credential.refreshToken) ? "chatgpt" : "codex";
  return metadata;
}

function credentialBody(credential: PlanRecord, active: boolean, now: Date, reportedOnly = false) {
  const held = isHeld(credential, now);
  return {
    id: credential.id,
    name: credential.name,
    label: credential.label,
    // The account, as hosted Dari shows a plan's: its email and, where the
    // provider names one, its account (a ChatGPT workspace).
    safe_metadata: safeMetadata(credential),
    // Hosted organizations also hold organization-scoped secrets; every
    // subscription here belongs to the gateway's one user.
    credential_scope: "user",
    oauth_provider: credential.provider,
    created_at: credential.createdAt.toISOString(),
    last_used_at: credential.lastUsedAt?.toISOString() ?? null,
    needs_reconnect: credential.signInRefused !== null,
    sign_in_expires_at: credential.signInExpiresAt?.toISOString() ?? null,
    unavailable_until: held ? credential.unavailableUntil!.toISOString() : null,
    unavailable_reason: held ? credential.unavailableReason : null,
    // Models at their own usage limit; the plan still serves the others.
    model_holds: activeModelHolds(credential, now).map((hold) => ({
      model: hold.model,
      display_name: canonicalModelName(hold.model),
      unavailable_until: hold.until.toISOString(),
      reason: hold.reason,
    })),
    subscription_active: active,
    // The share of its tightest window the plan last reported used, and
    // every window as shown; null when it reports none and is not held.
    usage: usageBody(credential, now, reportedOnly),
  };
}

function resettable(credential: PlanRecord): PlanRecord {
  if (!hasBankedResets(credential)) throw new HttpError(400, "Only Claude Code plans and ChatGPT plans signed in with Codex have banked resets.");
  return credential;
}

// A provider that fails to answer is a bad gateway, as on hosted Dari.
async function fromProvider<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, error instanceof Error ? error.message : String(error));
  }
}

function found(credential: PlanRecord | null, name: string): PlanRecord {
  if (credential === null) throw new HttpError(404, `Unknown subscription credential ${JSON.stringify(name)}.`);
  return credential;
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new HttpError(400, "Request body must be JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}
