import {
  handleResponses,
  handleResponsesWebSocketFallback,
} from "../ingress/codex.js";
import { handleActivityRequest } from "../activity/http.js";
import { handleGitEvents } from "../ingress/git_events.js";
import { handleLinkRequest, LINK_METADATA_PATH, LINK_ROUTE_PREFIX } from "../link/endpoints.js";
import { handleModels } from "../ingress/models.js";
import { handleMuseCodeModels } from "../ingress/muse_models.js";
import { handleChatCompletions } from "../ingress/chat_completions.js";
import { anthropicErrorResponse, handleAnthropicMessages } from "../ingress/anthropic_messages.js";
import { handleGeminiModels, handleGeminiRequest } from "../ingress/gemini.js";
import { withGatewayPlatform, type GatewayPlatform } from "../platform/platform.js";
import { DEFAULT_ROUTER_ALIAS } from "../platform/routing_contract.js";
import type { SelectorBackend } from "../strategies/routing.js";
import { errorResponse, HttpError } from "./errors.js";

// Either header opts in. A missing partner must not fall back to ordinary billing.
export function isPrepaidRequest(request: Request) {
  const path = new URL(request.url).pathname;
  return path === "/v1/prepaid" || path.startsWith("/v1/prepaid/") ||
    request.headers.has("X-Dari-Prepaid-Id") || request.headers.has("X-Dari-Max-Cost-Microusd");
}

export type GatewayHandlerOptions = {
  platform: GatewayPlatform;
  selectorBackend: SelectorBackend;
};

/**
 * The gateway's routed HTTP surface: `/v1/{chat/completions,responses,
 * messages,models}` and Gemini's `/v1beta/models` and `/v1beta/models/{model}:{method}` on the default router and `/{router_id}/v1/...` on a
 * named one, the Dari CLI's commit reports at `/v1/dari/git-events` on
 * either, the Dari Link grant endpoints under `/v1/link/`, and the Activity
 * reads under `/v1/organizations/{organization}/routing/activity/`. Binds
 * `options.platform` for every request it serves.
 */
export function createRequestHandler(options: GatewayHandlerOptions) {
  const { platform, selectorBackend } = options;
  return (request: Request) => withGatewayPlatform(platform, () => handleRequest(request));

  async function handleRequest(request: Request): Promise<Response> {
    if (isPrepaidRequest(request)) return Response.json({}, { status: 403 });
    const url = new URL(request.url);
    if (
      request.method === "GET" &&
      (url.pathname === "/healthz" || url.pathname === "/health")
    ) {
      return Response.json({ status: "ok" });
    }
    // Muse Code reads its model list from its base URL's origin; `dari muse`
    // forwards it to the router's own path.
    const museModels = url.pathname.match(/^(?:\/([^/]+))?\/muse-code\/models$/);
    if (request.method === "GET" && museModels !== null) {
      return await handleMuseCodeModels(request, museModels[1] ?? DEFAULT_ROUTER_ALIAS);
    }
    // Claude Code probes this first-party endpoint before its Messages call
    // when ANTHROPIC_BASE_URL points at a compatible gateway.
    if (request.method === "HEAD" && url.pathname === "/api/hello") {
      return new Response(null, { status: 200 });
    }
    if (url.pathname.startsWith(LINK_ROUTE_PREFIX) || url.pathname === LINK_METADATA_PATH) {
      return await handleLinkRequest(request, options.platform);
    }
    const activity = await handleActivityRequest(request, options.platform.activity);
    if (activity !== null) return activity;
    const gitEvents = url.pathname.match(/^(?:\/([^/]+))?\/v1\/dari\/git-events$/);
    if (request.method === "POST" && gitEvents !== null) {
      return await handleGitEvents(request, gitEvents[1] ?? DEFAULT_ROUTER_ALIAS, options.platform.activity);
    }

    // Gemini CLI: `{base}/v1beta/models/{model}:{method}`, where the model may
    // hold slashes, raw or percent-encoded.
    const gemini = url.pathname.match(
      /^(?:\/([^/]+))?\/v1beta\/models\/(.+):(generateContent|streamGenerateContent|countTokens)$/,
    );
    if (request.method === "POST" && gemini !== null) {
      return await handleGeminiRequest(request, {
        routerId: gemini[1] ?? DEFAULT_ROUTER_ALIAS,
        model: decodeURIComponent(gemini[2]!),
        method: gemini[3] as "generateContent" | "streamGenerateContent" | "countTokens",
      }, selectorBackend);
    }

    const geminiModels = url.pathname.match(/^(?:\/([^/]+))?\/v1beta\/models$/);
    if (request.method === "GET" && geminiModels !== null) {
      return await handleGeminiModels(request, geminiModels[1] ?? DEFAULT_ROUTER_ALIAS);
    }

    const endpoint = routedEndpoint(url.pathname);
    if (endpoint !== null) {
      // Browsers send Origin on every cross-origin call; a request without
      // one (a server, a coding agent) is served exactly as before.
      const fromBrowser = request.headers.has("Origin");
      if (fromBrowser && request.method === "OPTIONS") return withCors(request, new Response(null, { status: 204 }));
      const response = await serveEndpoint(request, endpoint, selectorBackend);
      if (response !== null) return fromBrowser ? withCors(request, response) : response;
    }
    // The gateway counts no tokens. Claude Code calls this for any Anthropic
    // base URL and estimates locally when it fails, so it gets an error it parses.
    if (request.method === "POST" && url.pathname.endsWith("/messages/count_tokens")) {
      return anthropicErrorResponse(
        new HttpError(404, "Token counting is not available on this gateway; estimate locally.", "not_found"),
      );
    }

    return errorResponse(new HttpError(404, "Not found", "not_found"));
  }
}

