import { createHash, randomBytes } from "node:crypto";

/**
 * OAuth protocols for personal subscriptions: Claude Code (PKCE, the user
 * pastes back the `code#state` Anthropic shows), ChatGPT (Sign in with
 * ChatGPT's plan usage for locally hosted apps: PKCE to a 127.0.0.1 loopback
 * the Dari CLI listens on, which hands the callback URL back), Muse Code (Meta's device code, then the
 * subscription's Model API key minted from the sign-in token), OpenCode Go
 * (the OpenCode Console device sign-in `opencode auth login` runs, scoped to
 * the workspace that holds the plan), Grok (xAI's device sign-in, as its
 * own coding agent runs it), and Vercel
 * Token Pass (no protocol: the plan is a Token Pass key the user pastes).
 * Every network call goes through the injected `fetch`.
 */

export type SubscriptionProvider =
  | "anthropic_claude_code"
  | "openai_codex"
  | "meta_muse"
  | "opencode_go"
  | "xai_grok"
  | "vercel_token_pass";

export const SUBSCRIPTION_PROVIDERS: readonly SubscriptionProvider[] = [
  "anthropic_claude_code",
  "openai_codex",
  "meta_muse",
  "opencode_go",
  "xai_grok",
  "vercel_token_pass",
];

const OPENCODE_CONSOLE_URL = "https://opencode.ai/console";
export const OPENCODE_CLIENT_ID = "opencode-cli";
const OPENCODE_TOKEN_URL = `${OPENCODE_CONSOLE_URL}/auth/device/token`;

export const OPENCODE_APPROVAL_PENDING =
  "OpenCode approval is still pending. Enter the code in the OpenCode console, finish approval, then try again.";

export type OAuthFetch = (url: string, init: RequestInit) => Promise<Response>;

export type OAuthOptions = {
  fetch: OAuthFetch;
  now?: Date;
  // This gateway's stable, opaque id for Sign in with ChatGPT
  // (`ext_agent_host_id`); a ChatGPT sign-in needs it.
  agentHostId?: string;
};

/** The provider refused or could not be reached (HTTP 502 at the edge). */
export class SubscriptionOAuthProviderError extends Error {
  // `errorCode` is the provider's OAuth `error` code, such as `authorization_pending`.
  constructor(message: string, readonly status?: number, readonly errorCode?: string, readonly networkError = false) {
    super(message);
    this.name = "SubscriptionOAuthProviderError";
  }
}

/** The user's input or flow state is wrong (HTTP 400 at the edge). */
export class SubscriptionOAuthInputError extends Error {
  constructor(message: string, readonly code:
    | "invalid_authorization" | "authorization_pending" | "slow_down"
    | "authorization_denied" | "authorization_expired" = "invalid_authorization") {
    super(message);
    this.name = "SubscriptionOAuthInputError";
  }
}

export type OAuthAuthorization = {
  authorizationUrl: string;
  expiresAt: Date;
  // Shown to the user for the device-code flow only.
  userCode: string | null;
  interval?: number;
  // Secret per-flow state the completion step needs.
  flow: Record<string, string>;
};

// A Muse Code plan's access token is the Model API key minted for it, and its
// refresh token the Meta sign-in token the key is minted from.
export type OAuthTokens = {
  provider: SubscriptionProvider;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  // The ChatGPT workspace the token acts for, when its ID token names one;
  // null for Claude Code.
  accountId: string | null;
  accountEmail: string | null;
  // When the sign-in itself ends, which refreshing does not extend; absent
  // when the provider does not say. Only Claude does.
  signInExpiresAt?: Date;
};

const FLOW_TIMEOUT_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const INCOMPLETE = "Subscription OAuth provider returned an incomplete response.";

export const CLAUDE_CODE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize";
const CLAUDE_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
// Anthropic shows `code#state` on its own callback page for the user to paste back.
const CLAUDE_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
const CLAUDE_CODE_SCOPES =
  "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

// ChatGPT plans use Sign in with ChatGPT's plan usage for locally hosted apps
// (https://developers.openai.com/siwc/token-sharing-open-source): each sign-in
// registers a client of its own, whose id OpenAI returns on the callback, and
// the plan's token calls the public Responses API.
const CHATGPT_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const CHATGPT_AGENT_NAME = "Dari";
const CHATGPT_AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const CHATGPT_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const CHATGPT_RESOURCE = "https://api.openai.com/v1";
// OpenAI takes only a 127.0.0.1 loopback callback. The Dari CLI listens on the
// one in the authorization URL and hands back the URL the browser lands on.
const CHATGPT_REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
const CHATGPT_PLAN_SCOPE = "chatgpt.tokens.use.direct";
const CHATGPT_SCOPES = `openid profile email offline_access resource.invoke ${CHATGPT_PLAN_SCOPE}`;
const CHATGPT_ACCOUNT_CLAIM = "https://api.openai.com/auth";
// A ChatGPT plan's stored refresh token names the client its sign-in
// registered, which every refresh must send: `siwc:<client id>:<token>`.
const CHATGPT_REFRESH_PREFIX = "siwc:";

