/**
 * A small Dari Link client for apps: register, send the user to approve,
 * exchange the code, and call the gateway with tokens that refresh
 * themselves. It uses only `fetch` and Web Crypto, so it runs in browsers,
 * Node, Bun, and Deno.
 *
 * An app with a server is three calls. In the browser, one button does the
 * approval: `DariLink.open` opens Dari in a popup, the user signs in, picks
 * plans, and approves, and the popup closes.
 *
 * ```ts
 * import { DariLink } from "@mupt-ai/dari-gateway/link/client";
 *
 * button.onclick = async () => {
 *   const { code, codeVerifier } = await DariLink.open({ gatewayUrl, clientId, redirectUri });
 *   await fetch("/api/dari/connect", { method: "POST", body: JSON.stringify({ code, codeVerifier }) });
 * };
 * ```
 *
 * The server, registered as a confidential client (`registerClient({
 * confidential: true })`, or Settings → Dari Link Apps on hosted Dari),
 * redeems the code and stores one string per user: the refresh token. It
 * never changes, and it is useless without the client secret. Every later
 * call takes it, and makes its own access tokens:
 *
 * ```ts
 * import { exchange, linkFetch } from "@mupt-ai/dari-gateway/link/client";
 *
 * const client = { gatewayUrl, clientId, clientSecret };
 * const { refreshToken } = await exchange({ ...client, redirectUri, code, codeVerifier });
 * await db.save(user, refreshToken);
 *
 * const dari = linkFetch({ ...client, refreshToken });
 * await dari("/v1/chat/completions", {
 *   method: "POST",
 *   headers: { "content-type": "application/json" },
 *   body: JSON.stringify({ model: "dari/routing", messages }),
 * });
 * ```
 *
 * `grant`, `usage`, and `childToken` take the same `refreshToken`, and
 * `revoke` ends the grant. Dari refuses a model the grant cannot serve, a
 * plan at its limit, and a revoked grant itself, so an app checks none of
 * that before calling: it shows the error, and Reconnect when
 * `LinkError.unlinked` is true.
 *
 * An app with no server (a public client) has no secret, and its refresh
 * token rotates on every use: it passes its storage (`loadTokens` and
 * `saveTokens`) instead of `refreshToken`, and processes that share that
 * storage share the rotation. Without a popup, `authorizeUrl` gives the
 * approval URL to send the user to.
 */

export type LinkKeep = "device" | "app" | "dari";

/**
 * Preference order of who keeps each plan's or API key's sign-in: one mode,
 * an ordered list, or a per-kind map (`openai_codex`, `anthropic_claude_code`,
 * `xai_grok`, `meta_muse`, `opencode_go`, `vercel_token_pass`, `api_key`, and
 * `"default"` for any kind not named). Dari uses the first mode it allows for
 * each kind. Omitted defaults to `["device", "dari"]`.
 */
export type LinkKeepOption =
  | LinkKeep
  | readonly LinkKeep[]
  | Partial<Record<string, readonly LinkKeep[]>>;

export type LinkPlan = {
  /** Present only for a ChatGPT grant served on the consenting computer. */
  local_chatgpt?: string;
  id: string;
  // "api_key", for an API key the user added; otherwise the kind of plan:
  // "anthropic_claude_code", "openai_codex", "xai_grok", "meta_muse",
  // "opencode_go", or "vercel_token_pass".
  kind: string;
  // Who keeps this plan's or key's sign-in: "device" (the user's computer),
  // "app" (your database, sent in Dari-Credentials), or "dari" (Dari or the
  // self-hosted gateway).
  kept_by: LinkKeep;
  // Set when Dari's copy of a "dari"-kept plan's sign-in was revoked at the
  // provider: the user must reconnect it (open Link in update mode).
  needs_reconnect?: boolean;
  // The one client it serves: "claude_code" for a Claude plan, "muse_code"
  // for a Meta Muse plan, recognized by that client's own requests. null for
  // every other plan and key, which serve any app.
  client: string | null;
  // What to call it on screen: "OpenRouter".
  title: string;
  // For an API key: the model provider or gateway it is a key for, such as "openrouter".
  provider?: string;
  // For a gateway's API key: it serves any model named with this prefix, such
  // as "openrouter/" for `openrouter/anthropic/claude-sonnet-4.5`; `models` lists none.
  model_prefix?: string;
  // Such as "OpenRouter API Key".
  plan: string;
  label: string;
  account_email: string | null;
  // Plans with the same `account` are one provider account kept in more than
  // one place (two of the user's computers, or a computer and Dari): they
  // share one quota, so show them as one, with the latest `usage` reading. An
  // opaque key, not the provider's account id. Two plans with one email can be
  // two accounts.
  account: string;
  // For a plan kept on one of the user's computers: which, and whether it is
  // online. The plan serves only while it is.
  device?: { id: string; name: string; online: boolean };
  unavailable_until: string | null;
  // Quota windows the plan last reported, shortest first; empty when unknown.
  usage: Array<{ window_minutes: number; utilization: number; resets_at: string; model_family?: "fable" }>;
  // When `usage` was read; null when it is empty. A plan that stops serving
  // can keep an old reading.
  usage_observed_at: string | null;
  // Whether a request it serves would be served now. When `unavailable`,
  // `reason` is the error code such a request gets: `subscription_exhausted`
  // (at its own usage limit), `grant_budget_exhausted` (at the limit the user
  // set for this app), or `link_device_offline` (its computer is offline).
  // `available_at` is when it serves again, null when ready or unknown.
  state: LinkState;
  reason: LinkUnavailableReason | null;
  available_at: string | null;
  // What this app spent on it this calendar month (UTC): for a plan, at API prices.
  spent_usd: number;
  // The monthly dollar limit the user set on it for this app, and when the
  // month renews; both null when it has none.
  monthly_limit_usd: number | null;
  limit_resets_at: string | null;
  // The models the plan serves now: the name a request uses, and the display name.
  models: LinkModel[];
};

// `client`: the one client this model is served to ("claude_code"), when
// only a plan limited to that client serves it; null when any app can name it.
// `deprecated`: still served, so keep it for whoever chose it, but don't offer
// it in a model picker. `context_window`: the largest prompt it takes at
// standard price, which a coding agent compacts against.
export type LinkModel = { id: string; name: string; client: string | null; deprecated: boolean; context_window: number };

// One of the user's own routers the grant is served on besides `dari/routing`:
// send the same request to `endpoint` (its base URL, such as `.../<id>/v1`)
// naming `model`. `serves` is false while none of its models is one the
// grant's plans and keys serve. `context_window`: the largest prompt its
// models take at standard price.
export type LinkRouter = { id: string; name: string; endpoint: string; model: string; context_window: number; serves: boolean };

export type LinkState = "ready" | "unavailable";

// The error code a request gets while a plan, or the connection, is unavailable.
export type LinkUnavailableReason =
  | "subscription_exhausted"
  | "grant_budget_exhausted"
  | "link_device_offline"
  | "plan_moved"
  | "credentials_missing"
  | "model_not_granted";

export type LinkBudgetWindow = { window_minutes: number; max_tokens: number; used_tokens: number; resets_at: string | null };

