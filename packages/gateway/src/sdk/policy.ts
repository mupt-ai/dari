import type { RouterCandidate, RouterContent, RouterRequest, RoutingPolicy } from "@mupt-ai/dari-router";
import { isReasoningEffort, nativeModelId, providerForModel } from "@mupt-ai/dari-router/policy-engine";
import { anthropicRequest, openAIChatRequest } from "@mupt-ai/dari-router/protocols";
import { HttpError } from "../http/errors.js";
import type { InteractionContent, InteractionRequest } from "../interaction/types.js";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { geminiGenerateContentToInteraction } from "../protocol/input/gemini_generate_content.js";
import { openAIResponsesToInteraction } from "../protocol/input/openai_responses.js";
import { CANONICAL_ROUTER_MODEL } from "../protocol/input/router_model.js";

function content(parts: InteractionContent[]): RouterContent[] {
  return parts.flatMap<RouterContent>(part => {
    if (part.type === "text") return [part];
    if (part.type === "image") return [{ type: "image", url: part.url }];
    return [];
  });
}

// RoutingPolicy represents Responses and Gemini conversations in OpenAI chat
// form. Execution still uses the original payload, including opaque
// continuation items.
function chatForm(input: InteractionRequest, requestedModel: string): RouterRequest {
  const items: RouterRequest["items"] = [];
  if (input.instructions) items.push({ type: "message", role: "system", content: [{ type: "text", text: input.instructions }] });
  for (const item of input.items) {
    switch (item.type) {
      case "message":
        items.push({ type: "message", role: item.role, content: content(item.content) });
        break;
      case "tool_call":
        items.push({ type: "tool_call", id: item.callId, name: item.name, arguments: item.input ?? "" });
        break;
      case "tool_result":
        items.push({ type: "tool_result", toolCallId: item.callId, isError: item.isError,
          content: Array.isArray(item.output) ? content(item.output) : [{ type: "text", text: item.output ?? "" }] });
        break;
      case "reasoning":
        items.push(item);
        break;
    }
  }
  return {
    protocol: "openai_chat_completions", requestedModel, items,
    tools: input.tools.flatMap(tool => tool.kind === "function" ? [{
      name: tool.name, description: tool.description, inputSchema: tool.parameters ?? {}, strict: tool.strict,
    }] : []),
    stream: input.stream, generation: input.generation, reasoning: input.reasoning,
    cacheKey: input.promptCacheKey, responseFormat: input.responseFormat, parallelToolCalls: input.parallelToolCalls,
  };
}

function candidate(id: string): RouterCandidate {
  const levels = CANONICAL_MODELS.find(m => m.id === id)?.thinking_levels.filter(isReasoningEffort);
  return {
    id, executor: "gateway", provider: providerForModel(id), providerModelId: nativeModelId(id),
    api: "gateway", reasoningEfforts: levels?.length ? levels : ["off"],
    defaultReasoningEffort: levels?.[0] ?? "off",
    capabilities: { streaming: true, imageInput: true, structuredOutput: true, toolUse: true },
  };
}

// A Gemini request names its model in the path and streams by its method.
export type PolicyEndpoint = "chat/completions" | "responses" | "messages" | { gemini: { model: string; stream: boolean } };

function routerRequest(endpoint: PolicyEndpoint, body: Record<string, unknown>): RouterRequest {
  if (typeof endpoint === "object") {
    const { model, stream } = endpoint.gemini;
    return chatForm(geminiGenerateContentToInteraction({ ...body, model: CANONICAL_ROUTER_MODEL }, { stream }), model);
  }
  const payload = { ...body, model: body.model ?? CANONICAL_ROUTER_MODEL };
  if (endpoint === "responses") {
    return chatForm(openAIResponsesToInteraction({ ...payload, model: CANONICAL_ROUTER_MODEL }), String(payload.model));
  }
  return endpoint === "messages" ? anthropicRequest(payload) : openAIChatRequest(payload);
}

export async function chooseModel(policy: RoutingPolicy, models: string[], endpoint: PolicyEndpoint,
  body: Record<string, unknown>, signal: AbortSignal) {
  if (new Set(models).size !== models.length) throw new HttpError(400, "Duplicate router candidate.");
  const request = routerRequest(endpoint, body);
  const candidates = models.map(candidate);
  const input = { request, candidates, signal };
  const decision = await (typeof policy === "function" ? policy(input) : policy.select(input));
  signal.throwIfAborted();
  const selected = candidates.find(c => c.id === decision?.model);
  if (!selected || (decision.reasoningEffort !== undefined && !selected.reasoningEfforts.includes(decision.reasoningEffort))) {
    throw new HttpError(502, "Router returned an ineligible selection.", "invalid_selection");
  }
  return decision;
}
