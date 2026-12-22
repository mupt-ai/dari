import { hostname } from "node:os";
import { isRecord } from "@mupt-ai/dari-router/policy-engine";

import { anthropicToken, bearerToken, geminiToken } from "../http/auth.js";
import { errorResponse, HttpError } from "../http/errors.js";
import { anthropicErrorResponse } from "../ingress/anthropic_messages.js";
import { geminiErrorResponse } from "../ingress/gemini.js";
import type { GatewayPlatform } from "../platform/platform.js";
import { DEFAULT_ROUTER_ALIAS, HOSTED_DARI_PROVIDER, LOCAL_PROVIDER, PRIVATE_HEADER } from "../platform/routing_contract.js";
import { modelContextWindow } from "../providers/pi.js";
import { allRouterModels, parseRouterSpec, type RouterConfig, type RouterModelLimits } from "../router_spec.js";
import type { HostedSync } from "./hosted_sync.js";
import type { PrivateMode } from "./private_mode.js";
import { createSelfHostedPlatform, type SelfHostedDeps } from "./gateway_platform.js";
import { privateSessionPath, privateSessionRequest, readPrivateSession } from "./private_sessions.js";
import { gatewayKeyIndex } from "./gateway_keys.js";
import type { HostedConnection as HostedDari } from "../sdk/router/resolve.js";

/**
 * A self-hosted gateway connected to hosted Dari (the Dari CLI runs one for
 * every launch signed in to Dari): it serves every routed call itself, on the
 * user's plans on this computer first and then on hosted Dari as a provider.
 *
 * - Routers are the user's hosted routers, by id (`/<router id>/v1/...`, or
 *   the default router at `/v1/...`), read from hosted Dari as router specs
 *   (router_spec.ts) and walked here (runtime/tiers.ts), auto tiers choosing
 *   with the hosted Auto Router API.
 * - A model's plans on this computer serve it first. Whatever comes next that
 *   only Dari can serve (the router's key, managed credits) is one candidate:
 *   hosted Dari, called for `dari/model/<id>` with the user's Dari key
 *   (sdk/router/resolve.ts). Dari holds no plans, so a model with only plans is not sent
 *   there.
 * - Every other path the gateway does not manage itself, such as commit
 *   reports, goes to hosted with the user's Dari key.
 * - The requests served here sync to hosted Activity (hosted_sync.ts), each
 *   naming the plan that served it. The plans themselves never leave this
 *   computer. Requests hosted Dari served are hosted's to log; of those this
 *   gateway sends only its routing decision, to join hosted's row. Dari Link and
 *   Activity are hosted's, not served here.
 * - In private mode (private_mode.ts) every request is private
 *   (PRIVATE_HEADER): none syncs, and hosted Dari keeps only what billing
 *   needs of those it serves.
 * - A launch with --private (private_sessions.ts) is served on its local model
 *   alone until the user lets its agent leave private mode, and stays out of
 *   Activity after.
 */
export type HostedConnection = HostedDari & {
  // This gateway, as hosted Dari tells the user's gateways apart.
  gatewayId: string;
  gatewayName: string;
};

/**
 * The connection `DARI_HOSTED_URL` and `DARI_HOSTED_API_KEY` set up, or null
 * when neither is set. A connected gateway needs `DARI_GATEWAY_ID` and
 * `DARI_GATEWAY_ENCRYPTION_KEY`; `DARI_GATEWAY_NAME` defaults to the host name.
 */
export function hostedConnectionFromEnv(env: Record<string, string | undefined>): HostedConnection | null {
  const url = env.DARI_HOSTED_URL?.trim().replace(/\/+$/, "");
  const apiKey = env.DARI_HOSTED_API_KEY?.trim();
  if (!url && !apiKey) return null;
  if (!url || !apiKey) throw new Error("Set both DARI_HOSTED_URL and DARI_HOSTED_API_KEY to connect to hosted Dari.");
  const gatewayId = env.DARI_GATEWAY_ID?.trim();
  if (!gatewayId) throw new Error("A gateway connected to hosted Dari needs DARI_GATEWAY_ID.");
  if (!env.DARI_GATEWAY_ENCRYPTION_KEY?.trim()) {
    throw new Error("A gateway connected to hosted Dari needs DARI_GATEWAY_ENCRYPTION_KEY to encrypt its plans' tokens.");
  }
  return { url, apiKey, gatewayId, gatewayName: env.DARI_GATEWAY_NAME?.trim() || hostname() };
}

