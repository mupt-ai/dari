import { AsyncLocalStorage } from "node:async_hooks";
import type { Source } from "../models/sources.js";
import type { ActivityPlatform } from "../activity/http.js";
import type { LinkRequestCredentialMap } from "../grants/credentials.js";
import type {
  Provider,
  ReasoningEffort,
  RoutingStrategy,
} from "@mupt-ai/dari-router/policy-engine";
import type { HarnessConversationIdentity } from "../runtime/harness_identity/index.js";
import type { InteractionRequest, SourceProtocol } from "../interaction/types.js";
import type { SubscriptionUsage, SubscriptionUsageLimit } from "../providers/subscription_limits.js";
import type {
  ClientHarness,
  ProviderCredential,
  ProviderKeySource,
  ResolvedRouter,
  RouterRole,
  SubscriptionKind,
} from "../types.js";

export type * from "../grants/credentials.js";

/**
 * Everything the gateway runtime needs from the deployment around it: router
 * configuration and credentials, durable routing state, accounting sinks, and
 * error reporting. The self-hosted gateway implements it with a local config
 * file and SQLite (`self_host/`); other deployments supply their own.
 *
 * Methods may throw. Call sites that must not fail a served request catch,
 * log, and continue.
 */
export type GatewayPlatform = {
  /**
   * Optional. The web page where users manage their API keys; a rejected key's
   * error links to it. Without one it points at `dari accounts`.
   */
  accountsUrl?: string;
  /** Optional transport for direct HTTP provider calls (not relay or device traffic). */
  providerFetch?: import("../providers/response_capture.js").ProviderFetch;
  /**
   * Optional. How many calls one account of each kind of plan serves at
   * once, replacing DEFAULT_PLAN_CONCURRENCY for the kinds it names. Calls
   * past it wait their turn.
   */
  planConcurrency?: Partial<Record<SubscriptionKind, number>>;
  /**
   * Authenticate the request's key and return the router it may use, with
   * decrypted provider credentials and the prefix-cache evidence matching
   * `prefixHashes`. Throws HttpError(401) for an unknown key.
   */
  resolveRouter(request: ResolveRouterRequest): Promise<ResolvedRouter>;
  /** Optional. Briefly wait for a recently disconnected computer of this Link key's grant. */
  waitForLinkDevice?(apiKey: string, signal?: AbortSignal): Promise<boolean>;
  /**
   * Optional. Supply the credential for one enabled model of this request,
   * consulted after `resolveRouter` and before its provider keys (for the
   * self-hosted gateway, its environment keys), so an embedder can serve
   * per-tenant keys from its own store. Undefined keeps the resolved key. A
   * credential with `subscription` serves the model on that plan, even on a
   * strict router; a plan that cannot serve the model for this client (see
   * SubscriptionKind) is ignored.
   */
  resolveProviderCredential?(
    request: ProviderCredentialRequest,
  ): Promise<ProviderCredential | undefined>;
  /** Persist one completed turn's prefix entry and/or refresh a read entry. */
  writePrefixState(write: PrefixStateWrite): Promise<void>;
  /** Set or clear a conversation's prefetched routing lease. */
  writePendingLease(write: PendingLeaseWrite): Promise<void>;
  /** The pair a session pinned on a session-pinning router, or null. */
  readSessionPin(request: SessionPinKey): Promise<SessionPin | null>;
  /** Pin a session to a pair, replacing any earlier pin. */
  writeSessionPin(write: SessionPinKey & SessionPin): Promise<void>;
  /**
   * Optional: a platform that serves personal subscriptions. Hold an
   * exhausted one until it resets. Resolves whether another connected
   * subscription for the same provider can serve a retry. A limit naming a
   * `model` holds only that model on the subscription, which keeps serving
   * the router's other models; it resolves whether the hold landed, since
   * those models then serve a retry.
   */
  markSubscriptionUnavailable?(hold: SubscriptionHold): Promise<boolean>;
  /**
   * Optional. Record how much of a personal subscription's quota a successful
   * response reports used, so the platform can move new conversations to
   * plans with headroom before one runs out.
   */
  recordSubscriptionUsage?(report: SubscriptionUsageReport): Promise<void>;
  /**
   * Optional. After `markSubscriptionUnavailable` reports another plan can
   * serve, the plan that serves this conversation next, so the gateway
   * retries the request on it at once instead of failing it. Undefined when
   * none can.
   */
  nextSubscription?(request: NextSubscriptionRequest): Promise<NextSubscription | undefined>;
  /**
   * Account one call served on a platform-managed provider key. Only reached
   * for a model whose supplied credential is `managed`.
   */
  recordUsage(usage: Record<string, unknown>): Promise<void>;
  /** Set false to receive only accounting, without collecting Activity. */
  requestHistory?: boolean;
  /** Instead of recordRequest when history is absent. Without this hook,
   * recordRequest receives a content-free row and empty interaction. */
  recordAccounting?(record: RequestAccounting): void;
  /** Receive terminal accounting even on cancellation. Must not throw. */
  recordRequest(record: RequestRecord): void;
  captureRequestError(error: unknown, context: RequestErrorContext): void;
  captureOperationalError(error: unknown, context: OperationalErrorContext): void;
  /** Optional. The platform's own routes, such as Dari Link's; null for any other request. `platform` is this one. */
  handleRequest?(request: Request, platform: GatewayPlatform): Promise<Response | null>;
  /**
   * Optional. The plan and key secrets a request carries for its own grant,
   * handed to `resolveRouter` as `linkCredentials`; undefined when it carries
   * none. Throws HttpError(400) for a malformed one.
   */
  requestCredentials?(headers: Headers, apiKey: string): LinkRequestCredentialMap | undefined;
  /**
   * Optional. Activity: the routed requests' usage, spend, conversations, and
   * tools, read under `/v1/organizations/{organization}/routing/activity/`.
   * Without it those endpoints answer 404.
   */
  activity?: ActivityPlatform;
};