/** What a grant holds now: what `grant` reads, and what comes with every token set. */
export type LinkGrant = {
  grantId: string;
  scope: string;
  // The most tokens this app may use per window (300: five hours, 10080: a
  // week), across all its plans and API keys, and what it used in each
  // window; `resets_at` is set only at the cap. Empty for no limit.
  budget: LinkBudgetWindow[];
  // `ready` while a request would be served now: at least one plan or key
  // is ready and the budget is not used up. Otherwise `unavailable`, with
  // `reason` the error code a request gets now (null when ready), until
  // `availableAt` (null when unknown).
  state: LinkState;
  reason: LinkUnavailableReason | null;
  availableAt: string | null;
  plans: LinkPlan[];
  // The models any app can name now (`client` null). A model only one client
  // is served, such as a Claude plan's for Claude Code, is listed under its plan.
  models: LinkModel[];
  // The connections page, listing every app the user connected. An app
  // needn't link to it: `DariLink.open` with `grantId` manages its connection.
  manageUrl: string;
  // Whether `dari/routing` serves the app now.
  routes: boolean;
  // The largest prompt `dari/routing` takes at standard price.
  routingContextWindow: number;
  // The user's own routers, served on this grant's plans and keys only; empty
  // for a user with none.
  routers: LinkRouter[];
};

export type LinkTokenSet = LinkGrant & {
  accessToken: string;
  // A server with a client secret stores only this: it never changes.
  refreshToken: string;
  // When the access token expires, in milliseconds since the epoch.
  expiresAt: number;
  // Present when the grant has any app-kept plan (or credentials were sent to
  // `exchange`). Opaque string (`dcr_...`) to encrypt and save with the user.
  credentials?: string;
};

/**
 * Where your app keeps one user's app-kept credentials bundle (`dcr_...`),
 * treated as an opaque string. `load` returns null (or undefined) before any
 * app-kept plan is connected; `save` persists the updated bundle returned at
 * `exchange` or after a credentials refresh. Encrypt the value at rest.
 */
export type LinkCredentialsStorage = {
  load: () => string | null | undefined | Promise<string | null | undefined>;
  save: (credentials: string) => void | Promise<unknown>;
};

// A connection applies a refresh to the original snapshot under a row lock
// and returns the bundle actually committed, not necessarily the response.
type CredentialStore = LinkCredentialsStorage | {
  load: LinkCredentialsStorage["load"];
  saveRefresh: (previous: string, next: string) => Promise<string | null>;
};

export type LinkCredentialsRefresh = {
  credentials: string;
  // Plan ids removed from the bundle: no longer in the grant, or refused by their provider.
  dropped: string[];
};

export type LinkChildToken = {
  planId?: string;
  planKind?: string;
  accessToken: string;
  // Milliseconds since the epoch.
  expiresAt: number;
  // The catalog models it serves, by request name, with each pinned level.
  models: Array<{ model: string; thinking: string | null }>;
};

/**
 * A refused Dari Link call. `code` is the most specific error code: an OAuth
 * error such as `invalid_grant` (the grant is gone: the user must link
 * again), `refresh_race`, or a gateway code such as `grant_revoked`. `detail`
 * holds what came with it, such as `revoked_by` or `request_id`.
 */
// Plain fields, not parameter properties: this file uses only erasable
// TypeScript, so Node's type stripping can run it as is.
export class LinkError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail: Record<string, unknown>;

  constructor(code: string, message: string, status: number, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "LinkError";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }

  /** Whether the user's grant is gone, so the app should offer Reconnect. */
  get unlinked(): boolean {
    return this.code === "invalid_grant" || this.code === "grant_revoked" || this.code === "not_linked";
  }
}

type Fetch = typeof fetch;
type Gateway = { gatewayUrl: string; fetch?: Fetch };
// A confidential client passes its secret; a public client has none.
type Client = Gateway & { clientId: string; clientSecret?: string };

// Access tokens are refreshed this long before they expire.
const REFRESH_EARLY_MS = 60_000;
// How long a refresh that lost a rotation race waits for the winner to save its tokens.
const REFRESH_RACE_WAIT_MS = 2_000;
const REFRESH_RACE_POLL_MS = 50;

/**
 * Register an app openly (RFC 7591). A public client gets a client id; with
 * `confidential`, a server also gets its client secret, returned this once:
 * keep it in your secret manager. `keepModes` is where the app lets users'
 * sign-ins be kept; omitted, `["device", "dari"]`. `inference` is what it
 * takes: `"local"` models on the user's computer (the default where the
 * gateway reaches computers), `"cloud"` subscriptions and API keys, or `"both"`.
 */
export async function registerClient(
  args: Gateway & {
    clientName: string;
    redirectUris: string[];
    confidential?: boolean;
    keepModes?: LinkKeep[];
    inference?: "local" | "cloud" | "both";
  },
): Promise<{ clientId: string; clientSecret?: string }> {
  const response = await (args.fetch ?? fetch)(endpoint(args.gatewayUrl, "/v1/link/register"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: args.clientName,
      redirect_uris: args.redirectUris,
      ...(args.confidential ? { token_endpoint_auth_method: "client_secret_basic" } : {}),
      ...(args.keepModes === undefined ? {} : { keep_modes: args.keepModes }),
      ...(args.inference === undefined ? {} : { inference: args.inference }),
    }),
  });
  const body = await json(response);
  return {
    clientId: String(body.client_id),
    ...(typeof body.client_secret === "string" ? { clientSecret: body.client_secret } : {}),
  };
}

/**
 * The approval URL to send the user to, with a fresh PKCE verifier and state.
 * `plans` is `"supported"` or a list of kinds (`"api_key"` and plan kinds such
 * as `"openai_codex"`); omitted, it offers every plan and API key.
 * `purposes.any_app` says what the app does with the keys,
 * shown beside them. The user shares at most one
 * account per provider unless `allowPooling`. `grantId` (update mode)
 * opens the page on that existing grant, as the app's one screen for it: the
 * user changes its plans and limits in place, its id and tokens stay, and the
 * new code redeems for more tokens of it; or they disconnect, and the page
 * returns `grant_revoked`.
 */
export async function authorizeUrl(args: AuthorizeOptions): Promise<{ url: string; codeVerifier: string; state: string }> {
  const { codeVerifier, codeChallenge, state } = await createAuthorization(args.state);
  return { url: authorizationUrl({ ...args, codeChallenge, state }), codeVerifier, state };
}

/**
 * On your server: a link token for one user's `DariLink.open`, as Plaid's
 * `/link/token/create`. It carries what Link offers and lasts four hours.
 * `redirectUri` defaults to the first one the app registered; `grantId`
 * opens Link on that grant to change its plans (update mode).
 */
