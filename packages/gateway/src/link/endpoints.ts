/* Dari Link: OAuth 2.0 authorization code grants with PKCE (S256) that let an
   app send one user's requests on the subscriptions the user chose. The
   gateway serves the protocol, the approval page, and the connections page
   on every platform; the platform (LinkExecution.link, made by
   link/service.ts) stores apps, grants, and tokens, and says who its users
   are.

   - GET  /.well-known/oauth-authorization-server   metadata (RFC 8414)
   - POST /v1/link/register      open client registration (RFC 7591)
   - GET  /v1/link/authorize     the approval page
   - POST /v1/link/authorize     each step of the page: connect a plan, then
                                 approve or deny; returns `code`
                                 or `error` to the app: on its redirect URI,
                                 or with `response_mode=web_message` posted
                                 to the window that opened the page
   - POST /v1/link/token         `authorization_code`, `refresh_token`, and
                                 token exchange for a child token (RFC 8693)
   - POST /v1/link/revoke        the app revokes its grant (RFC 7009)
   - GET  /v1/link/grant         the grant a link access token belongs to
   - GET  /v1/link/usage         what the grant's requests used, by tag and time
   - POST /v1/link/apps          register an app (bearer: the user's key)
   - GET  /v1/link/grants        the user's grants, each granted plan and
                                 key's spend this month with it
   - DELETE /v1/link/grants/{id} the user revokes a grant and its tokens
   - PUT  /v1/link/grants/{id}/budget  the user sets or removes the grant's
                                 budget: the most tokens the app may use per
                                 five hours and per week
   - PUT  /v1/link/grants/{id}/limits  the user sets the most the grant may
                                 spend on each of its plans and keys a month
   - GET  /v1/link/plans         the plans and keys the user can grant, and
                                 whose API key they can add
   - POST /v1/link/plans         the user adds an API key
   - DELETE /v1/link/plans/{id}  the user removes an API key, or a plan on a
                                 computer that is on; every grant stops sharing
                                 it, and one left with nothing ends
   - GET  /v1/link/devices       the user's computers, which hold their plans
   - PUT  /v1/link/devices/{id}  the user names one of their computers
   - DELETE /v1/link/devices/{id}  the user removes one of their computers:
                                 one that is on has its plans signed out, one
                                 that is off keeps them; either leaves Link
   - PUT  /v1/link/grants/{id}   change a grant's plans and keys

   The user's own routes take their personal key, or on hosted Dari their
   signed-in session, as the bearer.
   - GET  /v1/link/session       where a platform's sign-in returns the user
   - GET  /v1/link/connections   the page where the approval page's user sees
                                 the apps they connected, sets each one's
                                 limits, shares more with it or disconnects
                                 it, and removes plans
   - POST /v1/link/connections   each of those changes
   - GET  /v1/link/devices/connect  Dari for Mac's sign-in, which pairs the Mac
   - GET  /v1/link/connections/add  the user adds a plan or key of their own,
                                 for no app yet, in the approval page's steps
   - POST /v1/link/connections/add  each of those steps

   Managed Link only shares a local model or a Sign in with ChatGPT
   account already connected on the Mac. The latter works only for native
   clients on that Mac; it cannot be served through the relay. Self-hosted
   gateways keep the kinds of plan their operator configured.

   A confidential client authenticates at the token and revocation endpoints
   with HTTP Basic (`client_id:client_secret`); a public one sends `client_id`
   in the body.

   The user picks a plan, signs in to its provider, and allows the app. The
   gateway keeps who they are in a signed, HttpOnly, SameSite=Lax cookie
   scoped to /v1/link/, so the next app that asks finds their plans connected
   and the connections page knows them. On a platform with accounts (hosted:
   Dari's own sign-in) they sign in first and are that account, with the plans
   it already has; elsewhere their first plan makes them a user. Every change
   needs that cookie and a form token derived from it, so another site cannot
   make one. */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { isReasoningEffort, providerForModel } from "@mupt-ai/dari-router/policy-engine";

import { bearerToken } from "../http/auth.js";
import { errorResponse, HttpError } from "../http/errors.js";
import {
  decodeCredentials,
  encodeCredentials,
  mergeCredentials,
  toRequestCredentials,
  type LinkCredentialMap,
  type LinkRequestCredentialMap,
} from "./credentials.js";
import {
  credentialsExpired,
  linkUnavailableError,
  modelNotGranted,
  mostTelling,
  noSuchModel,
  SUBSCRIPTION_PLAN_LABELS,
  type LinkGrantErrorCode,
} from "./errors.js";
import {
  earliestCredentialExpiry,
  isAppCredentialExpired,
  parseRequestCredentials,
  refreshKeptCredentials,
  sealChildTokenCredentials,
} from "./kept_credentials.js";
import { DEVICE_PLAN_KINDS, modelSubscriptions, subscriptionClient } from "../models/subscriptions.js";
import type {
  LinkAvailability,
  LinkExecution,
  LinkApp,
  LinkApprovalPage,
  LinkLimit,
  LinkClient,
  LinkConnect,
  LinkConnection,
  LinkDevice,
  LinkDevicePairing,
  LinkEvent,
  LinkEventName,
  LinkPlanAdded,
  LinkGrantDetail,
  LinkChildPlan,
  LinkInference,
  LinkKeep,
  LinkKeeps,
  LinkKind,
  LinkSpend,
  LinkKeyProvider,
  LinkManagedGrant,
  LinkUsageTotals,
  LinkUsageWindow,
  LinkPlatform,
  LinkSignIn,
  LinkBudget,
  LinkBudgetStanding,
  LinkSubscription,
  LinkTokens,
} from "./contracts.js";
import { DEFAULT_ROUTER_ALIAS } from "../platform/routing_contract.js";
import { CANONICAL_ROUTER_MODEL, explicitModelId, explicitModelSlug } from "../protocol/input/router_model.js";
import { CANONICAL_MODELS, canonicalModelDeprecated, canonicalModelName } from "../models/canonical.js";
import { listedContextWindow } from "../models/context_limits.js";
import { gatewayFor, isGatewayModel } from "../models/gateways.js";
import { budgetBody, limitsBody, nextMonthStart, spendBody, validBudget, validLimits } from "./budget.js";
import { catalogModelFor } from "./grant_access.js";
import { appServes, devicePlanReady, localChatGPT, nativeChatGPTClient, validDeviceSelection, shareableDevicePlan, DEFAULT_KEEP, INFERENCES, KEEP_MODES, registeredRedirect } from "./grants.js";
import { planProperties } from "./service.js";
import { requestTags } from "../runtime/request_tags.js";
import type { ClientHarness, SubscriptionKind } from "../types.js";
import { parseJsonRequest } from "../ingress/json.js";
import { DARI_MARK, ICONS, linkLogo } from "./assets.js";
import { GEIST_WOFF2 } from "./font.js";
import { linkRoutes } from "../telemetry/usage.js";

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
// The base64url SHA-256 of a verifier.
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const MAX_APP_NAME_CHARS = 100;
const MAX_REDIRECT_URIS = 10;
const MAX_REGISTRATION_BYTES = 8_192;
// Open registration is unauthenticated, so each gateway process takes at most
// this many per minute.
const MAX_REGISTRATIONS_PER_MINUTE = 20;
const GRANT_ROUTE = /^\/v1\/link\/grants\/([^/]+)$/;
const PLAN_ROUTE = /^\/v1\/link\/plans\/([^/]+)$/;
const DEVICES_PATH = "/v1/link/devices";
// A computer's id is its gateway's, `gw_...`, apart from the pairing routes beside it.
const DEVICE_ROUTE = /^\/v1\/link\/devices\/(gw_[^/]+)$/;
const MAX_DEVICE_NAME = 64;
const GRANT_BUDGET_ROUTE = /^\/v1\/link\/grants\/([^/]+)\/budget$/;
const GRANT_LIMITS_ROUTE = /^\/v1\/link\/grants\/([^/]+)\/limits$/;
const MAX_GRANT_CREDENTIALS = 50;
const MAX_TAG_KEY_CHARS = 64;
// Who the approval page's user is. Without accounts the cookie is who they
// are, so it lasts a year from their last plan; with accounts, a month from
// their sign-in, which is a click away again.
const USER_COOKIE = "dari_link_user";
const USER_SECONDS = 365 * 24 * 60 * 60;
const ACCOUNT_SECONDS = 30 * 24 * 60 * 60;
// A provider sign-in under way, for as long as providers keep one open.
const CONNECT_COOKIE = "dari_link_connect";
const CONNECT_SECONDS = 15 * 60;
// A sign-in at the platform under way: the state its ticket must carry.
const SIGN_IN_COOKIE = "dari_link_sign_in";
const SIGN_IN_SECONDS = 15 * 60;
// Marks a page the platform's sign-in returned to. Still signed out there, the
// browser did not keep the cookie, and the page says so rather than sending
// it to sign in again, which would go round forever.
const SIGNED_IN_PARAM = "signed_in";
// How long after the platform signed the user in its ticket is good.
const TICKET_MS = 2 * 60 * 1000;
const SESSION_PATH = "/v1/link/session";
// How often the page asks a provider whether the user approved its code.
const DEVICE_POLL_SECONDS = 5;
// How often a page waiting on the user's computer asks whether it is there.
const COMPUTER_POLL_SECONDS = 2;
// Names what a page shows, so a waiting page can tell when that changed.
const PAGE_MARK_HEADER = "X-Dari-Link-Page";
const AUTHORIZE_PATH = "/v1/link/authorize";
const CONNECTIONS_PATH = "/v1/link/connections";
// Where a signed-in user adds a plan or key of their own, for no app yet.
const ADD_PATH = "/v1/link/connections/add";
const DEVICE_CONNECT_PATH = "/v1/link/devices/connect";
// The state Dari for Mac sends, which it matches when the browser hands back.
const APP_STATE = /^[A-Za-z0-9_-]{16,128}$/;
// Names, in the connect cookie, a sign-in for a plan that joins no app. No
// grant has this id.
const NO_APP = "+";
// Where the pages' cookies are sent.
const COOKIE_PATH = "/v1/link/";
const CALLBACK_SCRIPT_PATH = "/v1/link/callback.js";
// The approval page's typeface.
const FONT_PATH = "/v1/link/geist.woff2";
const GRANT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const USAGE_REQUEST_ROUTE = /^\/v1\/link\/usage\/requests\/([^/]{1,200})$/;
// `response_mode=web_message`: the result is posted to the window that opened
// the approval page, for an app that opens it as a popup.
const WEB_MESSAGE = "web_message";
/** The `type` of the message a `web_message` approval posts to its opener. */
export const LINK_MESSAGE_TYPE = "dari-link";
// A step the user reached in the popup; never a result.
export const LINK_EVENT_TYPE = "dari-link-event";
// The one scope: route model requests on the granted plans.
export const LINK_SCOPE = "route";
const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const CHILD_TOKEN_DEFAULT_SECONDS = 60 * 60;
const CHILD_TOKEN_MAX_SECONDS = 12 * 60 * 60;
const MAX_MODEL_CHARS = 200;
const MAX_PURPOSE_CHARS = 200;
const MAX_CHILD_MODELS = 16;
// Every kind of plan an app can ask for. The platform says which of them it
// connects, and in what order (`LinkApprovalPage.connectable`).
const PLAN_KINDS: readonly SubscriptionKind[] = DEVICE_PLAN_KINDS;
// An API key, as a kind an app asks for in `plans` and reads on a grant.
const API_KEY = "api_key";
type OfferKind = SubscriptionKind | typeof API_KEY;
const OFFER_KINDS: readonly OfferKind[] = [...PLAN_KINDS, API_KEY];
// `plans=supported` offers every plan Link can, and every API key.
const SUPPORTED = "supported";

export const LINK_ROUTE_PREFIX = "/v1/link/";
const LINK_TOKEN_CREATE_PATH = "/v1/link/link_token/create";
const LINK_TOKEN_PREFIX = "link-";
// A link token is good this long, as long as Plaid's.
const LINK_TOKEN_SECONDS = 4 * 60 * 60;
export const LINK_METADATA_PATH = "/.well-known/oauth-authorization-server";

/** The PKCE S256 challenge for a code verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export async function handleLinkRequest(request: Request, platform: LinkExecution): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const link = platform.link;
  if (link === undefined) return errorResponse(new HttpError(404, "Not found", "not_found"));
  try {
    if (pathname === LINK_METADATA_PATH && request.method === "GET") {
      return withCors(Response.json(metadata(publicOrigin(request), link)));
    }
    if (pathname === CALLBACK_SCRIPT_PATH && request.method === "GET") {
      return new Response(CALLBACK_SCRIPT, {
        headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=300" },
      });
    }
    if (pathname === FONT_PATH && request.method === "GET") {
      return new Response(GEIST_WOFF2, {
        headers: { "Content-Type": "font/woff2", "Cache-Control": "public, max-age=31536000, immutable" },
      });
    }
    if (pathname === AUTHORIZE_PATH && request.method === "GET") {
      return await authorizePage(link, request, url.searchParams);
    }
    if (pathname === AUTHORIZE_PATH && request.method === "POST") {
      return await authorizeSubmit(link, request, new URLSearchParams(await request.text()));
    }
    if (pathname === SESSION_PATH && request.method === "GET") {
      return await signedIn(link.approval, request, url.searchParams);
    }
    if (pathname === CONNECTIONS_PATH && request.method === "GET") {
      return await connectionsPage(link.approval, request);
    }
    if (pathname === CONNECTIONS_PATH && request.method === "POST") {
      return await connectionsSubmit(link.approval, request, new URLSearchParams(await request.text()));
    }
    if (pathname === DEVICE_CONNECT_PATH && request.method === "GET") {
      return await connectDevice(link.approval, request, url.searchParams);
    }
    if (pathname === ADD_PATH && request.method === "GET") {
      return await addPlan(link.approval, request, null);
    }
    if (pathname === ADD_PATH && request.method === "POST") {
      return await addPlan(link.approval, request, new URLSearchParams(await request.text()));
    }
    if (request.method === "OPTIONS" && (CORS_PATHS.has(pathname) || USAGE_REQUEST_ROUTE.test(pathname))) {
      return withCors(new Response(null, { status: 204 }));
    }
    if (pathname === "/v1/link/token" && request.method === "POST") {
      return withCors(await oauthEndpoint(() => token(platform, link, request)));
    }
    if (pathname === "/v1/link/credentials/refresh" && request.method === "POST") {
      return withCors(await refreshCredentialsEndpoint(link, request));
    }
    if (pathname === LINK_TOKEN_CREATE_PATH && request.method === "POST") {
      return await oauthEndpoint(() => createLinkToken(link, request));
    }
    if (pathname === "/v1/link/register" && request.method === "POST") {
      return withCors(await registerClient(link, request));
    }
    if (pathname === "/v1/link/revoke" && request.method === "POST") {
      return withCors(await oauthEndpoint(() => revoke(link, request)));
    }
    if (pathname === "/v1/link/grant" && request.method === "GET") {
      return withCors(await grant(platform, link, request));
    }
    if (pathname === "/v1/link/usage" && request.method === "GET") {
      return withCors(await usage(link, request, url.searchParams));
    }
    const requestUsage = USAGE_REQUEST_ROUTE.exec(pathname);
    if (requestUsage !== null && request.method === "GET") {
      return withCors(await usage(link, request, new URLSearchParams(), decodeURIComponent(requestUsage[1]!)));
    }
    if (pathname === "/v1/link/apps" && request.method === "POST") {
      return await registerApp(link, request);
    }
    if (isManagementPath(pathname)) {
      if (request.method === "OPTIONS") return withManagementCors(new Response(null, { status: 204 }));
      const response = await manage(link, request, pathname);
      if (response !== null) return withManagementCors(response);
    }
    return errorResponse(new HttpError(404, "Not found", "not_found"));
  } catch (error) {
    const response = linkErrorResponse(error);
    if (isManagementPath(pathname)) return withManagementCors(response);
    return CORS_PATHS.has(pathname) || USAGE_REQUEST_ROUTE.test(pathname) ? withCors(response) : response;
  }
}

function isManagementPath(pathname: string): boolean {
  return pathname === "/v1/link/grants" || pathname === "/v1/link/plans"
    || pathname === DEVICES_PATH || DEVICE_ROUTE.test(pathname)
    || pathname.startsWith("/v1/link/grants/") || pathname.startsWith("/v1/link/plans/");
}

// The user's own routes are called from Dari's web app too, with a bearer
// token and no cookie, so any origin may call.
function withManagementCors(response: Response): Response {
  response.headers.set("Access-Control-Allow-Origin", "*");
  response.headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  response.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  response.headers.set("Access-Control-Max-Age", "600");
  return response;
}

function managedGrantBody(grant: LinkManagedGrant) {
  return {
    ...(grant.subscriptionBlocked && { subscription_blocked: true }),
    ...(grant.canShareLocal !== undefined && { can_share_local: grant.canShareLocal }),
    id: grant.id,
    client_id: grant.clientId,
    app_name: grant.appName,
    credential_ids: grant.credentialIds,
    created_at: grant.createdAt,
    budget: budgetBody(grant.budget),
    limits: limitsBody(grant.limits),
    spend: spendBody(grant.spend),
  };
}

// A plan or key the user can grant, as the grant body names its plans.
function planBody(plan: LinkSubscription) {
  const keyFor = plan.apiKeyProvider;
  const kind = plan.provider as SubscriptionKind;
  return {
    id: plan.id,
    kind: keyFor === undefined ? kind : API_KEY,
    title: keyFor === undefined ? KINDS[kind]?.name ?? kind : plan.name,
    ...(keyFor === undefined ? {} : { provider: keyFor }),
    plan: localChatGPT(plan) ? "ChatGPT" : keyFor === undefined ? SUBSCRIPTION_PLAN_LABELS[kind] ?? kind : `${plan.name} API Key`,
    label: planLabel(plan),
    account_email: plan.accountEmail,
    kept_by: plan.keptBy,
    ...(plan.appClientId === undefined ? {} : { app_client_id: plan.appClientId }),
    ...(plan.needsReconnect ? { needs_reconnect: true } : {}),
    last_used_at: plan.lastUsedAt,
    ...deviceBody(plan),
    ...usageBody(plan),
  };
}

// When a plan's hold at its usage limit ends, the quota windows it last
// reported, and when they were read.
function usageBody(plan: LinkSubscription) {
  return {
    unavailable_until: plan.unavailableUntil,
    usage_observed_at: plan.usage.length === 0 ? null : plan.usageObservedAt,
    usage: plan.usage.map((window) => ({
      ...(window.modelFamily === undefined ? {} : { model_family: window.modelFamily }),
      window_minutes: window.minutes,
      utilization: window.utilization,
      resets_at: window.resetsAt,
    })),
  };
}

// For a plan on one of the user's computers: which, and whether it is online
// to serve.
function deviceBody(plan: LinkSubscription) {
  return plan.device === undefined ? {} : { ...(localChatGPT(plan) && { local_chatgpt: plan.localChatGPT }), device: { id: plan.device.id, name: plan.device.name, online: plan.device.online } };
}

// The credential ids a request names: distinct, and not too many.
function credentialIdsFrom(value: unknown): string[] {
  if (
    !Array.isArray(value) || value.length === 0 || value.length > MAX_GRANT_CREDENTIALS
    || !value.every((id) => typeof id === "string" && id.length > 0)
  ) {
    throw new HttpError(400, "credential_ids must list one or more of your plans and keys.", "invalid_request_error", "credential_ids");
  }
  return [...new Set(value as string[])];
}

function limitsFrom(value: unknown) {
  const limits = validLimits(value ?? []);
  if (limits === null) {
    throw new HttpError(
      400,
      "limits must be a list of {credential_id, max_percent} for plans and {credential_id, monthly_usd} for API keys, with distinct credential_ids, max_percent above 0 and at most 100, and monthly_usd a dollar amount of 0 or more; [] removes them.",
      "invalid_request_error",
      "limits",
    );
  }
  return limits;
}

/** The user's own routes; null for a path and method none of them serve. */
async function manage(link: LinkPlatform, request: Request, pathname: string): Promise<Response | null> {
    const apiKey = bearerToken(request.headers);
    if (pathname === "/v1/link/grants" && request.method === "GET") {
      return Response.json({ grants: (await link.grants(apiKey)).map(managedGrantBody) });
    }
    if (pathname === "/v1/link/plans" && request.method === "GET") {
      const plans = await link.plans(apiKey);
      // Plans with the same `account` are one provider account, such as one
      // ChatGPT account on two computers. It is the id of that account's first
      // plan, never the provider's own account id.
      const accountOf = accountsById(plans);
      return Response.json({
        plans: plans.map((plan) => ({ ...planBody(plan), account: accountOf.get(plan.id)!.id })),
        // Whose API key the user can add.
        key_providers: link.approval.keyProviders,
      });
    }
    if (pathname === "/v1/link/plans" && request.method === "POST") {
      const body = (await parseJsonRequest(request)) as Record<string, unknown> | null;
      if (typeof body?.provider !== "string") {
        throw new HttpError(400, "provider must be one of key_providers.", "invalid_request_error", "provider");
      }
      const key = typeof body.api_key === "string" ? body.api_key.trim() : "";
      if (!key) throw new HttpError(400, "api_key must be the provider's API key.", "invalid_request_error", "api_key");
      return Response.json(planBody(await link.addKey({ apiKey, provider: body.provider, key })), { status: 201 });
    }
    const planRoute = PLAN_ROUTE.exec(pathname);
    if (planRoute !== null && request.method === "DELETE") {
      const credentialId = decodeURIComponent(planRoute[1]!);
      if (!(await link.removePlan({ apiKey, credentialId }))) {
        throw new HttpError(404, `No plan or key ${credentialId}.`, "not_found");
      }
      return Response.json({ id: credentialId, removed: true });
    }
    if (pathname === DEVICES_PATH && request.method === "GET") {
      return Response.json({ devices: await link.devices(apiKey) });
    }
    const deviceRoute = DEVICE_ROUTE.exec(pathname);
    if (deviceRoute !== null && request.method === "PUT") {
      const deviceId = decodeURIComponent(deviceRoute[1]!);
      const name = ((await parseJsonRequest(request)) as { name?: unknown } | null)?.name;
      if (typeof name !== "string" || name.trim().length > MAX_DEVICE_NAME) {
        throw new HttpError(400, `name must be text of at most ${MAX_DEVICE_NAME} characters; "" goes back to the computer's own name.`, "invalid_request_error", "name");
      }
      if (!(await link.renameDevice({ apiKey, deviceId, name: name.trim() }))) {
        throw new HttpError(404, `No computer ${deviceId}.`, "not_found");
      }
      const device = (await link.devices(apiKey)).find((candidate) => candidate.id === deviceId);
      return Response.json(device);
    }
    if (deviceRoute !== null && request.method === "DELETE") {
      const deviceId = decodeURIComponent(deviceRoute[1]!);
      if (!(await link.removeDevice({ apiKey, deviceId }))) throw new HttpError(404, `No computer ${deviceId}.`, "not_found");
      return Response.json({ id: deviceId, removed: true });
    }
    const limitsRoute = GRANT_LIMITS_ROUTE.exec(pathname);
    if (limitsRoute !== null && request.method === "PUT") {
      const grantId = decodeURIComponent(limitsRoute[1]!);
      const limits = limitsFrom(((await parseJsonRequest(request)) as { limits?: unknown } | null)?.limits);
      if (!(await link.setLimits({ apiKey, grantId, limits }))) {
        throw new HttpError(404, `No grant ${grantId}.`, "not_found");
      }
      return Response.json({ id: grantId, limits: limitsBody(limits) });
    }
    const budgetRoute = GRANT_BUDGET_ROUTE.exec(pathname);
    if (budgetRoute !== null && request.method === "PUT") {
      const grantId = decodeURIComponent(budgetRoute[1]!);
      const body = await parseJsonRequest(request);
      const budget = validBudget((body as { budget?: unknown } | null)?.budget);
      if (budget === null) {
        throw new HttpError(
          400,
          "budget must be a list of {window_minutes, max_tokens} with distinct window_minutes of 300 or 10080 and max_tokens a positive whole number; [] removes it.",
          "invalid_request_error",
          "budget",
        );
      }
      if (!(await link.setBudget({ apiKey, grantId, budget }))) {
        throw new HttpError(404, `No grant ${grantId}.`, "not_found");
      }
      return Response.json({ id: grantId, budget: budgetBody(budget) });
    }
    const grantRoute = GRANT_ROUTE.exec(pathname);
    if (grantRoute !== null && request.method === "PUT") {
      const grantId = decodeURIComponent(grantRoute[1]!);
      const body = (await parseJsonRequest(request)) as Record<string, unknown> | null;
      const updated = await link.updateGrant({ apiKey, grantId, credentialIds: credentialIdsFrom(body?.credential_ids) });
      if (!updated) throw new HttpError(404, `No grant ${grantId}.`, "not_found");
      const grant = (await link.grants(apiKey)).find((candidate) => candidate.id === grantId);
      if (grant === undefined) throw new HttpError(404, `No grant ${grantId}.`, "not_found");
      return Response.json(managedGrantBody(grant));
    }
    if (grantRoute !== null && request.method === "DELETE") {
      const grantId = decodeURIComponent(grantRoute[1]!);
      if (!(await link.revokeGrant({ apiKey, grantId }))) {
        throw new HttpError(404, `No grant ${grantId}.`, "not_found");
      }
      return Response.json({ id: grantId, revoked: true });
    }
    return null;
}

// A refusal keeps its own message; a failure says nothing of its cause but a
// request id, which the log line carries with the detail.
function linkErrorResponse(error: unknown): Response {
  if (error instanceof HttpError && error.status < 500) return errorResponse(error);
  const requestId = randomUUID();
  console.error(`dari link request ${requestId} failed`, error);
  return errorResponse(new HttpError(
    error instanceof HttpError ? error.status : 500,
    `Dari Link request failed. Request id ${requestId}.`,
    error instanceof HttpError ? error.code : "link_request_failed",
    undefined,
    undefined,
    { request_id: requestId },
  ));
}

function metadata(origin: string, link: LinkPlatform) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
    response_modes_supported: ["query", WEB_MESSAGE],
    // The origin a `web_message` result is posted from: the page that approves.
    web_message_origin: origin,
    token_endpoint: `${origin}/v1/link/token`,
    registration_endpoint: `${origin}/v1/link/register`,
    revocation_endpoint: `${origin}/v1/link/revoke`,
    // A script for the redirect URI's page that hands an approval back to the
    // window that opened the popup (see the README's callback contract).
    callback_script: `${origin}${CALLBACK_SCRIPT_PATH}`,
    // Where users manage the apps they connected.
    connected_apps_uri: `${origin}${CONNECTIONS_PATH}`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token", TOKEN_EXCHANGE_GRANT],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    scopes_supported: [LINK_SCOPE],
  };
}

// The origin apps reach the gateway at; a TLS-terminating proxy says https.
function publicOrigin(request: Request): string {
  const url = new URL(request.url);
  const forwarded = (name: string) => request.headers.get(name)?.split(",")[0]?.trim();
  return `${forwarded("x-forwarded-proto") === "https" ? "https:" : url.protocol}//${forwarded("x-forwarded-host") || url.host}`;
}

// A browser request sent by another site: Sec-Fetch-Site says so, and where a
// browser sends none, an Origin other than the gateway's.
function crossSite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site !== "same-origin" && site !== "none";
  const origin = request.headers.get("origin");
  return origin !== null && origin !== publicOrigin(request);
}

function badRequest(description: string, title = "Invalid Request") {
  return { title, description };
}

// Never redirect a malformed request to an unverified URI.
function refusalPage({ title, description }: ReturnType<typeof badRequest>): Response {
  return page(title, `<div class="body"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div>`, { status: 400 });
}

function isHttps(request: Request): boolean {
  return publicOrigin(request).startsWith("https:");
}

