import type { Source } from "../models/sources.js";
import type { ActivityPlatform } from "../activity/http.js";
import type { LinkCredentialMap, LinkRequestCredentialMap } from "../link/credentials.js";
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
  SubscriptionKind,
} from "../types.js";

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
  /** Receive the finished request's log row. Must not throw. */
  recordRequest(record: RequestRecord): void;
  captureRequestError(error: unknown, context: RequestErrorContext): void;
  captureOperationalError(error: unknown, context: OperationalErrorContext): void;
  /**
   * Optional. Dari Link: OAuth grants that let a registered app send one
   * user's requests through the gateway on the subscriptions the user chose,
   * and nothing else. Without it the `/v1/link/...` endpoints answer 404.
   */
  link?: LinkPlatform;
  /**
   * Optional. Activity: the routed requests' usage, spend, conversations, and
   * tools, read under `/v1/organizations/{organization}/routing/activity/`.
   * Without it those endpoints answer 404.
   */
  activity?: ActivityPlatform;
};

/**
 * Dari Link as the gateway's endpoints use it. A platform builds it with
 * `linkPlatform` (link/service.ts) from its storage and its users, so the
 * rules are the same everywhere.
 *
 * Methods throw HttpError(401) for a key that cannot act, HttpError(401,
 * `invalid_client`) for a confidential client without its secret, and
 * HttpError(400) with code `invalid_grant`, `refresh_race`, `invalid_client`,
 * or `invalid_request` for a request the protocol refuses.
 *
 * A link token is a gateway key for `resolveRouter`: the platform checks it
 * with `linkTokenGrant` (live, within its budget) and serves it the default
 * router on only the grant's subscriptions, never an API key or credits, and
 * sets `link_grant_id` and `link_models`. It fails the request with 424
 * `subscription_exhausted` (and `resets_at`) or `model_not_granted` when no
 * granted plan can serve. A revoked grant's
 * tokens stop at once.
 */