/** The self-hosted platform on hosted routers, reporting requests to hosted Dari. */
export function createConnectedPlatform(deps: Omit<SelfHostedDeps, "router"> & {
  hosted: HostedConnection;
  sync: HostedSync;
  hostedRouter: HostedRouters;
}): GatewayPlatform {
  const platform = createSelfHostedPlatform({
    ...deps,
    router: async (routerId) => (await deps.hostedRouter(routerId)).config,
  });
  return {
    ...platform,
    recordRequest(record) {
      if (record.private || record.row.zdr === true) return;
      console.info("routing request", JSON.stringify(record.summary));
      // Private requests stay on this computer. Hosted Dari logs the ones it
      // served itself, as a named model: this gateway's routing decision is
      // sent to join that row.
      // Nor does what an engine on this computer served.
      if (record.summary.selected_provider === LOCAL_PROVIDER) return;
      const servedByHosted = record.summary.selected_provider === HOSTED_DARI_PROVIDER;
      if (servedByHosted && record.hostedRequestId === undefined) return;
      try {
        deps.sync.enqueue(record.row, servedByHosted ? record.hostedRequestId : undefined);
      } catch (error) {
        console.error("hosted Activity queue failed", error instanceof Error ? error.message : String(error));
      }
    },
    activity: undefined,
  };
}

const ROUTER_CACHE_MS = 60_000;

/** A hosted router as this gateway serves it, and whether a tier routes by custom rules. */
export type HostedRouterState = { config: RouterConfig; customRules: boolean };
export type HostedRouters = (routerId: string) => Promise<HostedRouterState>;

/** Hosted routers, read from hosted Dari (each cached for a minute). */
export function hostedRouters(hosted: HostedConnection, fetchImpl: typeof fetch): HostedRouters {
  const cache = new Map<string, { router: HostedRouterState; readAt: number }>();
  return async (routerId: string): Promise<HostedRouterState> => {
    const cached = cache.get(routerId);
    if (cached !== undefined && Date.now() - cached.readAt < ROUTER_CACHE_MS) return cached.router;
    let router: HostedRouterState;
    try {
      router = await readHostedRouter(hosted, fetchImpl, routerId);
    } catch (error) {
      if (cached !== undefined) return cached.router;
      console.error("hosted router read failed", error instanceof Error ? error.message : String(error));
      throw new HttpError(502, `Router ${routerId} could not be read from hosted Dari.`, "hosted_router_unavailable");
    }
    cache.set(routerId, { router, readAt: Date.now() });
    return router;
  };
}