async function registerApp(link: LinkPlatform, request: Request): Promise<Response> {
  const apiKey = bearerToken(request.headers);
  const app = await link.registerApp({ apiKey, ...linkAppMetadata(link, await parseJsonRequest(request)) });
  return Response.json(
    // The secret is shown this once; only its hash is stored.
    { ...appBody(app), ...(app.clientSecret === undefined ? {} : { client_secret: app.clientSecret }) },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
}

let registrationWindow = { startedAt: 0, count: 0 };

// RFC 7591: an app registers itself: a public client (PKCE, no secret), or with
// `client_secret_basic` a confidential one, whose secret is returned this once.
// Either way the user still approves every grant. Hosted Dari needs the
// organization's key as a Bearer token, so the app belongs to that organization.
async function registerClient(link: LinkPlatform, request: Request): Promise<Response> {
  const now = Date.now();
  if (now - registrationWindow.startedAt >= 60_000) registrationWindow = { startedAt: now, count: 0 };
  if (registrationWindow.count >= MAX_REGISTRATIONS_PER_MINUTE) {
    return Response.json(
      { error: "temporarily_unavailable", error_description: "Too many registrations. Retry in a minute." },
      { status: 429, headers: { "Retry-After": "60" } },
    );
  }
  const text = await request.text();
  if (text.length > MAX_REGISTRATION_BYTES) {
    return registrationError("invalid_client_metadata", `The registration must be at most ${MAX_REGISTRATION_BYTES} bytes.`);
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    return registrationError("invalid_client_metadata", "The registration must be a JSON object.");
  }
  const authMethod = body.token_endpoint_auth_method ?? "none";
  if (authMethod !== "none" && authMethod !== "client_secret_basic") {
    return registrationError(
      "invalid_client_metadata",
      "token_endpoint_auth_method must be none (a public client) or client_secret_basic (a confidential client).",
    );
  }
  let client;
  let keepModes;
  let inference;
  try {
    const refuse = (message: string, param: string): never => {
      throw new HttpError(400, message, param === "redirect_uris" ? "invalid_redirect_uri" : "invalid_client_metadata");
    };
    if (link.approval?.deviceOnboarding && body.chatgpt_sign_in !== undefined && body.chatgpt_sign_in !== "chatgpt") {
      refuse("Use Sign in with ChatGPT on the device.", "chatgpt_sign_in");
    }
    client = validClient(link, body.client_name, body.redirect_uris, refuse);
    keepModes = appKeepModes(link, body.keep_modes, refuse);
    inference = appInference(link, body.inference, refuse);
  } catch (error) {
    if (error instanceof HttpError) return registrationError(error.code, error.message);
    throw error;
  }
  let app;
  try {
    app = await link.registerApp({
      ...client,
      ...(keepModes === undefined ? {} : { keepModes }),
      ...(inference === undefined ? {} : { inference }),
      // No header is no key; a malformed one is refused.
      apiKey: request.headers.has("authorization") ? bearerToken(request.headers) : undefined,
      confidential: authMethod === "client_secret_basic",
    });
  } catch (error) {
    // A refused request is the caller's to fix; a server failure goes to the
    // same masked response as every other Link request.
    if (error instanceof HttpError && error.status < 500) {
      return Response.json(
        { error: error.code, error_description: error.message },
        { status: error.status, headers: { "Cache-Control": "no-store" } },
      );
    }
    throw error;
  }
  // Only apps actually created count against the cap, so refused keys cannot
  // exhaust it for everyone else.
  registrationWindow.count += 1;
  return Response.json(
    {
      client_id: app.clientId,
      // The secret is shown this once; only its hash is stored.
      ...(app.clientSecret === undefined ? {} : { client_secret: app.clientSecret, client_secret_expires_at: 0 }),
      client_name: app.name,
      redirect_uris: app.redirectUris,
      inference: app.inference,
      keep_modes: app.keepModes,
      client_id_issued_at: Math.floor(now / 1000),
      token_endpoint_auth_method: authMethod,
      grant_types: ["authorization_code", "refresh_token", TOKEN_EXCHANGE_GRANT],
      response_types: ["code"],
      scope: LINK_SCOPE,
    },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
}

function registrationError(error: string, description: string): Response {
  return Response.json({ error, error_description: description }, { status: 400, headers: { "Cache-Control": "no-store" } });
}

/**
 * An app's name, redirect URIs, whether it is confidential, and where it lets
 * sign-ins be kept (undefined when not given), as every registration takes
 * them; HttpError(400) for anything else.
 */
export function linkAppMetadata(
  link: Pick<LinkPlatform, "httpRedirectHosts" | "keeps"> & Partial<Pick<LinkPlatform, "approval">>,
  body: { name?: unknown; chatgpt_sign_in?: unknown; redirect_uris?: unknown; confidential?: unknown; keep_modes?: unknown; inference?: unknown },
): { name: string; redirectUris: string[]; confidential: boolean; keepModes?: LinkKeep[]; inference?: LinkInference } {
  const refuse = (message: string, param: string): never => {
    throw new HttpError(400, message, "invalid_request_error", param);
  };
  if (link.approval?.deviceOnboarding && body.chatgpt_sign_in !== undefined && body.chatgpt_sign_in !== "chatgpt") {
    refuse("Use Sign in with ChatGPT on the device.", "chatgpt_sign_in");
  }
  const { name, redirectUris } = validClient(link, body.name, body.redirect_uris, refuse);
  if (body.confidential !== undefined && typeof body.confidential !== "boolean") {
    refuse("confidential must be a boolean.", "confidential");
  }
  const keepModes = appKeepModes(link, body.keep_modes, refuse);
  const inference = appInference(link, body.inference, refuse);
  return {
    name,
    redirectUris,
    confidential: body.confidential === true,
    ...(keepModes === undefined ? {} : { keepModes }),
    ...(inference === undefined ? {} : { inference }),
  };
}

/** Whether this platform reaches users' computers, where local models run. */
export function reachesComputers(link: Pick<LinkPlatform, "keeps"> & Partial<Pick<LinkPlatform, "approval"> & Pick<LinkApprovalPage, "deviceOnboarding">>): boolean {
  return !!link.deviceOnboarding || !!link.approval?.deviceOnboarding
    || Object.values(link.keeps).some((allowed) => allowed?.includes("device"));
}

/**
 * An app's `inference`: undefined when not given. Refused when unknown, and
 * `local` on a platform that reaches no computer (a self-hosted gateway),
 * since such an app could connect nothing.
 */
function appInference(
  link: Pick<LinkPlatform, "keeps"> & Partial<Pick<LinkPlatform, "approval">>,
  raw: unknown,
  refuse: (message: string, param: string) => never,
): LinkInference | undefined {
  if (raw === undefined) return undefined;
  if (link.approval?.deviceOnboarding && raw !== "local") refuse("Managed Link requires local inference.", "inference");
  if (!(INFERENCES as readonly unknown[]).includes(raw)) refuse("inference must be \"local\", \"cloud\", or \"both\".", "inference");
  if (raw === "local" && !reachesComputers(link)) {
    refuse("This gateway runs no local models; inference must be \"cloud\" or \"both\".", "inference");
  }
  return raw as LinkInference;
}

/**
 * An app's `keep_modes`, in `KEEP_MODES` order: undefined when not given.
 * Refused when empty, when it names an unknown mode, or when this platform
 * keeps sign-ins in none of them (a self-hosted gateway never on the user's
 * computer), since such an app could connect nothing.
 */
function appKeepModes(
  link: Pick<LinkPlatform, "keeps"> & Partial<Pick<LinkPlatform, "approval">>,
  raw: unknown,
  refuse: (message: string, param: string) => never,
): LinkKeep[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every(isKeepMode)) {
    refuse("keep_modes must list one or more of \"device\", \"app\", and \"dari\".", "keep_modes");
  }
  const modes = KEEP_MODES.filter((mode) => (raw as unknown[]).includes(mode));
  if (link.approval?.deviceOnboarding && modes.join() !== "device") refuse("Managed Link requires device sign-in.", "keep_modes");
  const offered = new Set(Object.values(link.keeps).flatMap((allowed) => allowed ?? []));
  if (reachesComputers(link)) offered.add("device");
  if (!modes.some((mode) => offered.has(mode))) {
    refuse(`This gateway keeps sign-ins only as ${[...offered].map((mode) => `"${mode}"`).join(" or ") || "nothing"}; keep_modes must include one of them.`, "keep_modes");
  }
  return modes;
}

function validClient(
  link: Pick<LinkPlatform, "httpRedirectHosts">,
  rawName: unknown,
  rawRedirectUris: unknown,
  refuse: (message: string, param: string) => never,
): { name: string; redirectUris: string[] } {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (!name || name.length > MAX_APP_NAME_CHARS) refuse(`The name must be 1 to ${MAX_APP_NAME_CHARS} characters.`, "name");
  if (
    !Array.isArray(rawRedirectUris)
    || rawRedirectUris.length === 0
    || rawRedirectUris.length > MAX_REDIRECT_URIS
    || !rawRedirectUris.every((uri) => typeof uri === "string" && validRedirectUri(uri, link.httpRedirectHosts ?? []))
  ) {
    refuse(
      `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs, each https or http on localhost${(link.httpRedirectHosts ?? []).length > 0 ? " or an allowed dev host" : ""}, without a fragment.`,
      "redirect_uris",
    );
  }
  return { name, redirectUris: [...new Set(rawRedirectUris as string[])] };
}

function appBody(app: LinkApp) {
  return {
    client_id: app.clientId,
    name: app.name,
    redirect_uris: app.redirectUris,
    token_endpoint_auth_method: app.confidential ? "client_secret_basic" : "none",
    inference: app.inference,
    keep_modes: app.keepModes,
  };
}

// Public clients redirect to their own HTTPS origin or to a loopback port;
// a self-hosted gateway may also allow http on hosts it lists (`*.suffix`
// matches any subdomain).
function validRedirectUri(value: string, httpHosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash !== "" || value.includes("#")) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    || httpHosts.some((host) => host.startsWith("*.") ? url.hostname.endsWith(host.slice(1)) : url.hostname === host);
}

// A form or JSON body as form fields.
async function formBody(request: Request): Promise<URLSearchParams | null> {
  const contentType = request.headers.get("content-type") ?? "";
  try {
    return contentType.includes("application/json")
      ? new URLSearchParams(stringFields(await parseJsonRequest(request)))
      : new URLSearchParams(await request.text());
  } catch {
    return null;
  }
}

// The client a token or revocation request is from: HTTP Basic for a
// confidential client (RFC 6749 section 2.3.1), else `client_id` in the body.
function clientFrom(request: Request, body: URLSearchParams): LinkClient | null {
  const named = body.get("client_id") ?? "";
  const authorization = request.headers.get("authorization") ?? "";
  if (!/^basic /i.test(authorization)) return named ? { clientId: named } : null;
  let clientId: string;
  let clientSecret: string;
  try {
    const decoded = Buffer.from(authorization.slice(6).trim(), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 0) throw new Error();
    clientId = decodeURIComponent(decoded.slice(0, separator));
    clientSecret = decodeURIComponent(decoded.slice(separator + 1));
  } catch {
    throw invalidClient();
  }
  if (!clientId || (named && named !== clientId)) throw invalidClient();
  return { clientId, ...(clientSecret ? { clientSecret } : {}) };
}

function invalidClient(): HttpError {
  return new HttpError(401, "Unknown client, or a missing or wrong client secret.", "invalid_client");
}

// Token endpoint (RFC 6749 section 5): form or JSON body, OAuth error shape.
async function token(platform: LinkExecution, link: LinkPlatform, request: Request): Promise<Response> {
  const body = await formBody(request);
  if (body === null) return oauthError("invalid_request", "The request body must be a form or a JSON object.");
  const client = clientFrom(request, body);
  if (client === null) return oauthError("invalid_request", "client_id is required.");
  if (link.approval?.deviceOnboarding && body.get("credentials")) {
    const entries = decodeCredentials(body.get("credentials")!);
    if (Object.values(entries).some((entry) => entry.kind !== "api_key")) {
      return oauthError("invalid_request", "Hosted Link does not accept subscription credentials.");
    }
  }
  const grantType = body.get("grant_type");
  if (grantType === "authorization_code") {
    const code = body.get("code") ?? "";
    const verifier = body.get("code_verifier");
    if (!code) return oauthError("invalid_request", "code is required.");
    // Validate any incoming `credentials` bundle before redeeming the one-time code.
    const rawCredentials = body.get("credentials");
    const exchange = {
      clientId: client.clientId,
      incoming: rawCredentials === null ? undefined : rawCredentials ? decodeCredentials(rawCredentials) : {},
    };
    if (verifier === null && client.clientSecret !== undefined) {
      // A code from a link token: the client's secret proves it, as Plaid's
      // public token exchange does. It was approved on one of the app's
      // redirect URIs, which the link token named.
      const app = await link.authenticateClient(client);
      const codeChallenge = linkTokenChallenge(link, app.clientId);
      let failure: unknown = new HttpError(400, "The authorization code is invalid, expired, or already used.", "invalid_grant");
      for (const redirectUri of app.redirectUris) {
        let tokens: LinkTokens;
        try {
          tokens = await link.exchangeCode({ ...client, code, redirectUri, codeChallenge });
        } catch (error) {
          failure = error;
          continue;
        }
        return await tokenResponse(platform, link, request, tokens, exchange);
      }
      throw failure;
    }
    const redirectUri = body.get("redirect_uri") ?? "";
    if (!redirectUri) return oauthError("invalid_request", "redirect_uri is required with code_verifier.");
    if (!VERIFIER.test(verifier ?? "")) {
      return oauthError("invalid_request", "code_verifier must be 43 to 128 unreserved characters.");
    }
    const tokens = await link.exchangeCode({
      ...client,
      code,
      redirectUri,
      codeChallenge: pkceChallenge(verifier!),
    });
    return await tokenResponse(platform, link, request, tokens, exchange);
  }
  if (grantType === "refresh_token") {
    const refreshToken = body.get("refresh_token") ?? "";
    if (!refreshToken) return oauthError("invalid_request", "refresh_token is required.");
    return await tokenResponse(platform, link, request, await link.refresh({ ...client, refreshToken }));
  }
  if (grantType === TOKEN_EXCHANGE_GRANT) return await childToken(platform, link, client, body);
  return oauthError(
    "unsupported_grant_type",
    `grant_type must be authorization_code, refresh_token, or ${TOKEN_EXCHANGE_GRANT}.`,
  );
}

// Refresh `app`-kept provider tokens in `credentials` that expire within 5 minutes.
async function refreshCredentialsEndpoint(link: LinkPlatform, request: Request): Promise<Response> {
  if (link.approval?.deviceOnboarding) return oauthError("invalid_grant", "Hosted Link does not refresh subscriptions.");
  try {
    const body = await formBody(request);
    if (body === null) return oauthError("invalid_request", "The request body must be a form or a JSON object.");
    const client = clientFrom(request, body);
    if (client === null) return oauthError("invalid_request", "client_id is required.");
    const refreshToken = body.get("refresh_token") ?? "";
    const credentials = body.get("credentials") ?? "";
    if (!refreshToken) return oauthError("invalid_request", "refresh_token is required.");
    if (!credentials) return oauthError("invalid_request", "credentials is required.");
    const refreshed = await refreshKeptCredentials(link, { ...client, refreshToken, credentials });
    return Response.json(refreshed, { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (error.code === "invalid_client") {
      return oauthError("invalid_client", error.message, 401, { "WWW-Authenticate": 'Basic realm="dari-link"' });
    }
    if (error.code === "refresh_race") return oauthError("refresh_race", error.message, 409);
    if (error.status === 400 || error.status === 502) return oauthError(error.code, error.message, error.status);
    throw error;
  }
}

async function tokenResponse(
  platform: LinkExecution,
  link: LinkPlatform,
  request: Request,
  tokens: LinkTokens,
  exchange?: { clientId: string; incoming: LinkCredentialMap | undefined },
): Promise<Response> {
  const detail = await link.grant(tokens.accessToken);
  // Only code exchange delivers credentials. An explicitly empty bundle still
  // needs a reply so the app can drop credentials removed from its grant.
  let delivered: LinkCredentialMap | undefined;
  if (exchange) {
    const { clientId, incoming } = exchange;
    const ids = detail.subscriptions
      .filter((plan) => plan.keptBy === "app" && plan.appClientId === clientId)
      .map((plan) => plan.id);
    if (ids.length || incoming !== undefined) {
      const pending = ids.length ? await link.takePendingCredentials(clientId, ids) : {};
      delivered = mergeCredentials(incoming ?? {}, pending, new Set(ids));
    }
  }
  return Response.json(
    {
      access_token: tokens.accessToken,
      token_type: "Bearer",
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      ...(delivered === undefined ? {} : { credentials: encodeCredentials(delivered) }),
      ...(await grantBody(
        platform,
        link,
        request,
        tokens.accessToken,
        detail,
        delivered === undefined ? undefined : toRequestCredentials(delivered),
      )),
    },
    { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } },
  );
}

/**
 * RFC 8693: trade the grant's access token for a child token that serves only
 * the models it names, for a sandbox or worker that must hold nothing more.
 * `model` is required and repeats (up to 16); `thinking` pins the level each
 * is served at (see below); `expires_in` is 60 seconds to 12 hours (default
 * 1 hour); `tags` labels its requests like the X-Dari-Tags header. Every
 * model is checked at mint: one the grant cannot serve refuses the whole
 * mint with `invalid_target`, and `error_code` (with `resets_at` when known)
 * says why as a request would: `model_not_granted`, `subscription_exhausted`,
 * or `grant_budget_exhausted`.
 */
async function childToken(
  platform: LinkExecution,
  link: LinkPlatform,
  client: LinkClient,
  body: URLSearchParams,
): Promise<Response> {
  const subjectToken = body.get("subject_token") ?? "";
  if (!subjectToken || body.get("subject_token_type") !== ACCESS_TOKEN_TYPE) {
    return oauthError("invalid_request", `subject_token is required, with subject_token_type ${ACCESS_TOKEN_TYPE}.`);
  }
  // `model` repeats for each model; `thinking` is absent (none pinned), given
  // once (pinned for every model), or given once per model in order, with
  // `default` leaving that model unpinned.
  const names = body.getAll("model").map((named) => explicitModelId(named) ?? named);
  if (names.length === 0 || names.length > MAX_CHILD_MODELS || names.some((name) => !name || name.length > MAX_MODEL_CHARS)) {
    return oauthError(
      "invalid_request",
      `model is required, 1 to ${MAX_CHILD_MODELS} times: catalog models such as dari/model/openai/gpt-5.5.`,
    );
  }
  const levels = body.getAll("thinking");
  if (levels.length > 1 && levels.length !== names.length) {
    return oauthError("invalid_request", "Give thinking once for every model, or once per model in the same order.");
  }
  const thinkingFor = (index: number): string | undefined => {
    const level = levels.length === 0 ? undefined : levels.length === 1 ? levels[0] : levels[index];
    return level === "default" ? undefined : level;
  };
  const badLevel = names.map((_, index) => thinkingFor(index)).find((level) => level !== undefined && !isReasoningEffort(level));
  if (badLevel !== undefined) {
    return oauthError("invalid_request", `thinking '${badLevel}' is not a thinking level: give one such as low or high, or default.`);
  }
  const expiresIn = body.has("expires_in") ? Number(body.get("expires_in")) : CHILD_TOKEN_DEFAULT_SECONDS;
  if (!Number.isInteger(expiresIn) || expiresIn < 60 || expiresIn > CHILD_TOKEN_MAX_SECONDS) {
    return oauthError("invalid_request", `expires_in must be 60 to ${CHILD_TOKEN_MAX_SECONDS} seconds.`);
  }
  let tags: Record<string, string>;
  try {
    tags = requestTags(body.get("tags"));
  } catch {
    return oauthError("invalid_request", "tags must be comma-separated key=value pairs.");
  }
  const rawCredentials = body.get("credentials");
  const incomingCredentials: LinkCredentialMap | undefined = rawCredentials
    ? decodeCredentials(rawCredentials)
    : undefined;
  const resolveCredentials = incomingCredentials === undefined ? undefined : toRequestCredentials(incomingCredentials);
  // The grant must hold a plan for the model's provider; whether that plan
  // can serve is decided on each request.
  let detail: LinkGrantDetail;
  try {
    detail = await link.grant(subjectToken);
  } catch (error) {
    if (!(error instanceof HttpError) || (error.status !== 401 && error.status !== 403)) throw error;
    // A grant that was revoked, or a token that expired, says which.
    if (error.code === "grant_revoked" || error.code === "link_token_expired") return refusedWith("invalid_grant", error);
    return oauthError("invalid_grant", "subject_token must be a live access token of this client's grant.");
  }
  let plan: LinkChildPlan | undefined;
  if (body.has("plan_id") || body.has("plan_kind")) {
    const id = body.get("plan_id");
    const kind = body.get("plan_kind");
    if (!link.bindChildPlan || !id || body.getAll("plan_id").length !== 1 || body.getAll("plan_kind").length !== 1
      || (kind !== "openai_codex" && kind !== "anthropic_claude_code") || names.length !== 1 || body.has("credentials")) {
      return oauthError("invalid_target", "A plan-bound child requires one gateway-kept plan, its kind and one model on a supporting gateway.");
    }
    const only = detail.subscriptions[0];
    if (detail.subscriptions.length !== 1 || only?.id !== id || only.provider !== kind || only.keptBy !== "dari") {
      return oauthError("invalid_target", "The grant must contain only the requested gateway-kept subscription.");
    }
    plan = { id, kind };
  }
  // The model must be one the grant serves some client now, by the names a
  // request may use (a catalog id, its bare form, or a dated snapshot), at a
  // level it offers. A model only Claude Code is served (a Claude plan's) can
  // be minted; the child token's requests are then served only from Claude Code.
  const resolved = await Promise.all(
    [undefined, ...grantClients(detail)].map(async (harness) =>
      await servedRouterOrRefusal(platform, subjectToken, harness, resolveCredentials)
    ),
  );
  const served = resolved.filter((router): router is LinkAvailability => !(router instanceof HttpError));
  // Why a name the grant does not serve now is not served: no such model, the
  // plans or keys serving it are at a limit, or the grant holds none.
  const whyNot = (name: string): HttpError => {
    // A catalog model, or a gateway's model by its full id.
    const known = catalogModelFor(name, CANONICAL_MODELS.map((entry) => entry.id))
      ?? (isGatewayModel(name) ? name : null);
    if (known === null) return noSuchModel(name);
    // Each client's reason, as a request would say it, and a grant that
    // serves no client anything says why: the most telling of them.
    const causes = served.flatMap((router) => {
      const cause = router.link_unavailable?.[known] ?? router.link_unavailable?.[providerForModel(known)];
      return cause === undefined ? [] : [linkUnavailableError(cause)];
    });
    if (served.length === 0) causes.push(...resolved.filter((router): router is HttpError => router instanceof HttpError));
    return mostTelling(causes) ?? modelNotGranted(known);
  };
  const servable = [...new Set(served.flatMap((router) => router?.link_models ?? []))];
  // A gateway the grant holds a key for serves any model of its own, by full id.
  const gateways = new Set(served.flatMap((router) => Object.keys(router?.link_key_gateways ?? {})));
  const gatewayModel = (name: string) => {
    const id = name.toLowerCase();
    const gateway = id.split("/")[0]!;
    return gateways.has(gateway) && id.length > gateway.length + 1 ? id : null;
  };
  const models: Array<{ model: string; thinking?: string }> = [];
  for (const [index, name] of names.entries()) {
    const model = catalogModelFor(name, servable) ?? gatewayModel(name);
    if (model === null) return refusedWith("invalid_target", whyNot(name));
    if (models.some((entry) => entry.model === model)) {
      return oauthError("invalid_target", `'${model}' is named twice.`);
    }
    const thinking = thinkingFor(index);
    const offered = CANONICAL_MODELS.find((entry) => entry.id === model)?.thinking_levels;
    if (thinking !== undefined && offered !== undefined && !offered.includes(thinking)) {
      return oauthError("invalid_target", `'${model}' has no thinking level '${thinking}'; it offers ${offered.join(", ")}.`);
    }
    models.push({ model, ...(thinking === undefined ? {} : { thinking }) });
  }
  // Seal `app`-kept access tokens covering the requested models into the child
  // token itself; expiry is capped to the earliest carried access token's expiry.
  let effectiveExpiresIn = expiresIn;
  let tokenSuffix: string | undefined;
  if (incomingCredentials !== undefined) {
    const carried: LinkCredentialMap = {};
    const now = new Date();
    for (const plan of detail.subscriptions) {
      if (plan.keptBy !== "app" || plan.appClientId !== client.clientId) continue;
      const covers = plan.apiKeyProvider !== undefined
        ? models.some(({ model }) => providerForModel(model) === plan.apiKeyProvider || model.startsWith(`${plan.apiKeyProvider}/`))
        : plan.provider === "local" ? models.some(({ model }) => model === plan.name)
        : models.some(({ model }) => modelSubscriptions(model).includes(plan.provider as SubscriptionKind));
      if (!covers) continue;
      const entry = incomingCredentials[plan.id];
      if (entry === undefined) continue;
      if (entry.kind === "api_key") {
        if (plan.apiKeyProvider === entry.provider) carried[plan.id] = entry;
      } else if (plan.apiKeyProvider === undefined && plan.provider === entry.kind && !isAppCredentialExpired(entry, now)) {
        carried[plan.id] = entry;
      }
    }
    if (Object.keys(carried).length > 0) {
      const earliest = earliestCredentialExpiry(carried);
      if (earliest !== null) {
        const remainingSeconds = Math.floor((earliest.getTime() - now.getTime()) / 1000);
        if (remainingSeconds <= 0) {
          const expiredIds = Object.entries(carried)
            .filter(([, entry]) => entry.kind !== "api_key" && Date.parse(entry.expires_at) <= now.getTime())
            .map(([id]) => id);
          return refusedWith("invalid_target", linkUnavailableError(credentialsExpired(expiredIds)));
        }
        effectiveExpiresIn = Math.min(expiresIn, remainingSeconds);
      }
      tokenSuffix = sealChildTokenCredentials(link.approval.sessionSecret(), carried);
    }
  }
  if (plan && models[0]?.model !== names[0]) return oauthError("invalid_target", "Use the exact catalog model ID.");
  const child = await link.exchangeToken({
    ...(plan ? { plan: link.bindChildPlan!(detail.id, plan) } : {}),
    ...client,
    subjectToken,
    models,
    expiresIn: effectiveExpiresIn,
    tags,
    ...(tokenSuffix === undefined ? {} : { tokenSuffix }),
  });
  return Response.json(
    {
      access_token: child.accessToken,
      issued_token_type: ACCESS_TOKEN_TYPE,
      token_type: "Bearer",
      expires_in: child.expiresIn,
      grant_id: child.grantId,
      ...(plan ? { plan_id: plan.id, plan_kind: plan.kind } : {}),
      models: models.map((entry) => ({ model: explicitModelSlug(entry.model), thinking: entry.thinking ?? null })),
      ...(Object.keys(tags).length === 0 ? {} : { tags }),
    },
    { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } },
  );
}

// RFC 7009: the app ends its own grant, as when its user disconnects there.
// The response is 200 whether or not the token was live.
async function revoke(link: LinkPlatform, request: Request): Promise<Response> {
  const body = await formBody(request);
  if (body === null) return oauthError("invalid_request", "The request body must be a form or a JSON object.");
  const client = clientFrom(request, body);
  const presented = body.get("token") ?? "";
  if (client === null || !presented) return oauthError("invalid_request", "client_id and token are required.");
  await link.revokeToken({ ...client, token: presented });
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}

async function grant(platform: LinkExecution, link: LinkPlatform, request: Request): Promise<Response> {
  const accessToken = bearerToken(request.headers);
  const linkCredentials = parseRequestCredentials(
    request.headers,
    accessToken,
    link.approval?.sessionSecret ? () => link.approval.sessionSecret() : undefined,
  );
  const detail = await link.grant(accessToken);
  return Response.json(await grantBody(platform, link, request, accessToken, detail, linkCredentials), { headers: { "Cache-Control": "no-store" } });
}

/**
 * What the grant's requests used, child tokens' included: `tag=k=v`
 * (repeatable; every one must match) and `since`/`until` (ISO 8601) filter.
 * Input tokens exclude cache reads and writes whatever the protocol.
 */