export async function createLinkToken(
  args: Client & { clientSecret: string } & Omit<AuthorizeOptions, "gatewayUrl" | "clientId" | "redirectUri" | "state" | "responseMode"> & {
    redirectUri?: string;
  },
): Promise<{ linkToken: string; expiration: string }> {
  const response = await (args.fetch ?? fetch)(endpoint(args.gatewayUrl, "/v1/link/link_token/create"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: args.clientId,
      secret: args.clientSecret,
      ...(args.redirectUri ? { redirect_uri: args.redirectUri } : {}),
      ...(args.plans?.length ? { plans: args.plans } : {}),
      ...(args.keyProviders?.length ? { key_providers: args.keyProviders } : {}),
      ...(args.purposes ? { purposes: args.purposes } : {}),
      ...(args.inference !== undefined ? { inference: args.inference } : {}),
      ...(args.allowPooling ? { allow_pooling: true } : {}),
      ...(args.grantId ? { grant_id: args.grantId } : {}),
      ...(args.keep !== undefined ? { keep: args.keep } : {}),
    }),
  });
  const body = await json(response);
  return { linkToken: String(body.link_token), expiration: String(body.expiration) };
}

export type AuthorizeOptions = {
  keep?: LinkKeepOption;
  gatewayUrl: string;
  clientId: string;
  redirectUri: string;
  state?: string;
  // "supported", or the kinds to offer: "api_key" and plan kinds such as
  // "openai_codex". Omitting it offers every plan and API key. A plan lives on
  // the user's own computer; a self-hosted gateway offers the plans its
  // operator lists in `link.plans`.
  plans?: string[] | "supported";
  /**
   * What Link offers: `"local"` models on the user's computer, `"cloud"`
   * subscriptions and API keys, or `"both"`; at most what the app registered.
   * Defaults to what the app registered (`"cloud"` for an app registered
   * before apps chose).
   */
  inference?: "cloud" | "local" | "both";
  // The providers and gateways whose API keys the app can use, such as
  // ["anthropic", "openrouter"]; omit to offer every one.
  keyProviders?: string[];
  purposes?: { any_app?: string };
  // Let the user share several keys of one provider; by default they share
  // at most one per provider.
  allowPooling?: boolean;
  grantId?: string;
  // `web_message` posts the result to the window that opened the page.
  responseMode?: "query" | "web_message";
};

/**
 * A fresh PKCE pair and state, made on your server: keep `codeVerifier` (and
 * `state`) with the user's session, and hand the browser only `codeChallenge`
 * and `state` for `DariLink.open`. The verifier then never reaches the page,
 * and the page needs no Web Crypto.
 */
export async function createAuthorization(state?: string): Promise<{ codeVerifier: string; codeChallenge: string; state: string }> {
  const codeVerifier = randomToken(32);
  return { codeVerifier, codeChallenge: await pkceChallenge(codeVerifier), state: state ?? randomToken(16) };
}

// The approval URL for a PKCE challenge and state made elsewhere.
function authorizationUrl(args: AuthorizeOptions & { codeChallenge: string; state: string }): string {
  const url = new URL(endpoint(args.gatewayUrl, "/v1/link/authorize"));
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    state: args.state,
    code_challenge: args.codeChallenge,
    code_challenge_method: "S256",
    scope: "route",
    ...(args.keep === undefined ? {} : { keep: typeof args.keep === "string" ? args.keep : JSON.stringify(args.keep) }),
    ...(args.responseMode === "web_message" ? { response_mode: "web_message" } : {}),
    ...(args.plans?.length ? { plans: [args.plans].flat().join(" ") } : {}),
    ...(args.keyProviders?.length ? { key_providers: args.keyProviders.join(" ") } : {}),
    ...(args.inference !== undefined ? { inference: args.inference } : {}),
    ...(args.allowPooling ? { allow_pooling: "true" } : {}),
    ...(args.grantId ? { grant_id: args.grantId } : {}),
    ...Object.fromEntries(
      Object.entries(args.purposes ?? {}).flatMap(([audience, purpose]) => purpose ? [[`purpose_${audience}`, purpose]] : []),
    ),
  }).toString();
  return url.toString();
}

// The parts of a browser window `openLink` uses, so it needs no DOM types.
type LinkPopup = { closed: boolean; close(): void; location: { href: string } };
type LinkMessage = { source: unknown; origin: string; data: unknown };
type LinkChannel = { postMessage(data: unknown): void; close(): void; onmessage: ((event: { data: unknown }) => void) | null };
export type LinkBrowser = {
  open(url: string, target: string, features: string): LinkPopup | null;
  addEventListener(type: "message", listener: (event: LinkMessage) => void): void;
  removeEventListener(type: "message", listener: (event: LinkMessage) => void): void;
  // Same-origin windows only: how the redirect page reaches the opener.
  BroadcastChannel?: new (name: string) => LinkChannel;
  location?: { search: string };
  close?(): void;
  isSecureContext?: boolean;
  screenX?: number;
  screenY?: number;
  outerWidth?: number;
  outerHeight?: number;
};

const POPUP_WIDTH = 460;
const POPUP_HEIGHT = 720;
const POPUP_POLL_MS = 400;
// A closed popup may have just handed its result to `completeLink`.
const POPUP_CLOSED_GRACE_MS = 300;
const LINK_CHANNEL = "dari-link";
const STEPS: readonly LinkStep[] = ["connect_subscription", "choose_plans"];

/**
 * The approval step the user reached in the popup: `connect_subscription`
 * (no plan to share yet) or `choose_plans`. A user who denies leaves at
 * `denied`.
 */
export type LinkStep = "connect_subscription" | "choose_plans" | "denied";

/** Why the popup ended without a code, and the step the user left at (null before any). */
export type LinkExit = { error: string; step: LinkStep | null };

type LinkCallbacks = {
  fetch?: Fetch;
  window?: LinkBrowser;
  // Each step the user reaches, as they reach it.
  onEvent?: (step: LinkStep) => void;
  // Called before the call rejects: where the user left and why.
  onExit?: (exit: LinkExit) => void;
};

/**
 * `{ gatewayUrl, linkToken }` with a token from `createLinkToken` (a server
 * app); or the authorize options themselves, for an app with no server.
 */
export type OpenLinkOptions = ({ gatewayUrl: string; linkToken: string } & LinkCallbacks) | PublicLinkOptions;

type PublicLinkOptions = AuthorizeOptions & LinkCallbacks & {
  // A PKCE challenge and state your server made with `createAuthorization`
  // (recommended for a server app): the verifier stays on the server, the page
  // needs no Web Crypto, and the result's `codeVerifier` is null.
  codeChallenge?: string;
};

/**
 * Open Dari's approval page in a popup and resolve with the code once the
 * user approves. Call it from a click handler, so the browser allows the
 * popup. Send `code` and `codeVerifier` to your server to `exchange`.
 *
 * The options may be a function returning them (a promise is fine): it is
 * awaited only after the popup opens, so fetching a client id or state from
 * your server first does not get the popup blocked.
 *
 * Rejects with a `LinkError`: `popup_blocked`, `popup_closed` when the user
 * closes it, or the OAuth error the page returned, such as `access_denied`,
 * or `grant_revoked` (`unlinked`) when, in update mode, the user disconnected
 * the app.
 * The result is accepted only from the popup and from the gateway's approval
 * origin, and only with the state this call made.
 *
 * A popup that signed the user in along the way can lose its link to this
 * window; the approval then lands on your redirect URI inside the popup. Call
 * `DariLink.callback()` on that page (or load `/v1/link/callback.js` there)
 * and this call still resolves.
 */
