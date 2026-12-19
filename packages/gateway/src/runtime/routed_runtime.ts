import { randomUUID } from "node:crypto";

import {
  isRecord,
  sameRoutingCandidate,
  type PreviousDecision,
  type RouterPrefixHit,
  type RoutingDecision,
} from "@mupt-ai/dari-router/policy-engine";

import { buildRoutingContext } from "../context/routing_context.js";
import { isBackgroundRequest, type InteractionRequest } from "../interaction/types.js";
import {
  completeNonStreaming,
  executeNonStreaming,
  executeStreaming,
  prepareStreamingExecution,
  type CompletedNonStreamingExecution,
  type NextProviderChoice,
  type ProviderChoice,
} from "../providers/execution.js";
import {
  prepareProviderExecution,
  startProviderCompletion,
  startProviderStream,
  type ClientThinking,
  type ProviderExecution,
  type StartedCompletion,
  type StartedStream,
} from "../providers/provider_call.js";
import type { SelectorBackend } from "../strategies/routing.js";
import { routeDecision, type RoutedDecision } from "../strategies/route_decision.js";
import { executionProviderForModel } from "../models/execution_provider.js";
import { fallbackCredentials } from "../providers/credential_candidates.js";
import { trackBackgroundTelemetry } from "../telemetry/background.js";
import { estimateBenchmarkReplay } from "../telemetry/benchmark_replay.js";
import { buildCompletedPrefixHit } from "../telemetry/prefix_state.js";
import { scrubSecrets } from "../telemetry/scrub.js";
import type { OrderedOutcome, ResolvedRouter } from "../types.js";
import type { PreparedRoutedCompletion } from "./prepare_routed_completion.js";
import { auxiliaryDecision } from "./claude_code/auxiliary_routing.js";
import { explicitModelId } from "../protocol/input/router_model.js";
import { subscriptionUsageLimitFromFailure } from "../providers/subscription_limits.js";
import { explicitModelDecision, pickCandidate, strictModelDecision } from "./explicit_model.js";
import { fallthrough, servesInOrder, tierLabel } from "./tiers.js";
import {
  clearPendingLease,
  leaseHoldDecision,
  leasePrefetchDue,
  leasedDecision,
  pendingLeaseDecision,
  prefetchNextLease,
  selectorNegotiatesLeases,
} from "./routing_lease.js";
import { pinSession, sessionPinHoldDecision, sessionPinnedSelection } from "./session_pin.js";
import type { RoutedProtocol } from "./routed_protocol.js";
import {
  createExperimentRoutedRuntimeReporter,
  type RoutedRuntimeReporter,
} from "./runtime_reporter.js";
import { HttpError } from "../http/errors.js";

type SpeculativeExecution = {
  decision: RoutingDecision;
  execution: ProviderExecution;
} & (
  | { transport: "completion"; started: StartedCompletion }
  | {
      transport: "stream";
      started?: StartedStream;
      initialError?: unknown;
    }
);

type RuntimeExecutionPlan = {
  primary: ProviderChoice;
  primaryRetries: number;
  nextChoice: NextProviderChoice;
  reportBarrier?: Promise<unknown>;
  startedCompletion?: StartedCompletion;
  startedStream?: StartedStream;
  initialStreamError?: unknown;
};

export type RoutedRuntimeResult = {
  routing: RoutingDecision;
  output: CompletedNonStreamingExecution["output"];
  prefixHit?: RouterPrefixHit;
};

export class RoutedRuntimeProviderSettledError extends Error {
  readonly name = "RoutedRuntimeProviderSettledError";
  readonly runtimeResult: RoutedRuntimeResult;
  readonly cause: unknown;

  constructor(
    message: string,
    runtimeResult: RoutedRuntimeResult,
    cause: unknown,
  ) {
    super(message);
    this.runtimeResult = runtimeResult;
    this.cause = cause;
  }
}

export type ExplicitRoutedInteractionArgs = {
  routerId: string;
  interaction: InteractionRequest;
  credentials: ResolvedRouter;
  selectorBackend: SelectorBackend;
  previousDecision?: PreviousDecision;
  billable?: boolean;
  reporter?: RoutedRuntimeReporter;
};

export type {
  SelectorAdapter,
  SelectorAdapterArgs,
  SelectorBackend,
  SelectorRun,
} from "../strategies/routing.js";
export type {
  ExperimentRoutedRuntimeReporter,
  RoutedRuntimeReporter,
} from "./runtime_reporter.js";
export { createExperimentRoutedRuntimeReporter } from "./runtime_reporter.js";

