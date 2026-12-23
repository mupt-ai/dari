import {
  getSupportedThinkingLevels,
  normalizeContext,
  type Api,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type ProviderStreams,
} from "@mupt-ai/pi-ai";
import { anthropicMessagesApi } from "@mupt-ai/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@mupt-ai/pi-ai/api/azure-openai-responses.lazy";
import { bedrockConverseStreamApi } from "@mupt-ai/pi-ai/api/bedrock-converse-stream.lazy";
import { googleGenerativeAIApi } from "@mupt-ai/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@mupt-ai/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@mupt-ai/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@mupt-ai/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@mupt-ai/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@mupt-ai/pi-ai/api/openai-responses.lazy";
import { getBuiltinModel } from "@mupt-ai/pi-ai/providers/all";
import {
  REASONING_EFFORTS,
  isRecord,
  nativeModelId,
  providerForModel,
  type ModelPricing,
  type ReasoningEffort,
  type RouterModelPrice,
} from "@mupt-ai/dari-router/policy-engine";
import { HttpError } from "../http/errors.js";
import { HOSTED_DARI_PROVIDER } from "../platform/routing_contract.js";
import { CANONICAL_MODELS, catalogContextLimits } from "../models/canonical.js";
import { effectiveContextWindow } from "../models/context_limits.js";
import { defaultBaseUrl } from "../models/provider_defaults.js";
import {
  contextWindowOverride,
  inputModalitiesOverride,
  providerThinkingLevelOverrides,
  runtimeCompat,
  withThinkingLevelOverrides,
} from "../models/runtime_overrides.js";
import { BEDROCK_API } from "./model_capabilities.js";
import { buildContext } from "./pi_context.js";
import { providerIdentityFromModel } from "../interaction/provider_continuation_state.js";
import { buildOptions, supportedThinkingLevels } from "./pi_options.js";
import { restoreResponsesOutput } from "./pi_output.js";
import type { ProviderFetch } from "./response_capture.js";
import {
  eventsWithSafeguardResults,
  forwardsAnthropicSafeguards,
  messageWithSafeguardResults,
  safeguardResultsTap,
} from "./anthropic_safeguards.js";
import {
  anthropicWebSearchFor,
  eventsWithWebSearchResults,
  messageWithWebSearchResults,
  webSearchResultsTap,
} from "./anthropic_web_search.js";
import { chargesWebSearch, eventsWithWebSearchFee, messageWithWebSearchFee, webSearchCountTap } from "./web_search_fee.js";
import {
  eventsWithProviderReportedCost,
  messageWithProviderReportedCost,
  providerReportedCostTap,
  reportsProviderCost,
} from "./provider_reported_cost.js";
import {
  eventsWithSubscriptionCacheWrites,
  messageWithSubscriptionCacheWrites,
  modelPricingFromPiModel,
  type SubscriptionUsageContext,
} from "./subscription_usage.js";
import type { InteractionRequest, ProviderIdentity } from "../interaction/types.js";
import type { ResolvedProviderAuth, ResolvedRouterModelConfig } from "../types.js";

type PiAi = {
  completeSimple: (model: Record<string, unknown>, context: Record<string, unknown>, options: Record<string, unknown>) => Promise<Record<string, unknown>>;
  streamSimple: (model: Record<string, unknown>, context: Record<string, unknown>, options: Record<string, unknown>) => AsyncIterable<Record<string, unknown>>;
  getModel?: (provider: string, id: string) => Record<string, unknown> | undefined;
  getSupportedThinkingLevels?: (model: Record<string, unknown>) => string[];
};

export type ModelRuntimeMetadata = {
  model: Record<string, unknown>;
  supportedThinkingLevels: string[];
};

// A platform-supplied endpoint for one call (see ProviderCredential).
export type ProviderEndpoint = {
  baseUrl?: string;
  headers?: Record<string, string>;
};