// Separate Codex sign-in for clients that request it. Managed Link never
// starts this flow or treats an existing Codex credential as local ChatGPT.
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_AUTHORIZE_URL = "https://auth.openai.com/codex/device";
const CODEX_DEVICE_AUTH_URL = "https://auth.openai.com/api/accounts/deviceauth";
const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_REDIRECT_URI = "https://auth.openai.com/deviceauth/callback";

export const CODEX_APPROVAL_PENDING =
  "OpenAI approval is still pending. Enter the code at OpenAI, finish approval, then try again.";

/** Whether a ChatGPT plan signed in with Sign in with ChatGPT, by its stored refresh token. */
export function isChatGPTSignIn(refreshToken: string): boolean {
  return refreshToken.startsWith(CHATGPT_REFRESH_PREFIX);
}

// Muse Code's own device sign-in (`muse login`), as its public launcher runs it.
export const MUSE_CODE_CLIENT_ID = "1031625952748946";
const META_AUTH_BASE_URL = "https://auth.meta.com";
const META_DEVICE_AUTHORIZATION_URL = `${META_AUTH_BASE_URL}/oidc/device/authorization/`;
const META_TOKEN_URL = `${META_AUTH_BASE_URL}/oidc/device/token/`;
// Muse Code mints its subscription's Model API key from the sign-in token here.
const MUSE_MINT_URL = "https://api.meta.ai/muse-code/key";
// Meta states no lifetime for a minted key, and Muse Code mints a fresh one at
// every start, so the key is minted again on this cadence.
const MUSE_KEY_LIFETIME_MS = 12 * 60 * 60_000;
// Marks a stored sign-in refresh token, which is exchanged for a fresh sign-in
// token before each mint. Without it the stored value is the sign-in token.
const MUSE_SIGN_IN_REFRESH_PREFIX = "refresh:";

export const META_APPROVAL_PENDING =
  "Meta approval is still pending. Enter the code at Meta, finish approval, then try again.";

// Device sign-ins the gateway polls in one shape: start at `deviceCodeUrl`,
// then ask `tokenUrl` whether the user approved.
type DeviceSignIn = {
  // Whose sign-in it is, as messages name it.
  vendor: string;
  clientId: string;
  deviceCodeUrl: string;
  tokenUrl: string;
  scope?: string;
};

// SuperGrok and X Premium sign in as xAI's Grok CLI does.
const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";

const DEVICE_SIGN_INS = {
  xai_grok: {
    vendor: "xAI",
    clientId: XAI_CLIENT_ID,
    deviceCodeUrl: "https://auth.x.ai/oauth2/device/code",
    tokenUrl: "https://auth.x.ai/oauth2/token",
    scope: "openid profile email offline_access grok-cli:access api:access",
  },
} as const satisfies Record<string, DeviceSignIn>;

type DeviceProvider = keyof typeof DEVICE_SIGN_INS;

function isDeviceProvider(provider: SubscriptionProvider): provider is DeviceProvider {
  return provider in DEVICE_SIGN_INS;
}

export const XAI_APPROVAL_PENDING = approvalPending("xAI");

function approvalPending(vendor: string): string {
  return `${vendor} approval is still pending. Enter the code at ${vendor}, finish approval, then try again.`;
}

/** Whether `message` says a device sign-in still waits on the user's approval. */
export function isApprovalPending(message: string): boolean {
  return [CODEX_APPROVAL_PENDING, META_APPROVAL_PENDING, OPENCODE_APPROVAL_PENDING, XAI_APPROVAL_PENDING].includes(message);
}

// Device-flow access tokens that state no lifetime last an hour.
const DEFAULT_TOKEN_LIFETIME_SECONDS = 3600;

// A Token Pass is an AI Gateway key restricted to Token Pass, created on
// Vercel's Token Pass page (or with `vercel token-pass`) and pasted back.
const VERCEL_TOKEN_PASS_URL = "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Ftoken-pass";
// A Token Pass key carries no expiry; this only keeps refresh idle.
const VERCEL_KEY_LIFETIME_MS = 3650 * 24 * 60 * 60_000;