export async function openLink(
  options: OpenLinkOptions | (() => OpenLinkOptions | Promise<OpenLinkOptions>),
  browserOverride?: LinkBrowser,
): Promise<{ code: string; state: string; codeVerifier: string | null }> {
  const browser = browserOverride
    ?? (typeof options === "function" ? undefined : options.window)
    ?? (globalThis as unknown as LinkBrowser);
  // Making PKCE in the page needs Web Crypto, which browsers give only to
  // https (or localhost) pages; a challenge from the server needs none.
  const insecure = (args: OpenLinkOptions) =>
    !("linkToken" in args) && args.codeChallenge === undefined && (browser.isSecureContext === false || globalThis.crypto?.subtle === undefined);
  const insecureError = () => new LinkError(
    "insecure_context",
    "Connect with Dari needs a secure page (https, or localhost) to make its PKCE pair, or a codeChallenge and state from your server.",
    0,
  );
  if (typeof options !== "function" && insecure(options)) {
    options.onExit?.({ error: "insecure_context", step: null });
    throw insecureError();
  }
  const left = (browser.screenX ?? 0) + Math.max(0, ((browser.outerWidth ?? POPUP_WIDTH) - POPUP_WIDTH) / 2);
  const top = (browser.screenY ?? 0) + Math.max(0, ((browser.outerHeight ?? POPUP_HEIGHT) - POPUP_HEIGHT) / 2);
  // Opened before anything is awaited, while the click still allows it.
  const popup = browser.open(
    "about:blank",
    "dari-link",
    `popup=yes,width=${POPUP_WIDTH},height=${POPUP_HEIGHT},left=${Math.round(left)},top=${Math.round(top)}`,
  );
  if (popup === null) {
    if (typeof options !== "function") options.onExit?.({ error: "popup_blocked", step: null });
    throw new LinkError("popup_blocked", "Allow pop-ups for this site, then connect again.", 0);
  }
  let args: OpenLinkOptions;
  let request: { url: string; codeVerifier: string | null; state: string };
  let origin: string;
  try {
    args = typeof options === "function" ? await options() : options;
    if (insecure(args)) {
      args.onExit?.({ error: "insecure_context", step: null });
      throw insecureError();
    }
    [request, origin] = await Promise.all([linkRequest(args), approvalOrigin(args)]);
  } catch (error) {
    popup.close();
    throw error;
  }
  return await new Promise((resolve, reject) => {
    const channel = browser.BroadcastChannel ? new browser.BroadcastChannel(LINK_CHANNEL) : null;
    let settled = false;
    let step: LinkStep | null = null;
    const fail = (error: LinkError, exitStep: LinkStep | null) => {
      args.onExit?.({ error: error.code, step: exitStep });
      reject(error);
    };
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      browser.removeEventListener("message", onMessage);
      channel?.close();
      clearInterval(poll);
      settle();
    };
    const onMessage = (event: LinkMessage) => {
      if (event.source === popup && event.origin === origin) accept(event.data);
    };
    const accept = (data: unknown) => {
      const message = data as Record<string, unknown> | null;
      if (typeof message !== "object" || message === null || message.state !== request.state) return;
      // A step the user reached, not a result.
      if (message.type === "dari-link-event") {
        if (STEPS.includes(message.event as LinkStep)) {
          step = message.event as LinkStep;
          args.onEvent?.(step);
        }
        return;
      }
      // Only a result ends the flow; anything else is ignored.
      if (message.type !== "dari-link" || (typeof message.code !== "string" && typeof message.error !== "string")) return;
      finish(() => {
        if (typeof message.code === "string") {
          resolve({ code: message.code, state: request.state, codeVerifier: request.codeVerifier });
        } else {
          const code = typeof message.error === "string" ? message.error : "invalid_request";
          fail(new LinkError(
            code,
            typeof message.error_description === "string" ? message.error_description : `Dari Link was not approved: ${code}.`,
            0,
          ), code === "access_denied" ? "denied" : step);
        }
      });
      if (!popup.closed) popup.close();
    };
    const poll = setInterval(() => {
      if (!popup.closed) return;
      clearInterval(poll);
      setTimeout(
        () => finish(() => fail(new LinkError("popup_closed", "The Dari window was closed before approving.", 0), step)),
        POPUP_CLOSED_GRACE_MS,
      );
    }, POPUP_POLL_MS);
    browser.addEventListener("message", onMessage);
    // Only this origin's windows share the channel.
    if (channel) channel.onmessage = (event) => accept(event.data);
    popup.location.href = request.url;
  });
}

// The approval URL to open, and the state its result comes back with.
async function linkRequest(args: OpenLinkOptions): Promise<{ url: string; codeVerifier: string | null; state: string }> {
  if ("linkToken" in args) {
    const url = new URL(endpoint(args.gatewayUrl, "/v1/link/authorize"));
    url.search = new URLSearchParams({ link_token: args.linkToken, response_mode: "web_message" }).toString();
    // The gateway returns the link token as the state.
    return { url: url.toString(), codeVerifier: null, state: args.linkToken };
  }
  const supplied = args.codeChallenge;
  if (supplied === undefined) return await authorizeUrl({ ...args, responseMode: "web_message" });
  if (args.state === undefined) {
    throw new LinkError("invalid_request", "Pass the state your server made with the codeChallenge.", 0);
  }
  return {
    url: authorizationUrl({ ...args, codeChallenge: supplied, state: args.state, responseMode: "web_message" }),
    codeVerifier: null,
    state: args.state,
  };
}

/**
 * On your redirect URI's page: hand an approval that arrived there in the
 * popup to the window that called `DariLink.open`, and close the popup.
 * Returns false when the page holds no Dari Link result.
 */
export function completeLink(args: { window?: LinkBrowser } = {}): boolean {
  const browser = args.window ?? (globalThis as unknown as LinkBrowser);
  const params = new URLSearchParams(browser.location?.search ?? "");
  const state = params.get("state");
  const code = params.get("code");
  const error = params.get("error");
  if (state === null || (code === null && error === null) || !browser.BroadcastChannel) return false;
  const channel = new browser.BroadcastChannel(LINK_CHANNEL);
  channel.postMessage({
    type: "dari-link",
    state,
    ...(code !== null ? { code } : { error, error_description: params.get("error_description") ?? undefined }),
  });
  channel.close();
  browser.close?.();
  return true;
}

/** The Dari mark: a white turtle on a black disc, square, scalable. */
export const DARI_MARK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="20" height="20" aria-hidden="true">'
  + '<circle cx="512" cy="512" r="462" fill="#000"/><g fill="#fff">'
  + '<path d="M227.174 643.267C309.13 501.04 353.3 382.247 461.711 379.747c100.278 6.927 172.975 162.686 217.376 263.52h110.942c-81.304-117.797-196.325-301.555-326.906-303.36-166.044-4.954-236.495 312.426-235.949 303.36"/>'
  + '<path d="M657.933 552.765h177.78V487.33l-224.079 18.712 44.162 15.727zM327.444 446.849h14.02v89.346h-14.02zM368.884 403.285h13.92v129.377h-13.92zM413.178 382.234h13.886v144.712h-13.886zm48.935-4.033h13.886v144.712h-13.886zM512.336 410.531v118.442h13.887V423.498a300 300 0 0 0-13.887-12.967M593.563 507.768l-329.946 33.841-85.683 11.157h444.87c-9.563-15.205-19.29-30.327-29.241-44.998"/>'
  + "</g></svg>";