export type ProviderCompletion = {
  message: Record<string, unknown>;
  source: ProviderIdentity;
};

export type ProviderEventStream = {
  events: AsyncIterable<Record<string, unknown>>;
  source: ProviderIdentity;
};

export type ModelMetadataLookup = (modelId: string, pricing?: ModelPricing | null) => ModelRuntimeMetadata;

// Pi's built-in providers stream through these API implementations unchanged.
// Dari always passes resolved credentials, so it dispatches on the API rather
// than through a Models collection with its own auth resolution.
const PI_APIS: Record<string, ProviderStreams> = {
  "anthropic-messages": anthropicMessagesApi(),
  "azure-openai-responses": azureOpenAIResponsesApi(),
  "bedrock-converse-stream": bedrockConverseStreamApi(),
  "google-generative-ai": googleGenerativeAIApi(),
  "google-vertex": googleVertexApi(),
  "mistral-conversations": mistralConversationsApi(),
  "openai-codex-responses": openAICodexResponsesApi(),
  "openai-completions": openAICompletionsApi(),
  "openai-responses": openAIResponsesApi(),
};

function piStreamSimple(
  model: Record<string, unknown>,
  context: Record<string, unknown>,
  options: Record<string, unknown>,
): AssistantMessageEventStream {
  const api = PI_APIS[String(model.api)];
  if (!api) throw new Error(`No Pi API implementation for ${String(model.api)}.`);
  // The Anthropic SDK adds ANTHROPIC_CUSTOM_HEADERS from the process
  // environment to every request. A gateway started from a Claude Code
  // session inherits Dari's own `Authorization` there, which would replace
  // the credential the gateway resolved; upstream headers are the gateway's.
  delete process.env.ANTHROPIC_CUSTOM_HEADERS;
  return api.streamSimple(model as unknown as Model<Api>, normalizeContext(context as unknown as Context), options);
}

export const pi: PiAi = {
  completeSimple: async (model, context, options) =>
    await piStreamSimple(model, context, options).result() as unknown as Record<string, unknown>,
  streamSimple: (model, context, options) =>
    piStreamSimple(model, context, options) as unknown as AsyncIterable<Record<string, unknown>>,
  getModel: (provider, id) => getBuiltinModel(provider as never, id as never) as unknown as Record<string, unknown> | undefined,
  getSupportedThinkingLevels: (model) => getSupportedThinkingLevels(model as unknown as Model<Api>),
};

function providerUsageTap(model: Record<string, unknown>, config?: ResolvedRouterModelConfig, fetch?: ProviderFetch) {
  if (config?.provider_reports_usage) return providerReportedCostTap(fetch, true);
  return reportsProviderCost(model) ? providerReportedCostTap(fetch) : undefined;
}