export type LinkPlatform = {
  /** What the gateway's approval and connections pages need. */
  approval: LinkApprovalPage;
  /** Which `keep` modes this platform allows for each kind right now, in order. */
  keeps: LinkKeeps;
  /** Optional injected fetch for provider OAuth refresh calls; defaults to global `fetch`. */
  oauthFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /**
   * Hosts, besides loopback, an app may register an http (not https) redirect
   * URI on: exact names, or `*.suffix` for any subdomain. For private dev hosts
   * on a self-hosted gateway; absent or empty allows none.
   */
  httpRedirectHosts?: readonly string[];
  /**
   * Register an app. With `apiKey`, as that user; without, as an open dynamic
   * registration (RFC 7591), which the gateway rate-limits. A confidential
   * app gets a client secret, returned this once.
   */
  registerApp(request: {
    apiKey?: string;
    name: string;
    redirectUris: string[];
    confidential?: boolean;
  }): Promise<LinkApp & { clientSecret?: string }>;
  /** The registered app, or null for an unknown client id. */
  app(clientId: string): Promise<LinkApp | null>;
  /** The app a client id and secret prove; throws `invalid_client` otherwise. */
  authenticateClient(request: LinkClient): Promise<LinkApp>;
  /** Redeem a code once for the grant's first tokens. */
  exchangeCode(request: LinkCodeExchange): Promise<LinkTokens>;
  /**
   * A new access token. A public client's refresh token rotates: the one
   * presented stops working, presenting it again within a minute is refused
   * with `refresh_race`, and later reuse revokes the grant. A confidential
   * client keeps its refresh token.
   */
  refresh(request: LinkClient & { refreshToken: string }): Promise<LinkTokens>;
  /**
   * Trade a grant's access token for a child token (RFC 8693) that serves only
   * its models, cannot refresh, mint, or read the grant, and dies with the grant.
   */
  exchangeToken(request: LinkTokenExchange): Promise<LinkChildToken>;
  /**
   * The live grant an access token belongs to. Throws the 401 a dead token
   * gets, and 403 for a child token.
   */
  grant(accessToken: string): Promise<LinkGrantDetail>;
  /**
   * What a grant's requests used, by every token of it (child tokens
   * included), filtered to requests carrying every given tag and received in
   * the time range. Authenticates like `grant`: a child token gets 403.
   */
  usage(request: LinkUsageQuery): Promise<LinkUsage>;
  /**
   * The live grant a client's refresh token belongs to, without issuing or
   * rotating tokens. Throws `invalid_client` or `invalid_grant` otherwise.
   */
  grantForRefreshToken(request: LinkClient & { refreshToken: string }): Promise<LinkGrantDetail>;
  /**
   * Take and delete unexpired pending secrets for these `app`-kept plans or
   * keys of `clientId` at code exchange, recording each plan's delivered
   * refresh token hash. Empty when none are pending.
   */
  takePendingCredentials(clientId: string, credentialIds: readonly string[]): Promise<LinkCredentialMap>;
  /** SHA-256 hex digest of the last refresh token delivered for an `app`-kept plan; null if none. */
  deliveredRefreshHash(credentialId: string): Promise<string | null>;
  /**
   * Atomically update an `app`-kept plan's delivered refresh token hash when it
   * still equals `expectedHash`. False when another process rotated it first.
   */
  compareAndSwapRefreshHash(
    credentialId: string,
    expectedHash: string | null,
    nextHash: string,
  ): Promise<boolean>;
  /**
   * Revoke the grant a token (access, refresh, or child) belongs to when it
   * is the client's (RFC 7009). Unknown tokens are ignored.
   */
  revokeToken(request: LinkClient & { token: string }): Promise<void>;
  /**
   * The user's grants that are not revoked, app connections and personal
   * endpoints alike, each with every granted credential's spend this month.
   * `apiKey` is a personal management key, or on hosted Dari the user's session.
   */
  grants(apiKey: string): Promise<LinkManagedGrant[]>;
  /** The plans and API keys the user can grant. */
  plans(apiKey: string): Promise<LinkSubscription[]>;
  /** The user's computers, which hold their plans; none on a platform that pairs no computers. */
  devices(apiKey: string): Promise<LinkDevice[]>;
  /**
   * Name one of the user's computers; an empty name goes back to what the
   * computer calls itself. False for a computer that is not theirs.
   */
  renameDevice(request: { apiKey: string; deviceId: string; name: string }): Promise<boolean>;
  /** Remove one of the user's computers, as `LinkApprovalPage.removeDevice` does. */
  removeDevice(request: { apiKey: string; deviceId: string }): Promise<boolean>;
  /**
   * Remove one of the user's plans or API keys. Every grant stops sharing it
   * first, and a grant left with nothing ends. False for one that is not theirs.
   */
  removePlan(request: { apiKey: string; credentialId: string }): Promise<boolean>;
  /**
   * Add the user's API key for one of `approval.keyProviders`, as the
   * approval page does; the key as the user's plans list it. Throws
   * HttpError(400) for another provider or a key the provider refuses.
   */
  addKey(request: { apiKey: string; provider: string; key: string }): Promise<LinkSubscription>;
  /**
   * A personal endpoint: a grant the user makes for themselves on their chosen
   * plans and keys, and its key, returned this once, which an app that takes
   * the user's own key calls with. Throws HttpError(400) for a plan or key the
   * user does not have, or for bad limits.
   */
  createEndpoint(request: {
    apiKey: string;
    name: string;
    credentialIds: string[];
    limits: LinkLimit[];
  }): Promise<{ grant: LinkManagedGrant; key: string }>;
  /**
   * Change one of the user's grants' plans and keys, or rename one of their
   * endpoints; false when they have none by that id. Throws HttpError(400) for
   * a plan or key the grant's user does not have, or a name for an app's grant.
   */
  updateGrant(request: { apiKey: string; grantId: string; name?: string; credentialIds?: string[] }): Promise<boolean>;
  /** Another key for one of the user's endpoints, returned this once; null when they have none by that id. */
  issueEndpointKey(request: { apiKey: string; grantId: string }): Promise<string | null>;
  /**
   * Replace one of the user's grants' monthly spend limits (empty removes
   * them); false when the user has no grant by that id.
   */
  setLimits(request: { apiKey: string; grantId: string; limits: LinkLimit[] }): Promise<boolean>;
  /** Revoke one of the user's grants; false when it has none by that id. */
  revokeGrant(request: { apiKey: string; grantId: string }): Promise<boolean>;
  /**
   * Replace one of the user's grants' budget (empty removes it); false when
   * the user has no grant by that id.
   */
  setBudget(request: { apiKey: string; grantId: string; budget: LinkBudget[] }): Promise<boolean>;
};

/**
 * One step of Dari Link, for a platform's product analytics: what the
 * approval pages showed and what the user chose there, and grants made live
 * and ended. Never a token, key, secret, or what a user typed.
 */