// A router's spec from hosted Dari: `GET /v1/gateway/routers/<id>`, or
// `/v1/gateway/router` for the default, answers `{ "spec": ... }`.
async function readHostedRouter(hosted: HostedConnection, fetchImpl: typeof fetch, routerId: string): Promise<HostedRouterState> {
  let path = `/v1/gateway/routers/${encodeURIComponent(routerId)}`;
  if (routerId === DEFAULT_ROUTER_ALIAS) path = "/v1/gateway/router";
  const response = await fetchImpl(`${hosted.url}${path}`, {
    headers: { authorization: `Bearer ${hosted.apiKey}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { spec, model_limits } = await response.json() as { spec: unknown; model_limits?: unknown };
  const config = parseRouterSpec(spec).router;
  if (isRecord(model_limits)) {
    const limits = new Map<string, RouterModelLimits>();
    for (const { id } of allRouterModels(config)) {
      if (id.startsWith("local/") || modelContextWindow(id) !== null) continue;
      const row = model_limits[id];
      if (!isRecord(row)) continue;
      const { context_window, max_output_tokens, standard_context_limit } = row;
      if (!positiveLimit(context_window) || !positiveLimit(max_output_tokens) || max_output_tokens > context_window) continue;
      if (standard_context_limit != null && !positiveLimit(standard_context_limit)) continue;
      limits.set(id, { context_window, max_output_tokens, ...(standard_context_limit == null ? {} : { standard_context_limit }) });
    }
    config.modelLimits = limits;
  }
  const customRules = [...config.main, ...(config.subagents ?? [])].some((step) => step.kind === "tier" && step.route === "rules");
  return { config, customRules };
}

function positiveLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// The calls this gateway serves itself: routed calls and model lists, Muse
// Code's included, which list the plans on this computer. Every other path
// goes to hosted.
const LOCAL_CALL = /^(?:\/[^/]+)?(?:(?:\/v1)?\/(?:chat\/completions|responses|messages|models)|\/muse-code\/models)$/;
// Gemini API calls (Antigravity CLI): the model list at `{base}/v1beta/models`
// and a model's calls at `{base}/v1beta/models/{model}:{method}`.
const GEMINI_CALL = /^(?:\/[^/]+)?\/v1beta\/models(?:\/.+:(?:generateContent|streamGenerateContent|countTokens))?$/;

/**
 * Serve a connected gateway: routed calls and model lists on `gateway` (the
 * gateway's own handler on the connected platform), and every other path on
 * hosted Dari with the user's Dari key. Health checks stay local; every other
 * request must carry a gateway key.
 */
export function connectedHandler(deps: {
  gateway: (request: Request) => Promise<Response>;
  gatewayKeys: readonly string[];
  hosted: HostedConnection;
  hostedRouter: HostedRouters;
  privateMode: PrivateMode;
  // The directory of launches with --private (private_sessions.ts).
  privateSessions?: string;
  fetch: typeof fetch;
}): (request: Request) => Promise<Response> {
  return async (request) => {
    if (deps.privateMode.on) {
      const headers = new Headers(request.headers);
      headers.set(PRIVATE_HEADER, "true");
      request = new Request(request, { headers });
    }
    const url = new URL(request.url);
    if (url.pathname === "/healthz" || url.pathname === "/health" || url.pathname === "/api/hello") {
      return await deps.gateway(request);
    }
    const session = privateSessionPath(url.pathname);
    const pathname = session?.rest ?? url.pathname;
    const gemini = GEMINI_CALL.test(pathname);
    // Claude Code and Gemini API clients read errors in their own APIs'
    // shapes, as the gateway answers them.
    const fail = MESSAGES_CALL.test(pathname) ? anthropicErrorResponse : gemini ? geminiErrorResponse : errorResponse;
    // A private session that has not left private mode reaches nothing
    // beyond this computer.
    let confined = false;
    try {
      const anthropic = !request.headers.has("authorization") && request.headers.has("x-api-key");
      const key = gemini ? geminiToken(request.headers)
        : anthropic ? anthropicToken(request.headers) : bearerToken(request.headers);
      if (gatewayKeyIndex(deps.gatewayKeys, key) === null) {
        throw new HttpError(401, "Missing or invalid gateway key.", "authentication_error");
      }
      if (session !== null) {
        const state = readPrivateSession(deps.privateSessions, session.token);
        confined = !state.escalated;
        if (confined && !LOCAL_CALL.test(pathname) && !gemini) {
          throw new HttpError(403, "A private session reaches nothing beyond this computer until you let it leave private mode.", "permission_denied");
        }
        request = await privateSessionRequest(request, state, session.rest);
      }
    } catch (error) {
      return fail(error);
    }
    if (!LOCAL_CALL.test(pathname) && !gemini) return await forward(request, deps, fail);
    // Custom routing rules run only on hosted Dari: it serves the calls of
    // routers with a rules tier whole.
    if (request.method === "POST" && !confined && await usesCustomRules(deps.hostedRouter, pathname)) {
      return await forward(request, deps, fail);
    }
    return await deps.gateway(request);
  };
}

const MESSAGES_CALL = /\/messages(?:\/count_tokens)?$/;

// Whether the router a routed call's path names uses custom rules. A router
// that cannot be read goes to hosted Dari too: it may use them, and only Dari
// can run them.
async function usesCustomRules(hostedRouter: HostedRouters, pathname: string): Promise<boolean> {
  let routerId = DEFAULT_ROUTER_ALIAS;
  const first = pathname.split("/")[1];
  if (first !== undefined && first !== "v1" && first !== "v1beta" && !LOCAL_CALL.test(`/${first}`)) routerId = first;
  try {
    return (await hostedRouter(routerId)).customRules;
  } catch {
    return true;
  }
}

// The request as the client sent it, on hosted Dari with the user's key.
async function forward(
  request: Request,
  deps: { hosted: HostedConnection; fetch: typeof fetch },
  fail: (error: unknown) => Response,
): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of ["host", "authorization", "x-api-key", "x-goog-api-key", "dari-credentials", "content-length", "connection", "accept-encoding"]) {
    headers.delete(name);
  }
  headers.set("authorization", `Bearer ${deps.hosted.apiKey}`);
  let body: ArrayBuffer | null = null;
  if (request.method !== "GET" && request.method !== "HEAD") body = await request.arrayBuffer();
  let response: Response;
  try {
    response = await deps.fetch(`${deps.hosted.url}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      signal: request.signal,
    });
  } catch {
    return fail(new HttpError(502, "Hosted Dari could not be reached.", "hosted_unreachable"));
  }
  // The body arrives decoded; its length and encoding no longer apply.
  const responseHeaders = new Headers(response.headers);
  responseHeaders.delete("content-encoding");
  responseHeaders.delete("content-length");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: responseHeaders });
}