async function usage(link: LinkPlatform, request: Request, params: URLSearchParams, requestId?: string): Promise<Response> {
  const accessToken = bearerToken(request.headers);
  const tags: Record<string, string> = {};
  for (const pair of params.getAll("tag")) {
    const at = pair.indexOf("=");
    const key = pair.slice(0, at).trim();
    if (at <= 0 || !key) throw new HttpError(400, "Each tag filter must be key=value.", "invalid_request_error", "tag");
    tags[key] = pair.slice(at + 1).trim();
  }
  const time = (name: "since" | "until"): Date | undefined => {
    const value = params.get(name);
    if (value === null) return undefined;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new HttpError(400, `${name} must be an ISO 8601 time.`, "invalid_request_error", name);
    }
    return date;
  };
  const since = time("since");
  const until = time("until");
  // `group_by=tag:<key>` also totals the requests by that tag's values.
  const groupBy = params.get("group_by");
  const groupByTag = groupBy === null ? undefined : groupBy.startsWith("tag:") ? groupBy.slice(4).trim() : "";
  if (groupByTag !== undefined && (groupByTag === "" || groupByTag.length > MAX_TAG_KEY_CHARS)) {
    throw new HttpError(400, "group_by must be tag:<key>.", "invalid_request_error", "group_by");
  }
  const result = await link.usage({
    accessToken,
    tags,
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    ...(groupByTag === undefined ? {} : { groupByTag }),
    ...(requestId === undefined ? {} : { requestId }),
  });
  // One request's usage (its `X-Request-Id`) is a 404 until it is recorded,
  // a moment after its response ends.
  if (requestId !== undefined && result.requests === 0) {
    throw new HttpError(404, `No recorded request ${requestId} of this grant yet.`, "not_found");
  }
  const totals = (value: LinkUsageTotals) => ({
    requests: value.requests,
    errors: value.errors,
    input_tokens: value.inputTokens,
    output_tokens: value.outputTokens,
    cache_read_tokens: value.cacheReadTokens,
    cache_write_tokens: value.cacheWriteTokens,
  });
  return Response.json(
    {
      ...totals(result),
      complete_through: result.completeThrough,
      by_model: result.byModel.map((entry) => ({ model: entry.model, thinking: entry.thinking, ...totals(entry) })),
      ...(result.byTag === undefined
        ? {}
        : { by_tag: result.byTag.map((entry) => ({ value: entry.value, ...totals(entry) })) }),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

function stringFields(body: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(body).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value]] : typeof value === "number" ? [[key, String(value)]] : []
    ),
  );
}

/**
 * What a grant lets its app do: each granted plan, its quota, and the models
 * it serves now, by the names a request uses, and `routes` whether
 * `dari/routing` serves it. A Claude Code or Muse Code plan serves only that
 * client: it and its models carry `client`, which is null for what serves any.
 */
async function grantBody(
  platform: LinkExecution,
  link: LinkPlatform,
  request: Request,
  accessToken: string,
  detail: LinkGrantDetail,
  linkCredentials?: LinkRequestCredentialMap,
) {
  const now = Date.now();
  // What the app takes now, kept where the platform allows now.
  const app = await link.app(detail.clientId);
  const keptWell = (kind: LinkKind, subscription: LinkSubscription) =>
    app !== null && appServes(app, subscription)
    && (subscription.provider === "local" || (link.keeps[kind] ?? []).includes(subscription.keptBy));
  const onMac = !!link.approval?.deviceOnboarding && detail.subscriptions.some(localChatGPT);
  const served = onMac ? null : await servedRouter(platform, accessToken, undefined, linkCredentials);
  // Native grants never resolve through hosted routing. Offer only the exact
  // selected engines and the ready account's supported OpenAI models.
  const servedModels = onMac ? detail.subscriptions.flatMap(plan => {
    const spend = detail.spend.find(entry => entry.credentialId === plan.id);
    if (planState(plan, spend, keptWell, now).state !== "ready") return [];
    if (plan.provider === "local") return [plan.name];
    return localChatGPT(plan) ? CANONICAL_MODELS.map(entry => entry.id)
      .filter(id => id.startsWith("openai/") && modelSubscriptions(id).includes("openai_codex")) : [];
  }) : served?.link_models ?? served?.enabled_models ?? [];
  // What each client the grant's own-client plans serve is served now.
  const clients = grantClients(detail);
  const clientRouters = new Map<ClientHarness, LinkAvailability | null>();
  for (const client of clients) {
    clientRouters.set(client, await servedRouter(platform, accessToken, client, linkCredentials));
  }
  // One at a time: each is a resolve, which holds a pooled connection.
  const routers = [];
  for (const router of detail.routers ?? []) {
    const routerServed = await servedRouter(platform, accessToken, undefined, linkCredentials, router.id);
    routers.push({
      id: router.id,
      name: router.name,
      endpoint: `${publicOrigin(request)}/${encodeURIComponent(router.id)}/v1`,
      // The model an app names there; the router chooses among its models.
      model: CANONICAL_ROUTER_MODEL,
      // The largest standard-price prompt its models take, to compact against.
      context_window: listedContextWindow(routerServed ?? {}, routerServed?.enabled_models ?? []),
      // False when none of the router's models is one the grant's plans and
      // keys serve now, or the user's plan refuses routing.
      serves: routerServed !== null && linkRoutes(routerServed),
    });
  }
  // Plans with the same `account` are one provider account kept in more than
  // one place, such as a ChatGPT account on a computer and on Dari: one quota.
  const accountOf = accountsById(detail.subscriptions);
  const plans = detail.subscriptions.map((subscription) => {
    // An API key serves its provider's models to any app.
    const keyFor = subscription.apiKeyProvider;
    const kind = subscription.provider as SubscriptionKind;
    const client = keyFor === undefined ? subscriptionClient(kind) ?? null : null;
    const spend = detail.spend.find((entry) => entry.credentialId === subscription.id);
    const monthlyUsd = spend?.monthlyUsd ?? null;
    const router = client === null ? served : clientRouters.get(client) ?? null;
    return {
      ...planState(subscription, spend, keptWell, now, linkCredentials),
      id: subscription.id,
      kind: keyFor === undefined ? kind : API_KEY,
      // What to call it on screen: "Vercel Token Pass", "OpenRouter".
      title: keyFor === undefined ? KINDS[kind]?.name ?? kind : subscription.name,
      ...(keyFor === undefined ? {} : { provider: keyFor }),
      // A gateway key serves any model named with this prefix; `models` lists none.
      ...(keyFor !== undefined && gatewayFor(keyFor) !== undefined ? { model_prefix: `${keyFor}/` } : {}),
      plan: localChatGPT(subscription) ? "ChatGPT" : keyFor === undefined ? SUBSCRIPTION_PLAN_LABELS[kind] ?? kind : `${subscription.name} API Key`,
      label: planLabel(subscription),
      account_email: subscription.accountEmail,
      // The id of that account's first plan here, never the provider's own id.
      account: accountOf.get(subscription.id)!.id,
      kept_by: subscription.keptBy,
      ...(subscription.needsReconnect ? { needs_reconnect: true } : {}),
      // The one client it serves, such as `claude_code`; null for any app.
      client,
      ...deviceBody(subscription),
      ...usageBody(subscription),
      // The grant's spend on it this calendar month (UTC), and the monthly
      // dollar limit the user set on it, which renews at the next month.
      spent_usd: spend?.spentUsd ?? 0,
      monthly_limit_usd: monthlyUsd,
      limit_resets_at: monthlyUsd === null ? null : nextMonthStart(new Date(now)).toISOString(),
      // A key's provider's models; a plan's are the ones it has an offering
      // of, whoever makes them (every Vercel Token Pass model is another maker's).
      models: (onMac ? servedModels : router?.link_models ?? router?.enabled_models ?? [])
        .filter((model) => subscription.provider === "local" ? model === subscription.name
          : keyFor === undefined ? modelSubscriptions(model).includes(kind) : providerForModel(model) === keyFor)
        .map((model) => namedModel(model, client, router)),
    };
  });
  return {
    grant_id: detail.id,
    client_id: detail.clientId,
    app_name: detail.appName,
    created_at: detail.createdAt,
    scope: LINK_SCOPE,
    // Each budget window: the tokens the grant used in it and its cap.
    budget: detail.budget.map((standing) => ({
      window_minutes: standing.windowMinutes,
      max_tokens: standing.maxTokens,
      used_tokens: standing.usedTokens,
      resets_at: standing.resetsAt,
    })),
    // `ready`, or `unavailable` with the code a request gets now, until `available_at`.
    ...grantState(detail.budget, plans),
    // Where the user manages this grant: the connections page, in the browser they approved it in.
    manage_url: `${publicOrigin(request)}${CONNECTIONS_PATH}#${encodeURIComponent(detail.id)}`,
    plans,
    // What any app can name now. A model only one client is served (a Claude
    // plan's) is listed under its plan, so an app's model picker never offers it.
    models: servedModels.map((model) => namedModel(model, null, served)),
    // False too when the user's plan refuses `dari/routing` (the 402).
    routes: !link.approval?.deviceOnboarding && served !== null && linkRoutes(served),
    // The largest standard-price prompt `dari/routing` takes, to compact against.
    routing_context_window: listedContextWindow(served ?? {}, served?.enabled_models ?? []),
    // The user's own routers the grant is served on besides `dari/routing`:
    // an app sends the same request to `endpoint`, with the model it names
    // there, and gets that router's settings over this grant's plans and keys.
    routers,
  };
}

/** The latest of some times, or null for none. */
function latest(times: readonly string[]): string | null {
  return times.reduce<string | null>((last, time) => last === null || Date.parse(time) > Date.parse(last) ? time : last, null);
}

/**
 * Whether a granted plan or key serves the app now: `ready`, or `unavailable`
 * with `reason`, the code a request it would serve gets now (null when
 * ready). `subscription_exhausted`: the provider refused the plan at its
 * usage limit and the hold is still active. A full meter alone is not a hold.
 * `grant_budget_exhausted`: it is at the limit the user set for this app.
 * `link_device_offline`: it lives on a computer that is offline. Of several,
 * the one a request gets: a plan at the user's limit is left out before its
 * computer is asked, and an offline computer's plan is never asked about its
 * own limit. `available_at` is when it serves again: null when ready, or when
 * not known (an offline computer).
 */
function planState(
  subscription: LinkSubscription,
  spend: LinkSpend | undefined,
  keptWell: (kind: LinkKind, subscription: LinkSubscription) => boolean,
  now: number,
  linkCredentials?: LinkRequestCredentialMap,
): LinkState {
  if (spend?.reached) return unavailable("grant_budget_exhausted", spend.resetsAt);
  const kind: LinkKind = subscription.apiKeyProvider === undefined ? (subscription.provider as SubscriptionKind) : API_KEY;
  if (!keptWell(kind, subscription)) return unavailable("plan_moved", null);
  if (subscription.device !== undefined && !subscription.device.online) return unavailable("link_device_offline", null);
  // Dari's copy of the sign-in was revoked at the provider.
  if (subscription.needsReconnect) return unavailable("credentials_missing", null);
  // Only when the app sent its bundle: without one, nothing says what it holds.
  if (subscription.keptBy === "app" && linkCredentials !== undefined && !(subscription.id in linkCredentials)) {
    return unavailable("credentials_missing", null);
  }
  const { unavailableUntil } = subscription;
  if (unavailableUntil !== null && Date.parse(unavailableUntil) > now) {
    return unavailable("subscription_exhausted", unavailableUntil);
  }
  return READY;
}

/**
 * Whether the grant serves the app now: `ready` while at least one of its
 * plans and keys is ready and its token budget is not used up. Otherwise
 * `unavailable`, with the code a request gets now: `grant_budget_exhausted`
 * until every budget window at its cap rolls on; else, the plans' most
 * telling reason, back when the first plan is; `model_not_granted` with none.
 */
function grantState(budget: readonly LinkBudgetStanding[], plans: readonly LinkState[]): LinkState {
  const times = budget.flatMap((standing) => standing.resetsAt === null ? [] : [standing.resetsAt]);
  if (times.length > 0) return unavailable("grant_budget_exhausted", latest(times));
  if (plans.some((plan) => plan.state === "ready")) return READY;
  const reason = mostTelling(plans.flatMap((plan) => plan.reason === null ? [] : [{ code: plan.reason }]))?.code ?? "model_not_granted";
  return unavailable(reason, earliest(plans.flatMap((plan) => plan.available_at === null ? [] : [plan.available_at])));
}

type LinkState = { state: "ready" | "unavailable"; reason: LinkGrantErrorCode | null; available_at: string | null };

const READY: LinkState = { state: "ready", reason: null, available_at: null };

function unavailable(reason: LinkGrantErrorCode, availableAt: string | null): LinkState {
  return { state: "unavailable", reason, available_at: availableAt };
}

/** The earliest of some times, or null for none. */
function earliest(times: readonly string[]): string | null {
  return times.reduce<string | null>((first, time) => first === null || Date.parse(time) < Date.parse(first) ? time : first, null);
}

// A model as a request names it, with its catalog display name, the one
// client it is served to (null for any app), whether it is deprecated (still
// served, so an app keeps it for whoever chose it, but no longer offered), and
// the largest prompt it takes at standard price, which coding agents compact against.
function namedModel(model: string, client: ClientHarness | null, router: LinkAvailability | null) {
  return {
    id: explicitModelSlug(model),
    name: canonicalModelName(model),
    client,
    deprecated: canonicalModelDeprecated(model),
    context_window: listedContextWindow(router ?? {}, [model]),
  };
}

// The clients the grant's plans are limited to: Claude Code for a Claude
// plan, Muse Code for a Meta Muse plan.
function grantClients(detail: LinkGrantDetail): ClientHarness[] {
  return [...new Set(detail.subscriptions.flatMap((subscription) => {
    const client = subscription.apiKeyProvider === undefined ? subscriptionClient(subscription.provider as SubscriptionKind) : undefined;
    return client === undefined ? [] : [client];
  }))];
}

// A person's name for a plan: their label, else the account, else the plan.
function planLabel(subscription: LinkSubscription): string {
  if (subscription.apiKeyProvider !== undefined) return subscription.label ?? subscription.name;
  const kind = subscription.provider as SubscriptionKind;
  return subscription.label ?? subscription.accountEmail ?? SUBSCRIPTION_PLAN_LABELS[kind] ?? kind;
}

// What the default router serves this token right now, for any app or for
// one client.
async function servedRouter(
  platform: LinkExecution,
  accessToken: string,
  clientHarness?: ClientHarness,
  linkCredentials?: LinkRequestCredentialMap,
  routerId = DEFAULT_ROUTER_ALIAS,
): Promise<LinkAvailability | null> {
  const served = await servedRouterOrRefusal(platform, accessToken, clientHarness, linkCredentials, routerId);
  return served instanceof HttpError ? null : served;
}

// The same, or the 424 (or 401 `credentials_expired`) that says why the grant serves nothing now.
async function servedRouterOrRefusal(
  platform: LinkExecution,
  accessToken: string,
  clientHarness?: ClientHarness,
  linkCredentials?: LinkRequestCredentialMap,
  routerId = DEFAULT_ROUTER_ALIAS,
): Promise<LinkAvailability | HttpError> {
  try {
    return await platform.resolveRouter({
      routerId,
      apiKey: accessToken,
      provisional: true,
      linkInspection: true,
      ...(clientHarness === undefined ? {} : { clientHarness }),
      ...(linkCredentials === undefined ? {} : { linkCredentials }),
    });
  } catch (error) {
    if (error instanceof HttpError && (error.status === 424 || error.code === "credentials_expired" || error.code === "router_not_found")) return error;
    throw error;
  }
}

// A Link refusal in the OAuth shape: its code as `error_code`, with its
// fields (`resets_at`) and headers (Retry-After).
function refusedWith(error: string, cause: HttpError): Response {
  return oauthError(error, cause.message, 400, cause.headers ?? {}, cause.code, cause.body);
}

/**
 * An OAuth endpoint's refusals in the OAuth error shape. `invalid_client` is
 * a 401 (RFC 6749 section 5.2), and `refresh_race` is an `invalid_grant` whose
 * `error_code` tells a lost rotation race from a dead refresh token.
 */
async function oauthEndpoint(respond: () => Promise<Response>): Promise<Response> {
  try {
    return await respond();
  } catch (error) {
    if (!(error instanceof HttpError) || (error.status !== 400 && error.code !== "invalid_client")) throw error;
    if (error.code === "invalid_client") {
      return oauthError("invalid_client", error.message, 401, { "WWW-Authenticate": 'Basic realm="dari-link"' });
    }
    if (error.code === "refresh_race") return oauthError("invalid_grant", error.message, 400, {}, "refresh_race");
    return oauthError(error.code, error.message);
  }
}

function oauthError(
  error: string,
  description: string,
  status = 400,
  headers: Record<string, string> = {},
  errorCode?: string,
  fields: Record<string, unknown> = {},
): Response {
  return Response.json(
    { error, ...(errorCode === undefined ? {} : { error_code: errorCode }), error_description: description, ...fields },
    { status, headers: { "Cache-Control": "no-store", ...headers } },
  );
}

/**
 * Plaid's `/link/token/create`: the app's server, with its client id and
 * secret, makes a short-lived token that carries what Link offers. The page
 * opens Link with it and gets back a code, which the server redeems with its
 * secret alone: no state or PKCE for the app to keep. JSON body:
 * `client_id`, `secret` (or HTTP Basic), and optionally `redirect_uri` (one
 * the app registered; default its first), `plans`, `key_providers` (arrays),
 * `purposes` ({ any_app }), `allow_pooling` (true), and `grant_id` for update
 * mode.
 */
async function createLinkToken(link: LinkPlatform, request: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await parseJsonRequest(request);
  } catch {
    return oauthError("invalid_request", "The request body must be a JSON object.");
  }
  const named = clientFrom(request, new URLSearchParams(stringFields(body)));
  const clientSecret = named?.clientSecret ?? (typeof body.secret === "string" ? body.secret : undefined);
  if (named === null || !clientSecret) return oauthError("invalid_request", "client_id and secret are required.");
  const app = await link.authenticateClient({ clientId: named.clientId, clientSecret });
  const list = (name: string) => {
    const value = body[name];
    return Array.isArray(value) ? value.filter((item) => typeof item === "string").join(" ") : typeof value === "string" ? value : "";
  };
  const purposes = typeof body.purposes === "object" && body.purposes !== null ? body.purposes as Record<string, unknown> : {};
  const purpose = purposes.any_app;
  let keepField: string | undefined;
  if (body.keep !== undefined) {
    const parsedKeep = parseKeepOption(body.keep, appDefaultKeep(app));
    if (parsedKeep === null) {
      return oauthError(
        "invalid_request",
        "keep must be \"device\", \"app\", \"dari\", a list of them, or an object mapping plan kinds (or \"default\") to lists of them.",
      );
    }
    const refused = keepNotAllowed(app, parsedKeep);
    if (refused !== null) return oauthError("keep_not_allowed", refused);
    keepField = JSON.stringify(parsedKeep);
  }
  if (typeof body.inference === "string") {
    const refused = inferenceNotAllowed(app, body.inference);
    if (refused !== null) return oauthError("inference_not_allowed", refused);
  }
  if (app.inference === "local" && (list("plans") || list("key_providers"))) {
    return oauthError("inference_not_allowed", localOnlyAsksForPlans(app));
  }
  const fields: Record<string, string> = {
    client_id: app.clientId,
    redirect_uri: typeof body.redirect_uri === "string" ? body.redirect_uri : app.redirectUris[0] ?? "",
    ...(list("plans") ? { plans: list("plans") } : {}),
    ...(list("key_providers") ? { key_providers: list("key_providers") } : {}),
    ...(body.inference !== undefined ? { inference: typeof body.inference === "string" ? body.inference : "" } : {}),
    ...(body.allow_pooling === true ? { allow_pooling: "true" } : {}),
    ...(typeof body.grant_id === "string" ? { grant_id: body.grant_id } : {}),
    ...(typeof purpose === "string" ? { purpose_any_app: purpose } : {}),
    ...(keepField === undefined ? {} : { keep: keepField }),
  };
  // Exactly a registered URI, which the code exchange tries; then the same
  // checks the approval page makes, so a bad request fails here.
  if (!app.redirectUris.includes(fields.redirect_uri!)) {
    return oauthError("invalid_request", "redirect_uri must be exactly one the app registered.");
  }
  const checked = await authorizeRequest(link, new URLSearchParams({
    ...fields,
    response_type: "code",
    code_challenge: linkTokenChallenge(link, app.clientId),
    code_challenge_method: "S256",
  }));
  if ("description" in checked) return oauthError("invalid_request", checked.description);
  if (link.approval.deviceOnboarding && !checked.grantId && (checked.inference === "cloud" || checked.plans
    || checked.keyProviders || checked.allowPooling || (keepField && Object.values(checked.keep).some(modes => modes.join() !== "device")))) {
    return oauthError("invalid_request", "Use a local project without provider, pooling or storage options.");
  }
  if (!offersLocal(link.approval, checked) && connectKinds(link.approval, checked).length === 0 && keyProviders(link.approval, checked).length === 0) {
    return oauthError(
      "keep_unavailable",
      "None of the requested plans or API keys are available under the requested keep modes.",
      400,
    );
  }
  const expiration = new Date(Date.now() + LINK_TOKEN_SECONDS * 1000);
  return Response.json(
    {
      link_token: `${LINK_TOKEN_PREFIX}${signedValue(link.approval.sessionSecret(), "link_token", fields, LINK_TOKEN_SECONDS)}`,
      expiration: expiration.toISOString(),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

// The authorize fields a link token carries, or null for a bad or expired one.
function readLinkToken(link: LinkPlatform, token: string): Record<string, string> | null {
  if (!token.startsWith(LINK_TOKEN_PREFIX)) return null;
  const value = readSignedValue(token.slice(LINK_TOKEN_PREFIX.length), link.approval.sessionSecret(), "link_token");
  if (value === null) return null;
  const { exp: _, ...fields } = value;
  return stringFields(fields);
}

// The PKCE challenge every link-token code for a client carries: the client's
// secret, not a verifier, proves the code at the exchange.
function linkTokenChallenge(link: LinkPlatform, clientId: string): string {
  return pkceChallenge(sign(link.approval.sessionSecret(), `link_token_pkce\0${clientId}`));
}

type AuthorizeRequest = {
  app: LinkApp;
  redirectUri: string;
  state: string | null;
  // Post the result to the opener instead of redirecting.
  webMessage: boolean;
  codeChallenge: string;
  // The plan kinds, and `api_key` for API keys, the app asks to connect; null offers every kind.
  plans: OfferKind[] | null;
  // The providers and gateways whose API keys the app can use; null is every one.
  keyProviders: string[] | null;
  // What the app says it does with the plans, shown beside them.
  purpose: string | undefined;
  // Whether the user may share several accounts of one provider, which Dari
  // then pools; by default one per provider.
  inference: "cloud" | "local" | "both";
  allowPooling: boolean;
  // Update mode: the user's grant for this app whose plans to change in place.
  grantId: string | null;
  // Ordered keep preference per kind, normalized from the link token or query.
  keep: Record<LinkKind, readonly LinkKeep[]>;
  // Serialized keep parameter to preserve across redirects and forms; null when omitted.
  rawKeep: string | null;
};

function isKeepMode(value: unknown): value is LinkKeep {
  return typeof value === "string" && (KEEP_MODES as readonly string[]).includes(value);
}

function parseKeepList(value: unknown): LinkKeep[] | null {
  if (isKeepMode(value)) return [value];
  if (!Array.isArray(value) || !value.every(isKeepMode)) return null;
  return [...new Set(value)];
}

/**
 * Parse and normalize the developer's `keep` option into an ordered list per
 * kind. Omitted (and any kind a map leaves out) takes `fallback`, by default
 * `["device", "dari"]`. Null for malformed input.
 */
export function parseKeepOption(value: unknown, fallbackKeep: readonly LinkKeep[] = DEFAULT_KEEP): Record<LinkKind, LinkKeep[]> | null {
  if (value === undefined) return uniformKeep(fallbackKeep);
  const list = parseKeepList(value);
  if (list !== null) return uniformKeep(list);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  const fallback = "default" in (value as Record<string, unknown>)
    ? parseKeepList((value as Record<string, unknown>).default)
    : [...fallbackKeep];
  if (fallback === null) return null;
  const result = uniformKeep(fallback);
  for (const [key, raw] of entries) {
    if (key === "default") continue;
    if (!(OFFER_KINDS as readonly string[]).includes(key)) return null;
    const modes = parseKeepList(raw);
    if (modes === null) return null;
    result[key as LinkKind] = modes;
  }
  return result;
}

function uniformKeep(modes: readonly LinkKeep[]): Record<LinkKind, LinkKeep[]> {
  return Object.fromEntries(OFFER_KINDS.map((kind) => [kind, [...modes]])) as Record<LinkKind, LinkKeep[]>;
}

function parseKeepParam(value: string | null, fallback: readonly LinkKeep[]): Record<LinkKind, LinkKeep[]> | null {
  if (value === null || value.trim() === "") return uniformKeep(fallback);
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("\"")) {
    try {
      return parseKeepOption(JSON.parse(trimmed), fallback);
    } catch {
      return null;
    }
  }
  return parseKeepOption(listParam(trimmed), fallback);
}

// What an omitted `inference` means for this app: what it chose, or for an
// app from before apps chose, `cloud`, as it always was.
function appDefaultInference(app: LinkApp): LinkInference {
  return app.inference ?? "cloud";
}

// Why a request for this inference asks more than the app chose; null when it does not.
function inferenceNotAllowed(app: LinkApp, inference: string): string | null {
  const allowed = app.inference ?? "both";
  if (allowed === "both" || allowed === inference || !(INFERENCES as readonly string[]).includes(inference)) return null;
  return `inference "${inference}" asks for more than ${app.name} takes ("${allowed}"). Change the app's inference to allow more.`;
}

// Why a request naming plans or key providers is refused for an app that takes
// only local models, rather than quietly offering local models instead.
function localOnlyAsksForPlans(app: LinkApp): string {
  return `${app.name} takes only local models, so plans and key_providers offer nothing. Register it with inference "cloud" or "both" through the API to offer subscriptions and API keys.`;
}

// What an omitted `keep` means for this app: today's default, narrowed to
// where the app lets sign-ins be kept; the app itself only when that is all
// it allows, since keeping them takes code on its side.
function appDefaultKeep(app: LinkApp): LinkKeep[] {
  const preferred = DEFAULT_KEEP.filter((mode) => app.keepModes.includes(mode));
  return preferred.length > 0 ? preferred : [...app.keepModes];
}

// Why a `keep` preference names a mode the app did not choose; null when it names none.
function keepNotAllowed(app: LinkApp, keep: Record<LinkKind, readonly LinkKeep[]>): string | null {
  const refused = KEEP_MODES.filter((mode) => !app.keepModes.includes(mode) && Object.values(keep).some((modes) => modes.includes(mode)));
  if (refused.length === 0) return null;
  return `keep names ${refused.map((mode) => `"${mode}"`).join(" and ")}, which ${app.name} does not allow. Allowed: ${app.keepModes.map((mode) => `"${mode}"`).join(", ")}. Change the app's keep_modes to allow more.`;
}

// A space- or comma-separated list parameter.
function listParam(value: string | null): string[] {
  return [...new Set((value ?? "").split(/[\s,]+/).filter(Boolean))];
}

/**
 * The validated authorization request or a refusal for the page or token API. Until
 * the client and redirect URI check out, errors are shown on the page, never
 * redirected (RFC 6749 section 4.1.2.1).
 */
async function authorizeRequest(link: LinkPlatform, params: URLSearchParams): Promise<AuthorizeRequest | ReturnType<typeof badRequest>> {
  const linkToken = params.get("link_token");
  if (linkToken !== null) {
    const fields = readLinkToken(link, linkToken);
    if (fields === null) {
      return badRequest("This link is not valid or has expired. Go back to the app and connect again.", "Link Not Valid");
    }
    // The token's request, with the challenge its code redeems by and the
    // token itself as the state the app's window matches the result to.
    params = new URLSearchParams({
      ...fields,
      response_type: "code",
      code_challenge: linkTokenChallenge(link, fields.client_id ?? ""),
      code_challenge_method: "S256",
      state: linkToken,
      ...(params.get("response_mode") !== null ? { response_mode: params.get("response_mode")! } : {}),
    });
  }
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const app = clientId ? await link.app(clientId) : null;
  if (app === null || !registeredRedirect(app.redirectUris, redirectUri)) {
    return badRequest("This link request names an app or redirect URI Dari does not know.", "Unknown App");
  }
  const state = params.get("state");
  const responseMode = params.get("response_mode");
  const webMessage = responseMode === WEB_MESSAGE;
  if (responseMode !== null && responseMode !== "query" && !webMessage) {
    return badRequest(`response_mode is query or ${WEB_MESSAGE}.`);
  }
  if (params.get("response_type") !== "code") {
    return badRequest("response_type must be code.");
  }
  const codeChallenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !CHALLENGE.test(codeChallenge)) {
    return badRequest("PKCE with code_challenge_method=S256 is required.");
  }
  const scope = params.get("scope");
  if (scope !== null && scope.trim() !== "" && scope.trim() !== LINK_SCOPE) {
    return badRequest(`The only scope is ${LINK_SCOPE}.`);
  }
  const plans = [...new Set(listParam(params.get("plans")).flatMap((plan): string[] => plan === SUPPORTED ? [...OFFER_KINDS] : [plan]))];
  if (!plans.every((plan) => (OFFER_KINDS as readonly string[]).includes(plan))) {
    return badRequest(`plans lists the kinds to offer: ${SUPPORTED}, or any of ${OFFER_KINDS.join(", ")}.`);
  }
  const keyProviders = listParam(params.get("key_providers"));
  if (!keyProviders.every((provider) => /^[a-z0-9-]{1,64}$/.test(provider))) {
    return badRequest("key_providers lists the providers whose API keys the app can use, such as anthropic openrouter.");
  }
  const purpose = params.get("purpose_any_app")?.trim().slice(0, MAX_PURPOSE_CHARS) || undefined;
  const inference = params.get("inference") ?? appDefaultInference(app);
  // On subsequent form submissions, use the signed request to check the mode.
  if (state?.startsWith(LINK_TOKEN_PREFIX) && codeChallenge === linkTokenChallenge(link, clientId)) {
    const signed = readLinkToken(link, state);
    if (!signed || signed.client_id !== clientId || (signed.inference ?? appDefaultInference(app)) !== inference) {
      return badRequest("The inference option does not match this Link request.");
    }
  }
  if (inference !== "cloud" && inference !== "local" && inference !== "both") {
    return badRequest("inference must be cloud, local, or both.");
  }
  // The user sees this page, so it names no setting; the app's server gets the
  // detail from `link_token/create`.
  if (inferenceNotAllowed(app, inference) !== null || (app.inference === "local" && (plans.length > 0 || keyProviders.length > 0))) {
    return badRequest(`${app.name} can't connect this way yet. Go back to ${app.name} and let them know.`, "Can't Connect");
  }
  const allowPooling = params.get("allow_pooling");
  if (allowPooling !== null && allowPooling !== "true" && allowPooling !== "false") {
    return badRequest("allow_pooling is true or false.");
  }
  const grantId = params.get("grant_id");
  if (grantId !== null && !GRANT_ID.test(grantId)) {
    return badRequest("grant_id names one of the user's grants for this app.");
  }
  const rawKeep = params.get("keep");
  const keep = parseKeepParam(rawKeep, appDefaultKeep(app));
  if (keep === null) {
    return badRequest("keep must be \"device\", \"app\", \"dari\", a list of them, or a JSON map by kind.");
  }
  // The user sees this page, so it names no setting; the app's server gets the
  // detail from `link_token/create`.
  if (keepNotAllowed(app, keep) !== null) {
    return badRequest(`${app.name} can't connect this way yet. Go back to ${app.name} and let them know.`, "Can't Connect");
  }
  return {
    app,
    redirectUri,
    state,
    webMessage,
    codeChallenge,
    plans: plans.length === 0 ? null : plans as OfferKind[],
    keyProviders: keyProviders.length === 0 ? null : keyProviders,
    purpose,
    inference,
    allowPooling: allowPooling === "true",
    grantId,
    keep,
    rawKeep: rawKeep === null || rawKeep.trim() === "" ? null : JSON.stringify(keep),
  };
}

