import { DEFAULT_RESET_MIN_HOURS, type Source } from "../models/sources.js";
import {
  isRecord,
  type CandidateCostEstimate,
  type ModelPricing,
  type PricingLookup,
  type Provider,
  type ReasoningEffort,
  type RoutingDecision,
} from "@mupt-ai/dari-router/policy-engine";

import { executionProviderForModel, executionTarget, keySourceForModel } from "../models/execution_provider.js";
import { HttpError } from "../http/errors.js";
import { gatewayPlatform, type RequestTags } from "../platform/platform.js";
import type { InteractionRequest, ProviderIdentity } from "../interaction/types.js";
import {
  CustomerDisconnectedError,
  createProviderAttemptAbort,
  type ProviderAttemptAbort,
} from "../runtime/customer_disconnect.js";
import {
  isProviderFailureMessage,
  providerFailureFromCaught,
  providerFailureFromEvent,
} from "../runtime/provider_stream_outcome.js";
import { providerAuthForSelectedModel } from "../strategies/routing.js";
import { scrubSecretValues } from "../telemetry/scrub.js";
import {
  usageContextFor,
  type RoutingUsageContext,
} from "../telemetry/usage.js";
import type {
  ProviderAuth,
  ResolvedProviderAuth,
  ProviderKeySource,
  ResolvedRouter,
  ResolvedRouterModelConfig,
  ServedDecision,
} from "../types.js";
import { assertCredentialAllowed } from "./credential_candidates.js";
import { awsRoleCredentials } from "./aws_assume_role.js";
import {
  attachProviderResponseCapture,
  createProviderResponseCapture,
  type ProviderResponseCapture,
} from "./response_capture.js";
import { acquirePlanSlot, DEFAULT_PLAN_CONCURRENCY } from "./plan_concurrency.js";
import { subscriptionOAuthProviderFor } from "./subscription_limits.js";
import {
  completeInteractionModel,
  streamInteractionModel,
  type ProviderEndpoint,
  type ProviderEventStream,
} from "./pi.js";
import { promptTokenEstimateFor, type PromptTokenEstimate } from "./cancel_estimate.js";
import { withSystemPromptSuffix } from "../interaction/system_prompt.js";
import { withDeviceOffline } from "./hosted_refusal.js";

export type ClientThinking = "default" | "off" | `budget:${number}`;

export type ProviderExecution = {
  model: string;
  apiKey: string;
  auth: ProviderAuth;
  pricing: ModelPricing | null;
  config: ResolvedRouterModelConfig | undefined;
  conversationId: string;
  sessionId: string;
  reasoningEffort: ReasoningEffort;
  promptEstimate: PromptTokenEstimate | undefined;
  // A platform-supplied endpoint replacing the model's configured one.
  endpoint?: ProviderEndpoint;
  // Appended to the end of the system prompt sent to the provider.
  systemPromptSuffix?: string;
  provider: Provider;
  target: ReturnType<typeof executionTarget>;
  providerKeySource: ProviderKeySource;
  // The user whose personal subscription serves this call, and which of their
  // subscriptions it is; undefined for router-owned keys.
  subscriptionUserId?: string;
  subscriptionCredentialId?: string;
  // The request is being retried on this plan after its sign-in was refreshed
  // for a refusal: refused again, the plan is held, not refreshed once more.
  subscriptionRefreshed?: true;
  // That plan's name, as ProviderCredential.account.
  subscriptionAccount?: string;
  // The provider's id for the plan's account, as ProviderCredential.accountId.
  subscriptionAccountId?: string;
  // The Dari Link grant whose subscriptions alone may serve this call.
  subscriptionLinkGrantId?: string;
  checkLinkPlan?: ResolvedRouter["checkLinkPlan"];
  // The Dari Link grant that made the request, whatever plan or key serves it.
  linkGrantId?: string;
  // The model's sources and the router's reset threshold, carried onto the
  // hold when the plan hits its limit.
  sources?: Source[];
  // The router ranks every attempt (ResolvedRouter.ordered).
  ordered?: true;
  subscriptionResetMinHours?: number;
  // The thinking the provider was sent, as X-Dari-Thinking-Level reports it.
  thinkingLevel: string;
  // The request stays out of Activity (ResolvedRouter.private); the response
  // says so, for status lines that would otherwise link to it.
  private?: boolean;
  usageContext: RoutingUsageContext | undefined;
  headers: Record<string, string>;
};