function verificationUrl(value: string): string {
  if (!URL.canParse(value) || new URL(value).protocol !== "https:") {
    throw new SubscriptionOAuthProviderError(INCOMPLETE);
  }
  return value;
}

function deviceTiming(payload: Record<string, unknown>, now: number) {
  const lifetime = payload.expires_in === undefined ? FLOW_TIMEOUT_MS : positiveInt(payload.expires_in) * 1000;
  return {
    expiresAt: new Date(now + Math.min(lifetime, FLOW_TIMEOUT_MS)),
    interval: payload.interval === undefined ? 5 : positiveInt(payload.interval),
  };
}

export async function startOAuth(
  provider: SubscriptionProvider,
  options: OAuthOptions,
): Promise<OAuthAuthorization> {
  const now = (options.now ?? new Date()).getTime();
  const expiresAt = new Date(now + FLOW_TIMEOUT_MS);
  if (provider === "vercel_token_pass") {
    return { authorizationUrl: VERCEL_TOKEN_PASS_URL, expiresAt, userCode: null, flow: {} };
  }
  if (isDeviceProvider(provider)) {
    const signIn: DeviceSignIn = DEVICE_SIGN_INS[provider];
    const device = await postForm(
      options.fetch,
      signIn.deviceCodeUrl,
      { client_id: signIn.clientId, ...(signIn.scope === undefined ? {} : { scope: signIn.scope }) },
      `${signIn.vendor} device code request`,
    );
    const complete = device.verification_uri_complete;
    return {
      authorizationUrl: verificationUrl(typeof complete === "string" && complete.startsWith("https://")
        ? complete
        : requiredString(device, "verification_uri")),
      ...deviceTiming(device, now),
      userCode: requiredString(device, "user_code"),
      flow: { device_code: requiredString(device, "device_code") },
    };
  }
  if (provider === "opencode_go") {
    const device = await postJson(
      options.fetch,
      `${OPENCODE_CONSOLE_URL}/auth/device/code`,
      { client_id: OPENCODE_CLIENT_ID, supports_org_scope: true },
      "OpenCode device code request",
    );
    const verification = requiredString(device, "verification_uri_complete");
    return {
      authorizationUrl: verificationUrl(verification.startsWith("/") ? `https://opencode.ai${verification}` : verification),
      ...deviceTiming(device, now),
      userCode: requiredString(device, "user_code"),
      flow: { device_code: requiredString(device, "device_code") },
    };
  }
  if (provider === "anthropic_claude_code") {
    const verifier = randomUrlSafe(32);
    const challenge = base64Url(createHash("sha256").update(verifier).digest());
    // The pasted `code#state` is shown to the user, so state must not be the verifier.
    const state = randomUrlSafe(32);
    const query = new URLSearchParams({
      code: "true",
      client_id: CLAUDE_CODE_CLIENT_ID,
      response_type: "code",
      redirect_uri: CLAUDE_REDIRECT_URI,
      scope: CLAUDE_CODE_SCOPES,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    });
    return {
      authorizationUrl: `${CLAUDE_AUTHORIZE_URL}?${query}`,
      expiresAt,
      userCode: null,
      flow: { code_verifier: verifier, state },
    };
  }
  if (provider === "meta_muse") {
    const payload = await postForm(
      options.fetch,
      META_DEVICE_AUTHORIZATION_URL,
      { client_id: MUSE_CODE_CLIENT_ID },
      "Meta device code request",
    );
    const complete = payload.verification_uri_complete;
    return {
      authorizationUrl: verificationUrl(typeof complete === "string" && complete.startsWith("https://")
        ? complete
        : requiredString(payload, "verification_uri")),
      ...deviceTiming(payload, now),
      userCode: requiredString(payload, "user_code"),
      flow: { device_code: requiredString(payload, "device_code") },
    };
  }
  if (options.agentHostId === undefined) {
    const payload = await postJson(
      options.fetch,
      `${CODEX_DEVICE_AUTH_URL}/usercode`,
      { client_id: CODEX_CLIENT_ID },
      "OpenAI device code request",
    );
    const userCode = requiredString({ user_code: payload.user_code || payload.usercode }, "user_code");
    return {
      authorizationUrl: CODEX_AUTHORIZE_URL,
      ...deviceTiming(payload, now),
      userCode,
      flow: { device_auth_id: requiredString(payload, "device_auth_id"), user_code: userCode },
    };
  }
  const verifier = randomUrlSafe(32);
  const state = randomUrlSafe(32);
  const query = new URLSearchParams({
    client_id: CHATGPT_DYNAMIC_CLIENT_ID,
    agent_name_hint: CHATGPT_AGENT_NAME,
    ext_agent_host_id: options.agentHostId,
    response_type: "code",
    redirect_uri: CHATGPT_REDIRECT_URI,
    resource: CHATGPT_RESOURCE,
    scope: CHATGPT_SCOPES,
    state,
    code_challenge: base64Url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    nonce: randomUrlSafe(32),
  });
  return {
    authorizationUrl: `${CHATGPT_AUTHORIZE_URL}?${query}`,
    expiresAt,
    userCode: null,
    flow: { code_verifier: verifier, state },
  };
}

