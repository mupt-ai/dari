// Reporting of served routing requests to the platform: the request record
// and the prefix-state write the next turn resolves. Most callers
// fire-and-forget; streams hold their terminal marker on the prefix-state
// write so the immediate next turn can see next_model. Reporting failures are
// always logged and swallowed.

import { linkRequestRecorded, linkRequestStarted } from "../link/in_flight.js";
import {
  selectPrefixHit,
  type CandidateCostEstimate,
  type CandidatePruningAudit,
  type ChainHits,
  type PrefixHit,
  type PricingLookup,
  type RoutingCandidate,
  type RoutingDecision,
  type RoutingStrategy,
} from "@mupt-ai/dari-router/policy-engine";
import type { ImageCapabilityPrunedModel } from "../context/routing_context.js";
import { errorCode } from "../http/errors.js";
import { executionProviderForModel, keySourceForModel } from "../models/execution_provider.js";
import {
  isBackgroundRequest,
  type InteractionRequest,
  type InteractionUsage,
  type ProviderIdentity,
} from "../interaction/types.js";
import { captureOperationalError } from "../observability/errors.js";
import {
  gatewayPlatform,
  type GatewayPlatform,
  type RequestAccounting,
  type RequestRecord,
  type RequestRecordRouter,
  type RequestTags,
} from "../platform/platform.js";
import type {
  ProviderAttemptRecord,
  ProviderAttemptReport,
  FrozenProviderTerminal,
  ReportableProviderOutcome,
} from "../runtime/runtime_reporter.js";
import {
  selectorTraceFromError,
  type SelectorRun,
  type SelectorTrace,
} from "../strategies/routing.js";
import type { ClientHarness, ResolvedRouter } from "../types.js";
import type { HarnessConversationIdentity } from "../runtime/harness_identity/index.js";
import { trackBackgroundTelemetry } from "./background.js";
import { modelCost } from "./model_cost.js";
import {
  routingBillingProviderAttemptFacts,
  type RoutingBillingFinalization,
  type RoutingBillingFinalizationPayload,
  type RoutingBillingProviderAttemptFacts,
} from "./billing_finalization.js";
import { estimateBenchmarkReplay } from "./benchmark_replay.js";
import { extractInteractionObservability } from "./requests/interaction_observability.js";
import {
  costString,
  finiteNumber,
  isRecord,
  tokenCount,
} from "./ingest_values.js";
import {
  buildCompletedPrefixHit,
  leaseCountdownForPrefix,
  prefixEntryForIngest,
  reportPrefixState,
} from "./prefix_state.js";
import { subscriptionUsageLimitFromFailure } from "../providers/subscription_limits.js";
import { credentialRejectionFromFailure, providerFailureCode } from "../runtime/provider_stream_outcome.js";
import { scrubSecrets } from "./scrub.js";
import { encodeRetainedInteractionRequest } from "./requests/retained_interaction_request.js";
import { toolResultObservations, toolSkillEvents } from "./tools/observations.js";
import { gitEvents } from "./tools/git_events.js";

// The decision's candidate_pruning audit: core cache-aware pruning, extended
// with models excluded up front for missing hard capabilities (image input).
// Capability exclusions stand alone when core strategy resolution produced no
// pruning audit (custom routing without a usable config).
export type ReportedCandidatePruning =
  | (CandidatePruningAudit & {
      capability_pruned_models?: ImageCapabilityPrunedModel[];
    })
  | { capability_pruned_models: ImageCapabilityPrunedModel[] };

type ReportOutcome = (ReportableProviderOutcome | {
  status: "provider_error" | "selector_error";
  message?: never;
  execution?: never;
  providerLatencyMs?: never;
}) & {
  errorCode?: string;
  errorMessage?: string;
};

// Log pipelines commonly cap entries at 256 KB and split longer stdout lines
// into fragments; one guard keeps pathological provider errors
// (request-payload echoes) from mangling log entries.
const LOG_TEXT_MAX_CHARS = 64 * 1024;

// Upper bound on how long a response's terminal marker waits for the
// prefix-state write. The write is one small intra-region round trip
// (tens of milliseconds typical); the cap only matters when the platform is
// degraded, where closing the stream on time and letting the full report
// carry the entry is the right trade.
const PREFIX_STATE_WRITE_WAIT_MS = 1500;

