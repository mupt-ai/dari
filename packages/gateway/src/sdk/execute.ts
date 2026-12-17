import {
  handleResponses,
  handleResponsesWebSocketFallback,
} from "../ingress/codex.js";
import { handleModels } from "../ingress/models.js";
import { handleChatCompletions } from "../ingress/chat_completions.js";
import { handleAnthropicMessages } from "../ingress/anthropic_messages.js";
import type { SelectorBackend } from "../strategies/routing.js";

export type RoutedEndpoint = {
  routerId: string;
  /** Only the embedded SDK supplies a request-local grant. HTTP ingress always authenticates. */
  requestId?: string;
  protocol: "chat" | "responses" | "messages" | "models";
};

export async function serveEndpoint(
  request: Request,
  endpoint: RoutedEndpoint,
  selectorBackend: SelectorBackend,
): Promise<Response | null> {
  if (endpoint.protocol === "chat" && request.method === "POST") {
    return await handleChatCompletions(request, endpoint.routerId, selectorBackend, endpoint.requestId);
  }
  if (endpoint.protocol === "responses") {
    if (request.method === "GET") return handleResponsesWebSocketFallback();
    if (request.method === "POST") return await handleResponses(request, endpoint.routerId, selectorBackend, endpoint.requestId);
  }
  if (endpoint.protocol === "messages" && request.method === "POST") {
    return await handleAnthropicMessages(request, endpoint.routerId, selectorBackend, endpoint.requestId);
  }
  if (endpoint.protocol === "models" && request.method === "GET") {
    return await handleModels(request, endpoint.routerId);
  }
  return null;
}
