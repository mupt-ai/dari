import { createHash } from "node:crypto";

import { DEFAULT_RESET_MIN_HOURS } from "../models/sources.js";
import type { RoutingDecision } from "@mupt-ai/dari-router/policy-engine";
import { isContextOverflow, type AssistantMessage } from "@mupt-ai/pi-ai";
import { HttpError } from "../http/errors.js";
import { linkGrantError, linkUnavailableError, plansExhausted } from "../link/errors.js";
import { piMessageToInteractionOutput } from "./pi_output.js";
import type { InteractionRequest } from "../interaction/types.js";
import { captureOperationalError } from "../observability/errors.js";
import {
  CustomerDisconnectedError,
  customerCanceledProviderMessage,
} from "../runtime/customer_disconnect.js";
import {
  credentialRejectionFromFailure,
  failureWithCredentialRejection,
  failureWithStatus,
  isProviderFailureMessage,
  providerFailureFromCaught,
  providerFailureCode,
  providerFailureFromTerminal,
  providerFailureMessage,
  providerRefusal,
} from "../runtime/provider_stream_outcome.js";
import { providerLabel } from "../models/provider_defaults.js";
import {
  reportedExecution,
  type ReportableProviderOutcome,
  type RoutedRuntimeReporter,
} from "../runtime/runtime_reporter.js";
import type { RoutedProtocol } from "../runtime/routed_protocol.js";
import { trackBackgroundTelemetry } from "../telemetry/background.js";
import { gatewayPlatform, type SubscriptionHold } from "../platform/platform.js";
import { HOSTED_DARI_PROVIDER } from "../platform/routing_contract.js";
import { scrubSecretValues } from "../telemetry/scrub.js";
import { reportRoutingUsage } from "../telemetry/usage.js";
import {
  prepareProviderExecution,
  primeProviderStream,
  providerSecrets,
  scrubProviderMessage,
  startProviderCompletion,
  startProviderStream,
  type CompletedProviderCall,
  type ProviderExecution,
  type StartedCompletion,
  type StartedStream,
} from "./provider_call.js";
import {
  runProviderAttemptPlan,
  type ProviderAttemptFailure,
  type ProviderAttemptPlanResult,
  type ProviderAttemptResult,
} from "./provider_attempt_runner.js";
import {
  estimatedCancelUsage,
  NO_DELIVERED_OUTPUT,
  observeDeliveredOutput,
} from "./cancel_estimate.js";
import type { NextSubscription } from "../platform/platform.js";
import { providerResponseCaptureFromError, type ProviderResponseCapture } from "./response_capture.js";
import { createStreamFinalizer } from "./stream_finalization.js";
import { failureWithDeviceOffline, failureWithHostedRefusal, hostedRefusalError } from "./hosted_refusal.js";
import { type CodexPlanReading, readCodexModelLimitReset, readCodexPlanAfterFailure, readCodexUsage } from "./codex_usage.js";
import {
  detectSubscriptionUsageLimit,
  codexUsageLimitError,
  subscriptionOAuthProviderFor,
  subscriptionUsageFromHeaders,
  museSubscriptionUsage,
  failureWithSubscriptionUsageLimit,
  retryAfterSeconds,
  subscriptionUsageLimitFromFailure,
  subscriptionSwitchedMessage,
  subscriptionUsageLimitMessage,
  type SubscriptionUsage,
  type SubscriptionUsageLimit,
} from "./subscription_limits.js";

export type ProviderChoice = {
  decision: RoutingDecision;
  execution: ProviderExecution;
  // Which of the model's fallbacks serves, or undefined for its first
  // candidate.
  fallback?: number;
};

// The same model served by its next candidate; see ResolvedRouter.model_fallbacks.
export type NextProviderChoice = (choice: ProviderChoice, failure: Record<string, unknown>) => Promise<ProviderChoice | undefined>;

export type PreparedStreamExecution = {
  choice: ProviderChoice;
  started: StartedStream;
  attempt: number;
  failedSetupLatencyMs: number;
};

export type CompletedNonStreamingExecution = {
  choice: ProviderChoice;
  // The request the client is told it made; see servedRequestId.
  requestId: string;
  output: ReturnType<typeof piMessageToInteractionOutput>;
  responseBody: Record<string, unknown>;
  reportBarrierError?: unknown;
};

type CompletedNonStreamingAttempt = {
  completion: CompletedProviderCall;
  responseCapture?: ProviderResponseCapture;
};

export async function executeNonStreaming(args: {
  requestId: string;
  interaction: InteractionRequest;
  primary: ProviderChoice;
  primaryRetries: number;
  nextChoice?: NextProviderChoice;
  reporter: RoutedRuntimeReporter;
  protocol: RoutedProtocol;
  startedCompletion?: StartedCompletion;
  reportBarrier?: Promise<unknown>;
  clientSignal?: AbortSignal;
}): Promise<Response> {
  const result = await completeNonStreaming(args);
  if (result.reportBarrierError !== undefined) {
    captureOperationalError(result.reportBarrierError, {
      code: "routing_report_barrier_failed",
      requestId: args.requestId,
      routerId: result.choice.execution.usageContext?.routerId,
    });
  }
  return Response.json(result.responseBody, {
    headers: {
      ...result.choice.execution.headers,
      ...linkUsageHeaders(result),
      "X-Request-Id": result.requestId,
    },
  });
}