export type LinkEvent = {
  name: LinkEventName;
  // The Link user, once known.
  subject: string | null;
  // The app the step is for; null for none (a plan removed on the connections page).
  clientId: string | null;
  // One opening of the approval page, the same across its steps and sign-in;
  // null outside it.
  session: string | null;
  properties: Record<string, string | number | boolean | string[] | null>;
};

export type LinkEventName =
  // The approval page shown: `page` is intro, choose, or provider.
  | "link.page_viewed"
  // Sign-in begun and done: `method` is dari.
  | "link.sign_in_started"
  | "link.signed_in"
  // Connecting one plan (`plan`) or API key (`key_provider`) begun, done, or refused (`reason`).
  | "link.plan_connect_started"
  | "link.plan_connected"
  | "link.plan_connect_failed"
  // The user approved the app (`plans`, `key_providers`, `update`) or denied it.
  | "link.approved"
  | "link.denied"
  // A grant's code exchanged by its app: the connection is live.
  | "link.connected"
  // A grant ended: `by` is user, app, or reuse_detected.
  | "link.disconnected"
  // A user removed one of their plans or keys.
  | "link.plan_removed"
  // A user made a personal endpoint.
  | "link.endpoint_created"
  // An app registered through the gateway: `via` is api or open.
  | "link.app_registered";

/**
 * What the gateway's approval and connections pages need. The gateway
 * remembers the user in a signed cookie as a subject, so their plans are there
 * the next time an app asks and they manage their connections there. With
 * `signIn` the subject is the account they signed in with; without it the
 * pages need no account, and a user's first plan makes their subject.
 */
export type LinkApprovalPage = {
  /**
   * The secret that signs the pages' cookies. Throws HttpError(503,
   * `link_not_configured`) when the platform has none.
   */
  sessionSecret(): string;
  /**
   * Set on a platform whose users have accounts: the page then acts only for
   * a user who signed in with one, so their plans follow them to any browser.
   */
  signIn?: LinkSignIn;
  /** The providers and gateways a user can add an API key for, in the order offered. */
  keyProviders: readonly LinkKeyProvider[];
  /**
   * Add the user's API key for one of `keyProviders`. For `keep: "dari"`
   * (default), replaces their earlier Dari-kept key for it; for `keep: "app"`,
   * stores metadata for `clientId` and holds the secret pending until exchange.
   * Without a subject, the key makes a new user. Throws HttpError(400) for a
   * key the provider refuses.
   */
  addKey(
    subject: string | null,
    provider: string,
    apiKey: string,
    options?: { keep?: LinkKeep; clientId?: string | null },
  ): Promise<LinkPlanAdded>;
  /** The plans and API keys this user connected, which an approval chooses among. */
  subscriptions(subject: string): Promise<LinkSubscription[]>;
  /** Which `keep` modes this platform allows for each kind right now, in order. */
  keeps: LinkKeeps;
  /**
   * Start the provider's sign-in for a plan of this kind under `keep` (default
   * the kind's first allowed mode). For `keep: "device"` it runs on one of
   * `subject`'s online computers; throws HttpError(409, `link_device_offline`)
   * with none online and `link_device_required` with none paired. For `app` and
   * `dari` it runs in the popup. `clientId` is the app the plan is connected
   * for (required for `keep: "app"`); null for a plan added for no app.
   */
  startConnect(kind: SubscriptionKind, subject: string | null, clientId: string | null, keep?: LinkKeep): Promise<LinkConnect>;
  /** The user's paired computers; absent on a platform with none. */
  devices?(subject: string): Promise<LinkDevice[]>;
  /**
   * The email or phone number of the account `subject` signed in with, which
   * the page shows a user whose account has nothing on it; null when it has
   * none. Absent on a platform without accounts.
   */
  accountName?(subject: string): Promise<string | null>;
  /** Start pairing a computer to this user; absent on a platform with none. */
  pairDevice?(subject: string): Promise<LinkDevicePairing>;
  /**
   * Remove one of the user's computers. One that is on has each of its plans
   * removed first, which signs them out there; one that is off, and a plan
   * the computer would not sign out, stay signed in on it. Then its
   * credential is revoked and it leaves Link until it is paired again. False
   * when they have none by that id.
   */
  removeDevice?(subject: string, deviceId: string): Promise<boolean>;
  /**
   * Finish a sign-in `startConnect` began: with the code the provider showed
   * the user, or for a provider that shows the user a code to enter, with
   * nothing. Without a subject, the plan makes a new user. Null while the
   * provider still waits on the user. Throws HttpError(400) for a code the
   * provider refuses or a sign-in that ended.
   */
  completeConnect(subject: string | null, session: string, authorizationResponse: string): Promise<LinkPlanAdded | null>;
  /**
   * Forget one of the user's plans or API keys: its stored tokens or key are
   * deleted, every app loses it, and a grant left with nothing is revoked.
   * False when the user has none by that id.
   */
  remove(subject: string, credentialId: string): Promise<boolean>;
  /**
   * One of the user's live grants, which an update request edits in place;
   * null when the user has none by that id.
   */
  grant(subject: string, grantId: string): Promise<LinkGrant | null>;
  /**
   * Share more of the user's plans and keys with one of their grants; false
   * when they have none by that id. Throws HttpError(400) for a plan or key
   * they do not have.
   */
  share(subject: string, grantId: string, credentialIds: string[]): Promise<boolean>;
  /** Create a grant on the chosen subscriptions and return its one-time code. */
  approve(request: LinkApproval): Promise<{ code: string }>;
  /** The user's live grants, oldest first, as the connections page shows them. */
  connections(subject: string): Promise<LinkConnection[]>;
  /** The user ends one of their grants; false when they have none by that id. */
  disconnect(subject: string, grantId: string): Promise<boolean>;
  /** Replace one of the user's grants' monthly spend limits; false when they have none by that id. */
  setLimits(subject: string, grantId: string, limits: LinkLimit[]): Promise<boolean>;
  /** Report one step of the pages to the platform's analytics (`LinkUsers.track`). Never throws. */
  track(event: LinkEvent): void;
};

