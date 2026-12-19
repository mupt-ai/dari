// Contracts for applications supplying a platform and selector to createGateway.
// Keep the runtime's ambient platform lookup private to the gateway.
export { createRequestHandler as createPlatformHandler } from "./http/handler.js";
export type * from "./platform/platform.js";
export type * from "./types.js";
export type { ActivityCaller, ActivityPlatform, SessionGitEvents } from "./activity/http.js";
export type { SubscriptionUsage, SubscriptionUsageLimit } from "./providers/subscription_limits.js";
export { withGatewayPlatform } from "./platform/platform.js";
export * from "./router_spec.js";
export { liveTiers, walkFor, type WalkStep } from "./runtime/tiers.js";
export * from "./platform/routing_contract.js";
export {
  createLlmSelectorBackend,
  SELECTOR_OUTPUT_ATTEMPTS,
  selectModel,
  SelectorOutputError,
  selectorTraceFromError,
  type SelectorAdapterArgs,
  type SelectorBackend,
  type SelectorRun,
  type SelectorTrace,
} from "./strategies/routing.js";
export type { PlatformGatewayOptions } from "./gateway.js";
export { createAutoRoutingSelectorBackend } from "./strategies/auto_routing_selector.js";
export { createPrioritySelectorBackend } from "./strategies/priority_selector.js";
export { pyRepr } from "./activity/conversation_records.js";
export { activityError } from "./activity/params.js";
export { stepSearchText } from "./activity/search_text.js";
export { postgresActivityDb } from "./activity/sql.js";
export { publicCatalogSelectorEvals } from "./context/eval_catalog.js";
export {
  interactionLooseChain,
  interactionPrefixChain,
  interactionPrefixContext,
} from "./context/interaction_fingerprint.js";
export { interactionOptionsFingerprints } from "./context/interaction_fingerprint_format.js";
export { promptMetrics } from "./context/provider_prompt_accounting.js";
export { buildRoutingContext } from "./context/routing_context.js";
export { bearerToken } from "./http/auth.js";
export { HttpError, errorCode, errorResponse, httpErrorFrom } from "./http/errors.js";
export { CLIENT_HARNESS_HEADER } from "./ingress/client_harness.js";
export { parseJsonRequest } from "./ingress/json.js";
export { decodeUntrustedProviderContinuationState } from "./interaction/provider_continuation_state.js";
export {
  isBackgroundRequest,
  type InteractionContent,
  type InteractionItem,
  type InteractionRequest,
  type ProviderIdentity,
  type SourceProtocol,
} from "./interaction/types.js";
export { budgetBody, limitsBody, validLimits } from "./link/budget.js";
export {
  type LinkCredentialEntry,
  type LinkCredentialMap,
  type LinkKeySecret,
  type LinkPlanSecret,
  type LinkRequestCredentialMap,
} from "./link/credentials.js";
export { delegateRequest } from "./link/device_attempt.js";
export { handleLinkRequest, linkAppMetadata } from "./link/endpoints.js";
export {
  SUBSCRIPTION_PLAN_LABELS,
  credentialsExpired,
  credentialsMissing,
  devicesOffline,
  linkNothingServed,
  mergeLinkUnavailable,
  planMoved,
  planNeedsReconnect,
  providerRefreshFailed,
  providersUnavailable,
  type LinkGrantedPlan,
} from "./link/errors.js";
export {
  appServes,
  linkHash,
  storedInference,
  storedKeepModes,
  type ActiveLinkGrant,
  type LinkAppRecord,
  type LinkPin,
  type LinkTokenIssue,
  type LinkTokenKind,
} from "./link/grants.js";
export {
  freshKeptPlanAccessToken,
  isAppCredentialExpired,
  openChildTokenCredentials,
  sealChildTokenCredentials,
  type KeptPlanTokenRecord,
  type KeptPlanTokenStore,
} from "./link/kept_credentials.js";
export { LINK_KEY_PROVIDERS, linkKeyProviderName } from "./link/key_providers.js";
export { askLinkRelay } from "./link/relay_call.js";
export {
  linkPlatform,
  linkTokenGrant,
  newLinkApp,
  newLinkClientSecret,
  type LinkGrantRecord,
  type LinkStore,
  type LinkUsers,
} from "./link/service.js";
export { contextWindowOverride } from "./models/runtime_overrides.js";
export { DEFAULT_RESET_MIN_HOURS, candidatesFor, type Source } from "./models/sources.js";
export {
  DEVICE_PLAN_KINDS,
  isDevicePlanKind,
  modelSubscriptions,
  subscriptionClient,
  subscriptionModelProvider,
  type DevicePlanKind,
} from "./models/subscriptions.js";
export {
  chatCompletionsToInteraction,
  internalChatCompletionsToInteraction,
} from "./protocol/input/chat_completions.js";
export { openAIResponsesToInteraction } from "./protocol/input/openai_responses.js";
export { LINK_CHILD_TOKEN_PREFIX, explicitModelSlug } from "./protocol/input/router_model.js";
export { checkProviderKey } from "./providers/key_check.js";
export { type HarnessConversationIdentity } from "./runtime/harness_identity/index.js";
export {
  RoutedRuntimeProviderSettledError,
  createExperimentRoutedRuntimeReporter,
  runExplicitRoutedInteraction,
  type ExplicitRoutedInteractionArgs,
  type RoutedRuntimeResult,
  type SelectorAdapter,
} from "./runtime/routed_runtime.js";
export { relevantEvals } from "./strategies/eval_relevance.js";
export { routeDecision } from "./strategies/route_decision.js";
export { IMAGE_OMITTED, SELECTOR_IMAGE_PLACEHOLDERS, type SelectorImage } from "./strategies/selector_projection.js";
export { drainBackgroundTelemetry, trackBackgroundTelemetry } from "./telemetry/background.js";
export {
  extractInteractionObservability,
  hasMeaningfulUserContent,
} from "./telemetry/requests/interaction_observability.js";
export { scrubSecrets } from "./telemetry/scrub.js";
export { creditExhaustedError, reportRoutingUsage } from "./telemetry/usage.js";
export {
  SubscriptionOAuthInputError,
  SubscriptionOAuthProviderError,
  XAI_APPROVAL_PENDING,
  completeOAuth,
  isApprovalPending,
  startOAuth,
  type OAuthFetch,
} from "./sdk/oauth.js";