export async function completeInteractionModel(args: {
  model: string;
  request: InteractionRequest;
  apiKey: string;
  auth?: ResolvedProviderAuth;
  pricing?: ModelPricing | null;
  config?: ResolvedRouterModelConfig;
  endpoint?: ProviderEndpoint;
  sessionId?: string;
  selectedReasoningEffort?: ReasoningEffort;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: ProviderFetch;
  onProviderEvent?: (event: unknown) => void;
}): Promise<ProviderCompletion> {
  const model = modelAtEndpoint(buildModel(pi, args.model, args.pricing, args.config), args.endpoint);
  const source = providerIdentityFromModel(model);
  const context = buildContext(args.request, source);
  const costTap = providerUsageTap(model, args.config, args.fetch);
  const safeguards = forwardsAnthropicSafeguards(args.request, model)
    ? safeguardResultsTap(costTap?.fetch ?? args.fetch)
    : undefined;
  const webSearch = anthropicWebSearchFor(args.request, model)
    ? webSearchResultsTap(safeguards?.fetch ?? costTap?.fetch ?? args.fetch)
    : undefined;
  const searchCount = chargesWebSearch(args.request)
    ? webSearchCountTap(webSearch?.fetch ?? safeguards?.fetch ?? costTap?.fetch ?? args.fetch)
    : undefined;
  const options = buildOptions(
    args.request,
    args.auth ?? args.apiKey,
    args.model,
    model,
    pi,
    args.sessionId,
    args.selectedReasoningEffort,
    args.timeoutMs,
    args.signal,
    searchCount?.fetch ?? webSearch?.fetch ?? safeguards?.fetch ?? costTap?.fetch ?? args.fetch,
  );
  // Only Codex refuses over a WebSocket, outside fetch.
  if (args.onProviderEvent !== undefined && model.api === "openai-codex-responses") options.onProviderStreamEvent = args.onProviderEvent;
  const usageContext = subscriptionUsageContext(args.model, model, source);
  const message = options.emitProviderEvents === true
    ? await completeProviderEventStream(pi.streamSimple(model, context, options))
    : await pi.completeSimple(model, context, options);
  return {
    // The search fee goes on last, over whatever cost the steps before set.
    message: messageWithWebSearchFee(
      messageWithProviderReportedCost(
        messageWithSubscriptionCacheWrites(
          messageWithWebSearchResults(
            messageWithSafeguardResults(message, safeguards?.results()),
            webSearch?.results() ?? [],
          ),
          usageContext
        ),
        costTap?.cost(),
        costTap?.servedModel,
      ),
      searchCount?.searches() ?? 0,
    ),
    source,
  };
}

function subscriptionUsageContext(
  modelId: string,
  model: Record<string, unknown>,
  source: ProviderIdentity
): SubscriptionUsageContext {
  // pi-ai priced this call from model.cost, so the repricing must read it back
  // rather than the caller's catalog pricing, which fast mode can override.
  return { api: source.api, model: modelId, pricing: modelPricingFromPiModel(model) };
}

export async function completeProviderEventStream(
  events: AsyncIterable<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  let providerResponse: Record<string, unknown> | undefined;
  const providerOutput = new Map<number, Record<string, unknown>>();
  for await (const event of events) {
    if (event.type === "provider_event" && isRecord(event.event)) {
      const raw = event.event;
      if (raw.type === "response.output_item.done" && isRecord(raw.item)) {
        const outputIndex = raw.output_index;
        if (typeof outputIndex !== "number" || !Number.isInteger(outputIndex) || outputIndex < 0) {
          throw new Error("Provider output item is missing a valid output index.");
        }
        providerOutput.set(outputIndex, raw.item);
      }
      if (
        (raw.type === "response.completed" || raw.type === "response.incomplete") &&
        isRecord(raw.response)
      ) {
        providerResponse = raw.response;
      }
      continue;
    }
    if (event.type === "done" && isRecord(event.message)) {
      return providerResponse
        ? { ...event.message, providerResponse: restoreResponsesOutput(providerResponse, providerOutput) }
        : event.message;
    }
    if (event.type === "error" && isRecord(event.error)) return event.error;
  }
  throw new Error("Provider stream ended without a terminal event.");
}