async function authorizePage(link: LinkPlatform, request: Request, params: URLSearchParams): Promise<Response> {
  const authorize = await authorizeRequest(link, params);
  if ("description" in authorize) return refusalPage(authorize);
  const approval = link.approval;
  const session = sessionFrom(request, approval);
  // On a platform with accounts, a browser no one signed in to goes to the
  // platform's sign-in first, which sends a user already signed in there
  // straight back. A form here would make them a second account.
  if (session === null && approval.signIn !== undefined) {
    approvalTrack(approval, authorize, null)("link.sign_in_started", { method: "dari" });
    return signInOnce(request, approval, approval.signIn, params, `${AUTHORIZE_PATH}?${authorizeQuery(authorize)}`);
  }
  const current = await grantToUpdate(approval, authorize, session);
  if (current instanceof Response) return current;
  if (approval.deviceOnboarding && session && current === null) return deviceOnboarding(approval, request, authorize, session);
  // A fresh `link_token` opens a new Link flow and should not resume an abandoned connect cookie.
  const under = approval.deviceOnboarding || params.has("link_token")
    ? null
    : await connectUnderWay(approval, request, approvalFlow(approval, authorize), approvalSteps(approval, request, authorize, session));
  return under ?? await homePage(approval, authorize, session, current, params.get("added") ?? undefined);
}

// New device connections share selected local models or one freshly authenticated
// ChatGPT plan. A provider name on an existing plan is not proof of its login.
async function deviceOnboarding(
  approval: LinkApprovalPage, request: Request, authorize: AuthorizeRequest, session: Session, form?: URLSearchParams,
): Promise<Response> {
  const app = escapeHtml(authorize.app.name);
  const incompatibleOptions = !!authorize.plans || !!authorize.keyProviders || authorize.allowPooling ||
    (!!authorize.rawKeep && Object.values(authorize.keep).some(modes => modes.join() !== "device"));
  const device = offersLocal(approval, authorize) && !incompatibleOptions;
  const local = device && authorize.app.deviceAccess !== "chatgpt";
  const chatgpt = device && approval.deviceOnboarding?.chatgpt === true && !authorize.webMessage
    && nativeChatGPTClient(authorize.app, authorize.redirectUri)
    && effectiveModes(approval, authorize, "openai_codex").includes("device");
  const remedy = authorize.app.deviceAccess === "chatgpt"
    ? authorize.webMessage || !nativeChatGPTClient(authorize.app, authorize.redirectUri)
      ? "Cancel and reconnect from the supported Mac app."
      : "Cancel and ask the app developer to check connection availability."
    : authorize.inference === "cloud"
      ? "Cancel and ask its developer to enable Local Inference and request it instead of cloud inference."
      : "Cancel and ask its developer to request Local Inference.";
  const flow = approvalFlow(approval, authorize);
  flow.fields += `<input type="hidden" name="csrf" value="${session.csrf}">`;
  flow.kinds = chatgpt ? ["openai_codex"] : [];
  flow.keys = [];
  flow.keepFor = () => "device";
  const end = clearCookie(request, CONNECT_COOKIE);
  const subscriptions = local || chatgpt ? await approval.subscriptions(session.subject) : [];
  const choices = subscriptions.filter(plan => plan.keptBy === "device" &&
    ((local && plan.provider === "local") || (chatgpt && localChatGPT(plan))));
  const now = Date.now();
  const ready = (plan: LinkSubscription) => devicePlanReady(plan, now);
  const home = async (error?: string) => {
    const models = choices.filter(plan => plan.provider === "local");
    const accounts = choices.filter(localChatGPT);
    const available = choices.some(ready);
    const list = (plans: LinkSubscription[]) => `<div class="list device-choices">${plans.map(plan => {
      const gpt = localChatGPT(plan);
      const name = gpt ? plan.accountEmail ?? "ChatGPT" : plan.name;
      const status = !plan.device?.online ? "Offline · Bring your Mac online and open Dari."
        : plan.needsReconnect ? "Reconnect in Dari on your Mac."
        : !ready(plan) ? "Unavailable · Try Reload again later." : "";
      return `<label class="nrow">${gpt ? logo("openai_codex", "ChatGPT") : ICONS.laptop}<span class="grow provider-copy"><strong>${escapeHtml(name)}</strong><small>${escapeHtml(plan.device?.name ?? "Mac")}${status ? ` · ${status}` : ""}</small></span><input class="box" type="checkbox" data-device="${gpt ? "account" : "model"}" name="credential_id" value="${escapeHtml(plan.id)}"${status ? " disabled" : ""}></label>`;
    }).join("")}</div>`;
    const localSection = !local ? "" : models.length
      ? `<p class="label">Local Inference via Dari</p>${list(models)}`
      : accounts.length ? "" : `<p>Enable a model in <a class="setup-link" href="dari://setup/local">Dari for Mac</a>, then select Reload.</p>`;
    const accountSection = !chatgpt ? "" : accounts.length
      ? `<p class="label">ChatGPT</p>${list(accounts)}`
      : `<a class="btn outline wide" href="dari://setup/chatgpt">Sign in with ChatGPT</a><p class="hint">Sign in on this Mac, then select Reload.</p>`;
    const setupLink = !choices.length ? '<a href="https://dari.dev/download/mac">Download for Mac</a>'
      : !available ? `<a href="dari://setup/${local ? "local" : "chatgpt"}">Open Dari for Mac</a>` : "";
    const needsReload = !available || choices.some(plan => !ready(plan)) || (chatgpt && !accounts.length);
    const setup = needsReload ? `<div class="quiet">${setupLink}<button name="decision" value="reload">Reload</button></div>` : "";
    return pane(flow, {
      title: flow.title, step: "choose_plans", error, cookies: [end],
      body: `<h1>Connect ${app}</h1>
${authorize.purpose ? `<p>${escapeHtml(authorize.purpose)}</p>` : ""}
${local || chatgpt ? `${localSection}${accountSection}${setup}`
        : `<p>${app} can’t connect with these settings.</p><p class="notice">${remedy}${incompatibleOptions ? " Send the request without provider, pooling or storage options." : ""}</p>`}`,
      footer: `${available ? '<button class="btn primary" name="decision" value="approve" data-allow>Allow</button>' : ""}<button class="${available ? "link-alt" : "btn outline wide"}" name="decision" value="deny">Cancel</button>${session.account ? await signOutRow(approval, session.subject) : ""}`,
    });
  };
  if (!form) return home();
  if (!sameText(form.get("csrf") ?? "", session.csrf)) return home("Approval expired. Start again.");
  if (form.get("decision") !== "approve") return home();
  const ids = [...new Set(form.getAll("credential_id"))];
  if (!ids.length) return home("Select at least one connection.");
  const selected = choices.filter(plan => ids.includes(plan.id));
  if (selected.length !== ids.length || !selected.every(ready)) {
    return home("A selected connection isn’t available. Check your Mac and try again.");
  }
  if (!validDeviceSelection(selected)) return home("Choose one ChatGPT account and models on the same Mac.");
  return approveSelection(approval, authorize, session, subscriptions, null, ids, [], end, home);
}

// Where the user stands without a sign-in under way: choosing among the plans
// they connected, or at the start. `added`: the plan or key just connected.
async function homePage(approval: LinkApprovalPage, authorize: AuthorizeRequest, session: Session | null, current: GrantToUpdate | null, added?: string): Promise<Response> {
  const track = approvalTrack(approval, authorize, session?.subject ?? null);
  if (session === null) {
    track("link.page_viewed", { page: "intro", signed_in: false });
    return introPage(approval, authorize);
  }
  const subscriptions = await approval.subscriptions(session.subject);
  const moved = movedPlans(approval, authorize.app, current, subscriptions);
  const onMac = approval.deviceOnboarding && current && subscriptions.some(plan => current.credentialIds.includes(plan.id) && localChatGPT(plan));
  const choosing = !onMac && shareable(approval, authorize, subscriptions, current).length > 0;
  track("link.page_viewed", { page: choosing ? "choose" : "intro", signed_in: true, plan_count: subscriptions.length });
  const notice = movedNotice(authorize.app, moved);
  if (choosing && !current?.subscriptionBlocked) return await choosePage(approval, authorize, session, subscriptions, current, notice, added);
  if (approval.deviceOnboarding && current) {
    const app = escapeHtml(authorize.app.name);
    return pane(approvalFlow(approval, authorize), {
      title: `Manage ${authorize.app.name}`, step: "choose_plans",
      body: `<h1>Manage ${app}</h1><p>${onMac ? "ChatGPT is connected on your Mac. Disconnect before changing accounts." : current.subscriptionBlocked ? "This older connection is disabled. Disconnect and connect again." : "No compatible connections are available. Check your Mac or ask the app to support Local Inference."}</p>
<input type="hidden" name="csrf" value="${session.csrf}">`,
      footer: `<button class="btn" name="decision" value="disconnect">Disconnect ${app}</button>`,
    });
  }
  if (moved.length > 0) return selectPage(approvalFlow(approval, authorize), notice);
  // Signed in to an account with nothing on it, the user may have meant
  // another one: the page says which, before it asks them to install Dari.
  const empty = session.account && subscriptions.length === 0 && (await approval.devices?.(session.subject) ?? []).length === 0;
  return introPage(approval, authorize, empty ? { account: await approval.accountName?.(session.subject) ?? null } : undefined);
}

// Plans on an existing grant kept where the platform or the app no longer allows.
function movedPlans(
  approval: LinkApprovalPage,
  app: LinkApp,
  current: GrantToUpdate | null,
  subscriptions: readonly LinkSubscription[],
): LinkSubscription[] {
  if (current === null) return [];
  return subscriptions.filter((plan) => {
    if (!current.credentialIds.includes(plan.id)) return false;
    if (!appServes(app, plan)) return true;
    if (plan.provider === "local") return false;
    const kind: LinkKind = plan.apiKeyProvider === undefined ? (plan.provider as SubscriptionKind) : API_KEY;
    return !(approval.keeps[kind] ?? []).includes(plan.keptBy);
  });
}

// Why the grant's moved plans stopped serving: the app no longer takes them,
// or they are kept where it or the platform no longer allows.
function movedNotice(app: LinkApp, moved: readonly LinkSubscription[]): string | undefined {
  const names = (plans: readonly LinkSubscription[]) => [...new Set(plans.map(planName))].join(", ");
  const dropped = moved.filter((plan) => {
    const inference = app.inference ?? "both";
    return plan.provider === "local" ? inference === "cloud" : inference === "local";
  });
  const kept = moved.filter((plan) => !dropped.includes(plan));
  const notices = [
    ...(dropped.length > 0 ? [`${app.name} no longer uses ${names(dropped)}.`] : []),
    ...(kept.length > 0
      ? [`${names(kept)} can no longer be kept where ${kept.length === 1 ? "it was" : "they were"}. Reconnect ${kept.length === 1 ? "it" : "them"} to keep serving.`]
      : []),
  ];
  return notices.length === 0 ? undefined : notices.join(" ");
}

// In update mode, the grant being changed. A grant this browser's user does
// not hold (another browser, cleared cookies) starts a new connection instead,
// as Plaid Link does.
async function grantToUpdate(
  approval: LinkApprovalPage,
  authorize: AuthorizeRequest,
  session: Session | null,
): Promise<GrantToUpdate | null | Response> {
  if (authorize.grantId === null || (session === null && approval.signIn !== undefined)) return null;
  const grant = session === null ? null : await approval.grant(session.subject, authorize.grantId);
  if (grant === null || grant.clientId !== authorize.app.clientId) {
    authorize.grantId = null;
    return null;
  }
  return grant;
}

type GrantToUpdate = { subscriptionBlocked?: boolean; credentialIds: string[]; budget: LinkBudget[]; limits: LinkLimit[] };

async function authorizeSubmit(link: LinkPlatform, request: Request, form: URLSearchParams): Promise<Response> {
  const approval = link.approval;
  // Only the page itself submits here: another site's form would otherwise
  // arrive without the user's cookie and replace it with a new identity.
  if (crossSite(request)) {
    return page("Request Refused", `<div class="body"><h1>Request Refused</h1><p>Open Dari Link from the app again.</p></div>`, { status: 403 });
  }
  const authorize = await authorizeRequest(link, form);
  if ("description" in authorize) return refusalPage(authorize);
  const back = { redirectUri: authorize.redirectUri, state: authorize.state, webMessage: authorize.webMessage };
  const secret = approval.sessionSecret();
  const session = sessionFrom(request, approval);
  const track = approvalTrack(approval, authorize, session?.subject ?? null);
  if (session === null && approval.signIn !== undefined && !["deny", "sign_out"].includes(form.get("decision") ?? "")) {
    track("link.sign_in_started", { method: "dari" });
    return signIn(request, approval.signIn, secret, `${AUTHORIZE_PATH}?${authorizeQuery(authorize)}`);
  }
  const endConnect = clearCookie(request, CONNECT_COOKIE);
  const decision = form.get("decision");
  if (decision === "deny") {
    track("link.denied", {});
    return redirect(back, { error: "access_denied" }, [endConnect]);
  }
  if (decision === "sign_out") return signOut(request, approval, `${AUTHORIZE_PATH}?${authorizeQuery(authorize)}`);
  const current = await grantToUpdate(approval, authorize, session);
  if (current instanceof Response) return current;
  if (approval.deviceOnboarding && session && current === null) {
    return deviceOnboarding(approval, request, authorize, session, form);
  }
  if (current?.subscriptionBlocked && !decision?.startsWith("disconnect")) return seeAuthorize(authorize, [endConnect]);
  const step = await connectStep(approval, request, form, approvalFlow(approval, authorize), approvalSteps(approval, request, authorize, session));
  if (step !== null) return step;
  const managing = decision?.startsWith("disconnect") || form.has("remove_id");
  // Anything else goes back to where the user stands.
  if ((decision !== "approve" && !managing) || session === null) return seeAuthorize(authorize, [endConnect]);
  if (!sameText(form.get("csrf") ?? "", session.csrf)) {
    return page("Approval Expired", `<div class="body"><h1>Approval Expired</h1><p>This approval is no longer valid. Go back to the app and start again.</p></div>`, { status: 403 });
  }
  const subscriptions = await approval.subscriptions(session.subject);
  if (managing) return await manageStep(approval, authorize, session, subscriptions, current, form, endConnect);
  const plans = shareable(approval, authorize, subscriptions, current);
  // One account on several computers is one account, and one quota. The page
  // ticks accounts, by their first plan's id: sharing one shares it from
  // every computer it is on and wherever else it is kept.
  const accountOf = accountsById(plans);
  const chosen = [...new Set(form.getAll("credential_id"))];
  if (chosen.length === 0) return await choosePage(approval, authorize, session, subscriptions, current, "Choose at least one subscription.");
  if (!chosen.every((id) => accountOf.has(id))) {
    return await choosePage(approval, authorize, session, subscriptions, current, `${authorize.app.name} cannot use one of the plans you chose.`);
  }
  const credentialIds = [...new Set(chosen.flatMap((id) => {
    const account = accountOf.get(id)!;
    return account.id === id ? account.plans.map((plan) => plan.id) : [id];
  }))];
  const pooled = authorize.allowPooling ? undefined : plans.find((subscription, index) =>
    credentialIds.includes(subscription.id)
    && plans.slice(0, index).some((other) =>
      credentialIds.includes(other.id) && pool(other) === pool(subscription) && accountOf.get(other.id) !== accountOf.get(subscription.id)));
  if (pooled !== undefined) {
    return await choosePage(approval, authorize, session, subscriptions, current, `${authorize.app.name} uses one account per provider: choose one ${planName(pooled)}${pooled.apiKeyProvider === undefined ? " account" : ""}.`, undefined, { form, step: 0 });
  }
  const typed = limitsFromForm(accountLimits(form, accountOf), credentialIds);
  if (typed === null) return await choosePage(approval, authorize, session, subscriptions, current, LIMITS_ERROR, undefined, { form, step: 1 });
  // A plan still limited in dollars, as before shares, keeps its dollars
  // unless its account is given a share: the page offers only shares. The
  // account's other places take the same dollars, so sharing never loosens it.
  const dollarsOf = new Map<PlanAccount, number>();
  for (const limit of current?.limits ?? []) {
    const plan = plans.find((candidate) => candidate.id === limit.credentialId);
    if (typeof limit.monthlyUsd !== "number" || plan === undefined || plan.apiKeyProvider !== undefined) continue;
    const account = accountOf.get(plan.id)!;
    dollarsOf.set(account, Math.min(limit.monthlyUsd, dollarsOf.get(account) ?? Number.POSITIVE_INFINITY));
  }
  const limits = [...typed, ...credentialIds.flatMap((id) => {
    const monthlyUsd = dollarsOf.get(accountOf.get(id)!);
    return monthlyUsd === undefined || typed.some((other) => other.credentialId === id) ? [] : [{ credentialId: id, monthlyUsd }];
  })];
  return approveSelection(approval, authorize, session, subscriptions, current, credentialIds, limits, endConnect,
    (error) => choosePage(approval, authorize, session, subscriptions, current, error, undefined, { form, step: 0 }));
}

async function approveSelection(
  approval: LinkApprovalPage, authorize: AuthorizeRequest, session: Session,
  subscriptions: LinkSubscription[], current: GrantToUpdate | null, credentialIds: string[],
  limits: LinkLimit[], endConnect: string, refused: (message: string) => Promise<Response> | Response,
): Promise<Response> {
  const back = { redirectUri: authorize.redirectUri, state: authorize.state, webMessage: authorize.webMessage };
  const track = approvalTrack(approval, authorize, session.subject);
  try {
    const { code } = await approval.approve({
      subject: session.subject,
      ...(authorize.grantId !== null ? { grantId: authorize.grantId } : {}),
      clientId: authorize.app.clientId,
      redirectUri: authorize.redirectUri,
      codeChallenge: authorize.codeChallenge,
      keepOrder: authorize.keep,
      credentialIds,
      budget: current?.budget ?? [],
      limits,
    });
    const shared = subscriptions.filter((subscription) => credentialIds.includes(subscription.id)).map(planProperties);
    track("link.approved", {
      plans: [...new Set(shared.map((plan) => plan.plan as string))],
      key_providers: shared.flatMap((plan) => (plan.key_provider === null ? [] : [plan.key_provider as string])),
      plan_count: credentialIds.length,
      limit_count: limits.length,
    });
    return redirect(back, { code }, [endConnect]);
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) {
      return refused(error.message);
    }
    throw error;
  }
}

// Managing the app's connection from its own screen: removing one of the
// user's plans or keys from Dari (`remove_id`), and in update mode
// disconnecting the app, which returns `grant_revoked` to it. Each asks first.
async function manageStep(
  approval: LinkApprovalPage,
  authorize: AuthorizeRequest,
  session: Session,
  subscriptions: LinkSubscription[],
  current: GrantToUpdate | null,
  form: URLSearchParams,
  endConnect: string,
): Promise<Response> {
  const decision = form.get("decision");
  const flow = approvalFlow(approval, authorize);
  const csrf = `<input type="hidden" name="csrf" value="${session.csrf}">`;
  const app = authorize.app.name;
  if (current !== null && authorize.grantId !== null && decision === "disconnect") {
    return pane(flow, {
      title: `Disconnect ${app}`,
      step: "choose_plans",
      back: "home",
      body: `<span class="who"><span class="tile">${escapeHtml(app.trim().charAt(0).toUpperCase())}</span></span>
<h1>Disconnect ${escapeHtml(app)}</h1>
<p>${escapeHtml(app)} stops using your plans and keys. They stay in Dari for your other apps.</p>${csrf}`,
      footer: `<button class="btn danger" type="submit" name="decision" value="disconnect_confirmed">Disconnect</button>`,
    });
  }
  if (current !== null && authorize.grantId !== null && decision === "disconnect_confirmed") {
    await approval.disconnect(session.subject, authorize.grantId);
    return redirect(
      { redirectUri: authorize.redirectUri, state: authorize.state, webMessage: authorize.webMessage },
      { error: "grant_revoked", error_description: `You disconnected ${app}.` },
      [endConnect],
    );
  }
  const plan = shareable(approval, authorize, subscriptions, current).find((candidate) => candidate.id === form.get("remove_id"));
  if (plan !== undefined && decision === null) {
    return pane(flow, {
      title: `Remove ${planName(plan)}`,
      step: "choose_plans",
      back: "home",
      body: `${removeText(plan, authorize.app.name)}${csrf}
<input type="hidden" name="remove_id" value="${escapeHtml(plan.id)}">`,
      footer: `<button class="btn danger" type="submit" name="decision" value="remove_confirmed">Remove</button>`,
    });
  }
  if (plan !== undefined && decision === "remove_confirmed") {
    try {
      await approval.remove(session.subject, plan.id);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== "link_device_offline") throw error;
      return await choosePage(approval, authorize, session, subscriptions, current, `${error.message} The plan stays until then.`);
    }
    // A grant left with nothing is revoked: the app hears so, as from Disconnect.
    if (current !== null && authorize.grantId !== null && await approval.grant(session.subject, authorize.grantId) === null) {
      return redirect(
        { redirectUri: authorize.redirectUri, state: authorize.state, webMessage: authorize.webMessage },
        { error: "grant_revoked", error_description: `You removed everything ${app} used, so it is disconnected.` },
        [endConnect],
      );
    }
  }
  return seeAuthorize(authorize, [endConnect]);
}

// What removing a plan or key from Dari does, for the page that asks.
function removeText(plan: LinkSubscription, appName?: string): string {
  const name = planName(plan);
  const detail = plan.keptBy === "device" && plan.device !== undefined
    ? `Dari signs this plan out on ${escapeHtml(plan.device.name)}. Every app you shared it with stops using it.`
    : plan.keptBy === "app"
      ? `Dari stops serving this ${plan.apiKeyProvider === undefined ? "plan" : "key"} for ${escapeHtml(appName ?? "this app")}.`
      : `Dari deletes ${plan.apiKeyProvider === undefined ? "the sign-in it holds for this plan" : "this key"}. Every app you shared it with stops using it.`;
  return `<span class="who">${logo(plan.apiKeyProvider ?? plan.provider, name)}</span>
<h1>Remove ${escapeHtml(name)}</h1>
<p>${escapeHtml(planLabel(plan))}</p>
<p>${detail}</p>`;
}

// Where connecting a plan or key goes on: `next` shows where the user stands,
// with these cookies; `added` takes a new plan or key on. Without a subject,
// a first plan makes the user.
type ConnectSteps = {
  subject: string | null;
  // The user's app that the plan joins, on the connections page; `NO_APP`
  // there for a plan that joins none.
  grantId: string | null;
  next: (cookies: string[]) => Response;
  added: (plan: LinkPlanAdded) => Promise<Response>;
  // Report a step to analytics; `subject` once a first plan makes the user.
  track: (name: LinkEventName, properties: LinkEvent["properties"], subject?: string) => void;
};

function approvalSteps(approval: LinkApprovalPage, request: Request, authorize: AuthorizeRequest, session: Session | null): ConnectSteps {
  return {
    subject: session?.subject ?? null,
    grantId: null,
    next: (cookies) => seeAuthorize(authorize, cookies),
    // The cookie remembers the user a first plan made. The page comes back
    // with the new plan or key ticked.
    added: async (plan) => seeOther(
      `${AUTHORIZE_PATH}?${authorizeQuery(authorize)}&${new URLSearchParams({ added: plan.credentialId })}`,
      [userCookie(request, approval, plan.subject), clearCookie(request, CONNECT_COOKIE)],
    ),
    track: (name, properties, subject) => approvalTrack(approval, authorize, subject ?? session?.subject ?? null)(name, properties),
  };
}