function guardedLogText(text: string): string {
  const scrubbed = scrubSecrets(text);
  return scrubbed.length > LOG_TEXT_MAX_CHARS
    ? `${scrubbed.slice(0, LOG_TEXT_MAX_CHARS)}…[truncated]`
    : scrubbed;
}

export class RequestReporter {
  private selectorRun: SelectorRun | null = null;
  private selectorTrace: SelectorTrace | null = null;
  private adoptedSelectorOutput: {
    outputText: string | null;
    reason: string;
    candidates: readonly { model: string; reasoningEffort: string }[];
  } | null = null;
  private selectorOutputAccepted = false;
  private decision: RoutingDecision | null = null;
  private nextDecision: RoutingDecision | null = null;
  private providerAttempts: ProviderAttemptReport[] = [];
  private billingProviderAttempts: RoutingBillingProviderAttemptFacts[] = [];
  private decisionDetails: Record<string, unknown> = {};
  private hostedRequestId: string | null = null;
  private reported = false;
  private terminal: FrozenProviderTerminal | null = null;
  private prefixStatePromise: Promise<unknown> | null = null;

  constructor(
    private readonly args: {
      requestId: string;
      clientRequestId: string | null;
      tags: RequestTags;
      credentials: ResolvedRouter;
      routerId: string;
      interaction: InteractionRequest;
      clientHarness?: ClientHarness;
      harnessConversationIdentity?: HarnessConversationIdentity;
      leaseDepth: number;
      providerBlockDepthFor: (model: string) => number;
      zdr: boolean;
      strategy: RoutingStrategy;
      receivedAt: Date;
      startedMs: number;
      conversationId: string;
      isNewConversation: boolean;
      agentSessionId?: string;
      // Depth of the identity hit that recovered conversationId; null when
      // this turn started a fresh conversation.
      identityMatchDepth: number | null;
      identityHit?: PrefixHit;
      hits: ChainHits;
      costEstimates: CandidateCostEstimate[];
      // The model and reasoning pairs this request could be routed to.
      candidates: readonly RoutingCandidate[];
      // The session pin this request routed under, when the router pins.
      sessionPinKey?: string;
      // Cache-aware selector-candidate pruning outcome, plus any pre-strategy
      // capability exclusions. Null when custom routing configuration cannot
      // produce candidates.
      pruning: ReportedCandidatePruning | null;
      pricing: PricingLookup | null;
      chainByModel: ReadonlyMap<string, string[]>;
      // The request's loose (client-durable) chain for the entry's loose
      // hash tier.
      looseChain: readonly string[];
      targetsByModel: ReadonlyMap<string, ProviderIdentity>;
      fingerprints: { tool_choice_fp: string; response_format_fp: string };
      billingFinalization: RoutingBillingFinalization;
    }
  ) {
    // A Dari Link request counts as unrecorded from here until it is sent.
    if (args.credentials.link_grant_id) linkRequestStarted(args.credentials.link_grant_id, args.requestId, args.receivedAt);
  }

  attachSelectorRun(run: SelectorRun): void {
    this.attachSpeculativeSelectorRun(run, run.decision);
  }

  attachSpeculativeSelectorRun(run: SelectorRun, servingDecision: RoutingDecision): void {
    this.selectorRun = run;
    this.selectorTrace = run;
    this.selectorOutputAccepted = true;
    this.decision = servingDecision;
    this.nextDecision = run.decision;
  }

  // Speculative execution can begin before a selector run; its serving
  // decision drives selected-model attribution, prefix entries, and errors.
  attachDecision(decision: RoutingDecision): void {
    this.decision = decision;
    this.nextDecision = decision;
  }

  attachServingDecision(decision: RoutingDecision): void {
    this.decision = decision;
  }

  // Hosted Dari served this request, and logs it under this ID.
  attachHostedRequestId(requestId: string): void {
    this.hostedRequestId = requestId;
  }

  recordProviderAttempt(attempt: ProviderAttemptRecord): void {
    const { execution, message, billingOutcome, ...audit } = attempt;
    this.providerAttempts.push(audit);
    this.billingProviderAttempts.push(this.billingFacts(attempt));
  }