/**
 * The platform's own sign-in. The page sends the user to `url()` with `state`
 * and `next`; the platform signs them in and returns them to
 * `/v1/link/session` with the same `next` and a ticket for that state.
 * Signing out sends the user to `signOutUrl()` with `next`; the platform ends
 * its own sign-in and returns them to `next`, so the next sign-in can be
 * another account.
 */
export type LinkSignIn = {
  /** Throws HttpError(503, `link_not_configured`) when the platform has none. */
  url(): string;
  /** Throws HttpError(503, `link_not_configured`) when the platform has none. */
  signOutUrl(): string;
  /** Who a ticket signed in, for which state, and when (epoch ms); null for no ticket. */
  redeem(ticket: string): Promise<{ subject: string; state: string; issuedAt: number } | null>;
};

/** A plan or API key the user added, and who they are now. */
export type LinkPlanAdded = { subject: string; credentialId: string };

/** One of a user's grants on the connections page. */
export type LinkConnection = LinkGrantDetail & { usage: LinkUsageTotals };

/** A model provider or gateway whose API key a user can add on the approval page. */
export type LinkKeyProvider = { id: string; name: string };

/** A provider sign-in under way on the approval page. */
export type LinkConnect = {
  // Names the sign-in to `completeConnect`.
  session: string;
  // Where the user signs in to the provider.
  authorizationUrl: string;
  // The code the user enters at the provider; null when the provider instead
  // shows the user a code to bring back.
  userCode: string | null;
  // Set when the sign-in runs on the user's computer: the device opened the
  // provider page in its own browser (or will finish on its own), so the popup
  // only waits; `authorizationUrl` is still shown as a fallback link.
  onDevice?: { device: LinkDevice };
};

/** A computer a user paired to Link: their own local dari gateway. */
export type LinkDevice = {
  // The gateway's id, `gw_...`.
  id: string;
  // What the user knows it as, such as "Ada's MacBook".
  name: string;
  online: boolean;
};

/** A one-time code that pairs a computer to a user. */
export type LinkDevicePairing = {
  // Such as "K7Q-4XP"; good once, for 10 minutes.
  code: string;
  expiresAt: string;
  // `dari://pair?code=...&url=<hosted base>`, which opens the menu bar app.
  appUrl: string;
  downloadUrl: string;
  // Dari for Windows, offered to a browser on Windows; `downloadUrl` when absent.
  windowsDownloadUrl?: string;
  // For developers: the install command that pairs as it installs.
  command: string;
};

/**
 * The most tokens a grant's app may use in a rolling window, across all of
 * the grant's plans and API keys. See link/budget.ts for how tokens
 * are counted.
 */
export type LinkBudget = { windowMinutes: number; maxTokens: number };