export async function streamInteractionModel(args: {
  model: string;
  request: InteractionRequest;
  apiKey: string;
  auth?: ResolvedProviderAuth;
  pricing?: ModelPricing | null;
  config?: ResolvedRouterModelConfig;
  endpoint?: ProviderEndpoint;
  sessionId?: string;
  selectedReasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
  fetch?: ProviderFetch;
  onProviderEvent?: (event: unknown) => void;
}): Promise<ProviderEventStream> {
  const model = modelAtEndpoint(buildModel(pi, args.model, args.pricing, args.config), args.endpoint);
  const source = providerIdentityFromModel(model);
  const costTap = providerUsageTap(model, args.config, args.fetch);
  const safeguards = forwardsAnthropicSafeguards(args.request, model)
    ? safeguardResultsTap(costTap?.fetch ?? args.fetch)
    : undefined;
  const webSearch = anthropicWebSearchFor(args.request, model)
    ? webSearchResultsTap(safeguards?.fetch ?? costTap?.fetch ?? args.fetch)
    : undefined;
  const searchCount = chargesWebSearch(args.request)
    ? webSearchCountTap(webSearch?.fetch ?? safeguards?.fetch ?? costTap?.fetch ?? args.fetch)
    : undefined;
  const options = buildOptions(
    args.request,
    args.auth ?? args.apiKey,
    args.model,
    model,
    pi,
    args.sessionId,
    args.selectedReasoningEffort,
    undefined,
    args.signal,
    searchCount?.fetch ?? webSearch?.fetch ?? safeguards?.fetch ?? costTap?.fetch ?? args.fetch,
  );
  // Only Codex refuses over a WebSocket, outside fetch.
  if (args.onProviderEvent !== undefined && model.api === "openai-codex-responses") options.onProviderStreamEvent = args.onProviderEvent;
  const events = pi.streamSimple(model, buildContext(args.request, source), options);
  const withSafeguardResults = safeguards ? eventsWithSafeguardResults(events, safeguards) : events;
  const withWebSearchResults = webSearch
    ? eventsWithWebSearchResults(withSafeguardResults, webSearch)
    : withSafeguardResults;
  const withCacheWrites = eventsWithSubscriptionCacheWrites(
    withWebSearchResults,
    subscriptionUsageContext(args.model, model, source)
  );
  const withReportedCost = costTap ? eventsWithProviderReportedCost(withCacheWrites, costTap) : withCacheWrites;
  return {
    events: searchCount ? eventsWithWebSearchFee(withReportedCost, searchCount) : withReportedCost,
    source,
  };
}

function modelAtEndpoint(
  model: Record<string, unknown>,
  endpoint: ProviderEndpoint | undefined,
): Record<string, unknown> {
  if (endpoint === undefined) return model;
  return {
    ...model,
    ...(endpoint.baseUrl ? { baseUrl: endpoint.baseUrl } : {}),
    ...(endpoint.headers
      ? { headers: { ...(isRecord(model.headers) ? model.headers : {}), ...endpoint.headers } }
      : {}),
  };
}

export function modelContextWindow(modelId: string): number | null {
  const provider = providerForModel(modelId);
  const nativeId = nativeModelId(modelId);
  const registered = resolveModelMetadata(pi, provider, modelId, nativeId);
  return contextWindowForModel(modelId, registered);
}

/**
 * The list price of a canonical model served by `provider`, in USD per
 * million tokens: Pi's, or Dari's catalog's for a model newer than the pinned
 * Pi. Null when neither lists it.
 */
export function registeredModelPrice(
  modelId: string,
  provider: string = providerForModel(modelId),
): RouterModelPrice | null {
  const registered = resolveModelMetadata(pi, provider, modelId, nativeModelId(modelId));
  const cost = registered?.cost;
  if (!isRecord(cost) || typeof cost.input !== "number" || typeof cost.output !== "number") {
    return provider === providerForModel(modelId)
      ? CANONICAL_MODELS.find((entry) => entry.id === modelId)?.price ?? null
      : null;
  }
  return {
    input: cost.input,
    output: cost.output,
    cached_input: typeof cost.cacheRead === "number" ? cost.cacheRead : null,
    cache_write: typeof cost.cacheWrite === "number" ? cost.cacheWrite : null,
  };
}

export function modelMetadataLookup(
  configs?: Record<string, ResolvedRouterModelConfig>
): ModelMetadataLookup {
  return (modelId: string, pricing?: ModelPricing | null) => {
    const model = buildModel(pi, modelId, pricing, configs?.[modelId]);
    return {
      model,
      supportedThinkingLevels: supportedThinkingLevels(model, pi),
    };
  };
}