export type CompletedProviderCall = {
  message: Record<string, unknown>;
  source: ProviderIdentity;
  providerLatencyMs: number;
  providerStartedAt: Date;
};

export type StartedCompletion = {
  promise: Promise<CompletedProviderCall>;
  customerAbort: ProviderAttemptAbort;
  // Present only for subscription-served calls, whose rejected responses the
  // runtime must classify (usage limits) from raw status, headers, and body.
  responseCapture?: ProviderResponseCapture;
};

export type StartedStream = {
  providerStream: ProviderEventStream;
  providerStartedMs: number;
  customerAbort: ProviderAttemptAbort;
  responseCapture?: ProviderResponseCapture;
};

export function prepareProviderExecution(args: {
  decision: ServedDecision;
  credentials: ResolvedRouter;
  billable: boolean;
  routerId: string;
  pricing: PricingLookup;
  conversationId: string;
  promptCacheKey?: string;
  costEstimates?: readonly CandidateCostEstimate[];
  tags?: RequestTags;
  systemPromptSuffix?: string;
  // The thinking a Dari Link token's named model is served at when the client
  // named no level and none was chosen for it: "default" (the provider's
  // default applies), "off" (thinking disabled), or "budget:<tokens>" (the
  // client's own thinking budget).
  clientThinking?: ClientThinking;
}): ProviderExecution {
  const model = args.decision.selectedModel;
  const promptEstimate = promptTokenEstimateFor(args.costEstimates, model, args.decision.reasoningEffort);
  const limit = args.credentials.model_configs?.[model]?.standard_context_limit;
  if (args.credentials.long_context_models?.includes(model) !== true && limit != null && (promptEstimate === undefined || promptEstimate.promptTokens > limit)) {
    throw new HttpError(400, "The prompt exceeds this model's standard-price context range. Shorten or compact the conversation.", "context_length_exceeded");
  }
  const provider = executionProviderForModel(args.credentials, model);
  const target = executionTarget(provider, args.credentials.model_configs?.[model]);
  const thinkingLevel: string = args.clientThinking ?? args.decision.reasoningEffort;
  const supplied = args.credentials.provider_credentials?.[model];
  const providerKeySource = keySourceForModel(args.credentials, model);
  const candidate = {
    providerKeySource,
    target,
    sources: args.credentials.model_sources?.[model]?.slice(),
    linkGrantId: args.credentials.link_grant_id ?? undefined,
  } as const;
  assertCredentialAllowed(candidate);
  const auth: ProviderAuth = supplied
    ? { type: "bearer", apiKey: supplied.apiKey.trim() }
    : providerAuthForSelectedModel({ selectedModel: model, credentials: args.credentials });
  return {
    model,
    apiKey: auth.type === "bearer" ? auth.apiKey : "",
    auth,
    pricing: args.pricing(model),
    config: args.credentials.model_configs?.[model] ? {
      ...args.credentials.model_configs[model]!,
      allow_long_context: args.credentials.long_context_models?.includes(model) === true,
      zdr: args.credentials.zdr === true,
    } : undefined,
    conversationId: args.conversationId,
    sessionId: args.promptCacheKey?.trim()
      ? args.promptCacheKey
      : args.conversationId,
    reasoningEffort: args.decision.reasoningEffort,
    promptEstimate,
    // The serving tier's prompt; hosted Dari serves a named model with none of its own.
    ...(args.systemPromptSuffix ? { systemPromptSuffix: args.systemPromptSuffix } : {}),
    ...(supplied?.baseUrl || supplied?.headers
      ? { endpoint: { baseUrl: supplied.baseUrl, headers: supplied.headers } }
      : {}),
    provider,
    ...candidate,
    ...(args.credentials.checkLinkPlan ? { checkLinkPlan: args.credentials.checkLinkPlan } : {}),
    ...(args.credentials.ordered ? { ordered: true as const } : {}),
    // Keep the plan identity for reporting even when a delegate owns recovery.
    ...(providerKeySource === "subscription" && supplied?.credentialId !== undefined
      ? { subscriptionCredentialId: supplied.credentialId } : {}),
    ...(target === "provider" && providerKeySource === "subscription" && supplied?.credentialId !== undefined && args.credentials.attributed_user_id
      ? {
          subscriptionUserId: args.credentials.attributed_user_id,
          subscriptionResetMinHours: args.credentials.reset_min_hours ?? DEFAULT_RESET_MIN_HOURS,
          ...(args.credentials.link_grant_id ? { subscriptionLinkGrantId: args.credentials.link_grant_id } : {}),
        }
      : {}),
    ...(providerKeySource === "subscription" && supplied?.account ? { subscriptionAccount: supplied.account } : {}),
    ...(providerKeySource === "subscription" && supplied?.accountId ? { subscriptionAccountId: supplied.accountId } : {}),
    thinkingLevel,
    ...(args.credentials.private === true ? { private: true } : {}),
    usageContext: usageContextFor({
      billable: args.billable,
      credentials: args.credentials,
      routerId: args.routerId,
      selectedModel: model,
      keySource: providerKeySource,
      tags: args.tags ?? {},
    }),
    headers: {
      "X-Dari-Selected-Model": model,
      "X-Dari-Thinking-Level": thinkingLevel,
      "X-Dari-Provider-Key-Source": providerKeySource,
      "X-Dari-Conversation-Id": args.conversationId,
      ...(args.decision.leaseTurnsRemaining === undefined
        ? {}
        : { "X-Dari-Lease-Turns-Remaining": String(args.decision.leaseTurnsRemaining) }),
      ...(args.decision.sessionPinned === true ? { "X-Dari-Session-Pinned": "true" } : {}),
      ...(args.credentials.private === true ? { "X-Dari-Private": "true" } : {}),
    },
  };
}