// What `renderButton` needs of an element, so this file needs no DOM types.
type ButtonHost = {
  innerHTML: string;
  querySelector(selector: string): { addEventListener(type: "click", listener: () => void): void } | null;
};

/**
 * Render the standard "Connect with Dari" button into `container` and call
 * `onClick` (which should call `DariLink.open`) when it is pressed. `dark`
 * (the default) is for light pages: black button, white text; `light` is for
 * dark pages. The button is 40px tall with the mark at 20px; see the README's
 * button guidelines.
 */
export function renderButton(
  container: ButtonHost,
  options: { onClick: () => void; theme?: "dark" | "light"; label?: string },
): void {
  const dark = (options.theme ?? "dark") === "dark";
  const label = (options.label ?? "Connect with Dari")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  container.innerHTML = `<button type="button" data-dari-link style="display:inline-flex;align-items:center;gap:8px;height:40px;padding:0 16px 0 12px;`
    + `border-radius:8px;border:1px solid ${dark ? "#000" : "#d4d4d8"};background:${dark ? "#000" : "#fff"};color:${dark ? "#fff" : "#000"};`
    + `font:500 14px/1 system-ui,-apple-system,sans-serif;cursor:pointer">${DARI_MARK_SVG.replace('fill="#000"', `fill="${dark ? "#fff" : "#000"}"`).replace('<g fill="#fff">', `<g fill="${dark ? "#000" : "#fff"}">`)}${label}</button>`;
  container.querySelector("button[data-dari-link]")?.addEventListener("click", options.onClick);
}

/**
 * `DariLink.open(...)` is the one call a "Connect with Dari" button makes;
 * `DariLink.callback()` goes on the redirect URI's page; `DariLink.renderButton`
 * draws the button.
 */
export const DariLink = { open: openLink, callback: completeLink, renderButton };

// The origin the approval page posts its result from, as the gateway's
// metadata names it: the gateway's public origin.
async function approvalOrigin(args: Gateway): Promise<string> {
  const response = await (args.fetch ?? fetch)(endpoint(args.gatewayUrl, "/.well-known/oauth-authorization-server"));
  const origin = (await json(response)).web_message_origin;
  return typeof origin === "string" ? origin : new URL(args.gatewayUrl).origin;
}

/**
 * Redeem the code `DariLink.open` returned for the grant's first tokens. A
 * code from a link token needs only your client secret; one from an
 * authorize URL also needs its `redirectUri` and `codeVerifier`.
 *
 * When `credentials` storage is given, sends the user's current app-kept
 * credentials bundle (if any) and saves the merged bundle that comes back.
 */
export async function exchange(
  args: Client & {
    code: string;
    redirectUri?: string;
    codeVerifier?: string;
    credentials?: LinkCredentialsStorage;
  },
): Promise<LinkTokenSet> {
  const current = args.credentials ? await loadCredentials(args.credentials) : null;
  const payload = await tokenCall(args, {
    grant_type: "authorization_code",
    code: args.code,
    ...(args.redirectUri ? { redirect_uri: args.redirectUri } : {}),
    ...(args.codeVerifier ? { code_verifier: args.codeVerifier } : {}),
    ...(current !== null ? { credentials: current } : {}),
  });
  if (args.credentials && typeof payload.credentials === "string") {
    await args.credentials.save(payload.credentials);
  }
  return tokenSet(payload);
}

/**
 * A new access token. A public client's refresh token rotates: the one passed
 * in stops working. A confidential client's stays the same.
 */
export async function refresh(args: Client & { refreshToken: string }): Promise<LinkTokenSet> {
  return tokenSet(await tokenCall(args, { grant_type: "refresh_token", refresh_token: args.refreshToken }));
}

/**
 * Refresh any expiring app-kept provider tokens in `credentials` for the grant
 * named by `refreshToken`, dropping plans no longer in the grant or refused by
 * their provider. `linkFetch` calls this automatically on `401
 * credentials_expired`; call it directly when managing headers yourself.
 */
export async function refreshCredentials(
  args: Client & { refreshToken: string; credentials: string },
): Promise<LinkCredentialsRefresh> {
  const response = await (args.fetch ?? fetch)(endpoint(args.gatewayUrl, "/v1/link/credentials/refresh"), {
    method: "POST",
    headers: clientHeaders(args),
    body: new URLSearchParams({
      client_id: args.clientId,
      refresh_token: args.refreshToken,
      credentials: args.credentials,
    }),
  });
  const payload = await json(response);
  return {
    credentials: String(payload.credentials),
    dropped: Array.isArray(payload.dropped) ? payload.dropped.map(String) : [],
  };
}

/**
 * Mint a child token for a sandbox or worker, from the grant's refresh token
 * or token storage (as `linkFetch` takes them), or from an access token: it
 * serves only its models (each at one thinking level when pinned) for up to
 * twelve hours, cannot refresh, mint, or read the grant, and dies with the
 * grant. When `credentials` storage is given, app-kept plans covering those
 * models have their current provider access tokens sealed inside the child
 * token; its expiry is then the earlier of `expiresIn` and those tokens'.
 */