export function buildModel(
  pi: PiAi,
  modelId: string,
  pricing?: ModelPricing | null,
  config?: ResolvedRouterModelConfig
): Record<string, unknown> {
  const provider = config?.provider ?? providerForModel(modelId);
  const nativeId = config?.native_model_id ?? nativeModelId(modelId);
  let registered = resolveModelMetadata(pi, provider, modelId, nativeId);
  let id = registered?.id ?? (provider === "anthropic" ? nativeId.replace(/(?<=\d)\.(?=\d)/g, "-") : nativeId);
  if (provider === HOSTED_DARI_PROVIDER) {
    // Hosted Dari serves a model under its Dari id, as the model's own
    // provider describes it.
    registered = resolveModelMetadata(pi, providerForModel(modelId), modelId, nativeModelId(modelId));
    id = nativeId;
  }
  const price = executionPricing(pricing, config);
  const configuredThinkingLevels = config?.supported_thinking_levels;
  // A null catalog value delegates to Pi's registry when it knows the model.
  // Custom OpenAI-compatible models are not necessarily registered, so keep
  // the public effort set permissive and let the provider validate the wire
  // value instead of silently treating an unknown model as off-only. A
  // built-in provider with its own thinking levels (Meta) serves ids newer
  // than the registry the same way, with only its key configured.
  const providerThinking = providerThinkingLevelOverrides(provider);
  const canonical = registered === undefined ? CANONICAL_MODELS.find((entry) => entry.id === modelId) : undefined;
  const canonicalThinkingLevels =
    configuredThinkingLevels == null && canonical !== undefined
      ? canonical.thinking_levels.filter((level): level is ReasoningEffort =>
          (REASONING_EFFORTS as readonly string[]).includes(level),
        )
      : [];
  const fallbackThinkingLevels =
    canonicalThinkingLevels.length > 0
      ? canonicalThinkingLevels
      : (config !== undefined || providerThinking !== undefined) &&
          configuredThinkingLevels == null &&
          registered === undefined
        ? REASONING_EFFORTS
        : undefined;
  const effectiveThinkingLevels = Array.isArray(configuredThinkingLevels)
    ? configuredThinkingLevels
    : fallbackThinkingLevels;
  const configuredThinking = effectiveThinkingLevels
    ? thinkingMetadata(effectiveThinkingLevels, registered ?? { thinkingLevelMap: providerThinking })
    : null;
  const defaultThinkingLevel = config?.default_thinking_level ?? undefined;
  const api = config?.api ?? registered?.api ?? defaultApi(provider);
  const baseUrl = config?.base_url ?? registered?.baseUrl ?? defaultBaseUrl(provider);
  if (!baseUrl) {
    throw new HttpError(502, `No base URL is configured for provider ${provider}.`, "provider_configuration_error");
  }
  const contextWindow = contextWindowForModel(modelId, registered, config);
  const fallbackLimit = contextWindow ?? 128_000;
  const compat = gatewayRuntimeCompat(api, runtimeCompat(provider, registered, modelId), provider, nativeId);
  if (config?.adaptive_thinking && api === "anthropic-messages" && isRecord(compat)) {
    // Let Pi map named efforts before it would clamp the thinking budget to the output cap.
    compat.forceAdaptiveThinking = true;
  }
  return {
    ...(registered ?? {}),
    ...(compat !== undefined ? { compat } : {}),
    id,
    name: registered?.name ?? id,
    provider,
    api,
    baseUrl,
    reasoning: configuredThinking?.reasoning ?? registered?.reasoning ?? false,
    input: config?.input ?? registered?.input ?? inputModalitiesOverride(modelId) ?? ["text"],
    cost: price ?? registered?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // A Claude plan can serve models newer than this gateway. Pi treats zero
    // as unknown; a guessed window clamps long conversations to one token.
    contextWindow: contextWindow ?? (provider === "anthropic" ? 0 : fallbackLimit),
    maxTokens: config?.max_output_tokens ?? registered?.maxTokens ??
      Math.min(fallbackLimit, catalogContextLimits(modelId, provider)?.max_output_tokens ?? fallbackLimit),
    ...(defaultThinkingLevel !== undefined ? { defaultThinkingLevel } : {}),
    ...(configuredThinking ? { thinkingLevelMap: configuredThinking.thinkingLevelMap } : {}),
    ...(effectiveThinkingLevels
      ? { supportedThinkingLevels: [...effectiveThinkingLevels] }
      : {}),
    ...(config?.headers ? { headers: config.headers } : {}),
    ...(config?.adaptive_thinking ? { adaptiveThinking: true } : {}),
    fastMode: config?.fast_mode ?? false,
    zeroDataRetention: config?.zdr ?? false,
    ...(config?.chatgpt_plan === true ? { chatgptPlan: true } : {}),
  };
}