type RoutedEndpoint = {
  routerId: string;
  protocol: "chat" | "responses" | "messages" | "models";
};

async function serveEndpoint(
  request: Request,
  endpoint: RoutedEndpoint,
  selectorBackend: SelectorBackend,
): Promise<Response | null> {
  if (endpoint.protocol === "chat" && request.method === "POST") {
    return await handleChatCompletions(request, endpoint.routerId, selectorBackend);
  }
  if (endpoint.protocol === "responses") {
    if (request.method === "GET") return handleResponsesWebSocketFallback();
    if (request.method === "POST") return await handleResponses(request, endpoint.routerId, selectorBackend);
  }
  if (endpoint.protocol === "messages" && request.method === "POST") {
    return await handleAnthropicMessages(request, endpoint.routerId, selectorBackend);
  }
  if (endpoint.protocol === "models" && request.method === "GET") {
    return await handleModels(request, endpoint.routerId);
  }
  return null;
}

/**
 * A browser app calls the model endpoints from its own origin, with a Dari
 * Link token or a key. Neither is a cookie or other ambient credential, so
 * any origin may call, as with Dari Link's own endpoints.
 *
 * The preflight allows the headers it asks for, since clients differ:
 * `x-api-key` and `anthropic-version` from Anthropic's SDK, `x-stainless-*`
 * from OpenAI's, `X-Dari-Tags`. Every response header is exposed, so a page
 * can read `X-Request-Id`, `X-Dari-Usage`, and `Retry-After`.
 */
function withCors(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "*");
  if (request.method === "OPTIONS") {
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    headers.set(
      "Access-Control-Allow-Headers",
      request.headers.get("Access-Control-Request-Headers") ?? "Authorization, Content-Type",
    );
    headers.set("Access-Control-Max-Age", "600");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function routedEndpoint(pathname: string): RoutedEndpoint | null {
  const defaultProtocol = protocolForSuffix(pathname, "/v1");
  if (defaultProtocol !== null) {
    return { routerId: DEFAULT_ROUTER_ALIAS, protocol: defaultProtocol };
  }
  const match = pathname.match(
    /^\/([^/]+)(?:\/v1)?\/(chat\/completions|responses|messages|models)$/,
  );
  if (match === null) return null;
  return {
    routerId: match[1],
    protocol: protocolForRoute(match[2]),
  };
}

function protocolForSuffix(
  pathname: string,
  prefix: string,
): RoutedEndpoint["protocol"] | null {
  if (pathname === `${prefix}/chat/completions`) return "chat";
  if (pathname === `${prefix}/responses`) return "responses";
  if (pathname === `${prefix}/messages`) return "messages";
  if (pathname === `${prefix}/models`) return "models";
  return null;
}

function protocolForRoute(route: string): RoutedEndpoint["protocol"] {
  if (route === "chat/completions") return "chat";
  if (route === "responses") return "responses";
  if (route === "messages") return "messages";
  if (route === "models") return "models";
  throw new Error(`Unsupported routed endpoint: ${route}`);
}
