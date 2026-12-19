/**
 * Personal subscriptions for the Dari CLI: Claude Code,
 * ChatGPT, Muse Code, OpenCode Go, and Grok plans
 * connected over OAuth, and Vercel Token Pass keys, used in place of API keys.
 *
 * - `../../sdk/oauth.ts`: the providers' OAuth protocols (Claude Code PKCE with a
 *   pasted `code#state`, Sign in with ChatGPT to a loopback the Dari CLI
 *   listens on, the others' device codes, a pasted Token Pass key) and token
 *   refresh.
 * - `store.ts`: SQLite storage. Tokens are sealed with the gateway's
 *   encryption key when it has one, and plaintext otherwise; protect the
 *   database file like a secret either way.
 * - `../../sdk/plans/access.ts`: `freshAccessToken` refreshes a token expiring within five
 *   minutes before handing it out, one refresh per credential at a time.
 * - `../../sdk/plans/usage.ts`: `refreshStaleUsage` reads stale plan usage, including Codex
 *   sign-ins when the accounts view or subscription list asks.
 * - `http.ts`: `handleSubscriptionRequest` serves the credential endpoints the
 *   Dari CLI uses to connect, list, rename, release, and disconnect
 *   subscriptions. The caller authenticates the request first.
 *
 * Routing picks `store.selectCredential(provider, conversationId)`: see
 * `store.ts` for how usage, resets, and conversations decide it. Successful
 * responses report usage through `store.recordUsage`. When a provider reports a usage limit,
 * `store.markUnavailable` holds that subscription until its reset and says
 * whether another one can serve the retry; a limit on one model only
 * (`store.holdModel`) holds that model, and routing serves the others.
 */
export { freshAccessToken } from "../../sdk/plans/access.js";
export { handleSubscriptionRequest, type SubscriptionHttpDeps } from "./http.js";
export {
  META_APPROVAL_PENDING,
  OPENCODE_APPROVAL_PENDING,
  XAI_APPROVAL_PENDING,
  SUBSCRIPTION_PROVIDERS,
  SubscriptionOAuthInputError,
  SubscriptionOAuthProviderError,
  completeOAuth,
  isApprovalPending,
  isChatGPTSignIn,
  parseAuthorizationResponse,
  refreshOAuth,
  startOAuth,
  type OAuthAuthorization,
  type OAuthFetch,
  type OAuthOptions,
  type OAuthTokens,
  type SubscriptionProvider,
} from "../../sdk/oauth.js";
export {
  SubscriptionAccountConnectedError,
  SubscriptionStore,
  sameConnectedAccount,
  type AccountRef,
  type PendingOAuthSession,
} from "./store.js";
export {
  activeModelHolds,
  currentUsage,
  isHeld,
  planAccount,
  type PlanModelHold,
  type PlanRecord,
  type PlanStore,
} from "../../sdk/plans/store.js";