// The steps that connect a plan or add an API key, for an app that asks and
// for one of the user's apps alike: a plan's or a key provider's row is its
// own submit button. Null for a submission that is none of them.
async function connectStep(
  approval: LinkApprovalPage,
  request: Request,
  form: URLSearchParams,
  flow: Flow,
  steps: ConnectSteps,
): Promise<Response | null> {
  const endConnect = clearCookie(request, CONNECT_COOKIE);
  const kind = form.get("connect");
  // Hosted management can share online local models, but cannot initiate
  // provider OAuth or add keys. Device onboarding handles its own steps.
  if (approval.deviceOnboarding) return null;
  const decision = form.get("decision");
  const keyProvider = flow.keys.find((provider) => provider.id === (form.get("key") ?? form.get("key_provider")));
  if (form.get("key") !== null && decision === null) {
    if (keyProvider === undefined) return selectPage(flow, "Choose a provider to add a key for.", [endConnect], true);
    steps.track("link.plan_connect_started", { plan: API_KEY, key_provider: keyProvider.id });
    return keyPage(flow, keyProvider, undefined, [endConnect]);
  }
  if (kind !== null) {
    if (!flow.kinds.includes(kind as SubscriptionKind)) return selectPage(flow, "Choose a subscription to connect.", [endConnect]);
    return await connectKind(approval, request, flow, steps, { kind: kind as SubscriptionKind, pairing: null }, true);
  }
  // From the page that waits on a computer that is offline: pair another.
  const waiting = deviceWaitFrom(request, approval.sessionSecret(), steps.grantId);
  if (decision === "pair" && waiting !== null && steps.subject !== null && approval.pairDevice !== undefined) {
    return steps.next([connectCookie(request, approval, steps, waiting.kind, { wait: true, pairing: await approval.pairDevice(steps.subject) })]);
  }
  if (decision === "select") {
    // With one kind of plan to connect and nothing else, its sign-in is the choice.
    const only = reselect(flow) === "home" ? flow.kinds[0] : undefined;
    if (only === undefined) return selectPage(flow, undefined, [endConnect]);
    return await connectKind(approval, request, flow, steps, { kind: only, pairing: null }, true);
  }
  if (decision === "keys") return selectPage(flow, undefined, [endConnect], true);
  if (decision === "add_key") {
    if (keyProvider === undefined) return selectPage(flow, "Choose a provider to add a key for.", [endConnect], true);
    const apiKey = form.get("api_key")?.trim() ?? "";
    if (!apiKey) return keyPage(flow, keyProvider, `Paste your ${keyProvider.name} API key.`);
    const keep = flow.keepFor(API_KEY);
    let added;
    try {
      added = await approval.addKey(steps.subject, keyProvider.id, apiKey, { keep, clientId: flow.clientId });
    } catch (error) {
      if (!(error instanceof HttpError) || (error.status !== 400 && error.code !== "link_not_configured")) throw error;
      steps.track("link.plan_connect_failed", { plan: API_KEY, key_provider: keyProvider.id, reason: error.code ?? "invalid_request" });
      return keyPage(flow, keyProvider, error.message);
    }
    steps.track("link.plan_connected", { plan: API_KEY, key_provider: keyProvider.id }, added.subject);
    return await steps.added(added);
  }
  const connect = connectFrom(request, approval.sessionSecret(), steps.grantId);
  if (decision === "complete" && connect !== null) {
    return await finishConnect(approval, request, flow, connect, form.get("authorization_response")?.trim() ?? "", steps);
  }
  return null;
}

// What starting a plan of some kind came to: the provider's sign-in, or for a
// plan that lives on the user's computer with none online, the wait for one:
// to be paired with `pairing`'s code, or for `device` to come back.
type DeviceWaiting = { pairing: LinkDevicePairing; device: null } | { pairing: null; device: LinkDevice };

async function beginConnect(
  approval: LinkApprovalPage,
  flow: Flow,
  subject: string | null,
  wait: DeviceWait,
  keep: LinkKeep,
): Promise<LinkConnect | DeviceWaiting> {
  try {
    return await approval.startConnect(wait.kind, subject, flow.clientId, keep);
  } catch (error) {
    if (!(error instanceof HttpError) || subject === null) throw error;
    // A code the user is pairing with stays until it runs out.
    const pairing = wait.pairing !== null && Date.parse(wait.pairing.expiresAt) > Date.now() ? wait.pairing : null;
    if (error.code === "link_device_offline" && pairing === null) {
      const device = (await approval.devices?.(subject))?.[0];
      if (device !== undefined) return { pairing: null, device };
    }
    if ((error.code === "link_device_offline" || error.code === "link_device_required") && approval.pairDevice !== undefined) {
      return { pairing: pairing ?? await approval.pairDevice(subject), device: null };
    }
    throw error;
  }
}

// One step toward a plan of a kind: `clicked`, the user chose it; otherwise
// the page that waits on their computer asks again. A choice goes on by GET,
// so the page it reaches can be asked again.
async function connectKind(
  approval: LinkApprovalPage,
  request: Request,
  flow: Flow,
  steps: ConnectSteps,
  wait: DeviceWait,
  clicked: boolean,
): Promise<Response> {
  const { kind } = wait;
  const keep = flow.keepFor(kind);
  if (keep === undefined) {
    return selectPage(flow, "Plans of that kind cannot be connected here.", [clearCookie(request, CONNECT_COOKIE)]);
  }
  let begun: LinkConnect | DeviceWaiting;
  try {
    begun = await beginConnect(approval, flow, steps.subject, wait, keep);
  } catch (error) {
    // A page that waits keeps waiting through a failure that may pass.
    if (!(error instanceof HttpError) || (!clicked && error.status >= 500)) throw error;
    // A gateway that cannot take subscriptions says why; anything else is the provider.
    const reason = error.code === "link_not_configured" ? error.message : `Could not reach ${KINDS[kind].at}. Try again.`;
    steps.track("link.plan_connect_failed", { plan: kind, key_provider: null, reason: error.code ?? "provider_unreachable" });
    return selectPage(flow, reason, [clearCookie(request, CONNECT_COOKIE)]);
  }
  if (clicked) steps.track("link.plan_connect_started", { plan: kind, key_provider: null });
  if ("session" in begun) {
    return steps.next([connectCookie(request, approval, steps, kind, {
      session: begun.session,
      url: begun.authorizationUrl,
      code: begun.userCode,
      keep,
      ...(begun.onDevice === undefined ? {} : { device: begun.onDevice.device.name }),
    })]);
  }
  const cookie = connectCookie(request, approval, steps, kind, { wait: true, pairing: begun.pairing });
  if (clicked) return steps.next([cookie]);
  return devicePage(flow, kind, begun, begun.pairing === wait.pairing ? [] : [cookie], onWindows(request));
}

// The page for a sign-in or a wait under way, on a visit; null for none. A
// sign-in that finishes without the user bringing anything back is asked
// whether it has.
async function connectUnderWay(approval: LinkApprovalPage, request: Request, flow: Flow, steps: ConnectSteps): Promise<Response | null> {
  if (approval.deviceOnboarding && flow.adding) return null;
  const secret = approval.sessionSecret();
  const wait = deviceWaitFrom(request, secret, steps.grantId);
  if (wait !== null) {
    if (!flow.kinds.includes(wait.kind) || flow.keepFor(wait.kind) !== "device") return null;
    return await connectKind(approval, request, flow, steps, wait, false);
  }
  const connect = connectFrom(request, secret, steps.grantId);
  if (connect === null) return null;
  if (!flow.kinds.includes(connect.kind) || connect.keep !== flow.keepFor(connect.kind)) return null;
  return finishesAlone(connect) ? await finishConnect(approval, request, flow, connect, "", steps) : providerPage(flow, connect);
}

// Finish a provider sign-in: with the code the user pasted, or by asking the
// provider whether the user approved the code it gave them.
async function finishConnect(
  approval: LinkApprovalPage,
  request: Request,
  flow: Flow,
  connect: Connect,
  authorizationResponse: string,
  steps: ConnectSteps,
): Promise<Response> {
  let connected: LinkPlanAdded | null;
  try {
    connected = await approval.completeConnect(steps.subject, connect.session, authorizationResponse);
  } catch (error) {
    // 400: the provider refused; 409: the user has this account already.
    if (!(error instanceof HttpError) || (error.status !== 400 && error.status !== 409)) throw error;
    steps.track("link.plan_connect_failed", { plan: connect.kind, key_provider: null, reason: error.code ?? "invalid_request" });
    // A pasted code can be pasted again; a sign-in the provider ended starts over.
    return finishesAlone(connect)
      ? selectPage(flow, error.message, [clearCookie(request, CONNECT_COOKIE)])
      : providerPage(flow, connect, error.message);
  }
  if (connected === null) return providerPage(flow, connect);
  steps.track("link.plan_connected", { plan: connect.kind, key_provider: null }, connected.subject);
  return await steps.added(connected);
}

/**
 * The connections page: the apps the browser's user connected, with what each
 * shares and used so far, its budget, and Disconnect; then the user's plans
 * and keys, each of which they can remove, and the way to add one, which a
 * user with nothing yet sees too.
 */
async function connectionsPage(approval: LinkApprovalPage, request: Request, error?: string, grantId?: string): Promise<Response> {
  const session = sessionFrom(request, approval);
  const title = "Connected Apps";
  if (session === null) {
    return approval.signIn === undefined
      ? page(title, `<div class="body"><h1>${title}</h1><p>No apps are connected in this browser. Apps that use Dari Link connect from their own Connect button.</p></div>`)
      : page(title, `<form method="post" action="${CONNECTIONS_PATH}"><div class="body"><h1>${title}</h1><p>Sign in to see the apps you connected.</p></div>
<div class="foot"><button class="btn primary" type="submit" name="decision" value="sign_in">Sign In</button></div></form>`);
  }
  const adding = new URL(request.url).searchParams.get("grant");
  if (adding !== null) return await addToGrant(approval, request, session, adding, null);
  const [connections, plans, devices] = await Promise.all([
    approval.connections(session.subject),
    approval.subscriptions(session.subject),
    approval.devices?.(session.subject) ?? [],
  ]);
  const csrf = `<input type="hidden" name="csrf" value="${session.csrf}">`;
  // The pane a failed save came from stays open, with the reason in it.
  const failed = error === undefined ? undefined : connections.find((connection) => connection.id === grantId)?.id ?? PLANS_PANE;
  const opened = failed ?? connections[0]?.id ?? PLANS_PANE;
  const alert = (id: string) => id === failed ? `<p role="alert">${escapeHtml(error!)}</p>` : "";
  const link = (id: string, mark: string, name: string, detail: string) =>
    `<a class="nrow${id === opened ? " on" : ""}" href="#${escapeHtml(id)}">${mark}<span class="grow"><strong>${escapeHtml(name)}</strong><small>${detail}</small></span>${ICONS.right}</a>`;
  const shown = (id: string) => `${id === opened ? " first" : ""}${id === failed ? " shown" : ""}`;
  const appNames = new Map(connections.map((connection) => [connection.clientId, connection.appName]));
  const removable = plans.map((plan) => {
    const apps = connections.filter((connection) => connection.subscriptions.some((shared) => shared.id === plan.id)).length;
    const ownerApp = plan.appClientId === undefined ? undefined : appNames.get(plan.appClientId);
    return `<form class="srow" method="post" action="${CONNECTIONS_PATH}">${csrf}
<input type="hidden" name="remove_id" value="${escapeHtml(plan.id)}">${logo(plan.apiKeyProvider ?? plan.provider, planName(plan))}<span class="grow"><strong>${escapeHtml(planName(plan))}${offline(plan)}</strong><small>${escapeHtml(plan.apiKeyProvider === undefined ? planLabel(plan) : redacted(plan))}${where(plan, ownerApp)}</small></span><small>${apps} ${apps === 1 ? "app" : "apps"}</small><button class="nav drop" type="submit" name="decision" value="remove" aria-label="Remove">${ICONS.trash}</button></form>`;
  });
  // The user's computers, which hold the plans Dari may not: each one's plans
  // serve only while it is online.
  const removes = approval.removeDevice !== undefined;
  const computers = devices.map((device) => {
    const held = plans.filter((plan) => plan.device?.id === device.id).length;
    return `<form class="srow" method="post" action="${CONNECTIONS_PATH}">${csrf}
<input type="hidden" name="device_id" value="${escapeHtml(device.id)}">${ICONS.laptop}<span class="grow"><strong>${escapeHtml(device.name)}</strong><small>${held} ${held === 1 ? "plan" : "plans"}</small></span>${device.online ? `<span class="badge ok">Online</span>` : `<span class="badge">Offline</span>`}${removes ? `<button class="nav drop" type="submit" name="decision" value="remove_device" aria-label="Remove">${ICONS.trash}</button>` : ""}</form>`;
  });
  const back = `<a class="nav back" href="${CONNECTIONS_PATH}" aria-label="Back">${ICONS.back}</a>`;
  return page(
    title,
    `<div class="apps"><nav class="side"><h1>${title}</h1>
${connections.length === 0 ? "<p>No apps are connected.</p>" : connections.map((connection) => link(connection.id, `<span class="tile sm">${escapeHtml(connection.appName.trim().charAt(0).toUpperCase())}</span>`, connection.appName, connectionSummary(connection))).join("\n")}
<hr>${link(PLANS_PANE, `<span class="tile sm">${ICONS.key}</span>`, "Your Plans And Keys", `${plans.length} connected`)}
${session.account ? `<form method="post" action="${CONNECTIONS_PATH}">${csrf}${await signOutRow(approval, session.subject)}</form>` : ""}</nav>
${connections.map((connection) => connectionCard(connection, csrf, back, shown(connection.id), alert(connection.id))).join("\n")}
<div class="app${shown(PLANS_PANE)}" id="${PLANS_PANE}">${back}<div class="body"><h1>Your Plans And Keys</h1>${alert(PLANS_PANE)}
${plans.length === 0 ? "" : `<div class="list">${removable.join("\n")}</div>`}
${devices.length === 0 ? "" : `<p class="label">Your Computers</p>
<div class="list">${computers.join("\n")}</div>`}
${approval.deviceOnboarding ? '<p>To connect a local model, enable it in Dari for Mac and open the app that needs it.</p>' : `<div class="quiet"><a href="${ADD_PATH}">${ICONS.plus}Add A Plan</a></div>`}</div></div>
</div>`,
    { wide: true },
  );
}

const PLANS_PANE = "plans-and-keys";

/**
 * Adding to one of the user's apps (`?grant=<id>`), in the approval page's
 * steps: the plans and keys they have that it does not share, each shared with
 * a click, or a new one to connect, which joins it once connected. Back and
 * Close return to the app's pane. `form` is a step's submission; null, a visit.
 */
async function addToGrant(
  approval: LinkApprovalPage,
  request: Request,
  session: Session,
  grantId: string,
  form: URLSearchParams | null,
): Promise<Response> {
  const endConnect = clearCookie(request, CONNECT_COOKIE);
  const flow = await grantFlow(approval, session, grantId);
  if (flow === null) return seeOther(CONNECTIONS_PATH, [endConnect]);
  const done = seeOther(`${CONNECTIONS_PATH}#${encodeURIComponent(grantId)}`, [endConnect]);
  const steps: ConnectSteps = {
    subject: session.subject,
    grantId,
    next: (cookies) => seeOther(`${CONNECTIONS_PATH}?${new URLSearchParams({ grant: grantId })}`, cookies),
    added: async (plan) => {
      await approval.share(session.subject, grantId, [plan.credentialId]);
      return done;
    },
    track: (name, properties) =>
      approval.track({ name, subject: session.subject, clientId: null, session: null, properties: { ...properties, grant_id: grantId, page: "connections" } }),
  };
  if (form === null) return await connectUnderWay(approval, request, flow, steps) ?? selectPage(flow);
  const shared = form.get("share");
  if (shared !== null) {
    return flow.shareable.some((plan) => plan.id === shared)
      ? await steps.added({ subject: session.subject, credentialId: shared })
      : selectPage(flow, "Choose a plan or key to share.");
  }
  return await connectStep(approval, request, form, flow, steps) ?? done;
}

/**
 * Dari for Mac's "Sign In": the user signs in to Dari here, and the browser
 * hands the Mac a pairing code with the `state` the app sent, which the app
 * matches and pairs with by itself, so there is no code to type.
 */
async function connectDevice(approval: LinkApprovalPage, request: Request, params: URLSearchParams): Promise<Response> {
  const state = params.get("state") ?? "";
  if (!APP_STATE.test(state) || approval.pairDevice === undefined) {
    return page("Open Dari Again", `<div class="body"><h1>Open Dari Again</h1><p>Start from Sign In in Dari on your ${onWindows(request) ? "computer" : "Mac"}.</p></div>`, { status: 400 });
  }
  const session = sessionFrom(request, approval);
  if (session === null) {
    if (approval.signIn === undefined) return seeOther(CONNECTIONS_PATH);
    return signInOnce(request, approval, approval.signIn, params, `${DEVICE_CONNECT_PATH}?${new URLSearchParams({ state })}`);
  }
  const pairing = await approval.pairDevice(session.subject);
  const appUrl = new URL(pairing.appUrl);
  appUrl.searchParams.set("state", state);
  const nonce = randomUUID();
  // `<` is escaped so the string cannot close the script element.
  const href = JSON.stringify(appUrl.toString()).replaceAll("<", "\\u003c");
  return page(
    "Back To Dari",
    `<div class="body center"><span class="who">${ICONS.laptop}</span><h1>Back To Dari</h1><p>Dari finishes setting up this ${onWindows(request) ? "computer" : "Mac"}. You can close this tab.</p>
<p>If Dari does not open, enter this code in Dari:</p><p class="code">${escapeHtml(pairing.code)}</p></div>
<div class="foot"><a class="btn primary" href="${escapeHtml(appUrl.toString())}">Open Dari</a></div>
<script nonce="${nonce}">window.location.replace(${href});</script>`,
    { scriptNonce: nonce },
  );
}

/**
 * Adding a plan or key of the user's own, for no app yet: the approval page's
 * steps, ending on the connections page with it listed. Dari on the user's
 * computer opens this to add a plan there. `form` is a step's submission;
 * null, a visit.
 */
async function addPlan(approval: LinkApprovalPage, request: Request, form: URLSearchParams | null): Promise<Response> {
  if (approval.deviceOnboarding) return seeOther(CONNECTIONS_PATH);
  if (form !== null && crossSite(request)) {
    return page("Request Refused", `<div class="body"><h1>Request Refused</h1><p>Open the connections page again.</p></div>`, { status: 403 });
  }
  const session = sessionFrom(request, approval);
  if (session === null) {
    if (approval.signIn === undefined) return seeOther(CONNECTIONS_PATH);
    return form === null
      ? signInOnce(request, approval, approval.signIn, new URL(request.url).searchParams, ADD_PATH)
      : signIn(request, approval.signIn, approval.sessionSecret(), ADD_PATH);
  }
  const done = seeOther(`${CONNECTIONS_PATH}#${PLANS_PANE}`, [clearCookie(request, CONNECT_COOKIE)]);
  if (form !== null && !sameText(form.get("csrf") ?? "", session.csrf)) return done;
  const plans = await approval.subscriptions(session.subject);
  const nonAppKeep = (kind: LinkKind): LinkKeep | undefined => (approval.keeps[kind] ?? []).find((mode) => mode !== "app");
  const flow: Flow = {
    action: ADD_PATH,
    fields: `<input type="hidden" name="csrf" value="${session.csrf}">`,
    clientId: null,
    appName: "An app",
    title: "Add A Plan",
    adding: true,
    kinds: connectableKinds(approval).filter((kind) => nonAppKeep(kind) !== undefined),
    // A provider's key the user has would be replaced for every app.
    keys: nonAppKeep(API_KEY) === undefined
      ? []
      : approval.keyProviders.filter((provider) => !plans.some((plan) => plan.apiKeyProvider === provider.id && plan.keptBy === "dari")),
    shareable: [],
    keepFor: nonAppKeep,
  };
  const steps: ConnectSteps = {
    subject: session.subject,
    grantId: NO_APP,
    next: (cookies) => seeOther(ADD_PATH, cookies),
    added: async () => done,
    track: (name, properties) =>
      approval.track({ name, subject: session.subject, clientId: null, session: null, properties: { ...properties, page: "connections" } }),
  };
  if (form === null) return await connectUnderWay(approval, request, flow, steps) ?? selectPage(flow);
  return await connectStep(approval, request, form, flow, steps) ?? done;
}

// What the user can add to one of their apps. An app gets one account per
// provider here, as it does when it asks without pooling. A provider's key the user has is shared, not
// added again, since a new one would replace it for every app.
async function grantFlow(approval: LinkApprovalPage, session: Session, grantId: string): Promise<Flow | null> {
  const [grant, plans] = await Promise.all([approval.grant(session.subject, grantId), approval.subscriptions(session.subject)]);
  if (grant === null || grant.subscriptionBlocked) return null;
  // Only what the app takes, kept where it allows.
  const app = await approval.app(grant.clientId);
  const appModes = app === null || app.inference === "local" ? [] : app.keepModes;
  const shared = plans.filter((plan) => grant.credentialIds.includes(plan.id));
  if (approval.deviceOnboarding && shared.some(localChatGPT)) return null;
  const open = (kind: string) => !shared.some((plan) => pool(plan) === kind);
  const name = grant.appName;
  // Adding from the connections page has no code exchange to deliver an
  // `app`-kept secret, so new plans connected here use device or Dari.
  const nonAppKeep = (kind: LinkKind): LinkKeep | undefined =>
    (approval.keeps[kind] ?? []).find((mode) => mode !== "app" && appModes.includes(mode));
  return {
    action: CONNECTIONS_PATH,
    fields: `<input type="hidden" name="csrf" value="${session.csrf}">
<input type="hidden" name="grant_id" value="${escapeHtml(grant.id)}">`,
    clientId: grant.clientId,
    appName: name,
    title: `Add To ${name}`,
    adding: true,
    kinds: approval.deviceOnboarding ? [] : connectableKinds(approval).filter((kind) => open(kind) && nonAppKeep(kind) !== undefined),
    keys: approval.deviceOnboarding || nonAppKeep(API_KEY) === undefined
      ? []
      : approval.keyProviders.filter((provider) => !plans.some((plan) => plan.apiKeyProvider === provider.id && plan.keptBy === "dari")),
    shareable: plans.filter((plan) =>
      !grant.credentialIds.includes(plan.id)
      && (!approval.deviceOnboarding || shareableDevicePlan(plan))
      && open(pool(plan))
      && app !== null && appServes(app, plan)
      && (plan.keptBy !== "app" || plan.appClientId === grant.clientId)),
    keepFor: nonAppKeep,
  };
}

function connectionSummary(connection: LinkConnection): string {
  if (connection.subscriptionBlocked) return "Unavailable";
  const limited = connection.spend.filter((entry) => entry.monthlyUsd !== null || entry.maxPercent !== null).length;
  const shared = connection.subscriptions.length;
  return shared === 0 ? "Shares nothing" : `${shared} shared${limited > 0 ? `, ${limited} limited` : ""}`;
}

const LIMITS_ERROR = "Each plan limit is a percent above 0 and at most 100, and each key limit a dollar amount; leave it empty for none.";

// The limits typed into a form: `pct_<id>` a percent of a plan, `usd_<id>`
// dollars a month; empty means none. Only for `only`'s plans when given; null
// when one is not a valid limit.
function limitsFromForm(form: URLSearchParams, only?: readonly string[]): LinkLimit[] | null {
  return validLimits([...form.entries()].flatMap(([field, raw]) => {
    const value = raw.replace(/[\s,$%]/g, "");
    const kind = field.slice(0, 4);
    const id = field.slice(4);
    if ((kind !== "usd_" && kind !== "pct_") || value === "" || (only !== undefined && !only.includes(id))) return [];
    const amount = /^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN;
    return [{ credential_id: id, [kind === "usd_" ? "monthly_usd" : "max_percent"]: amount }];
  }));
}

// The form with an account's one limit (`pct_<account id>`) given to each of
// its plans.
function accountLimits(form: URLSearchParams, accountOf: ReadonlyMap<string, PlanAccount>): URLSearchParams {
  const each = new URLSearchParams(form);
  for (const [id, account] of accountOf) {
    if (id === account.id) continue;
    each.delete(`pct_${id}`);
    for (const value of form.getAll(`pct_${account.id}`)) each.append(`pct_${id}`, value);
  }
  return each;
}

// One app's pane: each plan or key it shares, with its use and the most of it
// the app may use, a way to share more, then Save and Disconnect.
function connectionCard(connection: LinkConnection, csrf: string, back: string, shown: string, alert: string): string {
  const names = connection.subscriptions.map(planName);
  // A plan's account tells it apart only when the app shares two of the same name.
  const twice = (plan: LinkSubscription) => names.filter((name) => name === planName(plan)).length > 1;
  const row = (plan: LinkSubscription) => {
    const spend = connection.spend.find((entry) => entry.credentialId === plan.id);
    // A plan still limited in dollars, as before shares, keeps its dollars.
    const key = plan.apiKeyProvider !== undefined || (spend?.monthlyUsd ?? null) !== null;
    const field = `${key ? "usd" : "pct"}_${escapeHtml(plan.id)}`;
    const value = key ? spend?.monthlyUsd : spend?.maxPercent;
    const percent = spend?.usedPercent == null ? null : Math.min(100, Math.round(spend.usedPercent));
    const used = key
      ? `<span class="mx">${dollars(spend?.spentUsd ?? 0)}<span class="mo">&nbsp;this month</span></span>`
      : percent === null
        ? `<span class="mx">Not reported</span>`
        : `<span class="mx${percent >= 100 ? " full" : ""}"><span class="bar" role="meter" aria-label="Quota Used" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${Math.max(percent, 1)}%"></span>${value == null ? "" : `<i class="tick" aria-hidden="true" style="left:${Math.min(value, 100)}%"></i>`}</span><span class="pct">${percent}%</span></span>`;
    const name = escapeHtml(planName(plan));
    return `<label class="trow">${logo(plan.apiKeyProvider ?? plan.provider, planName(plan))}<span class="grow"><strong>${name}${offline(plan)}</strong><small>${escapeHtml(plan.apiKeyProvider === undefined ? planLabel(plan) : redacted(plan))}${where(plan, connection.appName)}${spend?.reached ? ", at the limit" : ""}</small></span>${used}
<span class="ub">${key ? "<i>$</i>" : ""}<input type="text" inputmode="decimal" name="${field}" value="${value ?? ""}" placeholder="None" aria-label="${name}${twice(plan) ? ` (${escapeHtml(planLabel(plan))})` : ""} ${key ? "Monthly Limit ($)" : "Most Of Plan (%)"}" autocomplete="off"><i>${key ? "/ Mo" : "%"}</i></span></label>`;
  };
  const onMac = connection.subscriptions.some(localChatGPT);
  if (connection.subscriptionBlocked || onMac) {
    return `<form class="app${shown}" id="${escapeHtml(connection.id)}" method="post" action="${CONNECTIONS_PATH}">${csrf}
<input type="hidden" name="grant_id" value="${escapeHtml(connection.id)}">${back}
<div class="body"><h1>${escapeHtml(connection.appName)}</h1>${alert}<p>${onMac ? "ChatGPT requests go from your Mac to OpenAI. Disconnect before changing accounts." : "This older connection is disabled. Disconnect and connect again."}</p>
${connection.subscriptions.map((plan) => `<p>${escapeHtml(planName(plan))}${where(plan, connection.appName)}</p>`).join("")}</div>
<div class="foot"><button class="btn outline wide" name="decision" value="disconnect">Disconnect</button></div></form>`;
  }
  const shares = connection.subscriptions.length > 0;
  return `<form class="app${shown}" id="${escapeHtml(connection.id)}" method="post" action="${CONNECTIONS_PATH}">${csrf}
<input type="hidden" name="grant_id" value="${escapeHtml(connection.id)}">${back}
<div class="body"><h1>${escapeHtml(connection.appName)}</h1>${alert}
${shares ? `<div class="list"><div class="trow thead"><span></span><span class="grow">Plan Or Key</span><span class="mx">Used</span><span class="lh">Limit</span></div>
${connection.subscriptions.map(row).join("\n")}</div>` : "<p>Shares nothing.</p>"}
<div class="quiet"><a href="${CONNECTIONS_PATH}?${new URLSearchParams({ grant: connection.id })}">${ICONS.plus}Add Plan Or Key</a></div></div>
<!-- Save first, so Enter in a limit field saves rather than disconnects. -->
<div class="foot">${shares ? `<button class="btn primary" type="submit" name="decision" value="limits">Save</button>` : ""}<button class="${shares ? "link-alt" : "btn outline wide"}" type="submit" name="decision" value="disconnect">Disconnect</button></div>
</form>`;
}