/**
 * Finish a flow. Claude Code needs the pasted authorization response and
 * ChatGPT the URL its callback landed on; the device-code flows ignore it and
 * ask the provider whether the user approved.
 */
export async function completeOAuth(
  provider: SubscriptionProvider,
  flow: Record<string, string>,
  authorizationResponse: string,
  options: OAuthOptions,
): Promise<OAuthTokens> {
  const now = options.now ?? new Date();
  if (provider === "vercel_token_pass") return vercelTokenPassTokens(authorizationResponse, now);
  if (isDeviceProvider(provider)) {
    const token = await deviceApproval(provider, requiredString(flow, "device_code"), options.fetch);
    return deviceTokens(provider, token, now, null);
  }
  if (provider === "opencode_go") {
    const token = await postJson(
      options.fetch,
      OPENCODE_TOKEN_URL,
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: requiredString(flow, "device_code"),
        client_id: OPENCODE_CLIENT_ID,
      },
      "OpenCode device approval check",
    ).catch(error => approvalFailure(error, "OpenCode"));
    return await opencodeGoTokens(token, null, options.fetch, now);
  }
  if (provider === "anthropic_claude_code") {
    const verifier = requiredString(flow, "code_verifier");
    const expectedState = requiredString(flow, "state");
    if (!authorizationResponse.trim()) {
      throw new SubscriptionOAuthInputError("Anthropic authorization code is required.");
    }
    const { code, state } = parseAuthorizationResponse(authorizationResponse);
    if (state !== null && state !== expectedState) {
      throw new SubscriptionOAuthInputError("Anthropic authorization state does not match. Start again.");
    }
    const token = await postJson(
      options.fetch,
      CLAUDE_TOKEN_URL,
      {
        grant_type: "authorization_code",
        client_id: CLAUDE_CODE_CLIENT_ID,
        code,
        state: state ?? expectedState,
        redirect_uri: CLAUDE_REDIRECT_URI,
        code_verifier: verifier,
      },
      "Anthropic subscription token exchange",
    );
    return claudeTokens(token, now, null);
  }
  if (provider === "meta_muse") {
    const token = await postForm(
      options.fetch,
      META_TOKEN_URL,
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: requiredString(flow, "device_code"),
        client_id: MUSE_CODE_CLIENT_ID,
      },
      "Meta device approval check",
    ).catch(error => approvalFailure(error, "Meta"));
    return await museTokens(requiredString(token, "access_token"), museRefreshToken(token), options.fetch, now);
  }

  if (flow.device_auth_id !== undefined) return await completeCodexDevice(flow, options.fetch, now);
  const { code, clientId } = chatgptCallback(authorizationResponse, requiredString(flow, "state"));
  const token = await postForm(
    options.fetch,
    CHATGPT_TOKEN_URL,
    {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: requiredString(flow, "code_verifier"),
      redirect_uri: CHATGPT_REDIRECT_URI,
      resource: CHATGPT_RESOURCE,
    },
    "OpenAI subscription token exchange",
  );
  return chatgptTokens(token, now, clientId, null, null);
}

