import { isRecord, type RoutingDecision } from "@mupt-ai/dari-router/policy-engine";

import { piMessageToInteractionOutput } from "../../providers/pi_output.js";
import type { InteractionOutputItem, InteractionRequest, ProviderIdentity } from "../../interaction/types.js";
import {
  isProviderFailureMessage,
  providerFailureFromEvent,
  providerFailureCode,
  providerFailureMessage,
  type ProviderStreamOutcome,
} from "../../runtime/provider_stream_outcome.js";
import { sseStream } from "./sse_stream.js";
import { geminiFinishReason, geminiParts, geminiRouting, geminiUsage } from "./gemini_generate_content.js";

/* Text and thought text stream as they arrive. Function calls go out whole in
   the final chunk, with the turn's thought signature on the first, since a
   Gemini client takes each functionCall part as complete. */
export function geminiGenerateContentSseStream(args: {
  id: string;
  model: string;
  routing: RoutingDecision;
  events: AsyncIterable<Record<string, unknown>>;
  source: ProviderIdentity;
  request: InteractionRequest;
  conversationId?: string;
  onFinal?: (outcome: ProviderStreamOutcome) => void;
  modelCost?: (message: Record<string, unknown>, failed: boolean) => number | null;
  beforeClose?: (outcome: ProviderStreamOutcome) => Promise<void> | void;
  clientSignal?: AbortSignal;
  onAbort?: () => void;
}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return sseStream({
    protocol: "gemini_generate_content",
    lifecycle: args,
    start: ({ controller, snapshot, lifecycle, settle, observeTerminal }) => {
      const send = (payload: Record<string, unknown>) => {
        if (!lifecycle.canWrite) return;
        snapshot.record({ data: payload });
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      };
      const chunk = (parts: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => send({
        candidates: [{ content: { role: "model", parts }, index: 0, ...extra }],
        modelVersion: args.model,
        responseId: args.id,
      });
      const sendProviderError = (message: Record<string, unknown>) => {
        const code = providerFailureCode(message);
        // A Dari code beside Gemini's own, as on Dari's JSON errors.
        send({ error: { code: 502, message: providerFailureMessage(message), status: "UNAVAILABLE", ...(code === "provider_execution_failed" ? {} : { dari_code: code }) } });
      };
      return {
        consume: async () => {
          for await (const event of args.events) {
            if (lifecycle.shouldStopConsuming) break;
            if (event.type === "text_delta" && typeof event.delta === "string" && event.delta) {
              chunk([{ text: event.delta }]);
            } else if (event.type === "thinking_delta" && typeof event.delta === "string" && event.delta) {
              chunk([{ text: event.delta, thought: true }]);
            } else if (event.type === "done") {
              if (!isRecord(event.message)) throw new Error("Provider stream ended without a terminal message.");
              observeTerminal(event.message);
              if (isProviderFailureMessage(event.message)) {
                settle({ status: "provider_error", message: event.message });
                sendProviderError(event.message);
                break;
              }
              const output = piMessageToInteractionOutput(event.message, args.source, args.request);
              settle({ status: "completed", message: event.message, output });
              // Text already streamed; the final chunk carries the calls and the signature.
              const parts = geminiParts({
                ...output,
                items: output.items.flatMap((item): InteractionOutputItem[] => {
                  if (item.type === "reasoning") return [{ ...item, summary: [], content: [] }];
                  return item.type === "tool_call" ? [item] : [];
                }),
              }).filter((part) => !(part.text === "" && part.thoughtSignature === undefined));
              send({
                candidates: [{
                  content: { role: "model", parts },
                  finishReason: geminiFinishReason(output),
                  index: 0,
                }],
                usageMetadata: { ...geminiUsage(output), cost: args.modelCost?.(event.message, false) ?? null },
                modelVersion: args.model,
                responseId: args.id,
                dari_routing: geminiRouting(args.routing, args.id, args.conversationId),
              });
              break;
            } else if (event.type === "error") {
              const message = providerFailureFromEvent(event);
              settle({ status: "provider_error", message });
              sendProviderError(message);
              break;
            }
          }
        },
        emitProviderError: sendProviderError,
        close: () => controller.close(),
      };
    },
  });
}