export async function runPreparedRoutedCompletion(args: {
  prepared: PreparedRoutedCompletion;
  selectorBackend: SelectorBackend;
  clientSignal?: AbortSignal;
}): Promise<Response> {
  const plan = await prepareRuntimeExecution(args);
  const { requestId, interaction, reporter, protocol } = args.prepared;
  const { primary, primaryRetries, nextChoice, reportBarrier } = plan;
  const execution = { requestId, interaction, reporter, reportBarrier, clientSignal: args.clientSignal };
  const setup = { ...execution, primary, primaryRetries, nextChoice };
  if (!interaction.stream) {
    return executeNonStreaming({ ...setup, protocol, startedCompletion: plan.startedCompletion });
  }
  const streaming = await prepareStreamingExecution({
    ...setup,
    startedStream: plan.startedStream,
    initialError: plan.initialStreamError,
  });
  return executeStreaming({
    ...execution,
    protocol,
    choice: streaming.choice,
    startedStream: streaming.started,
    attempt: streaming.attempt,
    failedSetupLatencyMs: streaming.failedSetupLatencyMs,
  });
}

export async function runPreparedRoutedInteraction(args: {
  prepared: PreparedRoutedCompletion;
  selectorBackend: SelectorBackend;
}): Promise<RoutedRuntimeResult> {
  if (args.prepared.interaction.stream) {
    throw new HttpError(
      400,
      "In-process routed runtime results only support non-streaming interactions.",
      "streaming_not_supported",
    );
  }
  const plan = await prepareRuntimeExecution({
    ...args,
    requireSelectorDecision: true,
  });
  const result = await completeNonStreaming({
    requestId: args.prepared.requestId,
    interaction: args.prepared.interaction,
    primary: plan.primary,
    primaryRetries: plan.primaryRetries,
    nextChoice: plan.nextChoice,
    reporter: args.prepared.reporter,
    protocol: args.prepared.protocol,
    startedCompletion: plan.startedCompletion,
    reportBarrier: plan.reportBarrier,
  });
  const routedResult = runtimeResult(result, args.prepared);
  if (result.reportBarrierError !== undefined) {
    throw new RoutedRuntimeProviderSettledError(
      errorMessage(result.reportBarrierError),
      routedResult,
      result.reportBarrierError,
    );
  }
  return routedResult;
}

export async function runExplicitRoutedInteraction(
  args: ExplicitRoutedInteractionArgs,
): Promise<RoutedRuntimeResult> {
  const prepared = await prepareExplicitRoutedCompletion(args);
  return runPreparedRoutedInteraction({
    prepared,
    selectorBackend: args.selectorBackend,
  });
}

async function prepareExplicitRoutedCompletion(
  args: ExplicitRoutedInteractionArgs,
): Promise<PreparedRoutedCompletion> {
  const receivedAt = new Date();
  const requestId = randomUUID();
  const routing = await buildRoutingContext({
    routerId: args.routerId,
    interaction: args.interaction,
    credentials: args.credentials,
    previousDecision: args.previousDecision,
    receivedAt,
  });
  return {
    requestId,
    routerId: args.routerId,
    receivedAt,
    interaction: args.interaction,
    protocol: inProcessProtocol,
    credentials: args.credentials,
    billable: args.billable ?? false,
    tags: {},
    harnessConversationIdentity: undefined,
    routing,
    reporter: args.reporter ?? createExperimentRoutedRuntimeReporter(),
  };
}