export async function refreshOAuth(
  credential: { provider: SubscriptionProvider; refreshToken: string; accountId: string | null },
  options: OAuthOptions,
): Promise<OAuthTokens> {
  const now = options.now ?? new Date();
  if (credential.provider === "vercel_token_pass") return vercelTokenPassTokens(credential.refreshToken, now);
  if (isDeviceProvider(credential.provider)) {
    const signIn: DeviceSignIn = DEVICE_SIGN_INS[credential.provider];
    const token = await postForm(
      options.fetch,
      signIn.tokenUrl,
      { grant_type: "refresh_token", client_id: signIn.clientId, refresh_token: credential.refreshToken },
      `${signIn.vendor} sign-in refresh`,
    );
    return deviceTokens(credential.provider, token, now, credential.refreshToken);
  }
  if (credential.provider === "opencode_go") {
    const token = await postJson(
      options.fetch,
      OPENCODE_TOKEN_URL,
      { grant_type: "refresh_token", refresh_token: credential.refreshToken, client_id: OPENCODE_CLIENT_ID },
      "OpenCode sign-in refresh",
    );
    return await opencodeGoTokens(token, credential.accountId, options.fetch, now, credential.refreshToken);
  }
  if (credential.provider === "anthropic_claude_code") {
    const token = await postJson(
      options.fetch,
      CLAUDE_TOKEN_URL,
      {
        grant_type: "refresh_token",
        client_id: CLAUDE_CODE_CLIENT_ID,
        refresh_token: credential.refreshToken,
        scope: CLAUDE_CODE_SCOPES,
      },
      "Anthropic subscription token refresh",
    );
    return claudeTokens(token, now, credential.refreshToken);
  }
  if (credential.provider === "meta_muse") {
    let stored = credential.refreshToken;
    let signInToken = stored;
    if (stored.startsWith(MUSE_SIGN_IN_REFRESH_PREFIX)) {
      const token = await postForm(
        options.fetch,
        META_TOKEN_URL,
        {
          grant_type: "refresh_token",
          refresh_token: stored.slice(MUSE_SIGN_IN_REFRESH_PREFIX.length),
          client_id: MUSE_CODE_CLIENT_ID,
        },
        "Meta sign-in refresh",
      );
      signInToken = requiredString(token, "access_token");
      stored = museRefreshToken(token) ?? stored;
    }
    // A lapsed plan fails routing like any other refresh failure.
    return await museTokens(signInToken, stored, options.fetch, now).catch((error: unknown) => {
      throw error instanceof SubscriptionOAuthInputError ? new SubscriptionOAuthProviderError(error.message) : error;
    });
  }
  if (!isChatGPTSignIn(credential.refreshToken)) {
    const token = await postJson(
      options.fetch,
      CODEX_TOKEN_URL,
      { grant_type: "refresh_token", refresh_token: credential.refreshToken, client_id: CODEX_CLIENT_ID },
      "OpenAI subscription token refresh",
    );
    return codexTokens(token, now, credential.refreshToken, credential.accountId);
  }
  const stored = credential.refreshToken.slice(CHATGPT_REFRESH_PREFIX.length);
  const split = stored.indexOf(":");
  const clientId = stored.slice(0, split);
  const token = await postForm(
    options.fetch,
    CHATGPT_TOKEN_URL,
    {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: stored.slice(split + 1),
      resource: CHATGPT_RESOURCE,
    },
    "OpenAI subscription token refresh",
  );
  return chatgptTokens(token, now, clientId, stored.slice(split + 1), credential.accountId);
}

/** Accepts the full callback URL, `code#state`, a `code=...&state=...` query, or a bare code. */
export function parseAuthorizationResponse(value: string): { code: string; state: string | null } {
  const normalized = value.trim();
  if (URL.canParse(normalized)) {
    const parsed = new URL(normalized);
    const code = parsed.searchParams.get("code");
    if (parsed.host && code) return { code, state: parsed.searchParams.get("state") || null };
  }
  const hash = normalized.indexOf("#");
  if (hash > 0) {
    return { code: normalized.slice(0, hash), state: normalized.slice(hash + 1) || null };
  }
  if (normalized.includes("code=")) {
    const query = new URLSearchParams(normalized);
    const code = query.get("code");
    if (code) return { code, state: query.get("state") || null };
  }
  if (normalized) return { code: normalized, state: null };
  throw new SubscriptionOAuthInputError("Authorization code or redirect URL is required.");
}

function claudeTokens(
  payload: Record<string, unknown>,
  now: Date,
  fallbackRefreshToken: string | null,
): OAuthTokens {
  const account = payload.account;
  const email = isRecord(account) ? account.email_address : undefined;
  const signInSeconds = payload.refresh_token_expires_in;
  return {
    provider: "anthropic_claude_code",
    accessToken: requiredString(payload, "access_token"),
    refreshToken: refreshTokenFrom(payload, fallbackRefreshToken),
    expiresAt: new Date(now.getTime() + positiveInt(payload.expires_in) * 1000),
    accountId: null,
    accountEmail: typeof email === "string" && email ? email : null,
    ...(typeof signInSeconds === "number" && signInSeconds > 0
      ? { signInExpiresAt: new Date(now.getTime() + signInSeconds * 1000) } : {}),
  };
}

function museRefreshToken(token: Record<string, unknown>): string | null {
  const value = token.refresh_token;
  return typeof value === "string" && value ? MUSE_SIGN_IN_REFRESH_PREFIX + value : null;
}