  modelCost(attempt?: ProviderAttemptRecord): number | null {
    return modelCost(attempt ? [...this.billingProviderAttempts, this.billingFacts(attempt)] : this.billingProviderAttempts);
  }

  private billingFacts({ execution, message, attempt, billingOutcome }: ProviderAttemptRecord): RoutingBillingProviderAttemptFacts {
    return routingBillingProviderAttemptFacts({
      provider: execution.provider, model: execution.model,
      providerKeySource: execution.providerKeySource, attempt, outcome: billingOutcome,
      providerMessage: message, usage: isRecord(message.usage) ? message.usage : null,
      providerPricingKnown: this.pricingKnown(execution.model),
    });
  }

  // Strategy-specific audit data (e.g. custom-rule drops and cache-aware
  // pruning) merged into the logged decision_details next to the strategy.
  attachAdoptedSelectorOutput(adopted: {
    outputText: string | null;
    reason: string;
    candidates: readonly { model: string; reasoningEffort: string }[];
  }): void {
    this.adoptedSelectorOutput = adopted;
  }

  attachDecisionDetails(details: Record<string, unknown>): void {
    this.decisionDetails = { ...this.decisionDetails, ...details };
  }

  // Resolves once this turn's prefix-state write has settled (committed,
  // failed, or timed out). Stream serializers hold the response's terminal
  // marker on this so the immediate next turn always resolves the entry;
  // the cap bounds the worst-case close delay, and the full report remains
  // the fallback writer whenever the fast write loses.
  waitForPrefixEntryWrite(): Promise<void> {
    const pending = this.prefixStatePromise;
    if (!pending) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(), PREFIX_STATE_WRITE_WAIT_MS);
      void pending.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        () => {
          clearTimeout(timer);
          resolve();
        },
      );
    });
  }

  freezeProviderTerminal(args: ReportableProviderOutcome): FrozenProviderTerminal {
    if (args.status === "completed") return this.freezeTerminal(args);
    if (args.status === "customer_canceled") {
      return this.freezeTerminal({ ...args, errorCode: "client_disconnected" });
    }
    const { message } = args;
    return this.freezeTerminal({
      ...args,
      errorCode: subscriptionUsageLimitFromFailure(message) !== null
        ? "subscription_usage_limit"
        : credentialRejectionFromFailure(message) !== null
          ? "provider_credential_rejected"
          : providerFailureCode(message),
      errorMessage: typeof message.errorMessage === "string" ? message.errorMessage : undefined,
    });
  }

  reportSelectorFailure(error: unknown): void {
    this.attachFailedSelectorTrace(error);
  }

  // Catch-all for errors that escape the request handler after resolution
  // (missing provider key, thrown provider calls). send() is idempotent, so
  // paths that already reported are unaffected.
  freezeFailure(error: unknown): FrozenProviderTerminal {
    this.attachFailedSelectorTrace(error);
    if (this.terminal !== null) return this.terminal;
    return this.freezeTerminal({
      status: this.decision ? "provider_error" : "selector_error",
      errorCode: errorCode(error, "internal_error"),
      errorMessage: error instanceof Error && error.message ? error.message : undefined,
    });
  }

  private attachFailedSelectorTrace(error: unknown): void {
    const selectorTrace = selectorTraceFromError(error);
    if (!selectorTrace) return;
    this.selectorTrace = selectorTrace;
    this.selectorOutputAccepted = false;
  }

  private pricingKnown(model: string): boolean {
    try {
      return this.args.pricing?.(model) != null;
    } catch {
      return false;
    }
  }

  private freezeTerminal(outcome: ReportOutcome): FrozenProviderTerminal {
    if (this.terminal !== null) return this.terminal;
    const usage = outcome.status === "completed"
      ? outcome.output.usage
      : isRecord(outcome.message?.usage) ? outcome.message.usage : null;
    const benchmarkReplay = estimateBenchmarkReplay({
      enabledModels: this.args.credentials.enabled_models,
      modelPrices: this.args.credentials.model_prices ?? {},
      executionProvider: (model) =>
        executionProviderForModel(this.args.credentials, model),
      priorHit: this.args.identityHit,
      receivedAtMs: this.args.receivedAt.getTime(),
      promptTokens:
        (tokenCount(usage?.input) ?? 0) +
        (tokenCount(usage?.cacheRead) ?? 0) +
        (tokenCount(usage?.cacheWrite) ?? 0),
      outputTokens: tokenCount(usage?.output) ?? 0,
    });
    const billing = this.args.billingFinalization.freeze(
      outcome.status === "provider_error" || outcome.status === "selector_error"
        ? "provider_failed"
        : outcome.status,
      this.billingProviderAttempts,
      usage === null ? null : benchmarkReplay.costUsd,
    ).readPayload();
    this.terminal = { report: () => this.send(outcome, usage, billing, benchmarkReplay) };
    return this.terminal;
  }

  private send(
    outcome: ReportOutcome,
    usage: InteractionUsage | Record<string, unknown> | null,
    billing: RoutingBillingFinalizationPayload,
    benchmarkReplay: ReturnType<typeof estimateBenchmarkReplay>,
  ): void {
    if (this.reported) return;
    this.reported = true;
    try {
      const a = this.args;
      const status = outcome.status === "customer_canceled" ? "aborted" : outcome.status;
      if (status !== "completed" && status !== "aborted") {
        // Provider errors can echo request content; logs are outside the
        // ingest boundary's content scrub, so only the code is logged.
        console.error(
          "routing request failed",
          JSON.stringify({
            request_id: a.requestId,
            router_id: a.routerId,
            status,
            error_code: outcome.errorCode ?? null,
          })
        );
      }
      const selectorTrace = this.selectorTrace;
      const decision = this.decision;
      const selectedModel = outcome.execution?.model ?? decision?.selectedModel ?? null;
      const reasoningBucket = decision?.reasoningEffort ?? null;
      const nextModel = this.nextDecision?.selectedModel ?? selectedModel;
      const nextReasoningEffort = this.nextDecision?.reasoningEffort ?? reasoningBucket;
      const selectedProvider = outcome.execution?.provider ?? (selectedModel
        ? executionProviderForModel(a.credentials, selectedModel)
        : null);
      const keySource = outcome.execution?.providerKeySource ?? (selectedModel
        ? keySourceForModel(a.credentials, selectedModel)
        : null);
      const selectedEstimate = a.costEstimates.find(
        (item) =>
          item.model === selectedModel &&
          item.reasoning_effort === reasoningBucket,
      );
      const { message: providerMessage } = outcome;
      const stopReason = outcome.status === "completed" ? outcome.output.stopReason : providerMessage?.stopReason;
      const pricingKnown = selectedModel ? this.pricingKnown(selectedModel) : null;
      const costSource = usage?.costSource === "provider"
        ? "provider"
        : pricingKnown === true ? "pricing" : null;
      const costUsd = costSource === null || !isRecord(usage?.cost) ? null : finiteNumber(usage.cost.total);
      const subscriptionCredentialId = keySource === "subscription" ? outcome.execution?.subscriptionCredentialId : undefined;
      // A Dari Link request's usage is readable back by its app, and its cost
      // counts toward the plan or key that served it (a plan's at API prices).
      const link = a.credentials.link_grant_id
        ? {
            grantId: a.credentials.link_grant_id,
            appId: a.credentials.link_app_id ?? null,
            thinking: outcome.execution?.thinkingLevel ?? reasoningBucket,
            costUsd,
            credentialId: keySource === "subscription"
              ? subscriptionCredentialId ?? null
              : selectedProvider ? a.credentials.link_key_credential_ids?.[selectedProvider] ?? null : null,
          }
        : undefined;
      const selectorModel = selectorTrace?.selectorModel ?? (this.adoptedSelectorOutput ? "grpo-policy" : null);
      const common = {
        request_id: a.requestId,
        organization_id: a.credentials.organization_id,
        router_id: a.routerId,
        api_key_id: a.credentials.api_key_id,
        source_protocol: a.interaction.activitySourceProtocol ?? a.interaction.sourceProtocol,
        stream: a.interaction.stream,
        status,
        selected_model: selectedModel,
        selected_provider: selectedProvider,
        provider_key_source: keySource,
        message_count: 0,
      } as const;
      const accounting = {
        ...common,
        attributed_user_id: a.credentials.attributed_user_id,
        received_at: a.receivedAt.toISOString(),
        completed_at: billing.finalized_at,
        billing_terminal_outcome: billing.terminal_outcome,
        billing_provider_attempts: billing.provider_attempts,
        // The ingest contract requires these even without a transcript.
        zdr: true,
        has_tools: false,
        selector: selectorModel === null ? null : { selector_model: selectorModel, candidate_models: [] },
        decision_details: {
          decision_source: this.decisionDetails.decision_source,
          selector_policy_bypass: this.decisionDetails.selector_policy_bypass,
        },
        provider_call:
          selectedModel && selectedProvider && providerMessage
            ? {
                stop_reason: typeof stopReason === "string" ? stopReason : null,
                usage: usageIngest(usage, pricingKnown === true),
              }
            : null,
        benchmark_replay_cost_usd: billing.benchmark_replay_cost_usd,
        ...(link === undefined
          ? {}
          : {
              link: {
                grant_id: link.grantId,
                thinking: link.thinking,
                tags: a.tags,
                cost_usd: link.costUsd,
                credential_id: link.credentialId,
              },
            }),
      };

      const record: RequestAccounting = {
        ...(link === undefined ? {} : { link }),
        ...(subscriptionCredentialId === undefined ? {} : { subscriptionCredentialId }),
        private: a.credentials.private === true,
        row: accounting,
        summary: {
          ...common,
          request_kind: "other",
          error_code: outcome.errorCode ?? null,
          strategy: a.strategy,
          selected_reasoning_effort: reasoningBucket,
          next_model: nextModel,
          next_reasoning_effort: nextReasoningEffort,
          tool_count: 0,
          candidate_count: a.costEstimates.length,
          provider_attempt_count: this.providerAttempts.length,
          prefix_match_depth: a.identityMatchDepth ?? a.hits.deepest?.depth ?? null,
          prefix_warm_tokens: selectedEstimate?.warm_tokens ?? null,
          selector_latency_ms: selectorTrace?.latencyMs ?? null,
          provider_latency_ms: outcome.providerLatencyMs ?? null,
          total_latency_ms: Date.now() - a.startedMs,
          input_tokens: tokenCount(usage?.input),
          cache_read_tokens: tokenCount(usage?.cacheRead),
          cache_write_tokens: tokenCount(usage?.cacheWrite),
          output_tokens: tokenCount(usage?.output),
          total_tokens: tokenCount(usage?.totalTokens),
          total_cost_usd: costUsd,
          ...(typeof usage?.servedModel === "string" ? { served_model: usage.servedModel } : {}),
          cost_source: costSource,
          pricing_known: pricingKnown,
        },
        tags: a.tags,
      };

      const platform = gatewayPlatform();
      if (record.private || a.zdr || platform.requestHistory === false) {
        return this.recordAccounting(platform, record);
      }
      // Fall back only on assembly failure. A throwing sink may already have settled.
      let report: RequestRecord;
      try {
        report = this.withHistory(record, outcome, benchmarkReplay, usage !== null);
      } catch (error) {
        this.recordAccounting(platform, record);
        throw error;
      }
      platform.recordRequest(report);
    } catch (error) {
      console.error("routing report assembly failed");
      captureOperationalError(error, {
        code: "routing_report_assembly_failed",
        requestId: this.args.requestId,
        routerId: this.args.routerId,
      });
    } finally {
      const grantId = this.args.credentials.link_grant_id;
      if (grantId) linkRequestRecorded(grantId, this.args.requestId);
    }
  }

  private recordAccounting(platform: GatewayPlatform, record: RequestAccounting): void {
    if (platform.recordAccounting) return platform.recordAccounting(record);

    // recordRequest-only platforms still settle, but never receive the original interaction.
    const { organization_id, source_protocol, stream } = record.summary;
    platform.recordRequest({
      ...record,
      distinctId: organization_id,
      interaction: { sourceProtocol: source_protocol, stream, items: [], tools: [], generation: {} },
      isNewConversation: false,
      router: requestRecordRouter(this.args.credentials),
      candidates: [],
    });
  }

  private withHistory(
    record: RequestAccounting,
    outcome: ReportOutcome,
    benchmarkReplay: ReturnType<typeof estimateBenchmarkReplay>,
    hasUsage: boolean,
  ): RequestRecord {
    const a = this.args;
    const decision = this.decision;
    const selectorTrace = this.selectorTrace;
    const {
      selected_model: selectedModel,
      selected_provider: selectedProvider,
      selected_reasoning_effort: reasoningBucket,
      provider_key_source: keySource,
      next_model: nextModel,
      next_reasoning_effort: nextReasoningEffort,
    } = record.summary;
    const completedOutput = outcome.status === "completed" ? outcome.output : null;
    const responseBody = outcome.status === "completed" || outcome.status === "customer_canceled" ? outcome.responseBody : null;
    const scrubbedError = outcome.errorMessage ? guardedLogText(outcome.errorMessage) : null;
    const observability = extractInteractionObservability(a.interaction);
    const retainedClientRequest = encodeRetainedInteractionRequest(
      a.interaction,
    );
    const selectedChain = selectedModel ? a.chainByModel.get(selectedModel) : undefined;
    const selectedTarget = selectedModel
      ? a.targetsByModel.get(selectedModel)
      : undefined;
    // An interrupted turn writes its delivered partial too, so a follow-up
    // that echoes the partial text matches this turn instead of the last.
    const prefixOutput = completedOutput ?? (
      outcome.status === "customer_canceled" ? outcome.partialOutput ?? null : null
    );
    const backgroundRequest = isBackgroundRequest(a.interaction);
    const completedPrefix =
      !backgroundRequest && prefixOutput &&
      selectedModel &&
      selectedChain &&
      selectedTarget
        ? buildCompletedPrefixHit({
            request: a.interaction,
            output: prefixOutput,
            model: selectedModel,
            nextModel,
            nextReasoningEffort,
            reasoningBucket,
            // The strategy stamps remaining = turns - 1 assuming the
            // granting turn served the leased pair. A speculative switch
            // serves the previous pair instead, so the commitment has not
            // started: credit the turn back.
            leaseTurnsRemaining: leaseCountdownForPrefix({
              served: decision ?? null,
              next: this.nextDecision,
            }),
            reason: this.nextDecision?.reason ?? decision?.reason ?? null,
            chain: selectedChain,
            looseChain: a.looseChain,
            target: selectedTarget,
            provider: selectedProvider ?? selectedTarget.provider,
            conversationId: a.conversationId,
            leaseDepth: a.leaseDepth,
            providerBlockDepth:
              a.providerBlockDepthFor(selectedModel),
            fingerprints: a.fingerprints,
            usage: prefixOutput.usage,
            benchmarkReplayDepth: benchmarkReplay.depth,
          })
        : null;
    const prefixEntry = completedPrefix === null
      ? null
      : prefixEntryForIngest(completedPrefix);

    // Touch the SELECTED model's hit whose provider cache was just read (on
    // a switch-back it is shallower than the global deepest hit), so its
    // freshness clock restarts. For effort-keyed models that is the entry
    // in the serving reasoning bucket; a cross-effort turn read no existing
    // entry, and refreshing another bucket's entry would keep a partition
    // alive that the provider never touched.
    const touchedHash =
      !backgroundRequest && outcome.status === "completed" && selectedModel && (record.summary.cache_read_tokens ?? 0) > 0
        ? (selectPrefixHit(a.hits, selectedModel, reasoningBucket ?? "off")?.entry.hash ?? null)
        : null;

    // Fast-path prefix-state write, committed before the response's
    // terminal marker is released (waitForPrefixEntryWrite): the next
    // turn — even one arriving milliseconds after stream close — always
    // resolves this turn's conversation id and next-model prediction.
    // The full report below re-applies the same state idempotently, so a
    // lost or timed-out fast write only degrades to the old ordering.
    if (prefixEntry !== null || touchedHash !== null) {
      this.prefixStatePromise = reportPrefixState({
        organization_id: a.credentials.organization_id,
        router_id: a.routerId,
        received_at: a.receivedAt.toISOString(),
        zdr: a.zdr,
        prefix_entry: prefixEntry,
        touched_prefix_hash: touchedHash,
      });
      trackBackgroundTelemetry(this.prefixStatePromise);
    }

    // The plan that served the request, by name, so Activity says which;
    // ingest refuses metadata with a longer one.
    const subscriptionAccount = keySource === "subscription"
      ? outcome.execution?.subscriptionAccount?.slice(0, 320)
      : undefined;
    const ingestPayload = {
      ...record.row,
      zdr: a.zdr,
      client_request_id: a.clientRequestId,
      request_kind: observability.requestKind,
      error_code: record.summary.error_code,
      error_message: scrubbedError,
      conversation_id: a.conversationId,
      agent_session_id: a.agentSessionId ?? null,
      prefix_match_depth: record.summary.prefix_match_depth,
      prefix_warm_tokens: record.summary.prefix_warm_tokens,
      message_count: observability.messageCount,
      has_tools: observability.hasTools,
      request_metadata: {
        ...observability.metadata,
        ...(a.clientHarness === "openclaw" ? { client_harness: a.clientHarness } : {}),
        ...(subscriptionAccount === undefined ? {} : { subscription_account: subscriptionAccount }),
      },
      selector_latency_ms: record.summary.selector_latency_ms,
      provider_latency_ms: record.summary.provider_latency_ms,
      total_latency_ms: record.summary.total_latency_ms,
      client_request_json: retainedClientRequest.json,
      client_request_format: retainedClientRequest.format,
      client_response_json:
        responseBody ? JSON.stringify(responseBody) : null,
      selector: selectorTrace
        ? selectorIngest({
            trace: selectorTrace,
            reason: this.selectorRun?.decision.reason ?? null,
            outputAccepted: this.selectorOutputAccepted,
            pricingKnown: this.pricingKnown(selectorTrace.selectorModel),
          })
        : this.adoptedSelectorOutput
          ? {
              selector_model: "grpo-policy",
              candidate_models: this.adoptedSelectorOutput.candidates.map(
                (candidate) => ({
                  model: candidate.model,
                  thinking_level: candidate.reasoningEffort,
                }),
              ),
              reason: this.adoptedSelectorOutput.reason,
              output_text: this.adoptedSelectorOutput.outputText,
            }
          : null,
      decision_details: {
        strategy: a.strategy,
        selected_reasoning_effort: reasoningBucket,
        next_reasoning_effort: nextReasoningEffort,
        ...(this.providerAttempts.length > 0
          ? { provider_attempts: this.providerAttempts }
          : {}),
        ...this.decisionDetails,
        ...(a.pruning ? { candidate_pruning: a.pruning } : {}),
      },
      benchmark_replay_raw_cost_usd:
        hasUsage ? costString(benchmarkReplay.rawCostUsd) : null,
      benchmark_model_id: benchmarkReplay.model,
      benchmark_estimator_version: benchmarkReplay.estimatorVersion,
      benchmark_input_rate_usd_per_mtok:
        costString(benchmarkReplay.price?.input ?? null),
      benchmark_cached_input_rate_usd_per_mtok:
        costString(benchmarkReplay.price?.cached_input ?? null),
      benchmark_cache_write_rate_usd_per_mtok:
        costString(benchmarkReplay.price?.cache_write ?? null),
      benchmark_output_rate_usd_per_mtok:
        costString(benchmarkReplay.price?.output ?? null),
      tool_skill_events: toolSkillEvents({
        routerId: a.routerId,
        request: a.interaction,
        output: completedOutput ?? undefined,
        harnessConversationIdentity: a.harnessConversationIdentity,
      }),
      tool_result_observations: toolResultObservations({
        routerId: a.routerId,
        request: a.interaction,
      }),
      git_events: gitEvents(a.interaction),
      prefix_entry: prefixEntry,
      touched_prefix_hash: touchedHash,
    };
    return {
      ...record,
      row: ingestPayload,
      summary: {
        ...record.summary,
        request_kind: observability.requestKind,
        message_count: observability.messageCount,
        tool_count: observability.metadata.declared_tool_counts.total,
      },
      router: requestRecordRouter(a.credentials),
      candidates: a.candidates.map(({ model, reasoningEffort }) => ({ model, reasoningEffort })),
      ...(a.sessionPinKey === undefined ? {} : { sessionPinKey: a.sessionPinKey }),
      ...(this.hostedRequestId === null ? {} : { hostedRequestId: this.hostedRequestId }),
      distinctId: a.credentials.attributed_user_id ?? a.credentials.api_key_id ?? a.credentials.organization_id,
      interaction: a.interaction,
      isNewConversation: a.isNewConversation,
      harnessConversationIdentity: a.harnessConversationIdentity,
    };
  }
}