export function startProviderCompletion(args: {
  interaction: InteractionRequest;
  execution: ProviderExecution;
  clientSignal?: AbortSignal;
}): StartedCompletion {
  const customerAbort = createProviderAttemptAbort({
    clientSignal: args.clientSignal,
  });
  const responseCapture = responseCaptureFor(args.execution);
  const promise = customerAbort.aborted
    ? Promise.reject(new CustomerDisconnectedError())
    : admitProviderAttempt(args.execution, customerAbort).then(async () => {
        const providerStartedAt = new Date();
        const auth = await awsRoleCredentials.resolve(args.execution.auth);
        const completion = await completeInteractionModel(
          providerRequest(args.interaction, args.execution, auth, customerAbort, responseCapture),
        );
        return {
          ...completion,
          message: scrubProviderMessage(completion.message, args.execution.auth),
          providerLatencyMs: Date.now() - providerStartedAt.getTime(),
          providerStartedAt,
        };
      });
  // Also marks the rejection handled for callers that only read the result later.
  void promise.then(
    () => customerAbort.dispose(),
    () => customerAbort.dispose(),
  );
  return { promise, customerAbort, responseCapture };
}

/**
 * Check the credential before every dispatch, then wait for a slot among the calls on this plan's account (plan_concurrency.ts),
 * held until the attempt settles: a completion once it answers, a stream once
 * it ends, fails, or the client leaves. Only a plan this gateway calls itself
 * waits; one on a user's computer, reached through hosted Dari's relay, waits
 * in that computer's gateway.
 */
async function admitProviderAttempt(execution: ProviderExecution, attempt: ProviderAttemptAbort): Promise<void> {
  assertCredentialAllowed(execution);
  if (execution.target !== "provider") return;
  const kind = subscriptionOAuthProviderFor(execution.provider, execution.providerKeySource);
  const account = execution.subscriptionAccountId ?? execution.subscriptionCredentialId;
  if (kind === null || account === undefined) return;
  const cap = gatewayPlatform().planConcurrency?.[kind] ?? DEFAULT_PLAN_CONCURRENCY[kind];
  attempt.onSettled(await acquirePlanSlot(`${kind}:${account}`, cap, attempt.signal));
}

