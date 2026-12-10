import type { ReasoningEffort } from "@mupt-ai/dari-router/policy-engine";

import { antigravityLabelHeaders } from "../harnesses/antigravity.js";
import { geminiToken } from "../http/auth.js";
import { errorResponseHeaders, HttpError, normalizeError } from "../http/errors.js";
import { LINK_GRANT_ERROR_CODES, LINK_TOKEN_ERROR_CODES } from "../link/errors.js";
import { parseRequestCredentials } from "../link/kept_credentials.js";
import { captureRequestError } from "../observability/errors.js";
import { gatewayPlatform } from "../platform/platform.js";
import { geminiGenerateContentToInteraction } from "../protocol/input/gemini_generate_content.js";
import { listedContextWindow } from "../models/context_limits.js";
import { CANONICAL_ROUTER_MODEL, explicitModelId, explicitModelSlug, linkTokenModel } from "../protocol/input/router_model.js";
import { geminiGenerateContentResponse } from "../protocol/output/gemini_generate_content.js";
import { geminiGenerateContentSseStream } from "../protocol/output/gemini_generate_content_stream.js";
import { modelMetadataLookup } from "../providers/pi.js";
import { handleRoutedCompletion } from "../runtime/routed_completion.js";
import { resolveRouter, type SelectorBackend } from "../strategies/routing.js";
import type { ResolvedRouter } from "../types.js";
import { namedClientHarness } from "./client_harness.js";
import { harnessRequest } from "./harness_request.js";
import { parseJsonRequest } from "./json.js";

export type GeminiRoute = {
  routerId: string;
  model: string;
  method: "generateContent" | "streamGenerateContent" | "countTokens";
};

export async function handleGeminiRequest(
  request: Request,
  route: GeminiRoute,
  selectorBackend: SelectorBackend,
): Promise<Response> {
  try {
    const apiKey = geminiToken(request.headers);
    const rawPayload = await parseJsonRequest<Record<string, unknown>>(request);
    if (route.method === "countTokens") return Response.json({ totalTokens: estimatedTokens(rawPayload) });
    const named = modelAtLevel(route.model);
    const model = String(linkTokenModel(apiKey, named.model));
    const interaction = geminiGenerateContentToInteraction({ ...rawPayload, model }, {
      stream: route.method === "streamGenerateContent",
    });
    const harnessHeaders = new Headers(request.headers);
    for (const [name, value] of Object.entries(antigravityLabelHeaders(rawPayload))) harnessHeaders.set(name, value);
    const harness = harnessRequest(harnessHeaders, {
      sourceProtocol: "gemini_generate_content",
      payload: rawPayload,
      promptCacheKey: interaction.promptCacheKey,
    });
    // The client's thinking settings describe one Gemini model; when the
    // router routes, Dari picks the effort. A level in the model's name is
    // the one the user picked, whatever thinking budget comes with it.
    const reasoning = explicitModelId(interaction.model) === null ? undefined
      : named.effort === undefined ? interaction.reasoning : { effort: named.effort, enabled: true };
    const payload = {
      ...interaction,
      reasoning,
      ...(harness.agentContext === undefined ? {} : { agentContext: harness.agentContext }),
      ...(harness.requestPurpose === undefined ? {} : { requestPurpose: harness.requestPurpose }),
    };
    return await handleRoutedCompletion({
      request,
      routerId: route.routerId,
      apiKey,
      payload,
      responseBody: geminiGenerateContentResponse,
      streamBody: geminiGenerateContentSseStream,
      errorResponse: geminiErrorResponse,
      selectorBackend,
      clientHarness: harness.clientHarness,
      harnessHeaders,
      harnessConversationIdentity: harness.conversationIdentity,
    });
  } catch (error) {
    const response = geminiErrorResponse(error);
    captureRequestError(error, {
      request,
      routerId: route.routerId,
      sourceProtocol: "gemini_generate_content",
      status: response.status,
    });
    return response;
  }
}

// Antigravity CLI's own output limit, which it uses for a model that states
// none, and the least it accepts for the conversation: a model's window less
// the output it asks for.
const ANTIGRAVITY_OUTPUT_TOKENS = 64_000;
const ANTIGRAVITY_CONVERSATION_TOKENS = 20_000;

/* Antigravity CLI changes a model's thinking level only between models whose
   names end in its own levels, as `dari/model/<id>-high` shown as
   `<id> (High)`: it lists them as one model with an effort gauge in /model
   and /effort, and shows the level beside the model. */
const ANTIGRAVITY_LEVELS = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" } as const satisfies Partial<Record<ReasoningEffort, string>>;
const MODEL_AT_LEVEL = new RegExp(`^(.+)-(${Object.keys(ANTIGRAVITY_LEVELS).join("|")})$`);

// The `dari/model/<id>` and thinking level a name from the model list holds.
function modelAtLevel(model: string): { model: string; effort?: ReasoningEffort } {
  const match = explicitModelId(model) === null ? null : MODEL_AT_LEVEL.exec(model);
  return match === null ? { model } : { model: match[1]!, effort: match[2] as ReasoningEffort };
}

