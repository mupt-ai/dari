import { HttpError } from "../http/errors.js";
import type { ResolvedRouterModelConfig } from "../types.js";
import { pi, registeredModelPrice } from "./pi.js";

// These endpoints use provider-specific model paths and transports even when
// clients send another protocol. Never replace the caller-approved origin.
const registeredHosts = new Map([
  ["api.fireworks.ai", "fireworks"],
  ["inference.baseten.co", "baseten"],
]);

export function endpointProvider(endpoint: string): string | undefined {
  return registeredHosts.get(new URL(endpoint).hostname);
}

/** Resolve the native transport, limits and price for a custom/<id> on a recognized host. */
export function endpointModel(endpoint: string, model: string): ResolvedRouterModelConfig | undefined {
  const provider = endpointProvider(endpoint);
  if (!provider || !model.startsWith("custom/")) return;
  const native = model.slice("custom/".length);
  const entry = pi.getModel?.(provider, native);
  if (!entry || typeof entry.api !== "string" || typeof entry.baseUrl !== "string") return;
  const base = new URL(endpoint);
  base.pathname = new URL(entry.baseUrl).pathname;
  const levels = entry.thinkingLevelMap as Record<string, unknown> | undefined;
  const preferred = entry.reasoning === true
    ? (["high", "medium"] as const).find((level) => typeof levels?.[level] === "string")
    : undefined;
  return {
    provider,
    api: entry.api,
    native_model_id: native,
    base_url: base.toString().replace(/\/$/, ""),
    supported_thinking_levels: null,
    ...(preferred ? { default_thinking_level: preferred } : {}),
    context_window: typeof entry.contextWindow === "number" ? entry.contextWindow : null,
    max_output_tokens: typeof entry.maxTokens === "number" ? entry.maxTokens : null,
    // Pi needs numbers even when there is no billable rate. Never copy this into model_prices.
    cost: registeredModelPrice(model, provider) ?? { input: 0, output: 0 },
  };
}

// Routers pick the serving model. Don't clamp long prompts to Pi's fallback
// 128k window when the endpoint, not the alias, knows the actual limits.
const routerLimits = { context_window: 1_048_576, max_output_tokens: 128_000 };

export type CustomEndpoint = {
  baseUrl: string;
  api?: "openai-completions" | "anthropic-messages" | "openai-responses";
  endpointEffort?: boolean;
  adaptiveThinking?: boolean;
};

export function customModel(model: string, endpoint: CustomEndpoint): ResolvedRouterModelConfig {
  if (!model.startsWith("custom/")) throw new HttpError(400, "Expected a custom/<id> model.");
  const known = endpointModel(endpoint.baseUrl, model);
  if (known) return known;
  const api = endpoint.api ?? "openai-completions";
  return {
    provider: "custom", native_model_id: model.slice("custom/".length), api,
    base_url: api === "anthropic-messages" ? endpoint.baseUrl.replace(/\/v1\/?$/, "") : endpoint.baseUrl,
    provider_reports_usage: true,
    adaptive_thinking: endpoint.adaptiveThinking ?? false,
    ...(endpoint.endpointEffort ? { supported_thinking_levels: ["off"] } : {}),
    ...routerLimits,
    cost: { input: 0, output: 0 },
  };
}

/** The router chooses effort and reports billed cost on its final Chat Completions chunk. */
export function dariRouterModel(baseUrl: string): ResolvedRouterModelConfig {
  return {
    provider: "openrouter", native_model_id: "dari/routing", api: "openai-completions",
    base_url: baseUrl, provider_reports_usage: true, supported_thinking_levels: ["off"], ...routerLimits,
    cost: { input: 0, output: 0 },
  };
}
