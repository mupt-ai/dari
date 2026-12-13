import { isRecord } from "@mupt-ai/dari-router/policy-engine";

import { gatewayFor } from "../models/gateways.js";
import { providerFailureFromCaught } from "../runtime/provider_stream_outcome.js";
import type { ProviderFetch } from "./response_capture.js";

// Gateways bill per call and say what they billed: OpenRouter as `usage.cost`
// on the final chunk (plus the provider's charge on a BYOK call), Vercel AI
// Gateway as `providerMetadata.gateway.cost`.
// Pi prices usage from model rates and drops both, so the amount is read off
// the raw response bytes and replaces the priced total.

export function reportsProviderCost(model: Record<string, unknown>): boolean {
  return gatewayFor(model.provider) !== undefined;
}

export type ProviderReportedCostTap = {
  fetch: ProviderFetch;
  cost: () => number | undefined;
  readonly servedModel?: string | undefined;
};

export function providerReportedCostTap(
  fetch: ProviderFetch = globalThis.fetch,
  readModel = false,
): ProviderReportedCostTap {
  type Observation = { cost?: number; model?: string };
  let latest: Observation = {};
  return {
    cost: () => latest.cost,
    get servedModel() { return latest.model; },
    fetch: async (input, init) => {
      const observation: Observation = {};
      latest = observation;
      const response = await fetch(input, init);
      if (!response.ok || response.body === null) return response;
      return new Response(
        response.body.pipeThrough(costScanner(readModel, (frame) => {
          if (!isRecord(frame)) return;
          const parts = readModel ? [frame.message, frame.response, frame] : [frame];
          for (const part of parts) {
            if (!isRecord(part)) continue;
            if (readModel && typeof part.model === "string" && part.model.trim()) observation.model = part.model;
            const cost = reportedCost(part);
            if (cost !== undefined) observation.cost = cost;
          }
        })),
        { status: response.status, statusText: response.statusText, headers: response.headers },
      );
    },
  };
}

export function messageWithProviderReportedCost(
  message: Record<string, unknown>,
  cost: number | undefined,
  servedModel?: string,
): Record<string, unknown> {
  if (cost === undefined && !servedModel) return message;
  // A thrown error (or other record without a stop reason) becomes a failure
  // message first: spreading an Error drops its non-enumerable `message`, and
  // failure handling keeps usage only on messages that stopped in error.
  const base = message.stopReason === undefined
    ? { ...providerFailureFromCaught(message), ...(isRecord(message.usage) ? { usage: message.usage } : {}) }
    : message;
  const usage = isRecord(base.usage) ? base.usage : {};
  return {
    ...base,
    usage: {
      ...usage,
      ...(servedModel ? { servedModel } : {}),
      ...(cost === undefined ? {} : {
        cost: { ...(isRecord(usage.cost) ? usage.cost : {}), total: cost },
        costSource: "provider",
      }),
    },
  };
}

// Aborted and failed calls end in an error event carrying the partial
// message; it keeps whatever cost the provider reported before the end.
export async function* eventsWithProviderReportedCost(
  events: AsyncIterable<Record<string, unknown>>,
  tap: ProviderReportedCostTap,
): AsyncIterable<Record<string, unknown>> {
  for await (const event of events) {
    if (event.type === "done" && isRecord(event.message)) {
      yield { ...event, message: messageWithProviderReportedCost(event.message, tap.cost(), tap.servedModel) };
      continue;
    }
    if (event.type === "error" && isRecord(event.error)) {
      yield { ...event, error: messageWithProviderReportedCost(event.error, tap.cost(), tap.servedModel) };
      continue;
    }
    yield event;
  }
}

export function reportedCost(body: unknown): number | undefined {
  if (!isRecord(body)) return undefined;
  const gateway = isRecord(body.providerMetadata) && isRecord(body.providerMetadata.gateway)
    ? body.providerMetadata.gateway
    : undefined;
  return openRouterCost(body.usage) ?? usd(gateway?.cost);
}

// On a BYOK call OpenRouter bills the provider's charge to the org's own key:
// `usage.cost` is only its fee (often 0), and the charge is in
// `cost_details.upstream_inference_cost`.
function openRouterCost(usage: unknown): number | undefined {
  if (!isRecord(usage)) return undefined;
  const cost = usd(usage.cost);
  if (cost === undefined || usage.is_byok !== true) return cost;
  const upstream = isRecord(usage.cost_details)
    ? usd(usage.cost_details.upstream_inference_cost)
    : undefined;
  return usd(cost + (upstream ?? 0));
}

function usd(value: unknown): number | undefined {
  const amount = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : undefined;
}

// Reads SSE `data:` lines and plain JSON bodies alike; the last reported
// amount wins.
function costScanner(readModel: boolean, onFrame: (frame: unknown) => void): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const limit = 16 * 1024 * 1024;
  let pending = "";
  let skipping = false;
  let body: string | undefined = "";
  const parse = (text: string) => {
    if (!text.includes("cost") && !(readModel && text.includes('"model"'))) return;
    try {
      onFrame(JSON.parse(text));
    } catch {
      // Not a JSON frame.
    }
  };
  const consume = (text: string) => {
    if (body !== undefined) body = body.length + text.length <= limit ? body + text : undefined;
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      if (pending.length + line.length > limit) skipping = true;
      if (!skipping) pending += line;
      if (index === lines.length - 1) break;
      if (!skipping && pending.startsWith("data:")) {
        body = undefined;
        parse(pending.slice(5));
      }
      pending = "";
      skipping = false;
    }
  };
  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      consume(decoder.decode(chunk, { stream: true }));
    },
    flush() {
      consume(decoder.decode() + "\n");
      if (body !== undefined) parse(body);
    },
  });
}