function thinkingMetadata(
  supportedLevels: readonly ReasoningEffort[],
  registered: Record<string, unknown> | undefined
): { reasoning: boolean; thinkingLevelMap: Record<string, string | null> } {
  const supported = new Set(supportedLevels);
  const registeredMap = isRecord(registered?.thinkingLevelMap)
    ? registered.thinkingLevelMap
    : {};
  const thinkingLevelMap: Record<string, string | null> = {};

  for (const level of REASONING_EFFORTS) {
    if (!supported.has(level)) {
      thinkingLevelMap[level] = null;
      continue;
    }
    const registeredValue = registeredMap[level];
    if (typeof registeredValue === "string") {
      thinkingLevelMap[level] = registeredValue;
    } else if (level === "xhigh" || level === "max") {
      // Pi requires extended levels to be explicitly mapped. The catalog
      // levels use the provider-native OpenAI spelling.
      thinkingLevelMap[level] = level;
    }
  }

  return {
    reasoning: supportedLevels.some((level) => level !== "off"),
    thinkingLevelMap,
  };
}

function resolveModelMetadata(
  pi: PiAi,
  provider: string,
  modelId: string,
  nativeId: string
): Record<string, unknown> | undefined {
  const registry = registryProvider(provider, modelId);
  return withThinkingLevelOverrides(
    provider,
    pi.getModel?.(registry, nativeId) ?? pi.getModel?.(registry, modelId),
  );
}

// Dari's "azure" provider has no Pi registry of its own. One Foundry resource
// serves OpenAI deployments through Pi's Azure OpenAI Responses registry and
// Claude deployments through the Anthropic registry, whose model metadata
// (input modalities, adaptive-thinking compat, thinking level maps) is the
// same on Foundry; the resolved config still owns api, base URL, and cost.
// A Vercel Token Pass key serves Vercel AI Gateway's own models.
function registryProvider(provider: string, modelId: string): string {
  if (provider === "vercel-token-pass") return "vercel-ai-gateway";
  if (provider !== "azure") return provider;
  return providerForModel(modelId) === "anthropic" ? "anthropic" : "azure-openai-responses";
}

function contextWindowForModel(
  modelId: string,
  registered: Record<string, unknown> | undefined,
  config?: ResolvedRouterModelConfig
): number | null {
  const registeredWindow = typeof registered?.contextWindow === "number" ? registered.contextWindow : null;
  const configWindow = effectiveContextWindow(config, config?.allow_long_context === true);
  const canonicalWindow =
    registeredWindow === null && configWindow === null
      ? (CANONICAL_MODELS.find((entry) => entry.id === modelId)?.context_window ?? null)
      : null;
  const override = contextWindowOverride(modelId);
  const configured = configWindow ?? registeredWindow ?? canonicalWindow;
  if (configWindow !== null || override === undefined) return configured;
  return Math.max(configured ?? 0, override);
}