// One usage shape for a Dari Link app whatever protocol it speaks: the tokens
// a response used, with `input_tokens` excluding cache reads and writes. A
// stream carries its usage in the protocol's own final event instead.
function linkUsageHeaders(result: CompletedNonStreamingExecution): Record<string, string> {
  if (result.choice.execution.linkGrantId === undefined) return {};
  const usage = result.output.usage;
  return {
    "X-Dari-Usage": JSON.stringify({
      input_tokens: usage.input,
      output_tokens: usage.output,
      cache_read_tokens: usage.cacheRead,
      cache_write_tokens: usage.cacheWrite,
    }),
  };
}

export async function completeNonStreaming(args: {
  requestId: string;
  interaction: InteractionRequest;
  primary: ProviderChoice;
  primaryRetries: number;
  nextChoice?: NextProviderChoice;
  reporter: RoutedRuntimeReporter;
  protocol: RoutedProtocol;
  startedCompletion?: StartedCompletion;
  reportBarrier?: Promise<unknown>;
  clientSignal?: AbortSignal;
}): Promise<CompletedNonStreamingExecution> {
  const result = await completeWithRetries(args);
  args.reporter.attachServingDecision(result.choice.decision);
  if (result.kind === "customer_canceled") {
    return reportCustomerCancellation({
      requestId: args.requestId,
      reporter: args.reporter,
      choice: result.choice,
      providerLatencyMs: result.latencyMs,
      providerMessage: result.failure,
      reportBarrier: args.reportBarrier,
    });
  }
  if (result.kind === "provider_failed") {
    return throwProviderFailure({
      requestId: args.requestId,
      reporter: args.reporter,
      reportBarrier: args.reportBarrier,
      result,
    });
  }

  const {
    value: { completion, responseCapture },
    choice,
  } = result;
  const requestId = servedRequestId(args.requestId, choice.execution, responseCapture);
  if (requestId !== args.requestId) args.reporter.attachHostedRequestId(requestId);
  let output: ReturnType<typeof piMessageToInteractionOutput>;
  let responseBody: Record<string, unknown>;
  try {
    output = piMessageToInteractionOutput(
      completion.message,
      completion.source,
      args.interaction,
    );
    responseBody = args.protocol.responseBody({
      id: requestId,
      model: choice.execution.model,
      output,
      modelCost: args.reporter.modelCost({
        model: choice.decision.selectedModel, reasoning_effort: choice.decision.reasoningEffort,
        attempt: result.attempt, outcome: "completed", billingOutcome: "completed",
        execution: reportedExecution(choice.execution), message: completion.message,
      }),
      request: args.interaction,
      routing: choice.decision,
      conversationId: choice.execution.conversationId,
      private: choice.execution.private,
    });
  } catch (error) {
    await reportTerminalProviderFailure({
      requestId: args.requestId,
      reporter: args.reporter,
      choice,
      attempt: result.attempt,
      providerLatencyMs: result.latencyMs,
      providerMessage: completion.message,
      reportBarrier: args.reportBarrier,
      error,
    });
    // reportTerminalProviderFailure always throws the original translation
    // error after settling exact billing. Keep this explicit for TypeScript's
    // definite-assignment analysis.
    throw error;
  }
  recordProviderAttempt(
    args.reporter,
    choice,
    result.attempt,
    "completed",
    "completed",
    completion.message,
  );
  const providerOutcome = {
    status: "completed",
    output,
    message: completion.message,
    responseBody,
    providerLatencyMs: result.latencyMs,
    execution: reportedExecution(choice.execution),
  } as const;
  // Provider economics are terminal now. Register them before the speculative
  // selector/report barrier so the frozen facts cannot change afterwards.
  const terminal = args.reporter.freezeProviderTerminal(providerOutcome);
  // Settle the speculative selector before reporting, mirroring the stream
  // path: the report builds the prefix entry, whose next_model must carry
  // the selector's next-turn choice (and its trace), not the speculative
  // serving pick that happened to win the provider race.
  let reportBarrierError: unknown;
  try {
    await args.reportBarrier;
  } catch (error) {
    reportBarrierError = error;
  }
  terminal.report();
  // Every turn — speculative or not — holds its response on the fast
  // prefix-state write, so an immediate continuation always resolves this
  // turn's entry. Bounded by PREFIX_STATE_WRITE_WAIT_MS.
  await args.reporter.waitForPrefixEntryWrite();
  return {
    choice,
    requestId,
    output,
    responseBody,
    ...(reportBarrierError === undefined ? {} : { reportBarrierError }),
  };
}

type CompletionRetryResult = ProviderAttemptPlanResult<
  ProviderChoice,
  CompletedNonStreamingAttempt
>;

async function completeWithRetries(args: {
  interaction: InteractionRequest;
  primary: ProviderChoice;
  primaryRetries: number;
  nextChoice?: NextProviderChoice;
  reporter: RoutedRuntimeReporter;
  startedCompletion?: StartedCompletion;
  clientSignal?: AbortSignal;
}): Promise<CompletionRetryResult> {
  return runProviderAttemptPlan({
    primary: args.primary,
    retries: args.primaryRetries,
    primaryInitial: args.startedCompletion,
    isCustomerCanceled: () => customerAbortRequested(args.clientSignal),
    canceledFailure: customerCanceledProviderMessage,
    runAttempt: ({ choice, initial }) => runCompletionAttempt({
      interaction: args.interaction,
      choice,
      reporter: args.reporter,
      startedCompletion: initial,
      clientSignal: args.clientSignal,
    }),
    recordFailedAttempt: ({ choice, attempt, result }) =>
      recordSettledFailure(args.reporter, choice, attempt, result),
    onSubscription: onNextSubscription,
    nextChoice: args.nextChoice,
  });
}