// The gateway calls the model's endpoint itself: a provider's, or an engine on
// this computer.
const callsDirectly = (execution: ProviderExecution) => execution.target === "provider" || execution.target === "local";

function responseCaptureFor(execution: ProviderExecution): ProviderResponseCapture | undefined {
  // A subscription's failures carry its usage limit; a customer key's say
  // whether the provider refused the key itself.
  // Muse Code reports its plan's usage as the stream's last event.
  return execution.providerKeySource === "managed"
    ? undefined
    : createProviderResponseCapture({
      ...(callsDirectly(execution) && { fetch: gatewayPlatform().providerFetch }),
      watchSubscriptionUsage: subscriptionOAuthProviderFor(execution.provider, execution.providerKeySource) === "meta_muse",
      // A plan on the user's computer, reached through the Link relay.
      watchDeviceOffline: execution.target === "gateway" || execution.target === "device",
      deviceModel: execution.target === "device" ? execution.model : undefined,
    });
}

// Keep construction synchronous after auth: another await can let the selector
// overtake the speculative provider call.
function providerRequest(
  interaction: InteractionRequest,
  execution: ProviderExecution,
  auth: ResolvedProviderAuth,
  customerAbort: ProviderAttemptAbort,
  responseCapture: ProviderResponseCapture | undefined,
) {
  // Recheck on every stream, completion and retry, after any queue wait.
  execution.checkLinkPlan?.(execution.model, execution.subscriptionCredentialId,
    execution.target === "provider" ? subscriptionOAuthProviderFor(execution.provider, execution.providerKeySource) : null);
  return {
    model: execution.model,
    request: withSystemPromptSuffix(interaction, execution.systemPromptSuffix),
    apiKey: execution.apiKey,
    auth,
    pricing: execution.pricing,
    config: execution.config,
    sessionId: execution.sessionId,
    selectedReasoningEffort: execution.reasoningEffort,
    endpoint: execution.endpoint,
    signal: customerAbort.signal,
    fetch: responseCapture?.fetch ?? (callsDirectly(execution) ? gatewayPlatform().providerFetch : undefined),
    onProviderEvent: responseCapture?.providerEvent,
  };
}

export async function startProviderStream(args: {
  interaction: InteractionRequest;
  execution: ProviderExecution;
  clientSignal?: AbortSignal;
}): Promise<StartedStream> {
  const providerStartedMs = Date.now();
  const customerAbort = createProviderAttemptAbort({
    clientSignal: args.clientSignal,
  });
  if (customerAbort.aborted) {
    customerAbort.dispose();
    throw new CustomerDisconnectedError();
  }
  const responseCapture = responseCaptureFor(args.execution);
  try {
    await admitProviderAttempt(args.execution, customerAbort);
    const auth = await awsRoleCredentials.resolve(args.execution.auth);
    const providerStream = await streamInteractionModel(
      providerRequest(args.interaction, args.execution, auth, customerAbort, responseCapture),
    );
    return {
      providerStream: {
        ...providerStream,
        events: withDeviceOffline(scrubProviderEvents(providerStream.events, args.execution.auth), responseCapture),
      },
      providerStartedMs,
      customerAbort,
      responseCapture,
    };
  } catch (error) {
    const canceled = customerAbort.aborted;
    customerAbort.dispose();
    if (canceled) throw new CustomerDisconnectedError();
    throw attachProviderResponseCapture(error, responseCapture);
  }
}

type PrimedStream =
  | { outcome: "continue"; events: AsyncIterable<Record<string, unknown>> }
  | { outcome: "error"; failure: Record<string, unknown> };