/**
 * The Gemini API's model list. Antigravity CLI reads it from its model
 * gateway and offers these models and no others: `dari/routing` when the
 * router routes, then each of its models at each thinking level it serves. It
 * keeps a conversation within `inputTokenLimit` less `outputTokenLimit`, the
 * output it asks for, and asks a model not marked `thinking` for none.
 */
export function geminiModelsResponse(
  router: Pick<ResolvedRouter, "enabled_models" | "model_configs" | "model_thinking_levels" | "allow_long_context" | "autorouting_enabled" | "routing_listed">,
): Record<string, unknown> {
  const metadata = modelMetadataLookup(router.model_configs);
  const limits = (model: string) => {
    const { model: known, supportedThinkingLevels } = metadata(model);
    const enabled: readonly string[] = router.model_thinking_levels?.[model] ?? supportedThinkingLevels;
    return {
      input: listedContextWindow(router, [model]),
      output: Number(known.maxTokens),
      levels: supportedThinkingLevels.filter((level) => level !== "off" && enabled.includes(level)),
    };
  };
  // Routing lists its largest model's window, as it serves a long conversation on the models that fit it.
  const listed = (id: string, displayName: string, models: string[]) => {
    const served = models.map(limits);
    const input = Math.max(...served.map(({ input }) => input));
    return {
      name: `models/${id}`,
      displayName,
      ...(served.length === 0 ? {} : {
        inputTokenLimit: input,
        // A small window gives up output to leave room for the conversation.
        outputTokenLimit: Math.max(1, Math.min(ANTIGRAVITY_OUTPUT_TOKENS, input - ANTIGRAVITY_CONVERSATION_TOKENS, ...served.map(({ output }) => output))),
      }),
      thinking: served.length === 0 || served.some(({ levels }) => levels.length > 0),
    };
  };
  return {
    models: [
      ...(router.autorouting_enabled === false || router.routing_listed === false ? [] : [listed(CANONICAL_ROUTER_MODEL, "Dari Routing", router.enabled_models)]),
      ...router.enabled_models.flatMap((model) => {
        // Antigravity starts on the first model listed when its saved pick is
        // not one of these, so each model's medium level comes first.
        const levels = Object.entries(ANTIGRAVITY_LEVELS)
          .filter(([level]) => limits(model).levels.includes(level))
          .sort(([a], [b]) => Number(b === "medium") - Number(a === "medium"));
        return levels.length === 0
          ? [listed(explicitModelSlug(model), model, [model])]
          : levels.map(([level, label]) => listed(`${explicitModelSlug(model)}-${level}`, `${model} (${label})`, [model]));
      }),
    ],
  };
}

export async function handleGeminiModels(request: Request, routerId: string): Promise<Response> {
  try {
    // The Dari CLI names the agent it launched, whose models the router may set apart.
    const apiKey = geminiToken(request.headers);
    const clientHarness = namedClientHarness(request.headers);
    const approval = gatewayPlatform().link?.approval;
    const linkCredentials = parseRequestCredentials(
      request.headers,
      apiKey,
      approval?.sessionSecret ? () => approval.sessionSecret() : undefined,
    );
    const router = await resolveRouter({
      routerId,
      apiKey,
      ...(clientHarness ? { clientHarness } : {}),
      ...(linkCredentials === undefined ? {} : { linkCredentials }),
    });
    return Response.json(geminiModelsResponse(router), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return geminiErrorResponse(error);
  }
}

// The gateway counts no tokens; Gemini CLI only needs a size for non-text
// parts, so this is the usual four characters per token.
function estimatedTokens(payload: Record<string, unknown>): number {
  return Math.ceil(JSON.stringify(payload.contents ?? []).length / 4);
}

// Dari-specific codes clients act on; every other code stays internal.
const CLIENT_VISIBLE_ERROR_CODES = new Set<string>([
  ...LINK_GRANT_ERROR_CODES,
  ...LINK_TOKEN_ERROR_CODES,
  "personal_subscription_unavailable",
  "subscription_switched",
  "subscription_usage_limit",
]);

export function geminiErrorResponse(error: unknown): Response {
  const { status, message, code } = normalizeError(error);
  const plans = error instanceof HttpError && Array.isArray(error.body?.plans) ? error.body.plans : undefined;
  return Response.json(
    {
      error: {
        code: status,
        message,
        status: geminiStatus(status),
        ...(CLIENT_VISIBLE_ERROR_CODES.has(code) ? { dari_code: code } : {}),
        ...(plans === undefined ? {} : { plans }),
      },
    },
    { status, headers: errorResponseHeaders(error) },
  );
}

function geminiStatus(status: number): string {
  switch (status) {
    case 400: return "INVALID_ARGUMENT";
    case 401: return "UNAUTHENTICATED";
    case 403: return "PERMISSION_DENIED";
    case 404: return "NOT_FOUND";
    case 429: return "RESOURCE_EXHAUSTED";
    case 503: return "UNAVAILABLE";
    default: return status >= 500 ? "INTERNAL" : "INVALID_ARGUMENT";
  }
}