export type ResolveRouterRequest = {
  routerId: string;
  apiKey: string;
  prefixHashes?: string[];
  conversationId?: string;
  includePublicEvalCatalog?: boolean;
  clientHarness?: ClientHarness;
  // The agent role the request comes from (runtime/tiers.ts requestRole):
  // a subagent walks the router's subagent tiers first. Absent, as for a
  // model list, the router's every tier is resolved.
  role?: RouterRole | null;
  // The client's own identifying headers (ingress/client_harness.ts), for a
  // platform that hands the request on.
  clientHeaders?: Record<string, string>;
  // The request asked to stay out of Activity, as ResolvedRouter.private; a
  // platform that hands it on asks the same.
  private?: boolean;
  // A later resolve with this request's `conversationId` replaces this one's
  // credentials, so none from it serve the request: a platform should not
  // mark a credential used or refresh it for this resolve.
  provisional?: boolean;
  // Internal Link token / grant inspection, never an inference request.
  linkInspection?: true;
  // Parsed `Dari-Credentials` or unsealed child-token credentials for a Dari
  // Link request carrying `app`-kept credentials (never carries refresh_token;
  // never logged or forwarded).
  linkCredentials?: LinkRequestCredentialMap;
};

export type ProviderCredentialRequest = {
  provider: Provider;
  model: string;
  routerId: string;
  organizationId: string;
  // The gateway key the request authenticated with.
  apiKey: string;
  clientHarness?: ClientHarness;
};

export type PrefixStateWrite = {
  organization_id: string;
  router_id: string;
  received_at: string;
  zdr: boolean;
  prefix_entry: Record<string, unknown> | null;
  touched_prefix_hash: string | null;
};

export type PendingLeaseWrite = {
  router_id: string;
  conversation_id: string;
  // Conversation depth this write was decided at; writes decided shallower
  // than the last applied one are fenced out.
  decided_at_depth: number;
  pending_lease: {
    model: string;
    reasoning_effort: string;
    turns: number;
    reason: string;
    output_text: string | null;
  } | null;
};

// A main agent and each of its subagents have their own pin key.
export type SessionPinKey = {
  routerId: string;
  pinKey: string;
};

export type SessionPin = {
  model: string;
  reasoningEffort: ReasoningEffort;
};

export type SubscriptionHold = {
  userId: string;
  credentialId: string | undefined;
  limit: SubscriptionUsageLimit;
  // The Dari Link grant the request ran under; another plan serves a retry
  // only when the grant may use it.
  linkGrantId?: string;
  // The model's sources and its router's reset threshold, for deciding
  // whether to spend a banked reset (models/sources.ts shouldSpendReset).
  sources: Source[];
  resetMinHours: number;
  // The provider refused the plan's access token on a call, not its usage. A
  // platform may refresh a refused token, but not an organization policy refusal.
  signInRefused?: true;
  // With `signInRefused`: the SHA-256 (hex) of the access token the provider
  // refused, so a platform can tell whether the plan's stored token is still
  // that one or was already replaced. Never the token itself.
  refusedTokenSha256?: string;
};

export type NextSubscriptionRequest = {
  userId: string;
  provider: Provider;
  model: string;
  conversationId: string;
  // The Dari Link grant the request ran under: the next plan must be one of
  // its subscriptions.
  linkGrantId?: string;
  // The plan whose refused sign-in the platform may have just refreshed. A
  // platform that keeps that plan's sign-in may answer with the same plan on
  // its new token; the gateway retries only when the token changed.
  refreshedCredentialId?: string;
};

export type NextSubscription = {
  credentialId: string;
  // The plan's name, as ProviderCredential.account.
  account?: string;
  // The provider's id for the plan's account, as ProviderCredential.accountId.
  accountId?: string;
  // The plan's access token, sent as the bearer credential.
  apiKey: string;
};

