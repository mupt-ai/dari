import type { RoutingDecision } from "@mupt-ai/dari-router/policy-engine";

import { parseDataImageUrl } from "../../interaction/image.js";
import { encodePortableReasoningState } from "../../interaction/portable_reasoning_state.js";
import { encodeProviderContinuationState } from "../../interaction/provider_continuation_state.js";
import type { InteractionOutput, InteractionRequest } from "../../interaction/types.js";
import type { ServedDecision } from "../../types.js";
import { encodeGeminiThoughtSignature } from "../gemini_thought_signature.js";

export function geminiGenerateContentResponse(args: {
  id: string;
  model: string;
  output: InteractionOutput;
  modelCost?: number | null;
  request: InteractionRequest;
  routing: RoutingDecision;
  conversationId?: string;
}): Record<string, unknown> {
  return {
    candidates: [{
      content: { role: "model", parts: geminiParts(args.output) },
      finishReason: geminiFinishReason(args.output),
      index: 0,
    }],
    usageMetadata: { ...geminiUsage(args.output), cost: args.modelCost ?? null },
    modelVersion: args.model,
    responseId: args.id,
    dari_routing: geminiRouting(args.routing, args.id, args.conversationId),
  };
}

/* Thought text shows as thought parts; the turn's reasoning state rides on the
   first part Gemini CLI keeps in history, as a Dari thought signature. */
export function geminiParts(output: InteractionOutput): Array<Record<string, unknown>> {
  const thoughts: Array<Record<string, unknown>> = [];
  const parts: Array<Record<string, unknown>> = [];
  for (const item of output.items) {
    if (item.type === "reasoning") {
      const text = [...item.summary, ...item.content].join("\n");
      if (text) thoughts.push({ text, thought: true });
    } else if (item.type === "tool_call") {
      parts.push({ functionCall: { id: item.callId, name: item.name, args: toolArgs(item.input) } });
    } else if (item.type === "message") {
      for (const part of item.content) {
        if (part.type === "text") parts.push({ text: part.text });
        else if (part.type === "document") parts.push({ inlineData: { mimeType: part.mimeType, data: part.data } });
        else if (part.type === "image") {
          const image = parseDataImageUrl(part.url);
          if (image) parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
        }
      }
    }
  }
  const signature = geminiThoughtSignature(output);
  if (signature !== undefined) {
    if (parts.length > 0) parts[0] = { ...parts[0], thoughtSignature: signature };
    else parts.push({ text: "", thoughtSignature: signature });
  }
  return [...thoughts, ...(parts.length > 0 ? parts : [{ text: "" }])];
}

export function geminiThoughtSignature(output: InteractionOutput): string | undefined {
  const states = output.items.flatMap((item) => item.type !== "reasoning" ? [] : [
    item.continuation
      ? encodeProviderContinuationState(item.continuation)
      : encodePortableReasoningState({ source: item.source, itemId: item.id }),
  ]);
  return states.length > 0 ? encodeGeminiThoughtSignature(states) : undefined;
}

export function geminiFinishReason(output: Pick<InteractionOutput, "stopReason">): string {
  if (output.stopReason === "length") return "MAX_TOKENS";
  if (output.stopReason === "error" || output.stopReason === "aborted") return "OTHER";
  return "STOP";
}

export function geminiUsage(output: Pick<InteractionOutput, "usage">): Record<string, number> {
  const { input, output: candidates, cacheRead, cacheWrite } = output.usage;
  const prompt = input + cacheRead + cacheWrite;
  return {
    promptTokenCount: prompt,
    candidatesTokenCount: candidates,
    cachedContentTokenCount: cacheRead,
    totalTokenCount: prompt + candidates,
  };
}

export function geminiRouting(decision: ServedDecision, requestId: string, conversationId?: string): Record<string, unknown> {
  return {
    requested_model: "dari/routing",
    selected_model: decision.selectedModel,
    reasoning_effort: decision.reasoningEffort,
    reason: decision.reason,
    request_id: requestId,
    ...(conversationId ? { conversation_id: conversationId } : {}),
  };
}

function toolArgs(value: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (value && typeof value === "object") return value;
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