// Mints the plan's Model API key from the Meta sign-in token.
async function museTokens(
  signInToken: string,
  refreshToken: string | null,
  fetch: OAuthFetch,
  now: Date,
): Promise<OAuthTokens> {
  const minted = await requestJson(
    fetch,
    MUSE_MINT_URL,
    "{}",
    "application/json",
    "Muse Code subscription key mint",
    { Authorization: `Bearer ${signInToken}`, "x-api-version": "1.0.0" },
  );
  // A key minted without an active plan bills Model API pay-as-you-go.
  if (minted.is_subs_active !== true) {
    throw new SubscriptionOAuthInputError(
      "This Meta account has no active Muse Code subscription. Subscribe at https://accountscenter.meta.com/muse_code/, then connect again.",
    );
  }
  const email = minted.user_email;
  return {
    provider: "meta_muse",
    accessToken: requiredString(minted, "api_key"),
    refreshToken: refreshToken ?? signInToken,
    expiresAt: new Date(now.getTime() + MUSE_KEY_LIFETIME_MS),
    accountId: null,
    accountEmail: typeof email === "string" && email ? email : null,
  };
}

// The callback URL the browser landed on carries the code, the state, and the
// client id the sign-in registered.
function chatgptCallback(authorizationResponse: string, expectedState: string): { code: string; clientId: string } {
  const value = authorizationResponse.trim();
  if (!URL.canParse(value) || value.split("?")[0] !== CHATGPT_REDIRECT_URI) {
    throw new SubscriptionOAuthInputError(`Paste the whole address the browser ends on, starting ${CHATGPT_REDIRECT_URI}.`);
  }
  const query = new URL(value).searchParams;
  if (query.get("state") !== expectedState) {
    throw new SubscriptionOAuthInputError("ChatGPT sign-in state does not match. Start again.");
  }
  if (query.has("error") || query.has("error_description")) {
    throw new SubscriptionOAuthInputError("ChatGPT did not connect. Start again.",
      query.get("error") === "access_denied" ? "authorization_denied" : "invalid_authorization");
  }
  const code = query.get("code");
  const clientId = query.get("client_id")?.trim();
  if (!code || !clientId) throw new SubscriptionOAuthInputError("ChatGPT sign-in returned no code. Start again.");
  return { code, clientId };
}

async function completeCodexDevice(flow: Record<string, string>, fetch: OAuthFetch, now: Date): Promise<OAuthTokens> {
  // The provider, not user-supplied input, supplies the authorization code.
  let approval: Record<string, unknown>;
  try {
    approval = await postJson(
      fetch,
      `${CODEX_DEVICE_AUTH_URL}/token`,
      { device_auth_id: requiredString(flow, "device_auth_id"), user_code: requiredString(flow, "user_code") },
      "OpenAI device approval check",
    );
  } catch (error) {
    return approvalFailure(error, "OpenAI");
  }
  const token = await postForm(
    fetch,
    CODEX_TOKEN_URL,
    {
      grant_type: "authorization_code",
      client_id: CODEX_CLIENT_ID,
      code: requiredString(approval, "authorization_code"),
      code_verifier: requiredString(approval, "code_verifier"),
      redirect_uri: CODEX_REDIRECT_URI,
    },
    "OpenAI subscription token exchange",
  );
  return codexTokens(token, now, null, null);
}

function codexTokens(
  payload: Record<string, unknown>,
  now: Date,
  fallbackRefreshToken: string | null,
  fallbackAccountId: string | null,
): OAuthTokens {
  const accessToken = requiredString(payload, "access_token");
  const idToken = typeof payload.id_token === "string" ? payload.id_token : null;
  const accountId = (idToken === null ? null : chatgptAccountId(idToken)) ?? chatgptAccountId(accessToken) ?? fallbackAccountId;
  if (accountId === null) {
    throw new SubscriptionOAuthProviderError("OpenAI subscription token is missing its account identifier.");
  }
  const email = idToken === null ? undefined : jwtPayload(idToken)?.email;
  return {
    provider: "openai_codex",
    accessToken,
    refreshToken: refreshTokenFrom(payload, fallbackRefreshToken),
    expiresAt: codexExpiration(payload, accessToken, now),
    accountId,
    accountEmail: typeof email === "string" && email ? email : null,
  };
}

function chatgptAccountId(token: string): string | null {
  const auth = jwtPayload(token)?.[CHATGPT_ACCOUNT_CLAIM];
  const accountId = isRecord(auth) ? auth.chatgpt_account_id : undefined;
  return typeof accountId === "string" && accountId ? accountId : null;
}