export type SubscriptionUsageReport = {
  userId: string;
  credentialId: string;
  usage: SubscriptionUsage;
};

export type RequestAccounting = {
  // Accounting facts, enriched with the request log only when history is enabled.
  row: Record<string, unknown>;
  // A content-free summary of the same request.
  summary: RequestSummary;
  // Parsed from the request's X-Dari-Tags header, plus a Dari Link child
  // token's tags; empty when absent.
  tags: RequestTags;
  // Set for a Dari Link token's request: its grant, and the thinking the
  // provider was sent (as X-Dari-Thinking-Level reports it).
  link?: { grantId: string; appId: string | null; thinking: string | null; costUsd: number | null; credentialId: string | null };
  // The user's plan that served the request, when one did.
  subscriptionCredentialId?: string;
  // Hosted Dari served the request (as a provider), and logs it under this ID.
  hostedRequestId?: string;
  // The request asked to stay out of Activity (ResolvedRouter.private): only
  // what billing needs may be kept.
  private: boolean;
};

export type RequestRecord = RequestAccounting & {
  distinctId: string;
  interaction: InteractionRequest;
  isNewConversation: boolean;
  harnessConversationIdentity?: HarnessConversationIdentity;
  // The router's non-secret routing settings, for embedders that compare or
  // replay routing decisions.
  router: RequestRecordRouter;
  // The model and reasoning pairs this request could be routed to, after
  // capability, custom-rule, and cost pruning.
  candidates: Array<{ model: string; reasoningEffort: ReasoningEffort }>;
  // The session pin key this request routed under, when the router pins
  // sessions and the request was pinnable (not strict, explicit, or
  // background). Each harness subagent has its own key.
  sessionPinKey?: string;
};

export type RequestRecordRouter = {
  enabledModels: string[];
  // Each enabled model's selectable reasoning levels: the router's
  // configured levels, else the model's supported levels.
  thinkingLevels: Record<string, ReasoningEffort[]>;
  // The level a requested dari/model/<id> uses when the request sets none.
  defaultThinkingLevels: Record<string, ReasoningEffort>;
  strict: boolean;
  speculativeRouting: boolean;
  sessionPinning: boolean;
};

// Caller-supplied attribution labels (run, trial, setting), opaque to the
// gateway.
export type RequestTags = Record<string, string>;

export type RequestSummary = {
  request_id: string;
  organization_id: string;
  router_id: string;
  api_key_id: string | null;
  source_protocol: SourceProtocol;
  request_kind: "user_message" | "tool_continuation" | "other";
  status: "completed" | "provider_error" | "selector_error" | "aborted";
  error_code: string | null;
  stream: boolean;
  strategy: RoutingStrategy;
  selected_model: string | null;
  // The endpoint's own model name, not the routing decision.
  served_model?: string;
  selected_provider: Provider | null;
  selected_reasoning_effort: ReasoningEffort | null;
  next_model: string | null;
  next_reasoning_effort: ReasoningEffort | null;
  provider_key_source: ProviderKeySource | null;
  message_count: number;
  tool_count: number;
  candidate_count: number;
  provider_attempt_count: number;
  prefix_match_depth: number | null;
  prefix_warm_tokens: number | null;
  selector_latency_ms: number | null;
  provider_latency_ms: number | null;
  total_latency_ms: number;
  input_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  // Provider-reported cost when the provider returns one (OpenRouter, Vercel
  // AI Gateway), otherwise priced from the model's rates when known.
  total_cost_usd: number | null;
  cost_source: "provider" | "pricing" | null;
  pricing_known: boolean | null;
};

export type RequestErrorContext = {
  request: Request;
  routerId: string;
  requestId?: string;
  sourceProtocol: SourceProtocol | "openai_models" | "anthropic_models";
  status: number;
};

export type OperationalErrorCode =
  | "background_drain_timeout"
  | "billing_usage_report_failed"
  | "routing_report_assembly_failed"
  | "routing_report_barrier_failed"
  | "routing_resolve_failed"
  | "routing_resolve_shadow_failed"
  | "routing_resolve_shadow_mismatch"
  | "server_force_stop_failed"
  | "session_pin_write_failed"
  | "stream_report_finalization_failed"
  | "subscription_unavailable_ingest_failed"
  | "subscription_usage_record_failed"
  | "next_subscription_lookup_failed"
  | "selector_fallback";

export type OperationalErrorContext = {
  code: OperationalErrorCode;
  requestId?: string;
  routerId?: string;
};

const scoped = new AsyncLocalStorage<GatewayPlatform>();

/** Scope lookups to this request and the asynchronous work it starts. */
export function withGatewayPlatform<T>(platform: GatewayPlatform, run: () => T): T {
  return scoped.run(platform, run);
}

export function gatewayPlatform(): GatewayPlatform {
  const platform = scoped.getStore();
  if (platform === undefined) {
    throw new Error("No gateway platform in scope; use a request handler or withGatewayPlatform.");
  }
  return platform;
}