function selectorIngest(args: {
  trace: SelectorTrace;
  reason: string | null;
  outputAccepted: boolean;
  pricingKnown: boolean;
}): Record<string, unknown> {
  const { trace } = args;
  return {
    selector_model: trace.selectorModel,
    candidate_models: trace.selectorInput.candidate_pairs.map((candidate) => ({
      model: candidate.model,
      thinking_level: candidate.thinking_level,
    })),
    evals: trace.selectorInput.imported_evals.flatMap((card) => {
      const id = card.id;
      const name = card.name;
      return typeof id === "string" && typeof name === "string" ? [{ id, name }] : [];
    }),
    cost_estimates: trace.selectorInput.cost_estimates,
    previous_model: trace.selectorInput.previous_decision?.model ?? null,
    reason: args.reason,
    prompt_json: JSON.stringify(trace.selectorRequest),
    output_text: selectorOutputText(trace, args.outputAccepted),
    usage: usageIngest(trace.usage, args.pricingKnown),
  };
}

function selectorOutputText(trace: SelectorTrace, accepted: boolean): string {
  const rejected = trace.rejectedOutputTexts ?? [];
  if (rejected.length === 0) return trace.outputText;
  return JSON.stringify({
    schema_version: 1,
    kind: "selector_output_attempts",
    attempts: [
      ...rejected.map((outputText) => ({
        outcome: "rejected",
        output_text: outputText,
      })),
      {
        outcome: accepted ? "accepted" : "rejected",
        output_text: trace.outputText,
      },
    ],
  });
}