async function prepareRuntimeExecution(args: {
  prepared: PreparedRoutedCompletion;
  selectorBackend: SelectorBackend;
  requireSelectorDecision?: boolean;
  clientSignal?: AbortSignal;
}): Promise<RuntimeExecutionPlan> {
  const { prepared } = args;
  // Activity names the tier that served: "Main · Tier 2".
  if (prepared.routing.tier !== undefined) prepared.reporter.attachDecisionDetails({ tier: tierLabel(prepared.routing.tier) });

  // A strict router never selects or leases: the pinned pair or an error.
  if (prepared.credentials.strict === true) {
    const pinned = strictModelDecision(prepared);
    prepared.reporter.attachServingDecision(pinned.decision);
    prepared.reporter.attachDecisionDetails({
      decision_source: "strict_model",
      explicit_model: {
        model: pinned.decision.selectedModel,
        reasoning_effort: pinned.decision.reasoningEffort,
      },
    });
    return selectedExecutionPlan(prepared, pinned);
  }

  // The caller ranks every attempt itself (the embedded SDK).
  if (prepared.credentials.ordered) return orderedExecutionPlan(prepared);

  // A requested `dari/model/<id>` is served as chosen, before any lease.
  const explicit = args.requireSelectorDecision ? null : explicitModelDecision(prepared);
  if (explicit) {
    prepared.reporter.attachServingDecision(explicit.decision);
    prepared.reporter.attachDecisionDetails({
      decision_source: "explicit_model",
      explicit_model: {
        model: explicit.decision.selectedModel,
        reasoning_effort: explicit.decision.reasoningEffort,
      },
    });
    return selectedExecutionPlan(prepared, explicit);
  }

  // An ordered tier serves its first model that can take the request,
  // background work included.
  if (servesInOrder(prepared.routing.tier, prepared.credentials)) {
    const first = orderedDecision(prepared);
    prepared.reporter.attachServingDecision(first.decision);
    prepared.reporter.attachDecisionDetails({ decision_source: "ordered_tier" });
    return selectedExecutionPlan(prepared, first);
  }

  // Live background work bypasses task selection; explicit experiments
  // still require a selector observation and never consume live leases.
  const auxiliary = args.requireSelectorDecision ? null : auxiliaryDecision(prepared);
  if (auxiliary) {
    prepared.reporter.attachServingDecision(auxiliary.decision);
    prepared.reporter.attachDecisionDetails({
      decision_source: "auxiliary_request",
      auxiliary_request: {
        request_class: prepared.interaction.agentContext?.requestClass,
        model: auxiliary.decision.selectedModel,
        reasoning_effort: auxiliary.decision.reasoningEffort,
      },
    });
    return selectedExecutionPlan(prepared, auxiliary);
  }

  // A session-pinning router serves the session's pin, or selects once and
  // pins the result. Leases and speculation never apply to a pinned session.
  if (prepared.sessionPin !== undefined && !args.requireSelectorDecision) {
    return selectedExecutionPlan(
      prepared,
      await sessionPinnedDecision(prepared, args.selectorBackend),
    );
  }

  // Persisted policy leases (negotiated {action, turns}) take precedence.
  // Explicit in-process runs are selector experiments: they must observe the
  // selector and must not consume or prefetch live conversations' leases.
  const held = args.requireSelectorDecision ? null : leaseHoldDecision(prepared);
  if (held) {
    prepared.reporter.attachServingDecision(held);
    prepared.reporter.attachDecisionDetails({
      decision_source: "lease_hold",
      lease_hold: {
        model: held.selectedModel,
        reasoning_effort: held.reasoningEffort,
        turns_remaining_after: held.leaseTurnsRemaining ?? 0,
      },
    });
    // Prefetch fires on the turn that leaves lag turns of lease including
    // itself — training stashes at turnIndex === endTurn - lag, and this
    // turn's pre-decrement countdown equals the lag exactly then. Firing
    // unconditionally (rather than skipping when a pending lease exists)
    // means a stale pending from a failed consume is overwritten with a
    // fresh decision before the next expiry can re-adopt it.
    if (leasePrefetchDue(prepared)) {
      trackBackgroundTelemetry(prefetchNextLease(prepared, args.selectorBackend));
    }
    return selectedExecutionPlan(prepared, { decision: held });
  }
  const adopted = args.requireSelectorDecision ? null : pendingLeaseDecision(prepared);
  if (adopted) {
    prepared.reporter.attachServingDecision(adopted);
    prepared.reporter.attachDecisionDetails({
      decision_source: "prefetched_lease",
      selector_lease_turns: prepared.routing.pendingLease?.turns ?? null,
      lease_prefetch_adopted: {
        model: adopted.selectedModel,
        reasoning_effort: adopted.reasoningEffort,
        turns_remaining_after: adopted.leaseTurnsRemaining ?? 0,
      },
    });
    prepared.reporter.attachAdoptedSelectorOutput({
      outputText: prepared.routing.pendingLease?.outputText ?? null,
      reason: adopted.reason,
      candidates: prepared.routing.candidateResolution.candidates,
    });
    // Consume the prefetched decision so a later expiry cannot re-adopt it.
    // Awaited with a cap: the clear is one small internal write, and losing
    // it silently would leave the stale lease adoptable. Even if the capped
    // wait elapses, the next lease's own prefetch overwrites the stale rows
    // before its expiry (the menu's shortest lease exceeds the lag).
    await clearPendingLease(prepared);
    return selectedExecutionPlan(prepared, { decision: adopted });
  }

  // The stateless ten-turn hold covers per-turn policies. A lease-negotiating
  // backend must reach the selector at expiry — the modulo hold would mask it
  // — so the negotiated protocol bypasses it entirely.
  const leased = args.requireSelectorDecision || (await selectorNegotiatesLeases(args.selectorBackend))
    ? null
    : leasedDecision(prepared);
  const speculative = leased
    ? null
    : await startSpeculativeExecution(prepared, args.selectorBackend, args.clientSignal);
  if (!speculative) {
    const selected = leased
      ?? await selectDecision(prepared, null, args.selectorBackend);
    if (!leased) {
      prepared.reporter.attachDecisionDetails({
        decision_source: "selector",
        selector_lease_turns:
          selected.decision.leaseTurnsRemaining === undefined
            ? null
            : selected.decision.leaseTurnsRemaining + 1,
      });
    }
    return selectedExecutionPlan(prepared, selected);
  }

  prepared.reporter.attachDecision(speculative.decision);
  const primary: ProviderChoice = {
    decision: speculative.decision,
    execution: speculative.execution,
  };
  const selectionPromise = selectDecision(
    prepared,
    speculative.decision,
    args.selectorBackend,
    args.requireSelectorDecision === true,
  );
  // The execution layer awaits selection as its report barrier only after the
  // provider settles, which can be long after a rejection. Mark the promise
  // handled now; the report barrier still observes the original rejection.
  selectionPromise.catch(() => undefined);
  return {
    primary,
    primaryRetries: configuredPrimaryRetries(
      prepared.credentials.primary_retries,
    ),
    nextChoice: (choice, failure) => nextProviderChoice(prepared, choice, failure),
    reportBarrier: selectionPromise,
    startedCompletion:
      speculative.transport === "completion" ? speculative.started : undefined,
    startedStream:
      speculative.transport === "stream" ? speculative.started : undefined,
    initialStreamError:
      speculative.transport === "stream"
        ? speculative.initialError
        : undefined,
  };
}