// Pi 1.4 sends Responses tool definitions as conversation items, not the request's
// `tools` field, when a model supports mid-conversation system messages. The gateway
// keeps tools at the request level until that native tool-change path is validated.
const RESPONSES_APIS: ReadonlySet<string> = new Set(["openai-responses", "azure-openai-responses", "openai-codex-responses"]);

// Compat the gateway adds where Pi's own table has no entry. A rule applies when
// its provider and model match, and a value Pi already set wins. Remove a rule
// once the pinned pi-ai sets the same value.
const COMPAT_RULES: ReadonlyArray<{ provider: string; model: RegExp; compat: Record<string, unknown> }> = [
  { provider: "anthropic", model: /^claude-haiku-(4-5|5-5)(-|$)/, compat: { supportsToolReferences: true } },
];

function gatewayRuntimeCompat(api: unknown, compat: unknown, provider: string, modelId: string): unknown {
  // Pi 1.5 enables server-side message threads whenever sessionId is set.
  // Gateway sessions serve affinity, not permission to retain a conversation
  // remotely; keep full-history requests, including on ZDR routes.
  if (api === "anthropic-messages") {
    const base = isRecord(compat) ? compat : {};
    return { ...base, ...gatewayCompatDefaults(provider, modelId, base), supportsMessageThreads: false };
  }
  if (typeof api !== "string" || !RESPONSES_APIS.has(api)) return compat;
  if (!isRecord(compat) || compat.supportsMidConvoSystemMessages !== true) return compat;
  return { ...compat, supportsMidConvoSystemMessages: false };
}

function gatewayCompatDefaults(provider: string, modelId: string, base: Record<string, unknown>): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const rule of COMPAT_RULES) {
    if (rule.provider !== provider || !rule.model.test(modelId)) continue;
    for (const [key, value] of Object.entries(rule.compat)) {
      if (base[key] === undefined) defaults[key] = value;
    }
  }
  return defaults;
}

function modelPricingFromConfig(config: ResolvedRouterModelConfig | undefined): ModelPricing | null {
  const configuredCost =
    config?.fast_mode && config.provider === "anthropic" && config.fast_mode_cost
      ? config.fast_mode_cost
      : config?.cost;
  if (!configuredCost || typeof configuredCost.input !== "number" || typeof configuredCost.output !== "number") return null;
  return {
    input: configuredCost.input,
    output: configuredCost.output,
    cacheRead: configuredCost.cached_input ?? configuredCost.input,
    cacheWrite: configuredCost.cache_write ?? configuredCost.input,
    ...(configuredCost.tiers?.length ? { tiers: configuredCost.tiers.map((tier) => ({
      inputTokensAbove: tier.input_tokens_above,
      input: tier.input,
      output: tier.output,
      cacheRead: tier.cached_input ?? tier.input,
      cacheWrite: tier.cache_write ?? tier.input,
    })) } : {}),
  };
}

function executionPricing(
  pricing: ModelPricing | null | undefined,
  config: ResolvedRouterModelConfig | undefined
): ModelPricing | null {
  if (
    config?.fast_mode &&
    config.provider === "openai" &&
    config.api === "openai-responses"
  ) {
    // The platform publishes fast prices for routing decisions and the UI,
    // while Pi multiplies the standard rates using the service tier actually
    // returned by OpenAI. Feeding Pi premium rates here would charge twice.
    return modelPricingFromConfig({ ...config, fast_mode: false });
  }
  return pricing ?? modelPricingFromConfig(config);
}

function defaultApi(provider: string): string {
  // Meta recommends Responses: its Chat Completions drops reasoning between turns.
  if (provider === "openai" || provider === "xai" || provider === "meta") return "openai-responses";
  if (provider === "anthropic") return "anthropic-messages";
  if (provider === "google") return "google-generative-ai";
  if (provider === "amazon-bedrock") return BEDROCK_API;
  if (provider === "azure") return "azure-openai-responses";
  return "openai-completions";
}