// Normalized usage -> RoutingUsageIngest. Costs ride along as strings so the
// backend's Decimal columns parse them exactly; pricing_known=false marks
// catalog-missing models whose normalized cost would otherwise read as $0.
function usageIngest(
  usage: InteractionUsage | Record<string, unknown> | null,
  pricingKnown: boolean
): Record<string, unknown> | null {
  if (!usage) return null;
  const cost = isRecord(usage.cost) ? usage.cost : {};
  return {
    input_tokens: tokenCount(usage.input),
    cache_read_tokens: tokenCount(usage.cacheRead),
    cache_write_tokens: tokenCount(usage.cacheWrite),
    output_tokens: tokenCount(usage.output),
    total_tokens: tokenCount(usage.totalTokens),
    input_cost_usd: pricingKnown ? costString(cost.input) : null,
    cache_read_cost_usd: pricingKnown ? costString(cost.cacheRead) : null,
    cache_write_cost_usd: pricingKnown ? costString(cost.cacheWrite) : null,
    output_cost_usd: pricingKnown ? costString(cost.output) : null,
    total_cost_usd: pricingKnown ? costString(cost.total) : null,
    pricing_known: pricingKnown,
  };
}

function requestRecordRouter(router: ResolvedRouter): RequestRecordRouter {
  return {
    enabledModels: [...router.enabled_models],
    thinkingLevels: Object.fromEntries(
      router.enabled_models.map((model) => [
        model,
        [
          ...(router.model_thinking_levels?.[model]
            ?? router.model_configs?.[model]?.supported_thinking_levels
            ?? []),
        ],
      ]),
    ),
    defaultThinkingLevels: Object.fromEntries(
      router.enabled_models.flatMap((model) => {
        const level = router.model_configs?.[model]?.default_thinking_level;
        return level ? [[model, level]] : [];
      }),
    ),
    strict: router.strict === true,
    speculativeRouting: router.speculative_routing === true,
    sessionPinning: router.session_pinning === true,
  };
}