export async function childToken(args: Client & ({ accessToken: string } | LinkTokens) & {
  // Such as `[{ model: "dari/model/openai/gpt-5.5", thinking: "high" }]`.
  models: Array<{ model: string; thinking?: string }>;
  // Together, bind one exact model to the sole gateway-kept subscription.
  planId?: string;
  planKind?: string;
  // Seconds, 60 to 43200; an hour when omitted.
  expiresIn?: number;
  // Labels for the child token's requests, like the X-Dari-Tags header.
  tags?: Record<string, string>;
  // Storage for app-kept credentials, sealed into the child token for the requested models.
  credentials?: CredentialStore;
  now?: () => number;
}): Promise<LinkChildToken> {
  const { planId, planKind } = args;
  const bound = planId !== undefined || planKind !== undefined;
  if (bound && (!planId || !planKind || args.models.length !== 1)) {
    throw new LinkError("invalid_target", "Supply one plan ID, plan kind and model together.", 400);
  }
  const pinned = args.models.some((entry) => entry.thinking);
  const credSource = credentialSource(args);
  let creds = credSource ? await credSource.load() : null;
  const mint = async (accessToken: string, currentCreds: string | null) => await tokenCall(args, [
    ["grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"],
    ["subject_token", accessToken],
    ...(planId && planKind ? [["plan_id", planId], ["plan_kind", planKind]] as [string, string][] : []),
    ["subject_token_type", "urn:ietf:params:oauth:token-type:access_token"],
    ...args.models.map((entry): [string, string] => ["model", entry.model]),
    // One level per model, in order, when any is pinned.
    ...(pinned ? args.models.map((entry): [string, string] => ["thinking", entry.thinking || "default"]) : []),
    ...(args.expiresIn === undefined ? [] : [["expires_in", String(args.expiresIn)] as [string, string]]),
    ...(args.tags && Object.keys(args.tags).length > 0
      ? [["tags", Object.entries(args.tags).map(([key, value]) => `${key}=${value}`).join(",")] as [string, string]]
      : []),
    ...(currentCreds !== null ? [["credentials", currentCreds] as [string, string]] : []),
  ]);
  let payload: Record<string, unknown>;
  if ("accessToken" in args) {
    payload = await mint(args.accessToken, creds);
  } else {
    // Refreshing the grant's access token (and app-kept credentials if expired) as linkFetch does.
    const source = tokenSource(args);
    let tokens = await source.fresh();
    let rotatedToken = false;
    let refreshedCreds = false;
    while (true) {
      try {
        payload = await mint(tokens.accessToken, creds);
        break;
      } catch (error) {
        if (error instanceof LinkError && error.code === "invalid_grant" && !rotatedToken) {
          rotatedToken = true;
          tokens = await source.rotate(tokens);
          continue;
        }
        if (error instanceof LinkError && error.code === "credentials_expired" && !refreshedCreds && credSource && creds !== null) {
          refreshedCreds = true;
          creds = await credSource.refresh(creds, tokens.refreshToken);
          continue;
        }
        throw error;
      }
    }
  }
  // Older issuers silently ignore unknown exchange parameters. Never hand
  // their model-only token to a worker that asked for a plan boundary.
  if (bound) {
    const requested = args.models[0]!;
    const name = requested.model.startsWith("dari/model/") ? requested.model : `dari/model/${requested.model}`;
    const thinking = !requested.thinking || requested.thinking === "default" ? null : requested.thinking;
    if (typeof payload.access_token !== "string" || !payload.access_token.trim()
      || typeof payload.expires_in !== "number" || !Number.isSafeInteger(payload.expires_in) || payload.expires_in <= 0
      || payload.plan_id !== planId || payload.plan_kind !== planKind || !Array.isArray(payload.models)
      || payload.models.length !== 1 || payload.models[0]?.model !== name
      || payload.models[0]?.thinking !== thinking) {
      throw new LinkError("plan_pin_unconfirmed", "The gateway did not confirm the requested plan and model.", 502);
    }
  }
  return {
    ...(bound ? { planId, planKind } : {}),
    accessToken: String(payload.access_token),
    expiresAt: Date.now() + Number(payload.expires_in) * 1000,
    models: payload.models as LinkChildToken["models"],
  };
}

/** End the grant a token belongs to, as when the user disconnects in the app. */
export async function revoke(args: Client & { token: string }): Promise<void> {
  const response = await (args.fetch ?? fetch)(endpoint(args.gatewayUrl, "/v1/link/revoke"), {
    method: "POST",
    headers: clientHeaders(args),
    body: new URLSearchParams({ client_id: args.clientId, token: args.token }),
  });
  if (!response.ok) await json(response);
}

/**
 * A fetch for the gateway on one grant: paths resolve against `gatewayUrl`
 * and the access token is attached, refreshed shortly before it expires and
 * once after a 401 for an expired token. When `credentials` storage is given,
 * each request also carries `Dari-Credentials`, and a `401 credentials_expired`
 * refreshes the bundle once through `/v1/link/credentials/refresh` (one refresh
 * at a time per process per grant, reloading storage on `409 refresh_race`),
 * saves it, and retries. A server passes the grant's `refreshToken`; a public
 * client passes its storage, which is then the source of truth: the tokens are
 * read with `loadTokens` on every call, and every new token set reaches
 * `saveTokens` before use. Concurrent calls in a process share one refresh. A
 * grant that is gone throws LinkError with code `invalid_grant` from the
 * refresh, and a revoked access token's 401 (`grant_revoked`) is returned as
 * it is: either way the user is unlinked and must link again. With no tokens
 * stored it throws `not_linked`.
 */
