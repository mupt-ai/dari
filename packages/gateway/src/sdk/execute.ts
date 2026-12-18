import {
  handleResponses,
  handleResponsesWebSocketFallback,
} from "../ingress/codex.js";
import { handleModels } from "../ingress/models.js";
import { handleChatCompletions } from "../ingress/chat_completions.js";
import { handleAnthropicMessages } from "../ingress/anthropic_messages.js";
import { handleGeminiModels, handleGeminiRequest, type GeminiRoute } from "../ingress/gemini.js";
import { DEFAULT_ROUTER_ALIAS } from "../platform/routing_contract.js";
import type { SelectorBackend } from "../strategies/routing.js";

export type RoutedEndpoint = {
  routerId: string;
  /** Only the embedded SDK supplies a request-local grant. HTTP ingress always authenticates. */
  requestId?: string;
} & (
  | { protocol: "chat" | "responses" | "messages" | "models" | "gemini_models" }
  // A Gemini API call names its model and method in the path.
  | ({ protocol: "gemini" } & Omit<GeminiRoute, "routerId">)
);

/**
 * The endpoint a path names: `/v1/{chat/completions,responses,messages,models}`
 * and Gemini's `/v1beta/models` and `/v1beta/models/{model}:{method}` on the
 * default router, and the same under `/{router_id}/` on a named one.
 */
export function routedEndpoint(pathname: string): RoutedEndpoint | null {
  // The model may hold slashes, raw or percent-encoded.
  const gemini = pathname.match(/^(?:\/([^/]+))?\/v1beta\/models\/(.+):(generateContent|streamGenerateContent|countTokens)$/);
  if (gemini !== null) {
    let model: string;
    // A malformed escape names no model, so the path names no endpoint.
    try { model = decodeURIComponent(gemini[2]!); } catch { return null; }
    return {
      routerId: gemini[1] ?? DEFAULT_ROUTER_ALIAS,
      protocol: "gemini",
      model,
      method: gemini[3] as GeminiRoute["method"],
    };
  }
  const geminiModels = pathname.match(/^(?:\/([^/]+))?\/v1beta\/models$/);
  if (geminiModels !== null) return { routerId: geminiModels[1] ?? DEFAULT_ROUTER_ALIAS, protocol: "gemini_models" };
  const match = pathname.match(/^(?:\/([^/]+))?(?:\/v1)\/(chat\/completions|responses|messages|models)$/)
    ?? pathname.match(/^\/([^/]+)\/(chat\/completions|responses|messages|models)$/);
  if (match === null) return null;
  const route = match[2]!;
  return {
    routerId: match[1] ?? DEFAULT_ROUTER_ALIAS,
    protocol: route === "chat/completions" ? "chat" : route as "responses" | "messages" | "models",
  };
}

export async function serveEndpoint(
  request: Request,
  endpoint: RoutedEndpoint,
  selectorBackend: SelectorBackend,
): Promise<Response | null> {
  const { routerId, requestId } = endpoint;
  if (endpoint.protocol === "chat" && request.method === "POST") {
    return await handleChatCompletions(request, routerId, selectorBackend, requestId);
  }
  if (endpoint.protocol === "responses") {
    if (request.method === "GET") return handleResponsesWebSocketFallback();
    if (request.method === "POST") return await handleResponses(request, routerId, selectorBackend, requestId);
  }
  if (endpoint.protocol === "messages" && request.method === "POST") {
    return await handleAnthropicMessages(request, routerId, selectorBackend, requestId);
  }
  if (endpoint.protocol === "models" && request.method === "GET") {
    return await handleModels(request, routerId, requestId);
  }
  if (endpoint.protocol === "gemini" && request.method === "POST") {
    const { model, method, named } = endpoint;
    return await handleGeminiRequest(request, { routerId, model, method, named }, selectorBackend, requestId);
  }
  if (endpoint.protocol === "gemini_models" && request.method === "GET") {
    return await handleGeminiModels(request, routerId, requestId);
  }
  return null;
}