function codexExpiration(payload: Record<string, unknown>, accessToken: string, now: Date): Date {
  if (payload.expires_in !== undefined && payload.expires_in !== null) {
    return new Date(now.getTime() + positiveInt(payload.expires_in) * 1000);
  }
  const exp = jwtPayload(accessToken)?.exp;
  if (typeof exp === "number" && Number.isFinite(exp)) return new Date(exp * 1000);
  throw new SubscriptionOAuthProviderError("OpenAI subscription token is missing its expiration.");
}

function chatgptTokens(
  payload: Record<string, unknown>,
  now: Date,
  clientId: string,
  fallbackRefreshToken: string | null,
  fallbackAccountId: string | null,
): OAuthTokens {
  // A refresh may leave the granted scopes unstated; the sign-in must grant plan usage.
  const scope = payload.scope;
  if ((fallbackRefreshToken === null || scope !== undefined)
    && !(typeof scope === "string" && scope.split(/\s+/).includes(CHATGPT_PLAN_SCOPE))) {
    throw new SubscriptionOAuthInputError("ChatGPT did not allow Dari to use your plan. Start again and allow it.");
  }
  const idToken = typeof payload.id_token === "string" ? jwtPayload(payload.id_token) : null;
  const auth = idToken?.[CHATGPT_ACCOUNT_CLAIM];
  const accountId = isRecord(auth) && typeof auth.chatgpt_account_id === "string" && auth.chatgpt_account_id
    ? auth.chatgpt_account_id
    : fallbackAccountId;
  const email = idToken?.email;
  return {
    provider: "openai_codex",
    accessToken: requiredString(payload, "access_token"),
    refreshToken: `${CHATGPT_REFRESH_PREFIX}${clientId}:${refreshTokenFrom(payload, fallbackRefreshToken)}`,
    expiresAt: new Date(now.getTime() + positiveInt(payload.expires_in) * 1000),
    accountId,
    accountEmail: typeof email === "string" && email ? email : null,
  };
}

function refreshTokenFrom(payload: Record<string, unknown>, fallback: string | null): string {
  const value = payload.refresh_token;
  const refreshToken = typeof value === "string" && value ? value : fallback;
  if (!refreshToken) throw new SubscriptionOAuthProviderError(INCOMPLETE);
  return refreshToken;
}

function requiredString(payload: Record<string, unknown>, name: string): string {
  const value = payload[name];
  if (typeof value !== "string" || !value.trim()) throw new SubscriptionOAuthProviderError(INCOMPLETE);
  return value;
}