/**
 * A grant's limit on one of its plans or API keys; exactly one field is set.
 * A plan leaves the grant while any of its plan-wide quota windows is at
 * `maxPercent` used, whoever used it, until that window resets: the rest is
 * the user's. An API key leaves it once the grant's spend on it this calendar
 * month (UTC) reaches `monthlyUsd`. See link/budget.ts.
 */
export type LinkLimit = { credentialId: string; maxPercent?: number; monthlyUsd?: number };

/** A granted plan or key's spend and standing, and its limit when it has one. */
export type LinkSpend = {
  credentialId: string;
  // What the grant spent on it this month: for a plan, at API prices.
  spentUsd: number;
  // The grant's requests it served this month, and their tokens.
  requests: number;
  tokens: number;
  monthlyUsd: number | null;
  maxPercent: number | null;
  // A plan's most-used plan-wide window, in percent; null when unknown.
  usedPercent: number | null;
  // At its limit: the grant leaves it out until `resetsAt`.
  reached: boolean;
  resetsAt: string | null;
};

/** A budget window as it stands for a grant. */
export type LinkBudgetStanding = {
  windowMinutes: number;
  maxTokens: number;
  usedTokens: number;
  // At the cap: when enough of the window rolls off to be under it; else null.
  resetsAt: string | null;
};

/** A client as it authenticates at the token and revocation endpoints. */
export type LinkClient = {
  clientId: string;
  // The secret a confidential client sent with HTTP Basic.
  clientSecret?: string;
};

export type LinkApp = {
  clientId: string;
  name: string;
  redirectUris: string[];
  // A confidential client holds a secret; a public one relies on PKCE alone.
  confidential: boolean;
  // How a ChatGPT plan connected for this app signs in; Sign in with ChatGPT
  // when unset. The developer picks it on hosted Dari (see `ChatGPTSignIn`).
  chatgptSignIn?: ChatGPTSignIn;
};

/**
 * How a ChatGPT plan signs in on the user's computer. `chatgpt`: Sign in with
 * ChatGPT, OpenAI's route for local apps, which serves part of the Responses
 * API and reports no usage. `codex`: Codex's own sign-in, which serves the
 * whole Codex backend and reports usage, but is OpenAI's client for Codex.
 */
export type ChatGPTSignIn = "chatgpt" | "codex";

/** One quota window of a plan: its length, share used (0 to 1), and reset. */
export type LinkUsageWindow = {
  modelFamily?: "fable";
  minutes: number;
  utilization: number;
  resetsAt: string;
};

/** Who keeps a plan's or API key's sign-in. */
export type LinkKeep = "device" | "app" | "dari";

/** A plan kind or API key, for `keep` preferences and platform allowances. */
export type LinkKind = SubscriptionKind | "api_key";

/** Which `keep` modes a platform allows for each kind right now, in order. */
export type LinkKeeps = Partial<Record<LinkKind, readonly LinkKeep[]>>;

export type LinkSubscription = {
  id: string;
  // The plan, such as `anthropic_claude_code` or `openai_codex`; `api_key`
  // for an API key.
  provider: string;
  // For an API key: the model provider or gateway it is a key for, such as
  // `anthropic` or `openrouter`. It serves that provider's models to any app.
  apiKeyProvider?: string;
  name: string;
  label: string | null;
  // The account the plan belongs to, when the provider reported it.
  accountEmail: string | null;
  // The provider's own id for that account, when its sign-in carries one (a
  // ChatGPT account id). Plans with the same one are one account, and one
  // quota, on different computers; an email alone never says so.
  accountId?: string;
  // Who keeps this plan's or API key's sign-in.
  keptBy: LinkKeep;
  // Set when `keptBy === "app"`: the app whose database holds the sign-in.
  appClientId?: string;
  // Set when a `dari`-kept plan's provider sign-in was revoked and must be reconnected.
  needsReconnect?: boolean;
  // When the plan is held at its usage limit, the time the hold ends.
  unavailableUntil: string | null;
  // Quota windows the plan last reported, shortest first; empty when unknown.
  usage: LinkUsageWindow[];
  // When those windows were read, so a stale reading shows as one; null when
  // there are none.
  usageObservedAt: string | null;
  // When it last served a request, to the minute; null when it never has.
  lastUsedAt: string | null;
  // Set for a plan that lives on one of the user's computers: served only
  // while that computer is online.
  device?: LinkDevice;
};

export type LinkApproval = {
  subject: string;
  // Update mode: edit this grant of the user's in place (same id, its tokens
  // keep working) instead of creating one.
  grantId?: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  credentialIds: string[];
  budget: LinkBudget[];
  // The most of each shared plan or key the app may use.
  limits: LinkLimit[];
};