export async function primeProviderStream(
  events: AsyncIterable<Record<string, unknown>>,
  customerAbort: ProviderAttemptAbort,
): Promise<PrimedStream> {
  const iterator = events[Symbol.asyncIterator]();
  const prefix: Record<string, unknown>[] = [];
  try {
    let result = await iterator.next();
    while (!result.done) {
      if (customerAbort.aborted) throw new CustomerDisconnectedError();
      const event = result.value;
      const failure = initialStreamFailure(event);
      if (failure) {
        await closeAsyncIterator(iterator);
        return { outcome: "error", failure };
      }
      prefix.push(event);
      if (isMeaningfulStreamEvent(event)) {
        return continueWithPrefix(prefix, iterator);
      }
      result = await iterator.next();
    }
  } catch (error) {
    if (customerAbort.aborted) {
      void closeAsyncIterator(iterator);
      throw new CustomerDisconnectedError();
    }
    await closeAsyncIterator(iterator);
    throw error;
  }
  if (customerAbort.aborted) {
    void closeAsyncIterator(iterator);
    throw new CustomerDisconnectedError();
  }
  await closeAsyncIterator(iterator);
  return {
    outcome: "error",
    failure: providerFailureFromCaught(
      "Provider stream ended without a terminal event.",
    ),
  };
}

export function scrubProviderMessage(
  message: Record<string, unknown>,
  auth: ProviderAuth,
): Record<string, unknown> {
  const scrubbed = scrubSecretValues(message, providerSecrets(auth));
  if (!isRecord(scrubbed)) {
    throw new Error("Scrubbing a provider message changed its object shape.");
  }
  return scrubbed;
}

function initialStreamFailure(
  event: Record<string, unknown>,
): Record<string, unknown> | null {
  if (event.type === "error") return providerFailureFromEvent(event);
  if (
    event.type === "done" &&
    isRecord(event.message) &&
    isProviderFailureMessage(event.message)
  ) {
    return event.message;
  }
  return null;
}

function isMeaningfulStreamEvent(event: Record<string, unknown>): boolean {
  if (event.type === "done") return true;
  if (event.type === "text_delta" || event.type === "thinking_delta") {
    return typeof event.delta === "string" && event.delta.length > 0;
  }
  if (
    event.type === "toolcall_start" ||
    event.type === "toolcall_delta" ||
    event.type === "toolcall_end" ||
    event.type === "server_tool_call_start" ||
    event.type === "server_tool_call_end" ||
    event.type === "tool_search_result_start" ||
    event.type === "tool_search_result_end"
  ) {
    return true;
  }
  if (event.type !== "provider_event" || !isRecord(event.event)) return false;
  const type = event.event.type;
  if (typeof type !== "string") return false;
  if (type.startsWith("response.web_search_call.")) return true;
  return type === "response.output_item.added" &&
    isRecord(event.event.item) && event.event.item.type === "web_search_call";
}

function continueWithPrefix(
  prefix: Record<string, unknown>[],
  iterator: AsyncIterator<Record<string, unknown>>,
): PrimedStream {
  return {
    outcome: "continue",
    events: {
      async *[Symbol.asyncIterator]() {
        let exhausted = false;
        try {
          yield* prefix;
          let result = await iterator.next();
          while (!result.done) {
            yield result.value;
            result = await iterator.next();
          }
          exhausted = true;
        } finally {
          if (!exhausted) await closeAsyncIterator(iterator);
        }
      },
    },
  };
}

async function closeAsyncIterator(
  iterator: AsyncIterator<Record<string, unknown>>,
): Promise<void> {
  try {
    await iterator.return?.();
  } catch {
    // Cleanup must not replace the provider failure or client cancellation.
  }
}

export function providerSecrets(auth: ProviderAuth): string[] {
  if (auth.type === "bearer") return [auth.apiKey];
  if (auth.type === "aws_assume_role" || auth.type === "aws_ambient") return awsRoleCredentials.secrets(auth);
  return [
    auth.access_key_id,
    auth.secret_access_key,
    ...(auth.session_token ? [auth.session_token] : []),
  ];
}

function scrubProviderEvents(
  events: AsyncIterable<Record<string, unknown>>,
  auth: ProviderAuth,
): AsyncIterable<Record<string, unknown>> {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const event of events) {
        yield scrubProviderMessage(event, auth);
      }
    },
  };
}