function positiveInt(value: unknown): number {
  const parsed = typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : value;
  if (typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  throw new SubscriptionOAuthProviderError(INCOMPLETE);
}

function jwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return isRecord(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function postJson(
  fetch: OAuthFetch,
  url: string,
  payload: Record<string, string | boolean>,
  operation: string,
): Promise<Record<string, unknown>> {
  return requestJson(fetch, url, JSON.stringify(payload), "application/json", operation);
}

function postForm(
  fetch: OAuthFetch,
  url: string,
  payload: Record<string, string>,
  operation: string,
): Promise<Record<string, unknown>> {
  return requestJson(fetch, url, new URLSearchParams(payload).toString(), "application/x-www-form-urlencoded", operation);
}

async function requestJson(
  fetch: OAuthFetch,
  url: string,
  body: string,
  contentType: string,
  operation: string,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Content-Type": contentType,
        "User-Agent": "Dari/1.0",
        ...headers,
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new SubscriptionOAuthProviderError(`${operation} could not reach the provider.`, undefined, undefined, true);
  }
  if (!response.ok) {
    // Only the OAuth error code is kept; the rest may carry provider detail.
    const failure: unknown = await response.json().catch(() => undefined);
    const error = isRecord(failure) ? failure.error : undefined;
    const errorCode = typeof error === "string" ? error
      : isRecord(error) && typeof error.code === "string" ? error.code : undefined;
    throw new SubscriptionOAuthProviderError(
      `${operation} failed with provider status ${response.status}.`,
      response.status,
      errorCode,
    );
  }
  let decoded: unknown;
  try {
    decoded = await response.json();
  } catch {
    throw new SubscriptionOAuthProviderError(`${operation} returned an invalid response.`);
  }
  if (!isRecord(decoded)) throw new SubscriptionOAuthProviderError(`${operation} returned an invalid response.`);
  // Some device endpoints return an OAuth error with a successful HTTP status.
  if (typeof decoded.error === "string") {
    throw new SubscriptionOAuthProviderError(`${operation} failed.`, response.status, decoded.error);
  }
  return decoded;
}

function randomUrlSafe(size: number): string {
  return base64Url(randomBytes(size));
}

function base64Url(value: Buffer): string {
  return value.toString("base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A Console token is scoped to the workspace the sign-in chose, which holds
// the Go plan; a refresh that omits it keeps the stored one.
async function opencodeGoTokens(
  token: Record<string, unknown>,
  workspace: string | null,
  fetch: OAuthFetch,
  now: Date,
  fallbackRefreshToken: string | null = null,
): Promise<OAuthTokens> {
  const accessToken = requiredString(token, "access_token");
  const orgId = typeof token.org_id === "string" && token.org_id ? token.org_id : workspace;
  return {
    provider: "opencode_go",
    accessToken,
    refreshToken: refreshTokenFrom(token, fallbackRefreshToken),
    expiresAt: new Date(now.getTime() + positiveInt(token.expires_in) * 1000),
    accountId: orgId,
    accountEmail: await opencodeEmail(fetch, accessToken),
  };
}

// The signed-in member's email, shown with the subscription; best effort.
async function opencodeEmail(fetch: OAuthFetch, accessToken: string): Promise<string | null> {
  try {
    const response = await fetch(`${OPENCODE_CONSOLE_URL}/api/user`, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}`, "User-Agent": "Dari/1.0" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const user: unknown = await response.json();
    return isRecord(user) && typeof user.email === "string" && user.email ? user.email : null;
  } catch {
    return null;
  }
}

// Ask a device sign-in whether the user approved its code.
async function deviceApproval(
  provider: DeviceProvider,
  deviceCode: string,
  fetch: OAuthFetch,
): Promise<Record<string, unknown>> {
  const signIn: DeviceSignIn = DEVICE_SIGN_INS[provider];
  return postForm(
    fetch,
    signIn.tokenUrl,
    {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: signIn.clientId,
    },
    `${signIn.vendor} device approval check`,
  ).catch(error => approvalFailure(error, signIn.vendor));
}

function approvalFailure(error: unknown, vendor: string): never {
  if (!(error instanceof SubscriptionOAuthProviderError) || error.status === 429 || (error.status ?? 0) >= 500) {
    throw error;
  }
  const code = vendor === "OpenAI" ? error.errorCode?.replace(/^deviceauth_/, "") : error.errorCode;
  switch (code) {
    case "authorization_pending":
    case "slow_down":
      throw new SubscriptionOAuthInputError(vendor === "OpenCode" ? OPENCODE_APPROVAL_PENDING : approvalPending(vendor), code);
    case "access_denied":
    case "authorization_denied":
      throw new SubscriptionOAuthInputError(`The sign-in was declined on ${vendor}. Start again to retry.`, "authorization_denied");
    case "authorization_expired":
    case "expired_token":
      throw new SubscriptionOAuthInputError(`The ${vendor} sign-in code expired. Start again.`, "authorization_expired");
  }
  // Codex uses 403/404 while waiting, without an OAuth error code.
  if (vendor === "OpenAI" && !error.errorCode && (error.status === 403 || error.status === 404)) {
    throw new SubscriptionOAuthInputError(CODEX_APPROVAL_PENDING, "authorization_pending");
  }
  throw error;
}

// Grok tokens. A refresh that rotates no refresh token keeps the
// stored one; Grok's ID token names the account.
function deviceTokens(
  provider: "xai_grok",
  payload: Record<string, unknown>,
  now: Date,
  fallbackRefreshToken: string | null,
): OAuthTokens {
  const idToken = typeof payload.id_token === "string" ? payload.id_token : null;
  const email = idToken === null ? undefined : jwtPayload(idToken)?.email;
  const lifetime = payload.expires_in === undefined ? DEFAULT_TOKEN_LIFETIME_SECONDS : positiveInt(payload.expires_in);
  return {
    provider,
    accessToken: requiredString(payload, "access_token"),
    refreshToken: refreshTokenFrom(payload, fallbackRefreshToken),
    expiresAt: new Date(now.getTime() + lifetime * 1000),
    accountId: null,
    accountEmail: typeof email === "string" && email ? email : null,
  };
}

// The pasted key is both tokens; refreshing hands the same key back.
function vercelTokenPassTokens(key: string, now: Date): OAuthTokens {
  const apiKey = key.trim();
  if (!apiKey || /\s/.test(apiKey)) {
    throw new SubscriptionOAuthInputError("Paste the Token Pass key you created at Vercel.");
  }
  return {
    provider: "vercel_token_pass",
    accessToken: apiKey,
    refreshToken: apiKey,
    expiresAt: new Date(now.getTime() + VERCEL_KEY_LIFETIME_MS),
    accountId: null,
    accountEmail: null,
  };
}