// Use the router's capability/context-filtered candidates before cache-switch
// pruning. The normal attempt runner owns cancellation and the stream barrier.
async function orderedExecutionPlan(prepared: PreparedRoutedCompletion): Promise<RuntimeExecutionPlan> {
  const { credentials, routing } = prepared;
  const named = explicitModelId(prepared.interaction.model);
  const explicit = explicitModelDecision(prepared);
  async function next(previous?: OrderedOutcome): Promise<ProviderChoice | undefined> {
    for (;;) {
      const attempt = await credentials.ordered!(previous, named);
      if (!attempt) return undefined;
      const { model } = attempt;
      const candidates = routing.candidateResolution.allCandidates.filter(c => c.model === model);
      if (!candidates.length) {
        previous = { unservable: true };
        continue;
      }
      const level = candidates.find(c => c.reasoningEffort === attempt.reasoningEffort) ?? pickCandidate(prepared, model, candidates);
      const decision = {
        selectedModel: model, reasoningEffort: level.reasoningEffort,
        reason: named === model ? explicit!.decision.reason : "First eligible ordered model and account.",
      };
      const execution = providerExecution(prepared, decision, {
        ...credentials,
        ...(attempt.config ? { model_configs: { ...credentials.model_configs, [model]: attempt.config } } : {}),
        ...(attempt.credential ? { provider_credentials: { ...credentials.provider_credentials, [model]: attempt.credential } } : {}),
      });
      prepared.reporter.attachServingDecision(decision);
      return { decision, execution };
    }
  }
  const primary = await next();
  if (!primary) throw new HttpError(424, "No ordered model can serve this request.", "model_unavailable");
  return { primary, primaryRetries: 0, nextChoice: (_, failure) => next({ failure }) };
}

// The serving tier's first model, in its list order, among the candidates
// that can take the request.
function orderedDecision(prepared: PreparedRoutedCompletion): RoutedDecision {
  const { candidates } = prepared.routing.candidateResolution;
  const model = prepared.routing.tier!.models.find((id) => candidates.some((candidate) => candidate.model === id))!;
  const candidate = pickCandidate(prepared, model, candidates.filter((c) => c.model === model));
  return {
    decision: {
      selectedModel: model,
      reasoningEffort: candidate.reasoningEffort,
      reason: "First model of an ordered tier.",
    },
  };
}