export function linkFetch(args: Client & LinkTokens & {
  credentials?: CredentialStore;
  now?: () => number;
}): (input: string, init?: RequestInit) => Promise<Response> {
  const fetchImpl = args.fetch ?? fetch;
  const source = tokenSource(args);
  const credSource = credentialSource(args);

  const call = (tokens: HeldTokens, creds: string | null, input: string, init: RequestInit | undefined) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${tokens.accessToken}`);
    if (creds !== null) headers.set("dari-credentials", creds);
    return fetchImpl(endpoint(args.gatewayUrl, input), { ...init, headers });
  };

  return async (input, init) => {
    let tokens = await source.fresh();
    let creds = credSource ? await credSource.load() : null;
    let response = await call(tokens, creds, input, init);
    let rotatedToken = false;
    let refreshedCreds = false;
    while (response.status === 401 && replayable(init?.body)) {
      const code = await errorCode(response.clone());
      // A revoked grant cannot be refreshed back to life.
      if (code === "grant_revoked") return response;
      if (code === "credentials_expired") {
        if (refreshedCreds || !credSource || creds === null) return response;
        refreshedCreds = true;
        creds = await credSource.refresh(creds, tokens.refreshToken);
        if (creds === null) return response;
      } else {
        if (rotatedToken) return response;
        rotatedToken = true;
        tokens = await source.rotate(tokens);
      }
      response = await call(tokens, creds, input, init);
    }
    return response;
  };
}

/** Pick an explicit model from one native connection. A grant containing
 * ChatGPT stays entirely on loopback, including its local models. A pure
 * Local Inference grant uses the existing device relay, never a cloud model. */
export async function nativeLinkResponse(
  client: TokenStorage & { clientId: string; fetch?: Fetch; port?: number },
  body: { model: string; input: unknown; [key: string]: unknown },
  signal?: AbortSignal,
): Promise<Response> {
  const current = await client.loadTokens();
  if (!current) throw new LinkError("not_linked", "Connect with Dari first.", 0);
  if (current.plans.some(plan => plan.local_chatgpt)) return localChatGPTResponse(client, body, signal);
  if (!body.model.startsWith("dari/model/local/") || !current.plans.length ||
    !current.plans.every(plan => plan.kind === "local" && plan.kept_by === "device")) {
    throw new LinkError("invalid_request", "Choose a connected local model.", 0);
  }
  return linkFetch({
    ...client, gatewayUrl: "https://routing.dari.dev",
    async loadTokens() {
      // Never relay a prompt if storage switched to a different connection.
      const stored = await client.loadTokens();
      return stored?.grantId === current.grantId ? stored : null;
    },
  })("/v1/responses", {
    method: "POST", redirect: "error", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), ...(signal && { signal }),
  });
}

/** Native clients only. Send a Responses request to Dari on this Mac, never
 * to the hosted model API or a URL supplied by the grant. */
export async function localChatGPTResponse(
  client: TokenStorage & { clientId: string; fetch?: Fetch; port?: number },
  body: { model: string; input: unknown; [key: string]: unknown },
  signal?: AbortSignal,
): Promise<Response> {
  const port = client.port ?? 7340;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^dari\/model\/(openai|local)\//.test(body.model)) {
    throw new LinkError("invalid_request", "Use a local port and an explicit ChatGPT or local model.", 0);
  }
  const tokens = await tokenSource({
    ...client, gatewayUrl: "https://routing.dari.dev",
    async loadTokens() {
      const current = await client.loadTokens();
      if (!current || current.plans.filter(plan => plan.local_chatgpt).length !== 1) {
        throw new LinkError("not_linked", "Connect ChatGPT on this Mac first.", 0);
      }
      return current;
    },
  }).fresh();
  return (client.fetch ?? fetch)(`http://127.0.0.1:${port}/v1/link/local/responses`, {
    method: "POST", redirect: "error", credentials: "omit", ...(signal && { signal }),
    headers: { authorization: `Bearer ${tokens.accessToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export type LinkUsageTotals = {
  requests: number;
  // Requests the provider or Dari failed; they count in `requests` too.
  errors: number;
  // Excludes cache reads and writes, whatever protocol the requests spoke.
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type LinkUsage = LinkUsageTotals & {
  // Every request received before this time is counted; null when the
  // gateway cannot tell (hosted Dari, for now).
  completeThrough: string | null;
  // Per model and thinking level served, most requests first.
  byModel: Array<LinkUsageTotals & { model: string; thinking: string | null }>;
  // With `groupByTag`: per value of that tag (null: requests without it).
  byTag?: Array<LinkUsageTotals & { value: string | null }>;
};

// A `linkFetch` the app already made, or what makes one.
type GrantCall =
  | { fetcher: (input: string, init?: RequestInit) => Promise<Response> }
  | (Client & LinkTokens & { credentials?: CredentialStore; now?: () => number });

/**
 * What the grant holds now: its plans and API keys, whether each can serve,
 * the models they serve, and the user's budget. It makes no provider call,
 * so it is the cheap check before a long run, and what a connections list
 * shows. A grant that is gone throws a LinkError whose `unlinked` is true.
 */
export async function grant(args: GrantCall): Promise<LinkGrant> {
  const fetcher = "fetcher" in args ? args.fetcher : linkFetch(args);
  return grantOf(await json(await fetcher("/v1/link/grant")));
}

/**
 * What the grant's requests used, child tokens' included: only requests
 * carrying every given tag (X-Dari-Tags or a child token's tags), received
 * in [since, until), and with `groupByTag` also totalled per value of that
 * tag. Takes the grant's `refreshToken` or token storage as `linkFetch`
 * does, or the `linkFetch` your app already made as `fetcher`.
 */
export async function usage(args: GrantCall & {
  tags?: Record<string, string>;
  since?: Date;
  until?: Date;
  groupByTag?: string;
}): Promise<LinkUsage> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(args.tags ?? {})) params.append("tag", `${key}=${value}`);
  if (args.since) params.set("since", args.since.toISOString());
  if (args.until) params.set("until", args.until.toISOString());
  if (args.groupByTag) params.set("group_by", `tag:${args.groupByTag}`);
  const query = params.toString();
  const fetcher = "fetcher" in args ? args.fetcher : linkFetch(args);
  const response = await fetcher(`/v1/link/usage${query ? `?${query}` : ""}`);
  const payload = await json(response) as Record<string, unknown> & {
    complete_through: string | null;
    by_model: Array<Record<string, unknown> & { model: string; thinking: string | null }>;
    by_tag?: Array<Record<string, unknown> & { value: string | null }>;
  };
  return {
    ...usageTotals(payload),
    completeThrough: payload.complete_through,
    byModel: payload.by_model.map((row) => ({ ...usageTotals(row), model: row.model, thinking: row.thinking })),
    ...(payload.by_tag === undefined ? {} : { byTag: payload.by_tag.map((row) => ({ ...usageTotals(row), value: row.value })) }),
  };
}

function usageTotals(row: Record<string, unknown>): LinkUsageTotals {
  return {
    requests: row.requests as number,
    errors: row.errors as number,
    inputTokens: row.input_tokens as number,
    outputTokens: row.output_tokens as number,
    cacheReadTokens: row.cache_read_tokens as number,
    cacheWriteTokens: row.cache_write_tokens as number,
  };
}

/**
 * Where a public client keeps one grant's tokens. `loadTokens` returns null
 * when the user has not linked (or unlinked): calls then throw LinkError
 * `not_linked` without reaching the gateway.
 */
export type TokenStorage = {
  loadTokens: () => LinkTokenSet | null | Promise<LinkTokenSet | null>;
  saveTokens: (tokens: LinkTokenSet) => void | Promise<void>;
};

/**
 * One grant's tokens. A server with a client secret passes `refreshToken`,
 * the one string it stores for the grant: it never changes, and the access
 * tokens made from it are kept in this process. A public client's refresh
 * token rotates on every use, so it passes its storage.
 */
export type LinkTokens = { refreshToken: string } | TokenStorage;

// What a grant's tokens are read for.
type HeldTokens = Pick<LinkTokenSet, "accessToken" | "refreshToken" | "expiresAt">;

// The access tokens this process made from refresh tokens, by gateway,
// client, and refresh token, and each one's refresh in flight.
const held = new Map<string, HeldTokens>();
const refreshes = new Map<string, Promise<HeldTokens>>();
// App-kept credentials refreshes in flight, one per process per grant.
const credentialRefreshes = new Map<string, Promise<string | null>>();

async function loadCredentials(storage: CredentialStore): Promise<string | null> {
  const value = await storage.load();
  return typeof value === "string" && value.length > 0 ? value : null;
}

// How long a process that lost a refresh race waits for the winner's save.
const RACE_POLL_MS = 100;
const RACE_WAIT_MS = 10_000;

// One grant's app-kept credentials: read from storage, refreshed at most once
// at a time per process per grant, and reloaded from storage on refresh_race.
function credentialSource(args: Client & { credentials?: CredentialStore }) {
  const storage = args.credentials;
  if (!storage) return null;
  let refreshing: Promise<string | null> | null = null;
  const refreshOnce = (stale: string, refreshToken: string): Promise<string | null> => {
    const key = `${args.gatewayUrl}\n${args.clientId}\n${refreshToken}`;
    const running = credentialRefreshes.get(key) ?? refreshing;
    if (running !== null) return running;
    const started = (async () => {
      try {
        // Another call or process may have refreshed since `stale` was read.
        const stored = await loadCredentials(storage);
        if (stored !== stale && (stored !== null || "saveRefresh" in storage)) return stored;
        const current = stored ?? stale;
        try {
          const next = await refreshCredentials({ ...args, refreshToken, credentials: current });
          if ("saveRefresh" in storage) return await storage.saveRefresh(current, next.credentials);
          await storage.save(next.credentials);
          return next.credentials;
        } catch (error) {
          // Another process is rotating these credentials and will save what it
          // receives; it may still be waiting on the provider.
          if (error instanceof LinkError && error.code === "refresh_race") {
            for (let waited = 0; ; waited += RACE_POLL_MS) {
              const reloaded = await loadCredentials(storage);
              if (reloaded !== current || waited >= RACE_WAIT_MS) return reloaded;
              await new Promise((resolve) => setTimeout(resolve, RACE_POLL_MS));
            }
          }
          throw error;
        }
      } finally {
        refreshing = null;
        credentialRefreshes.delete(key);
      }
    })();
    refreshing = started;
    credentialRefreshes.set(key, started);
    return started;
  };
  return {
    load: () => loadCredentials(storage),
    refresh: refreshOnce,
  };
}

// One grant's tokens: fresh ones, refreshed shortly before they expire, and
// a rotation that concurrent callers share.
function tokenSource(args: Client & LinkTokens & { now?: () => number }) {
  const now = args.now ?? Date.now;
  // A refresh token that never rotates names its grant for the whole process.
  const key = "refreshToken" in args ? `${args.gatewayUrl}\n${args.clientId}\n${args.refreshToken}` : null;
  if (key !== null && !args.clientSecret) {
    throw new LinkError(
      "invalid_request",
      "Only a client with a clientSecret keeps one refresh token; a public client's rotates, so pass loadTokens and saveTokens.",
      0,
    );
  }
  const load = async (): Promise<HeldTokens> => {
    // No access token made yet: the first call refreshes.
    if ("refreshToken" in args) return held.get(key!) ?? { accessToken: "", refreshToken: args.refreshToken, expiresAt: 0 };
    const stored = await args.loadTokens();
    if (stored === null) throw new LinkError("not_linked", "This user has not linked a Dari Link grant.", 0);
    return stored;
  };
  const save = async (next: LinkTokenSet): Promise<void> => {
    if (!("refreshToken" in args)) return await args.saveTokens(next);
    for (const [other, tokens] of held) if (tokens.expiresAt <= now()) held.delete(other);
    held.set(key!, { accessToken: next.accessToken, refreshToken: next.refreshToken, expiresAt: next.expiresAt });
  };
  // One refresh at a time: per call site with storage, per process with a refresh token.
  let refreshing: Promise<HeldTokens> | null = null;
  const rotate = (stale: HeldTokens): Promise<HeldTokens> => {
    const running = key === null ? refreshing : refreshes.get(key) ?? null;
    if (running !== null) return running;
    const started = (async () => {
      try {
        // Another call or process may have refreshed since `stale` was read.
        const stored = await load();
        if (stored.accessToken !== stale.accessToken) return stored;
        try {
          const next = await refresh({ ...args, refreshToken: stored.refreshToken });
          await save(next);
          return next;
        } catch (error) {
          if (!(error instanceof LinkError) || error.code !== "refresh_race") throw error;
          // Another tab or process rotated this refresh token a moment ago and
          // is saving what it received. Wait for that save, so the call goes
          // out on the new tokens, not the ones just replaced.
          const deadline = Date.now() + REFRESH_RACE_WAIT_MS;
          for (;;) {
            const saved = await load();
            const remaining = deadline - Date.now();
            if (saved.refreshToken !== stored.refreshToken || remaining <= 0) return saved;
            await new Promise((resolve) => setTimeout(resolve, Math.min(REFRESH_RACE_POLL_MS, remaining)));
          }
        }
      } finally {
        if (key === null) refreshing = null;
        else refreshes.delete(key);
      }
    })();
    if (key === null) refreshing = started;
    else refreshes.set(key, started);
    return started;
  };
  return {
    rotate,
    async fresh(): Promise<HeldTokens> {
      const tokens = await load();
      return tokens.expiresAt - now() < REFRESH_EARLY_MS ? await rotate(tokens) : tokens;
    },
  };
}

// A form field may repeat when given as pairs.
async function tokenCall(
  args: Client,
  body: Record<string, string> | Array<[string, string]>,
): Promise<Record<string, unknown>> {
  const fields = Array.isArray(body) ? body : Object.entries(body);
  const response = await (args.fetch ?? fetch)(endpoint(args.gatewayUrl, "/v1/link/token"), {
    method: "POST",
    headers: clientHeaders(args),
    body: new URLSearchParams([["client_id", args.clientId], ...fields]),
  });
  return await json(response);
}

// A confidential client proves its secret with HTTP Basic.
function clientHeaders(args: Client): Record<string, string> {
  return {
    "content-type": "application/x-www-form-urlencoded",
    ...(args.clientSecret
      ? { authorization: `Basic ${btoa(`${encodeURIComponent(args.clientId)}:${encodeURIComponent(args.clientSecret)}`)}` }
      : {}),
  };
}

function tokenSet(payload: Record<string, unknown>): LinkTokenSet {
  return {
    ...grantOf(payload),
    accessToken: String(payload.access_token),
    refreshToken: String(payload.refresh_token),
    expiresAt: Date.now() + Number(payload.expires_in) * 1000,
    ...(typeof payload.credentials === "string" ? { credentials: payload.credentials } : {}),
  };
}

function grantOf(payload: Record<string, unknown>): LinkGrant {
  return {
    grantId: String(payload.grant_id),
    scope: typeof payload.scope === "string" ? payload.scope : "route",
    budget: Array.isArray(payload.budget) ? payload.budget as LinkBudgetWindow[] : [],
    state: payload.state === "unavailable" ? "unavailable" : "ready",
    reason: typeof payload.reason === "string" ? payload.reason as LinkUnavailableReason : null,
    availableAt: typeof payload.available_at === "string" ? payload.available_at : null,
    plans: Array.isArray(payload.plans) ? payload.plans as LinkPlan[] : [],
    models: Array.isArray(payload.models) ? payload.models as LinkModel[] : [],
    routes: payload.routes === true,
    routingContextWindow: Number(payload.routing_context_window),
    routers: Array.isArray(payload.routers) ? payload.routers as LinkRouter[] : [],
    manageUrl: String(payload.manage_url),
  };
}

// The JSON body of a successful response; otherwise a LinkError from either
// error shape (OAuth `error`, or the gateway's `error.code`).
async function json(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json().catch(() => null);
  const record = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
  if (response.ok) return record;
  const error = record.error;
  if (typeof error === "string") {
    const { error: _error, error_description: description, error_code: specific, ...detail } = record;
    throw new LinkError(typeof specific === "string" ? specific : error, String(description ?? error), response.status, detail);
  }
  if (typeof error === "object" && error !== null) {
    const { code, message, ...detail } = error as Record<string, unknown>;
    throw new LinkError(String(code ?? "error"), String(message ?? "Dari Link request failed."), response.status, detail);
  }
  throw new LinkError("error", `Dari Link request failed with status ${response.status}.`, response.status);
}

// The error code of a refused gateway response, or null.
async function errorCode(response: Response): Promise<string | null> {
  const body: unknown = await response.json().catch(() => null);
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : null;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : null;
  return typeof code === "string" ? code : null;
}

// A path on the gateway, or a full URL on its origin: the token is never sent anywhere else.
function endpoint(gatewayUrl: string, path: string): string {
  if (!/^https?:\/\//.test(path)) return `${gatewayUrl.replace(/\/+$/, "")}${path.startsWith("/") ? "" : "/"}${path}`;
  if (new URL(path).origin !== new URL(gatewayUrl).origin) {
    throw new LinkError("invalid_request", `Dari Link sends its token only to ${new URL(gatewayUrl).origin}.`, 0);
  }
  return path;
}

// A body that can be sent twice: a stream is spent by the first attempt.
function replayable(body: RequestInit["body"]): boolean {
  return body === undefined || body === null || typeof body === "string"
    || body instanceof URLSearchParams || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
    || (typeof Blob !== "undefined" && body instanceof Blob)
    || (typeof FormData !== "undefined" && body instanceof FormData);
}

function randomToken(bytes: number): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function pkceChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
