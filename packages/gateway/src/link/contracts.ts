import type { LinkUsage, LinkUsageTotals } from "./client.js";
import type { ClientHarness, ResolvedRouter, SubscriptionKind } from "../types.js";
import type { LinkCredentialMap, LinkRequestCredentialMap } from "./credentials.js";

// Consent and token exchange only ask what the grant can serve. A probe
// must not consume a plan, refresh a credential or reserve capacity.
export type LinkExecution = {
  link?: LinkPlatform;
  resolveRouter(request: {
    routerId: string;
    apiKey: string;
    provisional: true;
    linkInspection: true;
    clientHarness?: ClientHarness;
    linkCredentials?: LinkRequestCredentialMap;
  }): Promise<LinkAvailability>;
};

export type LinkAvailability = Pick<ResolvedRouter,
  | "enabled_models" | "model_configs" | "allow_long_context"
  | "model_thinking_levels" | "autorouting_enabled"
  | "link_models" | "link_unavailable" | "link_key_gateways" | "link_pins"
>;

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
 * router on only the grant's plans and keys, never managed credits, and
 * sets `link_grant_id` and `link_models`. It fails the request with 424
 * `subscription_exhausted` (and `resets_at`) or `model_not_granted` when no
 * granted plan can serve. A revoked grant's
 * tokens stop at once.
 */
export type LinkPlatform = {
  // Only platforms enforcing the pin again at dispatch may offer plan-bound children.
  bindChildPlan?(grantId: string, plan: LinkChildPlan): BoundChildPlan;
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
    keepModes?: LinkKeep[];
    inference?: LinkInference;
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
  /** Restrict new connections to a computer, without changing existing grants. */
  deviceOnboarding?: { chatgpt: boolean };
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
  /** A registered app, such as a grant's; null for an unknown or disabled one. */
  app(clientId: string): Promise<LinkApp | null>;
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
export type LinkPlanAdded = { subject: string; credentialId: string; chatgptSignIn?: ChatGPTSignIn };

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
  // What users can connect to this app: `local`, models on their own
  // computer; `cloud`, their subscriptions and API keys; or `both`. Link
  // offers, approves, and serves only that. Null for an app from before apps
  // chose: any, and a link token that does not say is `cloud`.
  inference: LinkInference | null;
  // Where this app lets users' subscription sign-ins and API keys be kept, in
  // `device`, `app`, `dari` order; never empty. Local models are always on the
  // user's computer, whatever this says.
  keepModes: LinkKeep[];
};

/** What an app serves: local models, subscriptions and API keys, or both. */
export type LinkInference = "local" | "cloud" | "both";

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
  // An opaque, device-specific binding, never a provider credential.
  localChatGPT?: string;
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
  keepOrder?: LinkKeeps;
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

export type BoundChildPlan = LinkChildPlan & { accountHash: string };
export type LinkChildPlan = { id: string; kind: "openai_codex" | "anthropic_claude_code" };

export type LinkTokenExchange = LinkClient & {
  plan?: BoundChildPlan;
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
  subscriptionBlocked?: boolean;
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
export type LinkManagedGrant = LinkGrant & { spend: LinkSpend[]; canShareLocal?: boolean };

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

export type { LinkUsage, LinkUsageTotals };

/** One of the user's routers a grant is served on, at `/<id>/v1`. */
export type LinkRouter = { id: string; name: string };

export type LinkGrantDetail = Omit<LinkGrant, "credentialIds" | "budget" | "limits"> & {
  budget: LinkBudgetStanding[];
  spend: LinkSpend[];
  subscriptions: LinkSubscription[];
  /** The user's routers the grant is served on besides the default; none on a platform with no user routers. */
  routers?: LinkRouter[];
};
