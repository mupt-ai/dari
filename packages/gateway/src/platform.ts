// Contracts for applications supplying a platform and selector to createGateway.
// Keep the runtime's ambient platform lookup private to the gateway.
export type * from "./platform/platform.js";
export type * from "./types.js";
export type { ActivityCaller, ActivityPlatform, SessionGitEvents } from "./activity/http.js";
export type { SubscriptionUsage, SubscriptionUsageLimit } from "./providers/subscription_limits.js";
export { withGatewayPlatform } from "./platform/platform.js";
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