export type LinkCodeExchange = LinkClient & {
  code: string;
  redirectUri: string;
  // The S256 challenge of the code verifier the client presented.
  codeChallenge: string;
};

export type LinkTokens = {
  accessToken: string;
  refreshToken: string;
  // Seconds until the access token expires.
  expiresIn: number;
};

export type LinkTokenExchange = LinkClient & {
  // The grant's access token.
  subjectToken: string;
  // The catalog models the child token serves, such as `openai/gpt-5.5`, each
  // with the thinking level every request for it is served at, when pinned.
  models: Array<{ model: string; thinking?: string }>;
  // Seconds the child token lives.
  expiresIn: number;
  // Attribution labels the child token carries onto its requests.
  tags: Record<string, string>;
  // Appended as `.{tokenSuffix}` to the issued child token before hashing, for
  // carrying sealed `app`-kept provider tokens inside `dlk_ct_<random>.<sealed>`.
  tokenSuffix?: string;
};

export type LinkChildToken = {
  accessToken: string;
  expiresIn: number;
  grantId: string;
};

export type LinkGrant = {
  id: string;
  clientId: string;
  // The app's name, or a personal endpoint's own.
  appName: string;
  // A grant the user made for themselves, called with a key (see `createEndpoint`).
  endpoint: boolean;
  credentialIds: string[];
  createdAt: string;
  budget: LinkBudget[];
  limits: LinkLimit[];
};

/** A grant as its user manages it. */
export type LinkManagedGrant = LinkGrant & { spend: LinkSpend[] };

/** A grant as its app sees it: the granted subscriptions themselves. */
export type LinkUsageQuery = {
  accessToken: string;
  // Each must equal the request's tag of that key.
  tags: Record<string, string>;
  // Inclusive lower and exclusive upper bound on when a request was received.
  since?: Date;
  until?: Date;
  // Also total by this tag's values.
  groupByTag?: string;
  // Only this request, by the id its response's `X-Request-Id` named.
  requestId?: string;
};

/** Token counts in one shape for every protocol: input excludes cache reads and writes. */
export type LinkUsageTotals = {
  requests: number;
  // Requests the provider or Dari failed (status provider_error or
  // selector_error); they count in `requests` too.
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type LinkUsage = LinkUsageTotals & {
  // One entry per model and thinking level served, by most requests first.
  byModel: Array<LinkUsageTotals & { model: string; thinking: string | null }>;
  // With `groupByTag`: one entry per value of that tag (null: requests without it), most requests first.
  byTag?: Array<LinkUsageTotals & { value: string | null }>;
  // Every request of the grant received before this time is counted; null
  // when the platform cannot tell (see the README).
  completeThrough: string | null;
};

/** One of the user's routers a grant is served on, at `/<id>/v1`. */
export type LinkRouter = { id: string; name: string };

export type LinkGrantDetail = Omit<LinkGrant, "credentialIds" | "budget" | "limits"> & {
  budget: LinkBudgetStanding[];
  spend: LinkSpend[];
  subscriptions: LinkSubscription[];
  /** The user's routers the grant is served on besides the default; none on a platform with no user routers. */
  routers?: LinkRouter[];
};

export type ResolveRouterRequest = {
  routerId: string;
  apiKey: string;
  prefixHashes?: string[];
  conversationId?: string;
  includePublicEvalCatalog?: boolean;
  clientHarness?: ClientHarness;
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
  // platform that keeps the plan's sign-in refreshes it before holding the plan.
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

export type RequestRecord = {
  // The full request log row: routing decision, usage, costs, and (unless
  // `zdr`, a Dari Link grant that saves no history) request and response
  // content.
  row: Record<string, unknown>;
  // A content-free summary of the same request.
  summary: RequestSummary;
  distinctId: string;
  interaction: InteractionRequest;
  isNewConversation: boolean;
  harnessConversationIdentity?: HarnessConversationIdentity;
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
  | "next_subscription_lookup_failed";

export type OperationalErrorContext = {
  code: OperationalErrorCode;
  requestId?: string;
  routerId?: string;
};

let bound: GatewayPlatform | null = null;

/** Bind the platform every request uses. The latest binding wins. */
export function bindGatewayPlatform(platform: GatewayPlatform): void {
  bound = platform;
}

export function gatewayPlatform(): GatewayPlatform {
  if (bound === null) {
    throw new Error("No gateway platform is bound; create the request handler first.");
  }
  return bound;
}