async function connectionsSubmit(approval: LinkApprovalPage, request: Request, form: URLSearchParams): Promise<Response> {
  if (crossSite(request)) {
    return page("Request Refused", `<div class="body"><h1>Request Refused</h1><p>Open the connections page again.</p></div>`, { status: 403 });
  }
  const secret = approval.sessionSecret();
  const session = sessionFrom(request, approval);
  if (session === null && approval.signIn !== undefined && form.get("decision") === "sign_in") {
    return signIn(request, approval.signIn, secret, CONNECTIONS_PATH);
  }
  const back = new Response(null, { status: 303, headers: { Location: CONNECTIONS_PATH, "Cache-Control": "no-store" } });
  if (session === null || !sameText(form.get("csrf") ?? "", session.csrf)) return back;
  const decision = form.get("decision");
  if (decision === "sign_out") return signOut(request, approval, CONNECTIONS_PATH);
  const grantId = form.get("grant_id") ?? "";
  if (decision === "disconnect") {
    await approval.disconnect(session.subject, grantId);
    return back;
  }
  if (decision === "limits") {
    const limits = limitsFromForm(form);
    if (limits === null) return await connectionsPage(approval, request, LIMITS_ERROR, grantId);
    await approval.setLimits(session.subject, grantId, limits);
    return seeOther(`${CONNECTIONS_PATH}#${encodeURIComponent(grantId)}`);
  }
  if (form.has("grant_id")) return await addToGrant(approval, request, session, grantId, form);
  const removing = form.get("remove_id");
  const plan = removing === null ? undefined : (await approval.subscriptions(session.subject)).find((candidate) => candidate.id === removing);
  if (plan !== undefined && decision === "remove") {
    const connections = plan.keptBy === "app" ? await approval.connections(session.subject) : [];
    const ownerApp = plan.appClientId === undefined
      ? undefined
      : connections.find((connection) => connection.clientId === plan.appClientId)?.appName;
    return page(`Remove ${planName(plan)}`, `<form method="post" action="${CONNECTIONS_PATH}"><div class="body">
${removeText(plan, ownerApp)}
<input type="hidden" name="csrf" value="${session.csrf}">
<input type="hidden" name="remove_id" value="${escapeHtml(plan.id)}">
</div><div class="foot"><button class="btn danger" type="submit" name="decision" value="remove_confirmed">Remove</button></div></form>`);
  }
  if (plan !== undefined && decision === "remove_confirmed") {
    try {
      await approval.remove(session.subject, plan.id);
    } catch (error) {
      // A plan on a computer is signed out there, so the computer must be on.
      if (!(error instanceof HttpError) || error.code !== "link_device_offline") throw error;
      return page("Your Computer Is Offline", `<div class="body">
<span class="who">${ICONS.laptop}</span>
<h1>Your Computer Is Offline</h1>
<p>${escapeHtml(error.message)} The plan stays until then.</p>
</div><div class="foot"><a class="btn primary" href="${CONNECTIONS_PATH}#${PLANS_PANE}">Back</a></div>`);
    }
  }
  const deviceId = form.get("device_id");
  const device = deviceId === null || approval.removeDevice === undefined
    ? undefined
    : (await approval.devices?.(session.subject))?.find((candidate) => candidate.id === deviceId);
  if (device !== undefined && decision === "remove_device") {
    return page("Remove This Computer", `<form method="post" action="${CONNECTIONS_PATH}"><div class="body">
<span class="who">${ICONS.laptop}</span>
<h1>Remove This Computer</h1>
<p>${escapeHtml(device.name)}</p>
<p>${device.online
      ? "Its plans are signed out on it, so they stop serving your apps and the agents you run there."
      : "It is offline, so its plans stay signed in on it. They stop serving your apps until you pair it again."}</p>
<input type="hidden" name="csrf" value="${session.csrf}">
<input type="hidden" name="device_id" value="${escapeHtml(device.id)}">
</div><div class="foot"><button class="btn danger" type="submit" name="decision" value="remove_device_confirmed">Remove</button></div></form>`);
  }
  if (device !== undefined && decision === "remove_device_confirmed") await approval.removeDevice?.(session.subject, device.id);
  return plan === undefined && device === undefined ? back : new Response(null, { status: 303, headers: { Location: `${CONNECTIONS_PATH}#${PLANS_PANE}`, "Cache-Control": "no-store" } });
}

function dollars(value: number): string {
  return `$${value.toFixed(2)}`;
}

// What a plan or key is called: "Claude", or "OpenRouter API Key".
function planName(subscription: LinkSubscription): string {
  return subscription.apiKeyProvider !== undefined
    ? `${subscription.name} API Key`
    : KINDS[subscription.provider as SubscriptionKind]?.name ?? subscription.name;
}

// Back to the approval page by GET, so no form is left to resubmit.
function seeAuthorize(authorize: AuthorizeRequest, cookies: string[]): Response {
  return seeOther(`${AUTHORIZE_PATH}?${authorizeQuery(authorize)}`, cookies);
}

function seeOther(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

// The kinds of plan the platform allows to connect in any mode, in order.
function connectableKinds(approval: LinkApprovalPage): SubscriptionKind[] {
  return (Object.keys(approval.keeps) as Array<keyof typeof approval.keeps>)
    .filter((kind): kind is SubscriptionKind => kind !== API_KEY && (approval.keeps[kind]?.length ?? 0) > 0);
}

// Effective keep modes for one kind: the app's ordered preference filtered to
// what the platform allows right now and where the app lets sign-ins be kept.
function effectiveModes(approval: LinkApprovalPage, authorize: AuthorizeRequest, kind: LinkKind): LinkKeep[] {
  const allowed = approval.keeps[kind] ?? [];
  return authorize.keep[kind].filter((mode) => allowed.includes(mode) && authorize.app.keepModes.includes(mode));
}

// The kinds of plan the user can connect for this app: those it asked for that
// have at least one effective keep mode.
function connectKinds(approval: LinkApprovalPage, authorize: AuthorizeRequest): SubscriptionKind[] {
  if (authorize.inference === "local") return [];
  return connectableKinds(approval).filter((kind) =>
    (authorize.plans === null || authorize.plans.includes(kind)) && effectiveModes(approval, authorize, kind).length > 0);
}

// Whose API key the user can add for this app: none when it asked only for
// plans, when api_key has no effective keep mode, or only the named providers.
function keyProviders(approval: LinkApprovalPage, authorize: AuthorizeRequest): readonly LinkKeyProvider[] {
  if (authorize.inference === "local" || (authorize.plans !== null && !authorize.plans.includes(API_KEY))) return [];
  if (effectiveModes(approval, authorize, API_KEY).length === 0) return [];
  return approval.keyProviders.filter((provider) => authorize.keyProviders === null || authorize.keyProviders.includes(provider.id));
}

// Local inference is opt-in and only available with device support.
function offersLocal(approval: LinkApprovalPage, authorize: AuthorizeRequest): boolean {
  return authorize.inference !== "cloud" && reachesComputers(approval);
}

function shareable(
  approval: LinkApprovalPage,
  authorize: AuthorizeRequest,
  subscriptions: LinkSubscription[],
  current: GrantToUpdate | null,
): LinkSubscription[] {
  return subscriptions.filter((subscription) => {
    if (approval.deviceOnboarding && current && !current.credentialIds.includes(subscription.id) && !shareableDevicePlan(subscription)) return false;
    if (subscription.provider === "local") {
      return subscription.keptBy === "device" && authorize.app.deviceAccess !== "chatgpt" && offersLocal(approval, authorize);
    }
    if (authorize.inference === "local") return false;
    if (subscription.keptBy === "app" && subscription.appClientId !== authorize.app.clientId) return false;
    if (subscription.apiKeyProvider !== undefined) {
      return (authorize.plans === null || authorize.plans.includes(API_KEY))
        && (authorize.keyProviders === null || authorize.keyProviders.includes(subscription.apiKeyProvider))
        && effectiveModes(approval, authorize, API_KEY).includes(subscription.keptBy);
    }
    const kind = subscription.provider as SubscriptionKind;
    return (authorize.plans === null || authorize.plans.includes(kind))
      && effectiveModes(approval, authorize, kind).includes(subscription.keptBy);
  });
}

// The user the cookie remembers, and the form token that ties an approval to
// them; another site has neither. `account`: they signed in to the platform's
// account, so they can sign out (as on a shared computer).
type Session = { subject: string; csrf: string; account: boolean };

async function signOutRow(approval: LinkApprovalPage, subject: string): Promise<string> {
  const account = await approval.accountName?.(subject) ?? "";
  return `<div class="account-row"><small>${escapeHtml(account)}</small><button type="submit" name="decision" value="sign_out" formnovalidate>${ICONS.signOut}Sign Out</button></div>`;
}

function sessionFrom(request: Request, approval: LinkApprovalPage): Session | null {
  const secret = approval.sessionSecret();
  const user = readSigned(request, secret, USER_COOKIE);
  // A platform with accounts knows only users its sign-in made.
  if (typeof user?.sub !== "string" || (approval.signIn !== undefined && user.account !== true)) return null;
  return { subject: user.sub, csrf: sign(secret, `csrf\0${user.sub}`), account: approval.signIn !== undefined };
}

// A provider sign-in under way; `device` names the user's computer it runs on.
type Connect = { session: string; kind: SubscriptionKind; url: string; userCode: string | null; device: string | null; keep: LinkKeep };

// A plan of this kind waits on the user's computer: on the one being paired
// with `pairing`'s code, or without one on a paired computer that is offline.
type DeviceWait = { kind: SubscriptionKind; pairing: LinkDevicePairing | null };

// What the connect cookie holds for an app that asks (`grantId` null), or for
// one of the user's apps on the connections page; null for nothing, or
// something for the other.
function connectValue(request: Request, secret: string, grantId: string | null): Record<string, unknown> | null {
  const value = readSigned(request, secret, CONNECT_COOKIE);
  return value === null || !(PLAN_KINDS as readonly unknown[]).includes(value.kind) || (value.grant ?? null) !== grantId ? null : value;
}

function connectFrom(request: Request, secret: string, grantId: string | null): Connect | null {
  const value = connectValue(request, secret, grantId);
  if (value === null || typeof value.session !== "string" || typeof value.url !== "string") return null;
  const device = typeof value.device === "string" ? value.device : null;
  const keep: LinkKeep = isKeepMode(value.keep) ? value.keep : device !== null ? "device" : "dari";
  return {
    session: value.session,
    kind: value.kind as SubscriptionKind,
    url: value.url,
    userCode: typeof value.code === "string" ? value.code : null,
    device,
    keep,
  };
}

function deviceWaitFrom(request: Request, secret: string, grantId: string | null): DeviceWait | null {
  const value = connectValue(request, secret, grantId);
  if (value === null || value.wait !== true) return null;
  // The cookie is signed, so the pairing is the one this page put there.
  return { kind: value.kind as SubscriptionKind, pairing: (value.pairing ?? null) as LinkDevicePairing | null };
}

function connectCookie(
  request: Request,
  approval: LinkApprovalPage,
  steps: ConnectSteps,
  kind: SubscriptionKind,
  value: Record<string, unknown>,
): string {
  return signedCookie(
    request,
    approval.sessionSecret(),
    CONNECT_COOKIE,
    { kind, ...(steps.grantId === null ? {} : { grant: steps.grantId }), ...value },
    CONNECT_SECONDS,
  );
}

// A sign-in the page asks about instead of the user bringing a code back: the
// provider gave them a code to enter, or it ends on their computer.
function finishesAlone(connect: Connect): boolean {
  return connect.userCode !== null || (connect.device !== null && KINDS[connect.kind].onComputer === true);
}

// Send the user to the platform's sign-in, which returns them to `next` (a
// page of this gateway's) by way of /v1/link/session. The state, kept in a
// cookie here, binds the ticket that comes back to this browser, so no one
// can sign a user in as someone else.
function signIn(request: Request, platform: LinkSignIn, secret: string, next: string): Response {
  const state = randomBytes(24).toString("base64url");
  const url = new URL(platform.url());
  url.searchParams.set("state", state);
  url.searchParams.set("next", next);
  const headers = new Headers({ Location: url.toString(), "Cache-Control": "no-store" });
  headers.append("Set-Cookie", signedCookie(request, secret, SIGN_IN_COOKIE, { state }, SIGN_IN_SECONDS));
  return new Response(null, { status: 303, headers });
}

// A page no one is signed in to sends the browser to the platform's sign-in
// once; back with SIGNED_IN_PARAM and still no one, it says why it stopped.
function signInOnce(request: Request, approval: LinkApprovalPage, platform: LinkSignIn, params: URLSearchParams, next: string): Response {
  if (!params.has(SIGNED_IN_PARAM)) return signIn(request, platform, approval.sessionSecret(), next);
  return page("Sign-In Didn't Finish", `<div class="body"><h1>Sign-In Didn't Finish</h1><p>This browser didn't keep your Dari sign-in. Allow cookies for this site, then try again.</p></div>
<div class="foot"><a class="btn primary" href="${escapeHtml(next)}">Try Again</a></div>`);
}

// The platform's sign-in returns here: a fresh ticket for this browser's state
// makes the browser that user's, and the user goes on to `next`, marked.
async function signedIn(approval: LinkApprovalPage, request: Request, params: URLSearchParams): Promise<Response> {
  const secret = approval.sessionSecret();
  const state = readSigned(request, secret, SIGN_IN_COOKIE)?.state;
  const next = params.get("next") ?? "";
  const ticket = params.get("ticket") ?? "";
  const signed = approval.signIn === undefined || typeof state !== "string" || !ticket || !next.startsWith(LINK_ROUTE_PREFIX)
    ? null
    : await approval.signIn.redeem(ticket);
  if (signed === null || signed.state !== state || Date.now() - signed.issuedAt > TICKET_MS) {
    return page("Sign-In Expired", `<div class="body"><h1>Sign-In Expired</h1><p>Open Dari Link from the app again.</p></div>`, { status: 400 });
  }
  const back = new URL(next, "http://link.invalid");
  const challenge = back.searchParams.get("code_challenge");
  approval.track({
    name: "link.signed_in",
    subject: signed.subject,
    clientId: back.searchParams.get("client_id"),
    session: challenge === null ? null : linkSession(challenge, back.searchParams.get("state")),
    properties: { method: "dari" },
  });
  back.searchParams.set(SIGNED_IN_PARAM, "1");
  const headers = new Headers({ Location: `${back.pathname}${back.search}${back.hash}`, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", userCookie(request, approval, signed.subject));
  headers.append("Set-Cookie", clearCookie(request, SIGN_IN_COOKIE));
  return new Response(null, { status: 303, headers });
}

// A signed cookie's payload: `<payload>.<HMAC-SHA256>`, where the payload
// holds the value and when it ends.
function readSigned(request: Request, secret: string, cookie: string): Record<string, unknown> | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === cookie) return readSignedValue(rest.join("="), secret, cookie);
  }
  return null;
}

function readSignedValue(signed: string, secret: string, name: string): Record<string, unknown> | null {
  const [payload, signature] = signed.split(".");
  if (!payload || !signature || !sameText(signature, sign(secret, `${name}\0${payload}`))) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null) return null;
    const exp = (value as { exp?: unknown }).exp;
    return typeof exp === "number" && exp > Date.now() ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function signedValue(secret: string, cookie: string, value: Record<string, unknown>, seconds: number): string {
  const payload = Buffer.from(JSON.stringify({ ...value, exp: Date.now() + seconds * 1000 })).toString("base64url");
  return `${payload}.${sign(secret, `${cookie}\0${payload}`)}`;
}

function signedCookie(request: Request, secret: string, cookie: string, value: Record<string, unknown>, seconds: number): string {
  return `${cookie}=${signedValue(secret, cookie, value, seconds)}; Path=${COOKIE_PATH}; Max-Age=${seconds}; HttpOnly; SameSite=Lax${isHttps(request) ? "; Secure" : ""}`;
}

// Who the user is, from when the page last said so (see USER_COOKIE).
function userCookie(request: Request, approval: LinkApprovalPage, subject: string): string {
  return approval.signIn === undefined
    ? signedCookie(request, approval.sessionSecret(), USER_COOKIE, { sub: subject }, USER_SECONDS)
    : signedCookie(request, approval.sessionSecret(), USER_COOKIE, { sub: subject, account: true }, ACCOUNT_SECONDS);
}

// Signing out leaves nothing of the user's: not who they are, nor a provider
// sign-in under way. A platform with accounts ends its own sign-in too, then
// returns the user to `next`, so the next sign-in can be another account.
function signOut(request: Request, approval: LinkApprovalPage, next: string): Response {
  let location = next;
  if (approval.signIn !== undefined) {
    const url = new URL(approval.signIn.signOutUrl());
    url.searchParams.set("next", next);
    location = url.toString();
  }
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", clearCookie(request, USER_COOKIE));
  headers.append("Set-Cookie", clearCookie(request, CONNECT_COOKIE));
  return new Response(null, { status: 303, headers });
}

function clearCookie(request: Request, cookie: string): string {
  return `${cookie}=; Path=${COOKIE_PATH}; Max-Age=0; HttpOnly; SameSite=Lax${isHttps(request) ? "; Secure" : ""}`;
}

/**
 * The `Cookie` header value that makes a request this user's on the approval
 * page, for a platform's own tooling (the stub gateway approves with it).
 */
export function linkUserCookie(secret: string, subject: string): string {
  return `${USER_COOKIE}=${signedValue(secret, USER_COOKIE, { sub: subject }, USER_SECONDS)}`;
}