function selectedExecutionPlan(
  prepared: PreparedRoutedCompletion,
  selected: RoutedDecision,
): RuntimeExecutionPlan {
  return {
    primary: providerChoice(prepared, selected.decision),
    primaryRetries: configuredPrimaryRetries(
      prepared.credentials.primary_retries,
    ),
    nextChoice: (choice, failure) => nextProviderChoice(prepared, choice, failure),
  };
}

async function startSpeculativeExecution(
  prepared: PreparedRoutedCompletion,
  selectorBackend: SelectorBackend,
  clientSignal?: AbortSignal,
): Promise<SpeculativeExecution | null> {
  // Speculation is a new dispatch. A client already gone during request
  // preparation must never cause fresh paid provider work.
  if (clientSignal?.aborted === true) return null;
  const { credentials, interaction, routing } = prepared;
  const resolution = routing.candidateResolution;
  if (
    credentials.speculative_routing !== true ||
    selectorBackend.supportsSpeculativeRouting === false ||
    credentials.credit_exhausted ||
    !routing.previousDecision
  ) {
    return null;
  }
  const previous = {
    model: routing.previousDecision.model,
    reasoningEffort: routing.previousDecision.reasoningEffort,
  };
  if (!resolution.candidates.some((candidate) => sameRoutingCandidate(candidate, previous))) {
    return null;
  }

  const decision: RoutingDecision = {
    selectedModel: previous.model,
    reasoningEffort: previous.reasoningEffort,
    reason:
      routing.previousDecision.reason ||
      "Continuing the previous model while selecting the next route.",
  };
  try {
    const execution = providerExecution(prepared, decision);
    if (interaction.stream) {
      try {
        const started = await startProviderStream({
          interaction,
          execution,
          clientSignal,
        });
        return { transport: "stream", decision, execution, started };
      } catch (initialError) {
        return { transport: "stream", decision, execution, initialError };
      }
    }
    const started = startProviderCompletion({
      interaction,
      execution,
      clientSignal,
    });
    return { transport: "completion", decision, execution, started };
  } catch (error) {
    console.error(
      "speculative provider setup failed",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
    return null;
  }
}

async function sessionPinnedDecision(
  prepared: PreparedRoutedCompletion,
  selectorBackend: SelectorBackend,
): Promise<RoutedDecision> {
  const held = sessionPinHoldDecision(prepared);
  if (held) {
    prepared.reporter.attachDecision(held);
    prepared.reporter.attachDecisionDetails({
      decision_source: "session_pin",
      session_pin: { model: held.selectedModel, reasoning_effort: held.reasoningEffort },
    });
    return { decision: held };
  }
  const selected = await selectDecision(prepared, null, selectorBackend);
  prepared.reporter.attachDecisionDetails({
    decision_source: "selector",
    session_pin_established: true,
  });
  await pinSession(prepared, selected.decision);
  return selected;
}

async function selectDecision(
  prepared: PreparedRoutedCompletion,
  servingDecision: RoutingDecision | null,
  selectorBackend: SelectorBackend,
  requireSelectorDecision = false,
): Promise<RoutedDecision> {
  const { credentials, reporter, routing } = prepared;
  try {
    const selected = await routeDecision({
      selectorMessages: routing.selectorMessages,
      selectorImages: routing.selectorImages,
      resolution: routing.candidateResolution,
      credentials,
      previousDecision: routing.previousDecision,
      conversationId: routing.conversationId,
      selectorBackend,
      leaseHistory: routing.leaseHistory,
    });
    const routed = prepared.sessionPin === undefined ? selected : sessionPinnedSelection(selected);
    if (routed.details) reporter.attachDecisionDetails(routed.details);
    if (servingDecision) {
      if (!routed.run) {
        throw new Error("Speculative routing completed without a selector run.");
      }
      reporter.attachSpeculativeSelectorRun(routed.run, servingDecision);
      reporter.attachDecisionDetails({
        decision_source: "speculative_selector",
        selector_lease_turns:
          routed.decision.leaseTurnsRemaining === undefined
            ? null
            : routed.decision.leaseTurnsRemaining + 1,
        speculative_routing: {
          serving_model: servingDecision.selectedModel,
          serving_reasoning_effort: servingDecision.reasoningEffort,
          next_model: routed.decision.selectedModel,
          next_reasoning_effort: routed.decision.reasoningEffort,
        },
      });
    } else if (routed.run) {
      reporter.attachSelectorRun(routed.run);
    } else {
      reporter.attachDecision(routed.decision);
    }
    return routed;
  } catch (error) {
    const details = isRecord(error) && isRecord(error.decisionDetails)
      ? error.decisionDetails
      : null;
    if (details) reporter.attachDecisionDetails(details);
    if (!servingDecision) {
      reporter.reportSelectorFailure(error);
      throw error;
    }
    if (requireSelectorDecision) {
      throw error;
    }

    const code = error instanceof HttpError ? error.code : "selector_execution_failed";
    console.error(
      "speculative routing selector failed",
      JSON.stringify({
        code,
        message: scrubSecrets(error instanceof Error ? error.message : String(error)),
      }),
    );
    reporter.attachDecision(servingDecision);
    reporter.attachDecisionDetails({
      decision_source: "speculative_selector",
      speculative_routing: {
        serving_model: servingDecision.selectedModel,
        serving_reasoning_effort: servingDecision.reasoningEffort,
        next_model: servingDecision.selectedModel,
        next_reasoning_effort: servingDecision.reasoningEffort,
        selector_error_code: code,
      },
    });
    return { decision: servingDecision };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function configuredPrimaryRetries(value: number | undefined): number {
  const retries = value ?? 1;
  return Number.isInteger(retries) && retries >= 0 && retries <= 5 ? retries : 1;
}

function providerChoice(
  prepared: PreparedRoutedCompletion,
  decision: RoutingDecision,
): ProviderChoice {
  return {
    decision,
    execution: providerExecution(prepared, decision),
  };
}

/**
 * The same decision served by the model's next fallback after `choice` failed
 * with `failure`: a plan the platform still has a token for, the same account
 * on another of the user's computers when the relay never handed the call to
 * the one before, or the
 * router's API credential while the organization has credits. A fallback that
 * cannot be prepared is skipped. Undefined when none is left.
 */
async function nextProviderChoice(
  prepared: PreparedRoutedCompletion,
  choice: ProviderChoice,
  failure: Record<string, unknown>,
): Promise<ProviderChoice | undefined> {
  const { credentials } = prepared;
  const model = choice.decision.selectedModel;
  const fallbacks = credentials.model_fallbacks?.[model] ?? [];
  for (let index = (choice.fallback ?? -1) + 1; index < fallbacks.length; index += 1) {
    const candidate = await fallbackCredentials(credentials, model, prepared.routing.conversationId, fallbacks[index]!, failure);
    if (candidate === undefined) continue;
    try {
      return {
        decision: choice.decision,
        fallback: index,
        ...(choice.tried === undefined ? {} : { tried: choice.tried }),
        execution: providerExecution(prepared, choice.decision, candidate),
      };
    } catch (error) {
      console.error(
        "model fallback setup failed",
        scrubSecrets(error instanceof Error ? error.message : String(error)),
      );
    }
  }
  return fallthroughChoice(prepared, choice, failure);
}

/**
 * When a usage limit leaves nothing to pay for the model, the tier's other
 * models serve next, then later tiers' (runtime/tiers.ts fallthrough).
 */
function fallthroughChoice(
  prepared: PreparedRoutedCompletion,
  choice: ProviderChoice,
  failure: Record<string, unknown>,
): ProviderChoice | undefined {
  const { tier } = prepared.routing;
  const tiers = prepared.credentials.tiers;
  if (tier === undefined || tiers === undefined || subscriptionUsageLimitFromFailure(failure) === null) return undefined;
  const tried = new Set([...(choice.tried ?? []), choice.decision.selectedModel]);
  for (const { tier: next, model } of fallthrough(tiers, tier, tried)) {
    const levels = prepared.credentials.model_thinking_levels?.[model] ?? [];
    const requested = prepared.interaction.reasoning?.effort;
    const decision: RoutingDecision = {
      selectedModel: model,
      reasoningEffort: requested !== undefined && levels.includes(requested)
        ? requested
        : prepared.credentials.model_configs?.[model]?.default_thinking_level ?? levels[0] ?? null,
      reason: `${choice.decision.selectedModel} ran out; ${model} serves next.`,
    };
    try {
      const execution = providerExecution(prepared, decision, prepared.credentials, next);
      prepared.reporter.attachDecisionDetails({ tier: tierLabel(next) });
      return { decision, execution, tried: [...tried] };
    } catch (error) {
      console.error("fallthrough setup failed", scrubSecrets(error instanceof Error ? error.message : String(error)));
    }
  }
  return undefined;
}

function providerExecution(
  prepared: PreparedRoutedCompletion,
  decision: RoutingDecision,
  credentials: ResolvedRouter = prepared.credentials,
  tier = prepared.routing.tier,
): ProviderExecution {
  return prepareProviderExecution({
    decision,
    credentials,
    billable: prepared.billable,
    routerId: prepared.routerId,
    pricing: prepared.routing.pricing,
    conversationId: prepared.routing.conversationId,
    costEstimates: prepared.routing.reportingCostEstimates,
    promptCacheKey: prepared.interaction.promptCacheKey,
    tags: prepared.tags,
    // The serving tier's prompt is for the agents, not their background work.
    systemPromptSuffix: isBackgroundRequest(prepared.interaction) ? undefined : tier?.prompt,
    clientThinking: clientThinking(prepared.interaction.reasoning),
  });
}

function clientThinking(reasoning: PreparedRoutedCompletion["interaction"]["reasoning"]): ClientThinking | undefined {
  if (reasoning?.clientOnly !== true || reasoning.effort !== undefined) return undefined;
  if (reasoning.enabled === false) return "off";
  return reasoning.budgetTokens === undefined ? "default" : `budget:${reasoning.budgetTokens}`;
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : 0;
}

function runtimeResult(
  result: CompletedNonStreamingExecution,
  prepared: PreparedRoutedCompletion,
): RoutedRuntimeResult {
  const decision = result.choice.decision;
  const chain = prepared.routing.prefix.chainByModel.get(decision.selectedModel);
  const target = prepared.routing.targetsByModel.get(decision.selectedModel);
  const usage = result.output.usage;
  const inputTokens = tokenCount(usage.input);
  const cacheReadTokens = tokenCount(usage.cacheRead);
  const cacheWriteTokens = tokenCount(usage.cacheWrite);
  const outputTokens = tokenCount(usage.output);
  const benchmarkReplay = estimateBenchmarkReplay({
    enabledModels: prepared.credentials.enabled_models,
    modelPrices: prepared.credentials.model_prices ?? {},
    executionProvider: (model) => executionProviderForModel(prepared.credentials, model),
    priorHit: prepared.routing.identityHit,
    receivedAtMs: prepared.receivedAt.getTime(),
    promptTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
    outputTokens,
  });
  const completedPrefix = chain === undefined || target === undefined
    ? null
    : buildCompletedPrefixHit({
        request: prepared.interaction,
        output: result.output,
        model: decision.selectedModel,
        nextModel: decision.selectedModel,
        nextReasoningEffort: decision.reasoningEffort,
        reasoningBucket: decision.reasoningEffort,
        leaseTurnsRemaining: decision.leaseTurnsRemaining ?? null,
        reason: decision.reason,
        chain,
        looseChain: prepared.routing.prefix.looseChain,
        target,
        conversationId: prepared.routing.conversationId,
        leaseDepth: prepared.routing.leaseDepth,
        provider: result.choice.execution.provider,
        providerBlockDepth:
          prepared.routing.providerBlockDepthFor(decision.selectedModel),
        fingerprints: prepared.routing.prefix.fingerprints,
        usage,
        benchmarkReplayDepth: benchmarkReplay.depth,
      });
  return {
    routing: decision,
    output: result.output,
    ...(completedPrefix === null
      ? {}
      : { prefixHit: { ...completedPrefix, updated_at: new Date().toISOString() } }),
  };
}

const inProcessProtocol: RoutedProtocol = {
  responseBody: (args) => ({
    id: args.id,
    model: args.model,
    output: args.output,
    usage: args.output.usage,
    dari_routing: {
      selected_model: args.routing.selectedModel,
      reasoning_effort: args.routing.reasoningEffort,
      reason: args.routing.reason,
      request_id: args.id,
      ...(args.conversationId ? { conversation_id: args.conversationId } : {}),
    },
  }),
  streamBody: () => {
    throw new HttpError(
      400,
      "In-process routed runtime results only support non-streaming interactions.",
      "streaming_not_supported",
    );
  },
};