async function runCompletionAttempt(args: {
  interaction: InteractionRequest;
  choice: ProviderChoice;
  reporter: RoutedRuntimeReporter;
  startedCompletion?: StartedCompletion;
  clientSignal?: AbortSignal;
}): Promise<ProviderAttemptResult<CompletedNonStreamingAttempt>> {
  const startedAt = Date.now();
  const started = args.startedCompletion ?? startProviderCompletion({
    interaction: args.interaction,
    execution: args.choice.execution,
    clientSignal: args.clientSignal,
  });
  try {
    const completion = await started.promise;
    if (started.customerAbort.aborted) {
      return customerCanceledAttempt(
        completion.providerLatencyMs,
        args.choice.execution,
        completion.message,
      );
    }
    if (isProviderFailureMessage(completion.message)) {
      return providerFailedAttempt(
        completion.message,
        completion.providerLatencyMs,
        args.choice.execution,
        started.responseCapture,
      );
    }
    noteSubscriptionUsage(args.choice.execution, started.responseCapture);
    if (args.choice.execution.usageContext && hasUsage(completion.message)) {
      await reportRoutingUsage(
        {
          ...args.choice.execution.usageContext,
          startedAt: completion.providerStartedAt,
        },
        completion.message,
      );
    }
    return {
      kind: "succeeded",
      value: { completion, responseCapture: started.responseCapture },
      latencyMs: completion.providerLatencyMs,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    if (
      started.customerAbort.aborted ||
      error instanceof CustomerDisconnectedError
    ) {
      return customerCanceledAttempt(latencyMs, args.choice.execution);
    }
    return providerFailedAttempt(
      scrubProviderMessage(
        providerFailureFromCaught(error),
        args.choice.execution.auth,
      ),
      latencyMs,
      args.choice.execution,
      started.responseCapture,
    );
  }
}

async function settleTerminal(args: {
  reporter: RoutedRuntimeReporter;
  outcome: ReportableProviderOutcome;
  requestId: string;
  routerId?: string;
  reportBarrier?: Promise<unknown>;
}): Promise<void> {
  const terminal = args.reporter.freezeProviderTerminal(args.outcome);
  try {
    await args.reportBarrier;
  } catch (error) {
    captureOperationalError(error, {
      code: "routing_report_barrier_failed",
      requestId: args.requestId,
      routerId: args.routerId,
    });
  }
  terminal.report();
}

async function reportTerminalProviderFailure(args: {
  requestId: string;
  reporter: RoutedRuntimeReporter;
  choice: ProviderChoice;
  attempt: number;
  providerLatencyMs: number;
  providerMessage: Record<string, unknown>;
  reportBarrier?: Promise<unknown>;
  error: unknown;
}): Promise<never> {
  const failure = scrubProviderMessage(
    providerFailureFromTerminal(args.error, args.providerMessage),
    args.choice.execution.auth,
  );
  recordProviderAttempt(
    args.reporter,
    args.choice,
    args.attempt,
    "terminal_error",
    "provider_failed",
    failure,
  );
  await settleTerminal({
    reporter: args.reporter,
    outcome: {
      status: "provider_error",
      message: failure,
      providerLatencyMs: args.providerLatencyMs,
      execution: reportedExecution(args.choice.execution),
    },
    requestId: args.requestId,
    routerId: args.choice.execution.usageContext?.routerId,
    reportBarrier: args.reportBarrier,
  });
  throw args.error;
}

async function reportCustomerCancellation(args: {
  requestId: string;
  reporter: RoutedRuntimeReporter;
  choice: ProviderChoice;
  providerLatencyMs: number;
  providerMessage: Record<string, unknown>;
  reportBarrier?: Promise<unknown>;
}): Promise<never> {
  const usageContext = args.choice.execution.usageContext;
  if (usageContext && hasUsage(args.providerMessage)) {
    await reportRoutingUsage(usageContext, args.providerMessage);
  }
  await settleTerminal({
    reporter: args.reporter,
    outcome: {
      status: "customer_canceled",
      message: args.providerMessage,
      responseBody: null,
      providerLatencyMs: args.providerLatencyMs,
      execution: reportedExecution(args.choice.execution),
    },
    requestId: args.requestId,
    routerId: args.choice.execution.usageContext?.routerId,
    reportBarrier: args.reportBarrier,
  });
  throw new CustomerDisconnectedError();
}

async function throwProviderFailure(args: {
  requestId: string;
  reporter: RoutedRuntimeReporter;
  reportBarrier?: Promise<unknown>;
  result: {
    choice: ProviderChoice;
    failure: Record<string, unknown>;
    latencyMs: number;
  };
}): Promise<never> {
  const { result } = args;
  await settleTerminal({
    reporter: args.reporter,
    outcome: {
      status: "provider_error",
      message: result.failure,
      providerLatencyMs: result.latencyMs,
      execution: reportedExecution(result.choice.execution),
    },
    requestId: args.requestId,
    routerId: result.choice.execution.usageContext?.routerId,
    reportBarrier: args.reportBarrier,
  });
  // The user's computer serving a Dari Link plan went offline before it answered.
  if (providerFailureCode(result.failure) === "link_device_offline") {
    throw linkGrantError("link_device_offline", providerFailureMessage(result.failure));
  }
  const limit = subscriptionUsageLimitFromFailure(result.failure);
  if (limit?.switched === true) {
    // The client's retry is served by the user's next subscription.
    throw new HttpError(
      503,
      subscriptionSwitchedMessage(limit),
      "subscription_switched",
      undefined,
      { "retry-after": "1" },
    );
  }
  if (limit !== null && result.choice.execution.subscriptionLinkGrantId) {
    // A Dari Link app gets the one plan-limit contract, without CLI advice.
    throw linkUnavailableError(plansExhausted([limit.oauthProvider], limit.resetsAt));
  }
  if (limit !== null) {
    const codex = codexUsageLimitError(limit);
    throw new HttpError(
      429,
      subscriptionUsageLimitMessage(limit),
      "subscription_usage_limit",
      undefined,
      { "retry-after": String(retryAfterSeconds(limit)), ...codex?.headers },
      codex?.body,
    );
  }
  // An overflow stays a context error, as hosted Dari's own refusal is when a
  // connected gateway relays it, so the client compacts instead of retrying.
  if (
    isContextOverflow({ ...result.failure, stopReason: "error" } as unknown as AssistantMessage)
    || providerFailureMessage(result.failure).includes("standard-price context range")
  ) {
    throw new HttpError(400, providerFailureMessage(result.failure), "context_length_exceeded");
  }
  const refusal = providerRefusal(result.failure);
  const rejected = credentialRejectionFromFailure(result.failure);
  if (rejected !== null) {
    const accountsUrl = gatewayPlatform().accountsUrl;
    // A Dari Link app's user fixes the key in Dari, not with the CLI.
    const viaLink = result.choice.execution.linkGrantId !== undefined;
    const whose = viaLink ? "the API key this Dari Link grant uses" : "your API key";
    const fix = viaLink
      ? "The user must update it in Dari."
      : accountsUrl ? `Update it at ${accountsUrl}.` : "Update it with `dari accounts`.";
    throw new HttpError(
      502,
      `${providerLabel(rejected.provider)} rejected ${whose} (${rejected.status}): ${sentence(refusal.text)} ${fix}`,
      "provider_credential_rejected",
    );
  }
  // Hosted Dari's refusal (a plan at its limit, a router it cannot serve)
  // reaches the client as hosted worded it.
  const provider = providerLabel(result.choice.execution.provider);
  throw hostedRefusalError(result.failure) ?? new HttpError(
    502,
    `${provider} returned an error${refusal.status === null ? "" : ` (${refusal.status})`}: ${refusal.text}`,
    "provider_execution_failed",
  );
}

export async function prepareStreamingExecution(args: {
  requestId: string;
  interaction: InteractionRequest;
  primary: ProviderChoice;
  primaryRetries: number;
  nextChoice?: NextProviderChoice;
  reporter: RoutedRuntimeReporter;
  startedStream?: StartedStream;
  initialError?: unknown;
  reportBarrier?: Promise<unknown>;
  clientSignal?: AbortSignal;
}): Promise<PreparedStreamExecution> {
  const primaryInitial: InitialStreamAttempt | undefined =
    args.initialError !== undefined
      ? { kind: "error", error: args.initialError }
      : args.startedStream === undefined
        ? undefined
        : { kind: "started", started: args.startedStream };
  const result = await runProviderAttemptPlan({
    primary: args.primary,
    retries: args.primaryRetries,
    primaryInitial,
    isCustomerCanceled: () => customerAbortRequested(args.clientSignal),
    canceledFailure: customerCanceledProviderMessage,
    runAttempt: ({ choice, initial }) => runStreamSetupAttempt({
      interaction: args.interaction,
      choice,
      initial,
      clientSignal: args.clientSignal,
    }),
    recordFailedAttempt: ({ choice, attempt, result }) =>
      recordSettledFailure(args.reporter, choice, attempt, result),
    onSubscription: onNextSubscription,
    nextChoice: args.nextChoice,
  });
  args.reporter.attachServingDecision(result.choice.decision);
  if (result.kind === "customer_canceled") {
    return reportCustomerCancellation({
      requestId: args.requestId,
      reporter: args.reporter,
      choice: result.choice,
      providerLatencyMs: result.latencyMs,
      providerMessage: result.failure,
      reportBarrier: args.reportBarrier,
    });
  }
  if (result.kind === "provider_failed") {
    return throwProviderFailure({
      requestId: args.requestId,
      reporter: args.reporter,
      reportBarrier: args.reportBarrier,
      result,
    });
  }
  return {
    choice: result.choice,
    started: result.value,
    attempt: result.attempt,
    failedSetupLatencyMs: result.latencyMs,
  };
}

type InitialStreamAttempt =
  | { kind: "started"; started: StartedStream }
  | { kind: "error"; error: unknown };

async function runStreamSetupAttempt(args: {
  interaction: InteractionRequest;
  choice: ProviderChoice;
  initial: InitialStreamAttempt | undefined;
  clientSignal?: AbortSignal;
}): Promise<ProviderAttemptResult<StartedStream>> {
  const startedAt = Date.now();
  let started: StartedStream | undefined;
  try {
    if (args.initial?.kind === "error") throw args.initial.error;
    started = args.initial?.kind === "started"
      ? args.initial.started
      : await startProviderStream({
          interaction: args.interaction,
          execution: args.choice.execution,
          clientSignal: args.clientSignal,
        });
    // Prime before committing so connection failures and prompt rejections
    // stay inside the one shared retry state machine.
    const primed = await primeProviderStream(
      started.providerStream.events,
      started.customerAbort,
    );
    if (primed.outcome === "error") {
      started.customerAbort.dispose();
      return providerFailedAttempt(
        scrubProviderMessage(primed.failure, args.choice.execution.auth),
        Date.now() - startedAt,
        args.choice.execution,
        started.responseCapture,
      );
    }
    noteSubscriptionUsage(args.choice.execution, started.responseCapture);
    return {
      kind: "succeeded",
      value: {
        providerStartedMs: started.providerStartedMs,
        providerStream: {
          events: primed.events,
          source: started.providerStream.source,
        },
        customerAbort: started.customerAbort,
        responseCapture: started.responseCapture,
      },
      latencyMs: 0,
    };
  } catch (error) {
    const customerCanceled =
      started?.customerAbort.aborted === true ||
      error instanceof CustomerDisconnectedError;
    started?.customerAbort.dispose();
    if (customerCanceled) {
      return customerCanceledAttempt(
        Date.now() - startedAt,
        args.choice.execution,
      );
    }
    return providerFailedAttempt(
      scrubProviderMessage(
        providerFailureFromCaught(error),
        args.choice.execution.auth,
      ),
      Date.now() - startedAt,
      args.choice.execution,
      started?.responseCapture ?? providerResponseCaptureFromError(error),
    );
  }
}

export async function executeStreaming(args: {
  requestId: string;
  interaction: InteractionRequest;
  choice: ProviderChoice;
  reporter: RoutedRuntimeReporter;
  protocol: RoutedProtocol;
  startedStream: StartedStream;
  attempt: number;
  failedSetupLatencyMs: number;
  reportBarrier?: Promise<unknown>;
  clientSignal?: AbortSignal;
}): Promise<Response> {
  const { execution } = args.choice;
  const started = args.startedStream;
  const requestId = servedRequestId(args.requestId, execution, started.responseCapture);
  if (requestId !== args.requestId) args.reporter.attachHostedRequestId(requestId);
  args.reporter.attachServingDecision(args.choice.decision);
  const observed = observeDeliveredOutput(started.providerStream.events);
  const finalizer = createStreamFinalizer({
    requestId: args.requestId,
    interaction: args.interaction,
    decision: args.choice.decision,
    execution,
    reporter: args.reporter,
    protocol: args.protocol,
    providerLatencyMs: () =>
      args.failedSetupLatencyMs + Date.now() - started.providerStartedMs,
    attempt: args.attempt,
    reportBarrier: args.reportBarrier,
    delivered: observed.delivered,
    source: started.providerStream.source,
    startedAtMs: started.providerStartedMs,
  });
  return new Response(
    args.protocol.streamBody({
      id: requestId,
      model: execution.model,
      routing: args.choice.decision,
      events: observed.events,
      source: started.providerStream.source,
      request: args.interaction,
      conversationId: execution.conversationId,
      private: execution.private,
      clientSignal: args.clientSignal,
      modelCost: (message, failed) => args.reporter.modelCost({
        model: args.choice.decision.selectedModel, reasoning_effort: args.choice.decision.reasoningEffort,
        attempt: args.attempt,
        outcome: failed ? "terminal_error" : "completed",
        billingOutcome: failed ? "provider_failed" : "completed",
        execution: reportedExecution(execution), message,
      }),
      onAbort: () => started.customerAbort.abort(),
      beforeClose: finalizer.beforeResponseClose,
      onFinal: (outcome) => {
        started.customerAbort.dispose();
        trackBackgroundTelemetry(finalizer.afterResponseDetached(outcome));
      },
    }),
    { headers: streamHeaders(execution, requestId) },
  );
}

function streamHeaders(execution: ProviderExecution, requestId: string): Record<string, string> {
  return {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    ...execution.headers,
    "X-Request-Id": requestId,
  };
}

/**
 * The request ID the client is told, in the response and its `X-Request-Id`:
 * this gateway's own, except for a request hosted Dari served. Hosted logs
 * that one under the ID it answered with, and Activity finds it only by that.
 */
function servedRequestId(
  requestId: string,
  execution: ProviderExecution,
  capture: ProviderResponseCapture | undefined,
): string {
  if (execution.provider !== HOSTED_DARI_PROVIDER) return requestId;
  return capture?.succeeded?.get("x-request-id")?.trim() || requestId;
}

function customerAbortRequested(
  clientSignal: AbortSignal | undefined,
): boolean {
  // A disconnected client never starts new paid work that nobody can receive.
  return clientSignal?.aborted === true;
}

function recordProviderAttempt(
  reporter: RoutedRuntimeReporter,
  choice: ProviderChoice,
  attempt: number,
  outcome: "completed" | "error" | "terminal_error" | "canceled",
  billingOutcome: "completed" | "provider_failed" | "customer_canceled",
  message: Record<string, unknown>,
): void {
  reporter.recordProviderAttempt({
    model: choice.decision.selectedModel,
    reasoning_effort: choice.decision.reasoningEffort,
    attempt,
    outcome,
    execution: reportedExecution(choice.execution),
    message,
    billingOutcome,
  });
}

function recordSettledFailure(
  reporter: RoutedRuntimeReporter,
  choice: ProviderChoice,
  attempt: number,
  result: ProviderAttemptFailure,
): void {
  recordProviderAttempt(
    reporter,
    choice,
    attempt,
    result.kind === "customer_canceled" ? "canceled" : "error",
    result.kind,
    result.message,
  );
}

async function providerFailedAttempt(
  message: Record<string, unknown>,
  latencyMs: number,
  execution: ProviderExecution,
  responseCapture: ProviderResponseCapture | undefined,
): Promise<ProviderAttemptFailure> {
  // A plan on a user's computer that went offline: the model's next candidate
  // serves, and the computer is not tried again.
  const offline = execution.provider === HOSTED_DARI_PROVIDER
    ? failureWithDeviceOffline(message, responseCapture)
    : undefined;
  if (offline !== undefined) {
    return { kind: "provider_failed", message: offline, latencyMs, retryable: false, failover: true };
  }
  const detected = detectSubscriptionUsageLimit({
    provider: execution.provider,
    keySource: execution.providerKeySource,
    model: execution.model,
    captured: responseCapture?.last,
    failure: message,
  });
  const status = responseCapture?.last?.status;
  // A plan retried on its refreshed sign-in and refused again: the refresh did
  // not help. Its usage report was read a moment ago, at most once a minute,
  // so the refusal itself holds the plan.
  if (detected === null && execution.subscriptionRefreshed && (status === 401 || status === 403)) {
    return await signInRefusedAttempt(message, latencyMs, execution, status);
  }
  // A ChatGPT plan's failure no rule recognized: its usage report says
  // whether ChatGPT refuses the plan's sign-in or the plan is spent, and
  // refreshes the usage shown for it either way.
  const reading = detected === null ? await codexPlanAfterFailure(execution) : null;
  if (reading?.signInRefused === true) {
    return await signInRefusedAttempt(message, latencyMs, execution, status ?? reading.status);
  }
  const spent: SubscriptionUsageLimit | null = reading?.signInRefused === false && reading.spentUntil !== null
    ? { oauthProvider: "openai_codex", resetsAt: reading.spentUntil, reason: "ChatGPT usage limit reached." }
    : null;
  const found = detected ?? spent;
  if (found === null) {
    if (execution.providerKeySource === "subscription") logUnclassifiedFailure(execution, message, responseCapture);
    // The customer's own key was refused: theirs to fix, not a gateway fault.
    const rejected = execution.providerKeySource === "user" && (status === 401 || status === 403);
    // A plan or saved key that is refused cannot serve; the model's next
    // candidate (such as Dari's managed key) may. A refused token is not a
    // usage limit, so nothing is held.
    const planRefused = execution.providerKeySource === "subscription" && (status === 401 || status === 403);
    // The user's own key ran out (rate limit or quota): Dari's key may serve.
    const keyLimited = execution.providerKeySource === "user" && status === 429;
    return {
      kind: "provider_failed",
      message: rejected
        ? failureWithCredentialRejection(message, { provider: execution.provider, status })
        : execution.provider === HOSTED_DARI_PROVIDER
          ? failureWithHostedRefusal(message, responseCapture?.last)
          : failureWithStatus(message, status),
      latencyMs,
      retryable: !isPromptPolicyRejection(message),
      ...(planRefused || rejected || keyLimited ? { failover: true as const } : {}),
    };
  }
  const limit = detected !== null && servedByCodexBackend(execution) && detected.model === undefined
      && execution.subscriptionUserId !== undefined
    ? await withCodexModelLimit(detected, execution)
    : found;
  // Retrying an exhausted plan cannot succeed. The platform learns about it
  // before this request returns so the next resolve already serves the
  // user's next subscription, or the model's API credential when the router
  // allows subscription API fallback for it. A model limit holds only that
  // model on this plan; other plans may still serve it.
  const switched = execution.subscriptionUserId !== undefined
    && await holdSubscription({
      userId: execution.subscriptionUserId,
      credentialId: execution.subscriptionCredentialId,
      limit,
      sources: execution.subscriptionSources ?? [],
      resetMinHours: execution.subscriptionResetMinHours ?? DEFAULT_RESET_MIN_HOURS,
      ...(execution.subscriptionLinkGrantId ? { linkGrantId: execution.subscriptionLinkGrantId } : {}),
    });
  // Nothing reached the client yet, so the same request is retried on the
  // next plan of this kind with quota for this model, including
  // model-specific limits; with none, on the model's next candidate.
  const nextSubscription = switched
    ? await nextSubscriptionFor(execution)
    : undefined;
  return {
    kind: "provider_failed",
    message: failureWithSubscriptionUsageLimit(message, { ...limit, switched }),
    latencyMs,
    retryable: false,
    ...(nextSubscription === undefined ? { failover: true as const } : { nextSubscription }),
  };
}

// The provider call was in flight, so the prompt was paid for. A completion
// that returned before the abort was observed carries exact usage; otherwise
// the prompt is estimated and nothing was delivered. A usage object with no
// tokens at all is the SDK's placeholder for an interrupted call, not a
// measurement, so it falls back to the estimate too.
function customerCanceledAttempt(
  latencyMs: number,
  execution: ProviderExecution,
  completed?: Record<string, unknown>,
): ProviderAttemptFailure {
  const exactUsage =
    completed !== undefined && hasUsage(completed) && usageHasTokens(completed.usage)
      ? (completed.usage as Record<string, unknown>)
      : null;
  return {
    kind: "customer_canceled",
    message: customerCanceledProviderMessage(
      exactUsage ??
        estimatedCancelUsage({
          pricing: execution.pricing,
          promptEstimate: execution.promptEstimate,
          delivered: NO_DELIVERED_OUTPUT,
        }),
      typeof completed?.responseId === "string" ? completed.responseId : undefined,
    ),
    latencyMs,
    retryable: false,
  };
}

function hasUsage(message: Record<string, unknown>): boolean {
  return (
    typeof message.usage === "object" &&
    message.usage !== null &&
    !Array.isArray(message.usage)
  );
}

function usageHasTokens(usage: unknown): boolean {
  if (typeof usage !== "object" || usage === null) return false;
  const counts = usage as Record<string, unknown>;
  return ["input", "output", "cacheRead", "cacheWrite"].some((key) => {
    const value = counts[key];
    return typeof value === "number" && Number.isFinite(value) && value > 0;
  });
}

// Codex's WebSocket transport carries no headers, and a refusal over HTTP may
// carry none of the per-limit families, so the usage report tells whether the
// plan or only this model's own cap is spent. Unknown keeps the plan hold.
// A ChatGPT plan on the Codex backend (hosted Dari's), whose usage report
// names each limit; a plan on Sign in with ChatGPT has no such report.
function servedByCodexBackend(execution: ProviderExecution): boolean {
  return execution.providerKeySource === "subscription" && execution.config?.api === "openai-codex-responses";
}

async function withCodexModelLimit(
  limit: SubscriptionUsageLimit,
  execution: ProviderExecution,
): Promise<SubscriptionUsageLimit> {
  try {
    const resetsAt = await readCodexModelLimitReset({
      accessToken: execution.apiKey,
      baseUrl: execution.endpoint?.baseUrl ?? execution.config?.base_url ?? undefined,
    });
    if (resetsAt === null) return limit;
    return { ...limit, model: execution.model, resetsAt, reason: `ChatGPT usage limit for ${execution.model} reached.` };
  } catch (error) {
    console.error("codex usage report for a usage limit failed", error);
    return limit;
  }
}

// A subscription failure no rule recognizes may be a usage limit in a shape
// not seen yet (a new per-model cap), or a plan that stopped serving for
// another reason. Log what identifies it, never content or tokens.
function logUnclassifiedFailure(
  execution: ProviderExecution,
  message: Record<string, unknown>,
  responseCapture: ProviderResponseCapture | undefined,
): void {
  const captured = responseCapture?.last;
  // Claude Code's per-minute limit, a known transient refusal.
  if (captured?.headers.get("anthropic-ratelimit-unified-status")?.startsWith("allowed")) return;
  const headers: Record<string, string> = {};
  captured?.headers.forEach((value, name) => {
    if (/ratelimit|rate-limit|used-percent|reset|retry-after|limit-name/i.test(name)) headers[name] = value;
  });
  console.warn("unclassified subscription failure", JSON.stringify({
    provider: execution.provider,
    model: execution.model,
    credential_id: execution.subscriptionCredentialId ?? null,
    status: captured?.status ?? null,
    headers,
    // Scrubbed whole first, so no cut leaves part of a credential behind.
    body: String(scrubSecretValues(captured?.bodyText ?? providerFailureMessage(message), providerSecrets(execution.auth))).slice(0, 500),
  }));
}

// How long a plan whose sign-in ChatGPT refused sits out before it is tried
// again; signing in again lets it serve at its next try.
const SIGN_IN_REFUSED_HOLD_MS = 10 * 60_000;

// A ChatGPT plan's usage report after a call on it failed for a reason no
// rule recognized; null for any other plan, or when not read.
async function codexPlanAfterFailure(execution: ProviderExecution): Promise<CodexPlanReading | null> {
  const credentialId = execution.subscriptionCredentialId;
  if (!servedByCodexBackend(execution) || credentialId === undefined) return null;
  const reading = await readCodexPlanAfterFailure({
    credentialId,
    accessToken: execution.apiKey,
    baseUrl: execution.endpoint?.baseUrl ?? execution.config?.base_url ?? undefined,
  });
  if (reading?.signInRefused === false && reading.usage !== null) recordUsage(execution, Promise.resolve(reading.usage));
  return reading;
}

// ChatGPT refused the plan's sign-in. A platform that keeps the sign-in
// refreshes it, and the request is retried on the new token. Otherwise the
// plan is held a while, so the user's next plan of this kind serves this
// request and the ones after it, and logged so the owner learns to sign in again.
async function signInRefusedAttempt(
  message: Record<string, unknown>,
  latencyMs: number,
  execution: ProviderExecution,
  status: number,
): Promise<ProviderAttemptFailure> {
  console.warn("subscription sign-in refused", JSON.stringify({
    provider: execution.provider,
    model: execution.model,
    credential_id: execution.subscriptionCredentialId ?? null,
    status,
  }));
  const switched = execution.subscriptionUserId !== undefined
    && await holdSubscription({
      userId: execution.subscriptionUserId,
      credentialId: execution.subscriptionCredentialId,
      limit: {
        oauthProvider: "openai_codex",
        resetsAt: new Date(Date.now() + SIGN_IN_REFUSED_HOLD_MS),
        reason: "ChatGPT refused this plan's sign-in. Sign in to it again.",
      },
      sources: execution.subscriptionSources ?? [],
      resetMinHours: execution.subscriptionResetMinHours ?? DEFAULT_RESET_MIN_HOURS,
      ...(execution.subscriptionLinkGrantId ? { linkGrantId: execution.subscriptionLinkGrantId } : {}),
      signInRefused: true,
      refusedTokenSha256: createHash("sha256").update(execution.apiKey).digest("hex"),
    });
  // A plan already retried on a refreshed sign-in is not retried on another.
  const nextSubscription = switched
    ? await nextSubscriptionFor(execution, { refreshed: execution.subscriptionRefreshed !== true })
    : undefined;
  return {
    kind: "provider_failed",
    message: failureWithStatus(message, status),
    latencyMs,
    retryable: false,
    ...(nextSubscription === undefined ? { failover: true as const } : { nextSubscription }),
  };
}

function isPromptPolicyRejection(message: Record<string, unknown>): boolean {
  const text = providerFailureMessage(message).toLowerCase();
  return text.includes("invalid prompt") && text.includes("usage policy");
}

// The plan that serves this conversation after its plan was held, or
// undefined when the platform names none. A failure leaves the request to
// fail as before. `refreshed`: the platform may have refreshed this plan's
// sign-in instead of holding it, so the same plan serves on its new token.
async function nextSubscriptionFor(
  execution: ProviderExecution,
  options: { refreshed?: boolean } = {},
): Promise<NextSubscription | undefined> {
  const platform = gatewayPlatform();
  if (platform.nextSubscription === undefined || execution.subscriptionUserId === undefined) return undefined;
  try {
    const next = await platform.nextSubscription({
      userId: execution.subscriptionUserId,
      provider: execution.provider,
      model: execution.model,
      conversationId: execution.conversationId,
      ...(execution.subscriptionLinkGrantId ? { linkGrantId: execution.subscriptionLinkGrantId } : {}),
      ...(options.refreshed && execution.subscriptionCredentialId !== undefined
        ? { refreshedCredentialId: execution.subscriptionCredentialId }
        : {}),
    });
    if (next === undefined || next.credentialId !== execution.subscriptionCredentialId) return next;
    // Never retry a held credential, even if a stale lookup returns it.
    return options.refreshed && next.apiKey !== execution.apiKey ? next : undefined;
  } catch (error) {
    console.error("next subscription lookup failed", error);
    captureOperationalError(error, { code: "next_subscription_lookup_failed" });
    return undefined;
  }
}

// The same choice served by another of the user's plans, or by the same plan
// on its refreshed sign-in.
function onNextSubscription(choice: ProviderChoice, next: NextSubscription): ProviderChoice {
  const { subscriptionRefreshed: _, ...execution } = choice.execution;
  const samePlan = next.credentialId === execution.subscriptionCredentialId;
  return {
    ...choice,
    execution: {
      ...execution,
      ...(samePlan ? { subscriptionRefreshed: true as const } : {}),
      apiKey: next.apiKey,
      auth: { type: "bearer", apiKey: next.apiKey },
      subscriptionCredentialId: next.credentialId,
      // The same plan on a new token keeps the names it had.
      subscriptionAccount: next.account ?? (samePlan ? execution.subscriptionAccount : undefined),
      subscriptionAccountId: next.accountId ?? (samePlan ? execution.subscriptionAccountId : undefined),
    },
  };
}

// A served subscription request reports the plan's remaining quota; record
// it without waiting, and never fail the request over it.
function noteSubscriptionUsage(
  execution: ProviderExecution,
  responseCapture: ProviderResponseCapture | undefined,
): void {
  const credentialId = execution.subscriptionCredentialId;
  if (
    gatewayPlatform().recordSubscriptionUsage === undefined
    || execution.subscriptionUserId === undefined || credentialId === undefined
  ) {
    return;
  }
  const headers = responseCapture?.succeeded;
  const fromHeaders = headers === undefined
    ? null
    : subscriptionUsageFromHeaders(execution.provider, execution.providerKeySource, headers);
  const oauthProvider = subscriptionOAuthProviderFor(execution.provider, execution.providerKeySource);
  // Codex's WebSocket transport carries no headers; its usage report does.
  // Muse Code's usage is the last event of its stream.
  const usage = fromHeaders !== null
    ? Promise.resolve(fromHeaders)
    : servedByCodexBackend(execution)
      ? readCodexUsage({
        credentialId,
        accessToken: execution.apiKey,
        baseUrl: execution.endpoint?.baseUrl ?? execution.config?.base_url ?? undefined,
      })
      : oauthProvider === "meta_muse" && responseCapture !== undefined
        ? responseCapture.streamedSubscriptionUsage.then((snapshot) => museSubscriptionUsage(snapshot, new Date()))
        : Promise.resolve(null);
  recordUsage(execution, usage);
}

// Record a plan's reported usage without waiting; never fails the request.
function recordUsage(execution: ProviderExecution, usage: Promise<SubscriptionUsage | null>): void {
  const platform = gatewayPlatform();
  const userId = execution.subscriptionUserId;
  const credentialId = execution.subscriptionCredentialId;
  if (platform.recordSubscriptionUsage === undefined || userId === undefined || credentialId === undefined) return;
  const record = platform.recordSubscriptionUsage.bind(platform);
  usage
    .then((reported) => reported === null ? undefined : record({ userId, credentialId, usage: reported }))
    .catch((error: unknown) => {
      console.error("subscription usage record failed", error);
      captureOperationalError(error, { code: "subscription_usage_record_failed" });
    });
}

// Never fails the request: the provider already refused. Resolves whether
// another subscription now serves.
async function holdSubscription(hold: SubscriptionHold): Promise<boolean> {
  const platform = gatewayPlatform();
  if (platform.markSubscriptionUnavailable === undefined) return false;
  try {
    return await platform.markSubscriptionUnavailable(hold);
  } catch (error) {
    console.error("subscription-unavailable write failed", error);
    captureOperationalError(error, { code: "subscription_unavailable_ingest_failed" });
    return false;
  }
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