function sign(secret: string, value: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

function sameText(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// Return the result to the app: on its redirect URI, or posted to the window
// that opened this page, which only the redirect URI's origin can read.
function redirect(
  back: { redirectUri: string; state: string | null; webMessage: boolean },
  params: Record<string, string>,
  cookies: string[] = [],
): Response {
  if (back.webMessage) {
    const message = { type: LINK_MESSAGE_TYPE, ...params, ...(back.state !== null ? { state: back.state } : {}) };
    const nonce = randomUUID();
    // `<` is escaped so the JSON cannot close the script element.
    // Without an opener (a sign-in can sever it), the result goes to the
    // redirect URI, whose page hands it on with `DariLink.callback()`.
    const json = JSON.stringify([message, new URL(back.redirectUri).origin, queryRedirect(back, params)])
      .replaceAll("<", "\\u003c");
    const connected = "code" in params;
    return page(
      connected ? "Success" : "Returning To The App",
      `<div class="body center">${connected ? `<span class="done">${ICONS.check}</span><h1>Success</h1><p>You are connected.` : `<h1>Returning To The App</h1><p>`} You can close this window.</p></div>
<script nonce="${nonce}">const [message, origin, fallback] = ${json};
if (window.opener) { window.opener.postMessage(message, origin); window.close(); } else { window.location.replace(fallback); }</script>`,
      { cookies, scriptNonce: nonce },
    );
  }
  const headers = new Headers({ Location: queryRedirect(back, params), "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

// The redirect URI with the result in its query.
function queryRedirect(back: { redirectUri: string; state: string | null }, params: Record<string, string>): string {
  const url = new URL(back.redirectUri);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  if (back.state !== null) url.searchParams.set("state", back.state);
  return url.toString();
}

/**
 * The step of approval the user reached, which a popup posts to the window
 * that opened it (`{type: "dari-link-event", version: 1, event, state}`; the
 * result alone is `type: "dari-link"`), so the app can tell where the user
 * left: `connect_subscription` (connecting a plan) or `choose_plans`. A user
 * who denies leaves at `denied`, which the `access_denied` result says.
 */
export type LinkStep = "connect_subscription" | "choose_plans";
type PageEvent = { message: Record<string, string>; origin: string };

function eventFor(authorize: AuthorizeRequest, step: LinkStep): PageEvent | undefined {
  if (!authorize.webMessage) return undefined;
  return {
    message: { type: LINK_EVENT_TYPE, version: "1", event: step, ...(authorize.state !== null ? { state: authorize.state } : {}) },
    origin: new URL(authorize.redirectUri).origin,
  };
}

// One opening of the approval page, for analytics: each of its steps carries
// the request's PKCE challenge and state, which together name it.
function linkSession(codeChallenge: string, state: string | null): string {
  return createHash("sha256").update(`link_session\0${codeChallenge}\0${state ?? ""}`).digest("base64url").slice(0, 22);
}

// Report a step of one approval request to analytics.
function approvalTrack(approval: LinkApprovalPage, authorize: AuthorizeRequest, subject: string | null) {
  return (name: LinkEventName, properties: LinkEvent["properties"]) =>
    approval.track({
      name,
      subject,
      clientId: authorize.app.clientId,
      session: linkSession(authorize.codeChallenge, authorize.state),
      properties: { app_name: authorize.app.name, update: authorize.grantId !== null, ...properties },
    });
}

// How a kind of plan reads on the page, and whose sign-in connects it. A
// `pastedKey` plan connects with a key the user creates there instead. An
// `onComputer` sign-in started on the user's computer ends there, in the
// browser it opens, with nothing to bring back.
const KINDS: Record<SubscriptionKind, { name: string; plan: string; at: string; pastedKey?: true; onComputer?: true }> = {
  anthropic_claude_code: { name: "Claude", plan: "Pro, Max or Ultra plan", at: "Claude" },
  openai_codex: { name: "ChatGPT", plan: "Plus or Pro plan", at: "OpenAI", onComputer: true },
  xai_grok: { name: "Grok", plan: "SuperGrok plan", at: "xAI" },
  meta_muse: { name: "Meta Muse", plan: "Muse Code plan", at: "Meta" },
  opencode_go: { name: "OpenCode Go", plan: "Go plan", at: "OpenCode" },
  vercel_token_pass: { name: "Vercel Token Pass", plan: "Token Pass", at: "Vercel", pastedKey: true },
};

// The first page a new user sees: what connecting means, and one button.
// `empty`: signed in to an account with no computers or plans, which says
// whose it is and offers another, as the user may have meant that one.
function introPage(
  approval: LinkApprovalPage,
  authorize: AuthorizeRequest,
  empty?: { account: string | null },
): Response {
  const app = escapeHtml(authorize.app.name);
  const kinds = connectKinds(approval, authorize);
  const keys = keyProviders(approval, authorize);
  if (offersLocal(approval, authorize) && authorize.inference === "local") {
    return pane(approvalFlow(approval, authorize), {
      title: "Connect A Local Model",
      step: "connect_subscription",
      body: `<h1>Connect A Local Model</h1><p>In Dari for Mac, open Manage and enable a model under Local Models. Reload this page to approve it for ${app}.</p>${empty?.account ? `<p class="notice">Signed in as ${escapeHtml(empty.account)}.</p>` : ""}`,
      footer: `<a class="btn primary" href="${escapeHtml(AUTHORIZE_PATH + "?" + authorizeQuery(authorize))}">Reload</a>${empty === undefined ? "" :
        '<button class="link-alt" type="submit" name="decision" value="sign_out" formnovalidate>Use Another Account</button>'}`,
    });
  }
  if (kinds.length === 0 && keys.length === 0) {
    return page(
      `Connect ${authorize.app.name}`,
      `<div class="body"><h1>Nothing To Connect</h1><p><strong>${app}</strong> asks for a kind of subscription Dari cannot connect here.</p></div>`,
      { event: eventFor(authorize, "connect_subscription") },
    );
  }
  const names = [...kinds.map((kind) => KINDS[kind].name), ...(keys.length > 0 ? ["an API key"] : [])];
  const ways = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0]!;
  const flow = approvalFlow(approval, authorize);
  const allAppKept = [...kinds, ...(keys.length > 0 ? [API_KEY as LinkKind] : [])]
    .every((kind) => flow.keepFor(kind) === "app");
  const controlCopy = allAppKept
    ? `${app} keeps the sign-ins you connect here and can only send model requests on what you share. You can disconnect it any time.`
    : `${app} can only send model requests on what you share. It sees each shared plan's account email, never a key or your other plans, and you can disconnect it any time.`;
  return pane(flow, {
    title: `Connect ${authorize.app.name}`,
    step: "connect_subscription",
    body: `<div class="pair"><span class="tile">${escapeHtml(authorize.app.name.trim().charAt(0).toUpperCase())}</span><span class="join"></span>${DARI_MARK}</div>
<h1 class="lead">${app} Uses Dari To Connect Your AI ${kinds.length > 0 ? "Subscriptions" : "API Keys"}</h1>
<p class="returns">Returns to ${escapeHtml(new URL(authorize.redirectUri).host)}</p>
<ul class="points">
<li>${ICONS.zap}<div><strong>Connect In Seconds</strong><p>${kinds.length > 0 ? `Use what you already pay for: ${escapeHtml(ways)}.` : "Add the API key you already have."}</p></div></li>
<li>${ICONS.shield}<div><strong>You Stay In Control</strong><p>${controlCopy}</p></div></li>
</ul>${empty === undefined ? "" : `<p class="notice">You're signed in ${empty.account === null ? "to a Dari account" : `as <strong>${escapeHtml(empty.account)}</strong>, an account`} with no computers or plans yet. If you set up Dari with another account, use that one.</p>`}`,
    footer: `<button class="btn primary" type="submit" name="decision" value="select">Continue</button>${empty === undefined ? "" : `
<button class="link-alt" type="submit" name="decision" value="sign_out" formnovalidate>Use Another Account</button>`}`,
  });
}

// What to connect: each kind of plan starts its provider's sign-in, and one
// row below opens the providers that take an API key, as a step of its own.
// Adding to one of the user's apps, the plans and keys they have that it does
// not share come first, each shared with a click.
function selectPage(flow: Flow, error?: string, cookies: string[] = [], keysStep = false): Response {
  const { kinds, keys, shareable } = flow;
  const row = (name: string, value: string, mark: string, label: string, detail = "") =>
    `<button class="nrow" type="submit" name="${name}" value="${escapeHtml(value)}" formnovalidate>${mark}<strong class="grow">${escapeHtml(label)}</strong>${detail}${ICONS.right}</button>`;
  if (keysStep || (kinds.length === 0 && shareable.length === 0 && keys.length > 0)) {
    return pane(flow, {
      title: flow.title,
      step: "connect_subscription",
      back: kinds.length === 0 && shareable.length === 0 ? "home" : "select",
      error,
      cookies,
      body: `<h1>Add An API Key</h1>
<div class="list">${keys.map((provider) => row("key", provider.id, logo(provider.id, provider.name), provider.name)).join("")}</div>`,
    });
  }
  const heading = flow.adding ? flow.title : keys.length === 0 ? "Select Your Subscription" : "Choose What To Connect";
  const more = kinds.length > 0 || keys.length > 0;
  const kindRow = (kind: SubscriptionKind) => {
    const mode = flow.keepFor(kind);
    const kept = mode === undefined ? "" : ` &middot; ${escapeHtml(keepDestination(mode, flow.appName))}`;
    const { name, plan } = KINDS[kind];
    return `<button class="nrow" type="submit" name="connect" value="${kind}" formnovalidate>${logo(kind, name)}<span class="grow provider-copy"><strong>${escapeHtml(name)}</strong><small>${plan}${kept}</small></span>${ICONS.right}</button>`;
  };
  return pane(flow, {
    title: flow.title,
    step: "connect_subscription",
    back: "home",
    error,
    cookies,
    body: `<h1>${escapeHtml(heading)}</h1>
${shareable.length === 0 ? "" : `<p class="label">Your Plans And Keys</p>
<div class="list">${shareable.map((plan) => `<button class="nrow" type="submit" name="share" value="${escapeHtml(plan.id)}" formnovalidate>${logo(plan.apiKeyProvider ?? plan.provider, planName(plan))}<span class="grow"><strong>${escapeHtml(planName(plan))}${offline(plan)}</strong><small>${escapeHtml(plan.apiKeyProvider === undefined ? planLabel(plan) : redacted(plan))}${where(plan, flow.appName)}</small></span>${ICONS.plus}</button>`).join("")}</div>
${more ? `<p class="label">Connect Another</p>` : ""}`}
${kinds.length === 0 ? "" : `<div class="list">${kinds.map(kindRow).join("")}</div>`}
${keys.length === 0 ? "" : `<div class="list">${row("decision", "keys", ICONS.key.replace('class="icon"', 'class="logo"'), "Use An API Key", `<span class="stack">${keys.slice(0, 5).map((provider) => logo(provider.id, provider.name)).join("")}</span>`)}</div>`}
${more || shareable.length > 0 ? "" : `<p>${escapeHtml(flow.appName)} already shares everything you can add.</p>`}`,
  });
}

// One provider's API key, pasted once.
function keyPage(flow: Flow, provider: LinkKeyProvider, error?: string, cookies: string[] = []): Response {
  const name = escapeHtml(provider.name);
  const keep = flow.keepFor(API_KEY);
  const hint = keep === "app"
    ? `Kept By ${escapeHtml(flow.appName)}. Dari hands this key to ${escapeHtml(flow.appName)} once when you finish and does not keep it.`
    : `Kept By Dari. Dari keeps the key and uses it only for the apps you allow. ${escapeHtml(flow.appName)} never sees it.`;
  return pane(flow, {
    title: `Add Your ${provider.name} API Key`,
    step: "connect_subscription",
    back: "keys",
    error,
    cookies,
    body: `<span class="who">${logo(provider.id, provider.name)}</span>
<h1>Add Your ${name} API Key</h1>
<input type="hidden" name="key_provider" value="${escapeHtml(provider.id)}">
<label class="field" for="api_key">API Key</label>
<input id="api_key" type="password" name="api_key" autocomplete="off" spellcheck="false" placeholder="Paste Key" required>
<p class="hint">${hint}</p>`,
    footer: `<button class="btn primary" type="submit" name="decision" value="add_key">Continue</button>`,
  });
}

// The provider's sign-in: a link to it, and the code to bring back or take
// there; or, for a plan that is a key, where to create the key to paste back.
function providerPage(flow: Flow, connect: Connect, error?: string): Response {
  const { name, at, pastedKey, onComputer } = KINDS[connect.kind];
  const kept = connect.device !== null
    ? ""
    : connect.keep === "app"
      ? `\n<p class="hint">Kept By ${escapeHtml(flow.appName)}. Dari hands your sign-in to ${escapeHtml(flow.appName)} once when you finish and does not keep it.</p>`
      : `\n<p class="hint">Kept By Dari. Dari keeps your sign-in and uses it only for the apps you allow. ${escapeHtml(flow.appName)} never sees it.</p>`;
  const open = (style: string) =>
    `<a class="btn ${style}" href="${escapeHtml(connect.url)}" target="_blank" rel="noopener noreferrer">Open ${pastedKey ? at : name}${ICONS.external}</a>`;
  if (pastedKey) {
    return pane(flow, {
      title: `Add Your ${name} Key`,
      step: "connect_subscription",
      back: reselect(flow),
      error,
      body: `<span class="who">${logo(connect.kind, name)}</span>
<h1>Add Your ${name} Key</h1>
<div class="step"><span class="n">1</span><div><p>Create a ${name} key at ${at}.</p>${open("outline")}</div></div>
<div class="step"><span class="n">2</span><div><label for="authorization_response">Paste the key.</label><input id="authorization_response" type="password" name="authorization_response" autocomplete="off" spellcheck="false" placeholder="Paste Key" required></div></div>${kept}`,
      footer: `<button class="btn primary" type="submit" name="decision" value="complete">Continue</button>`,
    });
  }
  // Only a sign-in with no code to enter: one that shows a code is finished
  // by the user wherever they are, on the page below.
  if (connect.device !== null && onComputer && connect.userCode === null) {
    // The computer opened the sign-in in its own browser and finishes it
    // there; the link opens it again for a user who lost the tab.
    const title = `Finish Signing In On ${connect.device}`;
    return pane(flow, {
      title,
      step: "connect_subscription",
      back: reselect(flow),
      error,
      poll: COMPUTER_POLL_SECONDS,
      body: `<span class="who">${logo(connect.kind, name)}</span>
<h1>${escapeHtml(title)}</h1>
<p>${name} opened in the browser there. Sign in and approve.</p>
<p class="wait"><span class="spin"></span>Waiting for your sign-in. This window continues on its own.</p>`,
      footer: open("outline wide"),
    });
  }
  const head = `<span class="who">${logo(connect.kind, name)}</span>
<h1>Sign In To ${name}</h1>${connect.device === null ? "" : `
<p>Your plan stays on ${escapeHtml(connect.device)}.</p>`}`;
  if (connect.userCode === null) {
    return pane(flow, {
      title: `Sign In To ${name}`,
      step: "connect_subscription",
      back: reselect(flow),
      error,
      body: `${head}
<div class="step"><span class="n">1</span><div><p>Sign in at ${at} and approve.</p>${open("outline")}</div></div>
<div class="step"><span class="n">2</span><div><label for="authorization_response">Paste the code ${at} shows you.</label><input id="authorization_response" type="text" name="authorization_response" autocomplete="off" spellcheck="false" placeholder="Paste Code" required></div></div>${kept}`,
      footer: `<button class="btn primary" type="submit" name="decision" value="complete">Continue</button>`,
    });
  }
  return pane(flow, {
    title: `Sign In To ${name}`,
    step: "connect_subscription",
    back: reselect(flow),
    error,
    refresh: DEVICE_POLL_SECONDS,
    body: `${head}
<p>Enter this code at ${at} to approve.</p>
<p class="code">${escapeHtml(connect.userCode)}</p>
<p class="wait"><span class="spin"></span>Waiting for your approval. This window continues on its own.</p>${kept}`,
    footer: open("primary"),
  });
}

/** Whether the browser asking is on Windows, where Dari is Dari for Windows. */
function onWindows(request: Request): boolean {
  return /\bWindows\b/.test(request.headers.get("user-agent") ?? "");
}

// Waiting on the user's computer, where plans of this kind live: how to get
// Dari there and the code that pairs it, or the paired computer that is
// offline. Open Dari fills the code into the app, where the user confirms it
// with Pair: a web page alone never pairs a computer. Either way the page goes on by itself once a computer is online.
function devicePage(flow: Flow, kind: SubscriptionKind, waiting: DeviceWaiting, cookies: string[], windows: boolean): Response {
  // A browser on Windows is offered Dari for Windows, which comes as a zip and
  // has no install command; the computer that is offline may be any of theirs.
  const computer = windows ? "Computer" : "Mac";
  const { name } = KINDS[kind];
  const wait = (what: string) => `<p class="wait"><span class="spin"></span>Waiting for ${what}. This window continues on its own.</p>`;
  if (waiting.pairing === null) {
    return pane(flow, {
      title: `Your ${computer} Is Offline`,
      step: "connect_subscription",
      back: reselect(flow),
      cookies,
      poll: COMPUTER_POLL_SECONDS,
      body: `<span class="who">${ICONS.laptop}</span>
<h1>Your ${computer} Is Offline</h1>
<p>Open Dari on <strong>${escapeHtml(waiting.device.name)}</strong> to connect ${name}.</p>
${wait("it to come online")}`,
      footer: `<button class="link-alt" type="submit" name="decision" value="pair" formnovalidate>Use Another Computer</button>`,
    });
  }
  const { code, appUrl, command } = waiting.pairing;
  const downloadUrl = windows ? waiting.pairing.windowsDownloadUrl ?? waiting.pairing.downloadUrl : waiting.pairing.downloadUrl;
  return pane(flow, {
    title: `Get Dari For ${windows ? "Windows" : "Mac"}`,
    step: "connect_subscription",
    back: reselect(flow),
    cookies,
    poll: COMPUTER_POLL_SECONDS,
    body: `<span class="who">${ICONS.laptop}</span>
<h1>Get Dari For ${windows ? "Windows" : "Mac"}</h1>
<p>${name} plans stay on your own computer. Dari connects yours from there.</p>
<p class="code">${escapeHtml(code)}</p>
<div class="step"><span class="n">1</span><div><p>${windows ? "Download Dari, extract the zip, and open Dari in the folder." : "Download Dari and open it."}</p></div></div>
<div class="step"><span class="n">2</span><div><p>Click Open Dari here, then Pair in the app. It shows the code above.</p></div></div>
${windows ? "" : `<p class="label">Or From The Terminal</p>
<div class="cmd"><code>${escapeHtml(command)}</code><button class="copy" type="button" data-copy="${escapeHtml(command)}" aria-label="Copy Command">${ICONS.copy}${ICONS.check}</button></div>`}
${wait(windows ? "your computer" : "your Mac")}`,
    footer: `<a class="btn primary" href="${escapeHtml(downloadUrl)}" target="_blank" rel="noopener noreferrer">${ICONS.download}Download Dari</a>
<a class="btn outline full" href="${escapeHtml(appUrl)}">Open Dari</a>`,
  });
}

// The user's plans and keys, ticked: one button shares them with the app.
async function choosePage(
  approval: LinkApprovalPage,
  authorize: AuthorizeRequest,
  session: Session,
  subscriptions: LinkSubscription[],
  current: GrantToUpdate | null,
  error?: string,
  added?: string,
  // A refused submission: the page reopens with what it posted, on the step
  // to correct (1 for a limit).
  refused?: { form: URLSearchParams; step: 0 | 1 },
): Promise<Response> {
  const app = escapeHtml(authorize.app.name);
  const plans = shareable(approval, authorize, subscriptions, current);
  // What the apps the user connected spent on each key this month.
  const spent = new Map<string, number>();
  if (plans.some((plan) => plan.apiKeyProvider !== undefined)) {
    for (const entry of (await approval.connections(session.subject)).flatMap((connection) => connection.spend)) {
      spent.set(entry.credentialId, (spent.get(entry.credentialId) ?? 0) + entry.spentUsd);
    }
  }
  // A new connection starts with every account ticked; an update, with the
  // accounts it shares now. Without pooling, only the first account of each
  // provider's, so an update of a grant made with pooling saves as it opens.
  // A plan or key just connected is ticked, ahead of the others of its provider.
  const accountOf = accountsById(plans);
  const candidates = plans
    .filter((plan) => current === null || current.credentialIds.includes(plan.id) || plan.id === added)
    .sort((a, b) => Number(b.id === added) - Number(a.id === added));
  const posted = refused === undefined ? null : new Set(refused.form.getAll("credential_id"));
  const ticked = new Set(posted !== null
    ? plans.filter((plan) => posted.has(plan.id) || posted.has(accountOf.get(plan.id)!.id)).map((plan) => plan.id)
    : candidates
      .filter((plan, index) => authorize.allowPooling
        || !candidates.slice(0, index).some((other) => pool(other) === pool(plan) && accountOf.get(other.id) !== accountOf.get(plan.id)))
      .map((plan) => plan.id));
  const limitOf = (id: string) => current?.limits.find((limit) => limit.credentialId === id);
  // Each account's limit as the page shows it: as posted when refused, so it
  // matches the error; else the tightest saved one.
  const limitText = (account: PlanAccount): string | undefined => refused === undefined
    ? accountLimitValue(account, limitOf)?.toString()
    : refused.form.getAll(limitField(account)).map((value) => value.trim()).find((value) => value !== "");
  // One row per account: a plan's account on every computer it is on, or wherever else it is kept.
  const accounts = [...new Set(plans.map((plan) => accountOf.get(plan.id)!))];
  // Two accounts of one provider and name, such as one email's personal and
  // work ChatGPT, are told apart by number.
  const names = accounts.map((account) => `${pool(account.plans[0]!)}\n${planLabel(account.plans[0]!)}`);
  const nameOf = (index: number) => {
    const label = planLabel(accounts[index]!.plans[0]!);
    const same = names.filter((name) => name === names[index]).length;
    return same === 1 ? label : `${label} (${names.slice(0, index + 1).filter((name) => name === names[index]).length})`;
  };
  const shared = accounts.filter((account) => account.plans.some((plan) => ticked.has(plan.id)));
  const updating = current !== null;
  return pane(approvalFlow(approval, authorize), {
    title: updating ? `Manage ${authorize.app.name}` : `Connect ${authorize.app.name}`,
    step: "choose_plans",
    error,
    body: `<input type="hidden" name="csrf" value="${session.csrf}">
<!-- First in the form, so Enter on the last step allows rather than pressing another button. -->
<button type="submit" name="decision" value="approve" tabindex="-1" aria-hidden="true" style="position:absolute;left:-9999px"></button>
<button class="nav back" type="button" data-prev hidden aria-label="Back">${ICONS.back}</button>
<div data-steps${refused?.step ? ` data-start="${refused.step}"` : ""}>
<div data-step="0"><div class="dots" aria-hidden="true"><i class="on"></i><i></i><i></i></div>
<h1>What Can ${app} Use?</h1>
<div class="list">${accounts.map((account, index) => accountRow(authorize, account, nameOf(index), shared.includes(account))).join("")}</div>
<div class="quiet">${approval.deviceOnboarding ? "" : `<button type="submit" name="decision" value="select" formnovalidate>${ICONS.plus}Connect Another</button>`}${session.account ? `<button type="submit" name="decision" value="sign_out" formnovalidate>Sign Out</button>` : ""}</div></div>
<div data-step="1" hidden><div class="dots" aria-hidden="true"><i class="past"></i><i class="on"></i><i></i></div>
<h1>Set Limits</h1>
<p class="lede">Optional. ${app} stops at a limit; change it any time.</p>
${accounts.map((account, index) => accountLimit(account, nameOf(index), limitText(account), spent)).join("")}</div>
<div data-step="2" hidden><div class="dots" aria-hidden="true"><i class="past"></i><i class="past"></i><i class="on"></i></div>
<div class="pair sm"><span class="tile">${escapeHtml(authorize.app.name.trim().charAt(0).toUpperCase())}</span><span class="join"></span>${DARI_MARK}</div>
<h1 class="mid">${updating ? `Save Changes To ${app}?` : `Allow ${app}?`}</h1>
<div class="sum">${accounts.map((account, index) => accountSummary(account, nameOf(index), limitText(account))).join("")}</div></div>
</div>`,
    footer: `<div data-step-foot="0"><button class="btn primary" type="button" data-next>Continue</button>
${updating
    ? `<button class="link-alt" type="submit" name="decision" value="disconnect" formnovalidate>Disconnect ${app}</button>`
    : `<p class="fine"><span data-count>${shared.length}</span> selected</p>`}</div>
<div data-step-foot="1" hidden><button class="btn primary" type="button" data-next>Continue</button><button class="link-alt" type="button" data-next>Skip</button></div>
<div data-step-foot="2" hidden><button class="btn primary" type="submit" name="decision" value="approve">${updating ? "Save" : "Allow"}</button>
<p class="fine">${app} uses only these, until either of you disconnects. It pauses while one is at its limit or yours.</p></div>`,
  });
}

// Plans and keys of one pool: one kind of plan, or one provider's API keys.
function pool(subscription: LinkSubscription): string {
  return subscription.apiKeyProvider === undefined ? subscription.provider : `api_key:${subscription.apiKeyProvider}`;
}

// A limit to pick: a share of a plan, or dollars a month of a key, as
// presets or typed. `label` and `name` are escaped.
function limitPicker(label: string, name: string, limit: string | undefined, key: boolean): string {
  const amount = (value: string) => key ? `$${value}` : `${value}%`;
  const presets = key ? ["10", "25", "50"] : ["50", "75", "90"];
  const custom = limit !== undefined && !presets.includes(limit);
  const preset = (value: string | undefined) =>
    `<label><input type="radio" name="${name}" value="${value ?? ""}"${!custom && value === limit ? " checked" : ""}><span>${value === undefined ? "None" : amount(value)}</span></label>`;
  return `<div class="seg cap" role="radiogroup" aria-label="${label} Limit">${[undefined, ...presets].map(preset).join("")}<input type="text" inputmode="decimal" name="${name}" value="${custom ? escapeHtml(limit) : ""}" placeholder="Custom" aria-label="${label} ${key ? "Monthly Limit ($)" : "Most Of Plan (%)"}" autocomplete="off"></div>`;
}

/**
 * One provider account's plans: the same account on each of the user's
 * computers it is on, joined only by the provider's own account id. A plan
 * without one (a key, an older computer, a sign-in that names none) is an
 * account of its own: two plans with one email may be two accounts, such as a
 * personal and a work ChatGPT. `id` is its first plan's.
 */
type PlanAccount = { id: string; plans: LinkSubscription[] };

// Each plan's account, by plan id.
function accountsById(plans: readonly LinkSubscription[]): Map<string, PlanAccount> {
  const byKey = new Map<string, PlanAccount>();
  const byId = new Map<string, PlanAccount>();
  for (const plan of plans) {
    const key = plan.apiKeyProvider === undefined && plan.accountId !== undefined ? `${plan.provider}\n${plan.accountId}` : `\n${plan.id}`;
    let account = byKey.get(key);
    if (account === undefined) byKey.set(key, account = { id: plan.id, plans: [] });
    account.plans.push(plan);
    byId.set(plan.id, account);
  }
  return byId;
}

// An account's name and mark: "ChatGPT", or "OpenRouter API Key".
function accountHead(account: PlanAccount, name: string, detail: string): string {
  const first = account.plans[0]!;
  return `${logo(first.apiKeyProvider ?? first.provider, planName(first))}<span class="grow"><strong>${escapeHtml(planName(first))}</strong><small>${detail}</small></span>`;
}

// What an account is called under its name: the account, or a key's ending.
function accountName(account: PlanAccount, name: string): string {
  const first = account.plans[0]!;
  return escapeHtml(first.apiKeyProvider === undefined ? name : redacted(first));
}

/**
 * Where an account serves from, in one line: how many of its computers are
 * on, and whether Dari or this app keeps a sign-in for it. Sharing an account
 * shares it from all of them; the app is served by whichever can.
 */
function accountWhere(account: PlanAccount): string {
  const part = (on: boolean, text: string) => `<span class="wi${on ? " on" : ""}"><i aria-hidden="true"></i>${text}</span>`;
  const computers = account.plans.filter((plan) => plan.keptBy === "device");
  const online = computers.filter((plan) => plan.device?.online === true).length;
  const parts: string[] = [];
  if (computers.length === 1) {
    const device = computers[0]!.device;
    parts.push(part(online > 0, device === undefined ? "Your Computer" : `${escapeHtml(device.name)}${online > 0 ? "" : " &middot; Offline"}`));
  } else if (computers.length > 1) {
    parts.push(part(online > 0, `${online} of ${computers.length} Computers On`));
  }
  for (const keptBy of ["dari", "app"] as const) {
    const kept = account.plans.find((plan) => plan.keptBy === keptBy);
    if (kept === undefined) continue;
    parts.push(kept.needsReconnect ? part(false, "Needs Reconnect") : part(true, keptBy === "dari" ? "Kept By Dari" : "Kept By This App"));
  }
  return `<span class="where">${parts.join("")}</span>`;
}

// An account to tick on the first step. Without pooling, ticking one of a
// provider's accounts unticks the rest (see `page`).
function accountRow(authorize: AuthorizeRequest, account: PlanAccount, name: string, ticked: boolean): string {
  const first = account.plans[0]!;
  const pooled = authorize.allowPooling ? "" : ` data-pool="${escapeHtml(pool(first))}"`;
  // What the app says it does with it, on hover.
  const purpose = authorize.purpose === undefined ? "" : ` title="${escapeHtml(authorize.purpose)}"`;
  // One kept in one place can be removed from Dari here, while unticked; one
  // in several places is removed place by place from the connections page.
  const remove = account.plans.length === 1
    ? `<button class="nav drop" type="submit" name="remove_id" value="${escapeHtml(first.id)}" formnovalidate aria-label="Remove ${escapeHtml(planName(first))} ${accountName(account, name)} From Dari">${ICONS.trash}</button>`
    : "";
  // The label names the box with `for`, and the remove button sits outside it:
  // a label clicks its first button or field, so a button inside it would
  // make clicking the row ask to remove the account.
  const box = `share_${escapeHtml(account.id)}`;
  return `<div class="nrow pick"${purpose}><label for="${box}">${accountHead(account, name, `${accountName(account, name)}</small><small>${accountWhere(account)}`)}</label>${remove}<input id="${box}" class="box" type="checkbox"${pooled} data-account="${escapeHtml(account.id)}" aria-label="Share ${escapeHtml(planName(first))} ${accountName(account, name)}" name="credential_id" value="${escapeHtml(account.id)}"${ticked ? " checked" : ""}></div>`;
}

// The field an account's limit posts as: one share for a plan's account, so
// its computers share one quota; dollars a month for a key.
function limitField(account: PlanAccount): string {
  const first = account.plans[0]!;
  return `${first.apiKeyProvider === undefined ? "pct_" : "usd_"}${account.id}`;
}

// The tightest limit any of the account's plans has, so saving never loosens one.
function accountLimitValue(account: PlanAccount, limitOf: (id: string) => LinkLimit | undefined): number | undefined {
  const key = account.plans[0]!.apiKeyProvider !== undefined;
  const values = account.plans.flatMap((plan) => {
    const value = key ? limitOf(plan.id)?.monthlyUsd : limitOf(plan.id)?.maxPercent;
    return typeof value === "number" ? [value] : [];
  });
  return values.length === 0 ? undefined : Math.min(...values);
}

// An account's limit on the second step, shown only while it is ticked.
function accountLimit(account: PlanAccount, name: string, limit: string | undefined, spent: ReadonlyMap<string, number>): string {
  const first = account.plans[0]!;
  const key = first.apiKeyProvider !== undefined;
  // Its computers report one quota; the latest reading speaks for it.
  const latest = account.plans.reduce((best, plan) => (plan.usageObservedAt ?? "") > (best.usageObservedAt ?? "") ? plan : best);
  const detail = key ? `${dollars(spent.get(first.id) ?? 0)} used this month` : used(latest) ?? accountName(account, name);
  return `<div class="limit" data-show="${escapeHtml(account.id)}" hidden><div class="lhead">${accountHead(account, name, detail)}</div>
${limitPicker(`${escapeHtml(planName(first))} ${accountName(account, name)}`, limitField(account), limit, key)}</div>`;
}

// An account on the last step, with the limit picked for it.
function accountSummary(account: PlanAccount, name: string, limit: string | undefined): string {
  const key = account.plans[0]!.apiKeyProvider !== undefined;
  const stated = limit === undefined ? "No Limit" : key ? `Up To $${escapeHtml(limit)}/Month` : `Up To ${escapeHtml(limit)}%`;
  return `<div class="nrow" data-show="${escapeHtml(account.id)}" hidden>${accountHead(account, name, accountName(account, name))}<small data-limit-of="${limitField(account)}">${stated}</small></div>`;
}

// Where a plan's or key's sign-in is kept, shown on the choose and manage screens.
function keptLabel(plan: LinkSubscription, appName?: string): string {
  if (plan.keptBy === "device") return plan.device === undefined ? "Kept On Your Computer" : `Kept On ${plan.device.name}`;
  if (plan.keptBy === "app") return `Kept By ${appName ?? "This App"}`;
  return "Kept By Dari";
}

function keepDestination(mode: LinkKeep, appName: string): string {
  if (mode === "device") return "Kept On Your Computer";
  if (mode === "app") return `Kept By ${appName}`;
  return "Kept By Dari";
}

// After the account of a plan or key on the manage screens: where it is kept.
function where(plan: LinkSubscription, appName?: string): string {
  return ` &middot; ${escapeHtml(keptLabel(plan, appName))}`;
}

// Beside the name of a plan whose computer is offline. It can still be shared,
// and serves once the computer is back.
function offline(plan: LinkSubscription): string {
  return plan.device === undefined || plan.device.online ? "" : ` <span class="badge">Offline</span>`;
}

// A key as its last characters show it: "Key ending a1b2" reads "••••a1b2".
function redacted(key: LinkSubscription): string {
  const ending = /^Key ending (.+)$/.exec(key.label ?? "")?.[1];
  return ending === undefined ? planLabel(key) : `\u2022\u2022\u2022\u2022${ending}`;
}

// How much of the plan's quota it used, after its account, as the dashboard
// shows it; red at the limit, with when it resets on hover.
function used(subscription: LinkSubscription): string | null {
  const shown = quotaUsed(subscription);
  if (shown === null) return null;
  const full = shown.percent >= 100;
  return `<span class="pct${full ? " full" : ""}" title="${full ? "Until" : "Resets"} ${escapeHtml(new Date(shown.until).toUTCString())}">${full ? "Limit reached" : `${shown.percent}% used`}</span>`;
}

// The plan's fullest shared window that has not reset, or 100% while the
// plan is held at its limit; null before any usage is reported.
function quotaUsed(subscription: LinkSubscription): { percent: number; until: string } | null {
  const now = Date.now();
  const held = subscription.unavailableUntil !== null && Date.parse(subscription.unavailableUntil) > now ? subscription.unavailableUntil : null;
  if (held !== null) return { percent: 100, until: held };
  const fullest = subscription.usage
    .filter((window) => window.modelFamily === undefined && Date.parse(window.resetsAt) > now)
    .reduce<LinkUsageWindow | null>((most, window) => most === null || window.utilization > most.utilization ? window : most, null);
  return fullest === null ? null : { percent: Math.min(100, Math.round(fullest.utilization * 100)), until: fullest.resetsAt };
}

// A provider's mark, or without one the first letter of its name.
function logo(id: string, name: string): string {
  return linkLogo(id) ?? `<span class="logo letter">${escapeHtml(name.trim().charAt(0).toUpperCase())}</span>`;
}

function authorizeFields(authorize: AuthorizeRequest): Record<string, string> {
  return {
    response_type: "code",
    client_id: authorize.app.clientId,
    redirect_uri: authorize.redirectUri,
    code_challenge: authorize.codeChallenge,
    code_challenge_method: "S256",
    ...(authorize.state !== null ? { state: authorize.state } : {}),
    ...(authorize.webMessage ? { response_mode: WEB_MESSAGE } : {}),
    ...(authorize.plans !== null ? { plans: authorize.plans.join(" ") } : {}),
    ...(authorize.keyProviders !== null ? { key_providers: authorize.keyProviders.join(" ") } : {}),
    inference: authorize.inference,
    ...(authorize.allowPooling ? { allow_pooling: "true" } : {}),
    ...(authorize.purpose !== undefined ? { purpose_any_app: authorize.purpose } : {}),
    ...(authorize.grantId !== null ? { grant_id: authorize.grantId } : {}),
    ...(authorize.rawKeep !== null ? { keep: authorize.rawKeep } : {}),
  };
}

function authorizeQuery(authorize: AuthorizeRequest): string {
  return new URLSearchParams(authorizeFields(authorize)).toString();
}

function hiddenFields(authorize: AuthorizeRequest): string {
  return Object.entries(authorizeFields(authorize))
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
    .join("\n");
}

/**
 * Where the steps that connect a plan or key post, and what they offer: an
 * app that asks, on the approval page, or one of the user's apps on the
 * connections page (`adding`), where Back and Close return to its pane.
 */
type Flow = {
  action: string;
  // The hidden fields every step's form carries.
  fields: string;
  // The app a plan connected here is for; null when it is for none.
  clientId: string | null;
  appName: string;
  title: string;
  adding: boolean;
  kinds: readonly SubscriptionKind[];
  keys: readonly LinkKeyProvider[];
  // Plans and keys the user has that the app does not share.
  shareable: readonly LinkSubscription[];
  // The first effective keep mode for connecting a kind in this flow.
  keepFor: (kind: LinkKind) => LinkKeep | undefined;
  event?: (step: LinkStep) => PageEvent | undefined;
};

// Where Back goes from a plan's sign-in: the choice of what to connect, or
// with only one kind of plan to connect and nothing else, the start.
function reselect(flow: Flow): "select" | "home" {
  return flow.kinds.length === 1 && flow.keys.length === 0 && flow.shareable.length === 0 ? "home" : "select";
}

function approvalFlow(approval: LinkApprovalPage, authorize: AuthorizeRequest): Flow {
  return {
    action: AUTHORIZE_PATH,
    fields: hiddenFields(authorize),
    clientId: authorize.app.clientId,
    appName: authorize.app.name,
    title: `Connect ${authorize.app.name}`,
    adding: false,
    kinds: connectKinds(approval, authorize),
    keys: keyProviders(approval, authorize),
    shareable: [],
    keepFor: (kind) => effectiveModes(approval, authorize, kind)[0],
    event: (step) => eventFor(authorize, step),
  };
}

/**
 * One step of the approval, as a form: its content, the button that moves on,
 * and Back and Close in the header. Back and Close come last in the form, so
 * Enter in a field presses the step's own button.
 */
function pane(
  flow: Flow,
  options: {
    title: string;
    step: LinkStep;
    body: string;
    footer?: string;
    back?: "home" | "select" | "keys";
    error?: string;
    cookies?: string[];
    refresh?: number;
    poll?: number;
  },
): Response {
  return page(
    options.title,
    `<form method="post" action="${flow.action}">
${flow.fields}
<div class="body">
${options.body}
${options.error === undefined ? "" : `<p role="alert">${escapeHtml(options.error)}</p>`}
</div>
${options.footer === undefined ? "" : `<div class="foot">${options.footer}</div>`}
${options.back === undefined ? "" : `<button class="nav back" type="submit" name="decision" value="${options.back}" formnovalidate aria-label="Back">${ICONS.back}</button>`}
<button class="nav close" type="submit" name="decision" value="deny" formnovalidate aria-label="Close">${ICONS.close}</button>
</form>`,
    { cookies: options.cookies, event: flow.event?.(options.step), refresh: options.refresh, poll: options.poll },
  );
}

function page(
  title: string,
  body: string,
  // `wide`: the page uses a wide window, as two panes side by side. `poll`:
  // the page waits on something elsewhere, and every so many seconds asks for
  // itself again and goes on to what it gets once that differs. Unlike
  // `refresh` it keeps what the user typed and never reloads under a click.
  options: { status?: number; cookies?: string[]; scriptNonce?: string; event?: PageEvent; refresh?: number; poll?: number; wide?: boolean } = {},
): Response {
  // What the page shows, before the scripts and their nonces.
  const mark = options.poll === undefined ? undefined : createHash("sha256").update(body).digest("base64url").slice(0, 16);
  // Every page: a pressed button shows it is working until the next page loads.
  const busyNonce = options.scriptNonce ?? randomUUID();
  body += `\n<script nonce="${busyNonce}">document.addEventListener("submit", (event) => {
  const button = event.submitter;
  if (!(button instanceof HTMLButtonElement) || button.form?.target) return;
  setTimeout(() => { button.disabled = true; button.setAttribute("aria-busy", "true"); button.prepend(Object.assign(document.createElement("span"), { className: "spin" })); });
});
// Choosing an account does not change the selected models.
const allow = document.querySelector("[data-allow]");
if (allow) {
  const boxes = document.querySelectorAll("input[data-device]");
  const update = () => { allow.disabled = !document.querySelector("input[data-device]:checked:enabled"); };
  for (const box of boxes) box.addEventListener("change", () => {
    if (box.checked && box.dataset.device === "account") for (const other of boxes) {
      if (other !== box && other.dataset.device === "account") other.checked = false;
    }
    update();
  });
  update();
  window.addEventListener("pageshow", update);
}
// Without pooling, sharing one account of a provider unshares its others.
document.addEventListener("change", (event) => {
  const box = event.target;
  if (!(box instanceof HTMLInputElement) || box.type !== "checkbox") return;
  if (box.checked && box.dataset.pool) {
    for (const other of box.form?.querySelectorAll("input[data-pool]") ?? []) {
      if (other.dataset.pool === box.dataset.pool && other.dataset.account !== box.dataset.account) other.checked = false;
    }
  }
});
// A limit is one amount, picked or typed, and the last step states it. Only
// an amount can be typed, so it states exactly what the form posts.
document.addEventListener("input", (event) => {
  const field = event.target;
  const cap = field instanceof HTMLInputElement ? field.closest(".cap") : null;
  if (!cap) return;
  const custom = cap.querySelector("input[type=text]");
  if (field !== custom) custom.value = "";
  else {
    const typed = custom.value.replace(/[^0-9.]/g, "");
    if (typed !== custom.value) custom.value = typed;
    for (const preset of cap.querySelectorAll("input[type=radio]")) preset.checked = typed === "" && preset.value === "";
  }
  const key = field.name.startsWith("usd_");
  const amount = field.value;
  const stated = document.querySelector('[data-limit-of="' + CSS.escape(field.name) + '"]');
  if (stated) stated.textContent = amount === "" ? "No Limit" : key ? "Up To $" + amount + "/Month" : "Up To " + amount + "%";
});
// Sharing in steps: what to share, then its limits, then a review to allow.
// The later steps show only the accounts ticked on the first.
const steps = document.querySelector("[data-steps]");
if (steps) {
  const panes = Array.from(steps.querySelectorAll("[data-step]"));
  const feet = Array.from(document.querySelectorAll("[data-step-foot]"));
  const back = document.querySelector("[data-prev]");
  let at = 0;
  const shared = () => new Set(Array.from(steps.querySelectorAll("[data-step='0'] input[type=checkbox]:checked"), (box) => box.value));
  const show = (step) => {
    const on = shared();
    at = on.size === 0 ? 0 : Math.max(0, Math.min(step, panes.length - 1));
    panes.forEach((pane, index) => pane.hidden = index !== at);
    feet.forEach((foot, index) => foot.hidden = index !== at);
    back.hidden = at === 0;
    for (const row of steps.querySelectorAll("[data-show]")) row.hidden = !on.has(row.dataset.show);
    for (const count of document.querySelectorAll("[data-count]")) count.textContent = on.size;
    for (const next of document.querySelectorAll("[data-step-foot='0'] [data-next]")) next.disabled = on.size === 0;
  };
  document.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-next],[data-prev]") : null;
    if (!button) return;
    show(at + (button.hasAttribute("data-prev") ? -1 : 1));
    steps.closest(".body").scrollTop = 0;
  });
  // After the pooling handler has unticked the provider's other accounts.
  steps.addEventListener("change", () => setTimeout(() => show(at)));
  // Enter goes on a step, and allows only on the last.
  steps.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || at === panes.length - 1 || !(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    show(at + 1);
  });
  show(Number(steps.dataset.start ?? 0));
}
// The connections page marks the pane its address opens; with none, the first.
const marked = () => {
  const links = Array.from(document.querySelectorAll(".side a"));
  const open = links.find((link) => link.hash !== "" && link.hash === location.hash) ?? (location.hash.length > 1 ? null : links.find((link) => link.hash === "#" + document.querySelector(".app.first")?.id));
  for (const link of links) link.classList.toggle("on", link === open);
};
if (document.querySelector(".side")) { addEventListener("hashchange", marked); marked(); }
// A copy button copies what it names, and shows that it did.
document.addEventListener("click", async (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-copy]") : null;
  if (!button) return;
  await navigator.clipboard.writeText(button.dataset.copy);
  button.classList.add("copied");
  setTimeout(() => button.classList.remove("copied"), 2000);
});
// An error under a long list would open out of sight, below what scrolls.
document.querySelector("[role=alert]")?.scrollIntoView({ block: "nearest" });</script>`;
  if (mark !== undefined) {
    // A failed ask is asked again: the page keeps waiting.
    body += `\n<script nonce="${busyNonce}">const ask = () => setTimeout(async () => {
  try {
    const next = await fetch(location.href, { cache: "no-store" });
    if (next.ok && next.headers.get("${PAGE_MARK_HEADER}") !== "${mark}") return location.replace(next.url);
  } catch {}
  ask();
}, ${options.poll! * 1000});
ask();</script>`;
  }
  options = { ...options, scriptNonce: busyNonce };
  if (options.event !== undefined) {
    const nonce = options.scriptNonce ?? randomUUID();
    // `<` is escaped so the JSON cannot close the script element.
    const json = JSON.stringify([options.event.message, options.event.origin]).replaceAll("<", "\\u003c");
    body += `\n<script nonce="${nonce}">const [event, eventOrigin] = ${json};
if (window.opener) window.opener.postMessage(event, eventOrigin);</script>`;
    options = { ...options, scriptNonce: nonce };
  }
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${options.refresh === undefined ? "" : `<meta http-equiv="refresh" content="${options.refresh}">\n`}<title>${escapeHtml(title)}</title>
<style>${PAGE_STYLE}</style>
</head><body><main><section${options.wide ? ` class="wide"` : ""}><header>${DARI_MARK}</header>
${body}
</section></main></body></html>`;
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; ${options.scriptNonce ? `script-src 'nonce-${options.scriptNonce}'; ` : ""}${mark === undefined ? "" : "connect-src 'self'; "}frame-ancestors 'none'`,
    "X-Frame-Options": "DENY",
    // No other site sees these pages' URLs. Not no-referrer: under it a form
    // posts Origin: null, which an http gateway (sent no Sec-Fetch-Site) refuses.
    "Referrer-Policy": "same-origin",
  });
  if (mark !== undefined) headers.set(PAGE_MARK_HEADER, mark);
  for (const cookie of options.cookies ?? []) headers.append("Set-Cookie", cookie);
  return new Response(html, { status: options.status ?? 200, headers });
}

// Dari's look, by its own tokens: a charcoal sheet set in Geist, ink for the
// one main button, hairline rules, rounded controls, and mint only for focus
// and success. In a popup the sheet is the window; in a wider tab it is a
// dialog on the page. One step shows at a time, its button at the bottom.
const PAGE_STYLE = `@font-face{font-family:Geist;src:url(${FONT_PATH}) format("woff2");font-weight:100 900;font-display:swap}
:root{color-scheme:dark;--page:#141415;--card:#19191a;--ink:#ededed;--muted:#b9b9bd;--faint:#808087;--rule:#303031;--edge:#404041;--mint:#8ee6bd;--hover:rgba(237,237,237,.05)}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--card);color:var(--ink);font:450 14px/1.5 Geist,ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
main{min-height:100%;display:flex}
section{position:relative;flex:1;display:flex;flex-direction:column;background:var(--card);min-width:0}
@media (min-width:560px){body{background:var(--page)}main{align-items:center;justify-content:center;padding:24px}
section{flex:none;width:400px;min-height:620px;border:1px solid var(--rule);border-radius:8px;box-shadow:0 25px 50px -12px rgba(0,0,0,.5);overflow:hidden}}
/* Where the pane fits the window, a long list scrolls inside it and the button stays in view. */
@media (min-width:560px) and (min-height:668px){section{max-height:calc(100vh - 48px)}}
@media (max-width:559.98px) and (min-height:560px){main{height:100%}}
header{flex:none;height:52px;display:flex;align-items:center;justify-content:center;border-bottom:1px solid var(--rule)}
.mark{width:24px;height:24px}
form{flex:1;display:flex;flex-direction:column;min-height:0}
.body{flex:1;min-height:0;overflow-y:auto;padding:28px 24px 16px}
.foot{flex:none;padding:8px 24px 24px}
.account-row{display:flex;align-items:center;justify-content:space-between;gap:12px;border-top:1px solid var(--rule);margin-top:20px;padding-top:12px}
.account-row small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--muted)}
.account-row button{display:flex;flex:none;align-items:center;gap:6px;padding:6px 0;border:0;background:none;color:var(--muted);font:inherit;font-size:13px;cursor:pointer}
.account-row button:hover{color:var(--ink)}.account-row .icon{width:15px;height:15px}
.center{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding-bottom:64px}
h1{font-size:20px;font-weight:550;letter-spacing:-.02em;line-height:1.3;margin:0 0 20px}
p{color:var(--muted);margin:0 0 16px}strong{color:var(--ink);font-weight:550}
small{display:block;color:var(--faint);font-size:12px;line-height:1.4;overflow-wrap:anywhere}
.icon{flex:none;width:16px;height:16px}.logo{flex:none;width:20px;height:20px;color:var(--ink)}
.letter{display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--edge);border-radius:4px;font-size:12px;font-weight:550}
.pair{display:flex;align-items:center;justify-content:center;gap:12px;margin:20px 0 28px}
.pair .mark{width:48px;height:48px}
.tile{display:inline-flex;align-items:center;justify-content:center;width:48px;height:48px;border:1px solid var(--edge);border-radius:6px;background:var(--page);font-size:20px;font-weight:550}
.join{width:28px;border-top:1px dashed var(--edge)}
.lead{text-align:center;margin-bottom:28px}
.returns{text-align:center;color:var(--faint);font-size:12px;margin:-20px 0 24px}
.points{list-style:none;margin:0;padding:0;border-top:1px solid var(--rule)}
.points li{display:flex;gap:12px;padding:16px 0;border-bottom:1px solid var(--rule)}
.points .icon{margin-top:3px;color:var(--faint)}.points p{margin:2px 0 0;font-size:13px}
.grow{flex:1;min-width:0}
input[type=checkbox]{appearance:none;-webkit-appearance:none;flex:none;display:grid;place-content:center;width:16px;height:16px;margin:0 2px 0 6px;border:1px solid rgba(237,237,237,.3);border-radius:4px;background:transparent;cursor:pointer;transition:background-color .15s,border-color .15s}
input[type=checkbox]:hover{border-color:rgba(237,237,237,.55)}
input[type=checkbox]:checked{border-color:#c4c4c8;background:#c4c4c8}
input[type=checkbox]:checked::after{content:"";width:8px;height:4px;margin-top:-2px;border:solid var(--card);border-width:0 0 1.5px 1.5px;transform:rotate(-45deg)}
.who .icon{width:20px;height:20px;color:var(--muted)}
.badge{display:inline-block;margin-left:4px;padding:1px 5px;border:1px solid rgba(214,173,103,.4);border-radius:4px;background:rgba(214,173,103,.1);color:#d6ad67;font-size:11px;font-weight:550;line-height:1.4;vertical-align:1px;white-space:nowrap}
.badge.ok{border-color:rgba(142,230,189,.4);background:rgba(142,230,189,.1);color:var(--mint)}
.cmd{display:flex;align-items:center;gap:8px;margin:0 0 16px;padding:6px 6px 6px 12px;border:1px solid var(--rule);border-radius:8px;background:rgba(237,237,237,.03)}
.cmd code{flex:1;min-width:0;overflow-x:auto;white-space:nowrap;color:var(--ink);font:12px/28px "Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace;user-select:all;scrollbar-width:none}
.copy{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted);cursor:pointer}.copy:hover{background:rgba(237,237,237,.06);color:var(--ink)}
.copy .icon+.icon,.copy.copied .icon:first-child{display:none}.copy.copied .icon+.icon{display:block;color:var(--mint)}
.srow>.icon{color:var(--muted)}.srow>.badge{flex:none;margin:0}
.who{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;margin:0 0 16px;border:1px solid var(--rule);border-radius:6px;background:var(--page)}
.step{display:flex;gap:12px;margin:0 0 20px}.step>div{flex:1;min-width:0}.step p,.step label{display:block;color:var(--muted);margin:0 0 10px}
.n{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:4px;background:rgba(237,237,237,.07);color:var(--muted);font-size:12px}
.field{display:block;font-size:13px;font-weight:550;margin:0 0 8px}
input[type=text],input[type=password],input[type=tel]{display:block;width:100%;height:36px;padding:0 12px;border:1px solid var(--edge);border-radius:6px;background:var(--page);color:var(--ink);font:13px "Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
input::placeholder{color:var(--faint);font-family:Geist,ui-sans-serif,system-ui,sans-serif}
input[type=text]:focus-visible,input[type=password]:focus-visible,input[type=tel]:focus-visible{outline:1px solid var(--mint);border-color:var(--mint)}
.hint{color:var(--faint);font-size:12px;margin:10px 0 0}
.notice{margin:16px 0 0;padding:10px 12px;border:1px solid var(--edge);border-radius:6px;color:var(--muted);font-size:13px}.notice strong{color:var(--ink);font-weight:550}
.code{margin:0 0 16px;padding:18px 12px;border:1px solid var(--rule);border-radius:8px;background:rgba(237,237,237,.03);color:var(--ink);font:550 20px "Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.1em;text-align:center;user-select:all}
.wait{display:flex;align-items:center;gap:10px;font-size:13px}
.spin{flex:none;width:14px;height:14px;border:2px solid var(--edge);border-top-color:var(--ink);border-radius:50%;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:36px;padding:0 16px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--ink);font:550 14px Geist,ui-sans-serif,system-ui,sans-serif;text-decoration:none;white-space:nowrap;cursor:pointer;transition:background-color .15s,border-color .15s}
.btn.primary{width:100%;height:44px;font-size:15px;border-color:var(--ink);background:var(--ink);color:var(--page)}.btn.primary:hover{background:rgba(237,237,237,.9)}
.btn.danger{width:100%;height:44px;font-size:15px;border-color:#d64548;background:#d64548;color:#fafafa}.btn.danger:hover{background:rgba(214,69,72,.9)}
.nav.drop{position:static;flex:none;width:28px;height:28px;margin:0 -4px 0 0;color:var(--faint)}
.btn.outline{border-color:var(--edge)}.btn.full{width:100%;height:44px;margin-top:8px;font-size:15px}.btn.outline:hover{border-color:rgba(237,237,237,.4);background:var(--hover)}
.btn.ghost{height:32px;margin:4px 0 0 -8px;padding:0 10px 0 8px;font-size:13px;color:var(--muted)}.btn.ghost:hover{background:rgba(237,237,237,.06);color:var(--ink)}
.mx{flex:none;display:flex;align-items:center;gap:8px;color:var(--faint);font-size:12px;font-variant-numeric:tabular-nums}
.pct{color:var(--muted);font-size:12px;line-height:1}.full .pct,.pct.full{color:#e5484d}.plan .pct{line-height:inherit;color:inherit}.plan .pct.full{color:#e5484d}
.bar{position:relative;display:block;width:100%;height:4px;border-radius:999px;background:rgba(237,237,237,.08)}.bar>span{display:block;height:100%;border-radius:999px;background:var(--mint)}.full .bar>span{background:#d64548}
.link-alt{display:block;margin:12px auto 0;padding:4px 8px;border:0;background:none;font:inherit;font-size:13px;color:var(--muted);cursor:pointer}.link-alt:hover{color:var(--ink);text-decoration:underline;text-underline-offset:3px}
.actions{display:flex;justify-content:space-between;margin:4px -8px 0}.actions .btn.ghost{margin:0}.actions span{display:flex}
.quiet{display:flex;justify-content:space-between;margin:10px 2px 0}
.label{margin:20px 0 8px;color:var(--faint);font-size:12px}h1+.label{margin-top:0}.quiet span{display:flex;gap:16px}
.quiet button,.quiet a{display:inline-flex;align-items:center;gap:6px;padding:0;border:0;background:none;color:var(--faint);font:inherit;font-size:13px;text-decoration:none;cursor:pointer;transition:color .15s}
.quiet button:hover,.quiet a:hover{color:var(--ink)}.quiet .icon{width:13px;height:13px}
.fine{max-width:300px;margin:10px auto 0;color:var(--faint);font-size:11px;line-height:1.45;text-align:center;text-wrap:balance}
summary{list-style:none;cursor:pointer}summary::-webkit-details-marker{display:none}
.seg{display:flex;margin:0;overflow:hidden;border:1px solid var(--edge);border-radius:6px;font-size:13px;line-height:18px}
.seg label{flex:1;min-width:0;border-right:1px solid var(--rule);cursor:pointer}.seg input[type=radio]{position:absolute;opacity:0;pointer-events:none}
.seg span{display:block;padding:4px 0;color:var(--muted);text-align:center;font-variant-numeric:tabular-nums;transition:background-color .15s,color .15s}
.seg label:hover span{background:rgba(237,237,237,.06);color:var(--ink)}
.seg :checked+span,.seg label:hover :checked+span,.seg input[type=text]:not(:placeholder-shown){background:rgba(237,237,237,.15);color:var(--ink)}
.seg input[type=text]{flex:1;min-width:0;width:0;height:auto;padding:4px 0;border:0;border-radius:0;background:transparent;font:450 13px/18px Geist,ui-sans-serif,system-ui,sans-serif;font-variant-numeric:tabular-nums;text-align:center}
.seg :focus-visible+span,.seg input[type=text]:focus-visible{outline:0;box-shadow:inset 0 0 0 1px var(--mint)}
[hidden]{display:none!important}
/* Sharing in steps: a mark per step, accounts as rows, then limits, then a review. */
.dots{display:flex;gap:6px;margin:0 0 16px}.dots i{width:18px;height:3px;border-radius:2px;background:var(--rule)}.dots .past{background:var(--faint)}.dots .on{background:var(--ink)}
.lede{margin:-12px 0 20px;font-size:13px}h1.mid{text-align:center}
.nrow.pick{padding:0 12px 0 0}.pick>label{flex:1;min-width:0;align-self:stretch;display:flex;align-items:center;gap:12px;padding:10px 0 10px 12px;cursor:pointer}.pick:has(>.box:checked)>.drop{display:none}.nrow small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.nrow .box{margin:0 2px 0 0}
.where{display:flex;flex-wrap:wrap;column-gap:12px;color:var(--faint);white-space:normal}.wi{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.wi i{width:6px;height:6px;border-radius:50%;background:var(--faint)}.wi.on i{background:var(--mint)}
.limit{display:flex;flex-direction:column;gap:10px;padding:0 0 14px}.limit:not([hidden])~.limit:not([hidden]){padding-top:14px;border-top:1px solid var(--rule)}
.lhead{display:flex;align-items:center;gap:12px}.limit .seg{margin-left:32px}
.pair.sm{margin:0 0 16px}.pair.sm .tile,.pair.sm .mark{width:40px;height:40px}.pair.sm .tile{font-size:17px}
.sum>.nrow{padding:10px 2px;border-bottom:1px solid var(--rule);cursor:default}.sum>.nrow:hover{background:none}.sum>.nrow>small{color:var(--muted)}
.ub{display:inline-flex;align-items:center;gap:3px;height:28px;padding:0 9px;border:1px solid var(--edge);border-radius:6px;background:var(--page);color:var(--faint);transition:border-color .15s}.ub i{font-style:normal}
.ub:hover{border-color:rgba(237,237,237,.4)}.ub:focus-within{border-color:var(--mint);outline:1px solid var(--mint)}
.ub input[type=text]{width:3ch;height:auto;padding:0;border:0;background:transparent;font:450 13px Geist,ui-sans-serif,system-ui,sans-serif;font-variant-numeric:tabular-nums;text-align:right}.ub input[type=text]:focus-visible{outline:0}
.ub i+input[type=text]{width:5ch;text-align:left}.ub input[type=text]:placeholder-shown{width:5ch;text-align:center}.ub:has(input:placeholder-shown) i{display:none}
@supports (field-sizing:content){.ub input[type=text],.ub i+input[type=text],.ub input[type=text]:placeholder-shown{field-sizing:content;width:auto;min-width:2ch;max-width:8ch}}
.tick{position:absolute;top:-3px;width:2px;height:10px;margin-left:-1px;border-radius:1px;background:var(--ink)}
.list{margin:0 0 12px;border:1px solid var(--rule);border-radius:6px;overflow:hidden}
.nrow{display:flex;align-items:center;gap:12px;width:100%;min-height:48px;padding:10px 12px;border:0;background:transparent;color:inherit;font:inherit;text-align:left;text-decoration:none;cursor:pointer;transition:background-color .15s}
.list>*+*{border-top:1px solid var(--rule)}
.nrow:hover{background:var(--hover)}.mo{display:none}.nrow:focus-visible{outline:1px solid var(--mint);outline-offset:-1px}
.setup-link{color:var(--ink);text-underline-offset:3px}
[data-allow]:disabled{opacity:.45;cursor:not-allowed}
.device-choices .nrow{display:grid;grid-template-columns:20px minmax(0,1fr) 16px}.device-choices .nrow>:first-child{width:20px;height:20px}
.nrow .provider-copy small{white-space:normal}.device-choices .nrow:has(:disabled),.device-choices input:disabled{cursor:not-allowed;color:var(--muted);background:none}.nrow .provider-copy{overflow-wrap:anywhere}
.nrow strong{display:block;font-size:14px;line-height:1.35}.nrow>small{flex:none}.nrow>.icon{width:14px;height:14px;color:var(--faint)}
.stack{flex:none;display:flex;gap:6px}.stack .logo{width:14px;height:14px;color:var(--faint)}
.tile.sm{flex:none;width:28px;height:28px;font-size:13px}.tile.sm .icon{width:14px;height:14px;color:var(--muted)}
/* Connected Apps: the apps, and the pane of the one the address names. */
.apps{flex:1;display:flex;min-height:0}
.side{flex:1;min-width:0;padding:28px 24px 16px;overflow-y:auto}.side .nrow{border-radius:6px}
.side hr{margin:8px 0;border:0;border-top:1px solid var(--rule)}
.app{display:none;flex:1;flex-direction:column;min-width:0;min-height:0}
.apps:has(.app:target) .side,.apps:has(.app.shown) .side{display:none}
.app:target,.app.shown{display:flex}.apps:has(.app:target) .app.shown:not(:target){display:none}
.trow{display:flex;align-items:center;gap:10px;min-height:52px;padding:8px 12px;cursor:text}.trow .logo{width:16px;height:16px}
.trow strong{display:block;font-size:13px;line-height:1.35}.trow small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.trow .mx{width:72px}.trow .mx .bar{flex:1}.trow .pct{width:30px;text-align:right}
.trow.thead{min-height:32px;padding-left:38px;color:var(--faint);font-size:12px;cursor:default}.trow.thead span:first-child{display:none}.lh{width:96px;text-align:right}
.trow .ub{flex:none;justify-content:flex-end;width:96px}
form.srow{flex:none;display:flex;flex-direction:row;align-items:center;gap:10px;min-height:52px;padding:8px 8px 8px 12px}.srow .logo{width:16px;height:16px}.srow strong{display:block;font-size:13px}.srow>small{flex:none}.srow .nav.drop{margin:0}
.btn.outline.wide{width:100%}
@media (min-width:900px){section.wide{width:860px}
.side{flex:none;width:280px;padding:28px 12px 16px;border-right:1px solid var(--rule)}.side h1,.side>p{margin-left:12px;margin-right:12px}.side hr{margin:8px 12px}
.apps .side{display:block!important}.apps .nav.back{display:none}
.apps:not(:has(.app:target)) .app.first{display:flex}
.trow .mx{width:132px}.side .nrow.on{background:var(--hover)}.mo{display:inline}}
.nav{position:absolute;top:10px;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted);cursor:pointer}
.nav:hover{background:rgba(237,237,237,.06);color:var(--ink)}.back{left:12px}.close{right:12px}
.done{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;margin:0 0 20px;border:1px solid rgba(142,230,189,.4);border-radius:6px;background:rgba(142,230,189,.1);color:var(--mint)}.done .icon{width:22px;height:22px}
a:focus-visible,button:focus-visible,input[type=checkbox]:focus-visible{outline:1px solid var(--mint);outline-offset:1px}
[role=alert]{margin:16px 0 24px;padding:10px 12px;border:1px solid rgba(214,69,72,.5);border-radius:6px;background:rgba(214,69,72,.1);color:var(--ink);font-size:13px}
::selection{background:var(--mint);color:var(--page)}`;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Endpoints browser apps call from their own origin. None reads cookies or
 * other ambient credentials (the verifier, refresh token, or bearer token is
 * the credential), so any origin may call them.
 */
const CORS_PATHS = new Set([
  "/v1/link/token",
  "/v1/link/credentials/refresh",
  "/v1/link/register",
  "/v1/link/revoke",
  "/v1/link/grant",
  "/v1/link/usage",
  LINK_METADATA_PATH,
]);

function withCors(response: Response): Response {
  response.headers.set("Access-Control-Allow-Origin", "*");
  response.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Dari-Credentials");
  response.headers.set("Access-Control-Max-Age", "600");
  return response;
}

/**
 * Served at /v1/link/callback.js for the redirect URI's page, which a strict
 * CSP may keep from bundling `DariLink.callback()`: when the page's query holds
 * a Dari Link result (`state` with `code`, or `error`), it posts
 * `{type: "dari-link", state, code}` or `{type: "dari-link", state, error,
 * error_description}` on the `dari-link` BroadcastChannel, where the window
 * that called `DariLink.open` listens, and closes the popup. Both the channel
 * name and the message shape are stable.
 */
const CALLBACK_SCRIPT = `(function () {
  var params = new URLSearchParams(window.location.search);
  var state = params.get("state");
  var code = params.get("code");
  var error = params.get("error");
  if (state === null || (code === null && error === null) || typeof BroadcastChannel === "undefined") return;
  var message = code !== null
    ? { type: "dari-link", state: state, code: code }
    : { type: "dari-link", state: state, error: error, error_description: params.get("error_description") || undefined };
  var channel = new BroadcastChannel("dari-link");
  channel.postMessage(message);
  channel.close();
  window.close();
})();
`;
