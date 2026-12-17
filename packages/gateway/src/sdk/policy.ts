import type { RouterCandidate, RouterContent, RouterRequest, RoutingPolicy } from "@mupt-ai/dari-router";
import { isReasoningEffort, nativeModelId, providerForModel } from "@mupt-ai/dari-router/policy-engine";
import { anthropicRequest, openAIChatRequest } from "@mupt-ai/dari-router/protocols";
import { HttpError } from "../http/errors.js";
import type { InteractionContent } from "../interaction/types.js";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { openAIResponsesToInteraction } from "../protocol/input/openai_responses.js";
import { CANONICAL_ROUTER_MODEL } from "../protocol/input/router_model.js";

function content(parts: InteractionContent[]): RouterContent[] {
  return parts.flatMap<RouterContent>(part => {
    if (part.type === "text") return [part];
    if (part.type === "image") return [{ type: "image", url: part.url }];
    return [];
  });
}

// RoutingPolicy represents OpenAI conversations in chat form. Execution still
// uses the original Responses payload, including opaque continuation items.
function responsesRequest(body: Record<string, unknown>): RouterRequest {
  const input = openAIResponsesToInteraction({ ...body, model: CANONICAL_ROUTER_MODEL });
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
    protocol: "openai_chat_completions", requestedModel: String(body.model), items,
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

export async function chooseModel(policy: RoutingPolicy, models: string[], endpoint: string,
  body: Record<string, unknown>, signal: AbortSignal) {
  if (new Set(models).size !== models.length) throw new HttpError(400, "Duplicate router candidate.");
  const payload = { ...body, model: body.model ?? CANONICAL_ROUTER_MODEL };
  const request = endpoint === "responses" ? responsesRequest(payload)
    : endpoint === "messages" ? anthropicRequest(payload) : openAIChatRequest(payload);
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
