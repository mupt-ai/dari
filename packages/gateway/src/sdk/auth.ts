import {
  completeOAuth, refreshOAuth, startOAuth, SUBSCRIPTION_PROVIDERS,
  SubscriptionOAuthInputError, SubscriptionOAuthProviderError, type OAuthTokens, type SubscriptionProvider,
} from "./oauth.js";

export type SubscriptionCredentials = Omit<OAuthTokens, "expiresAt" | "signInExpiresAt"> & { expiresAt: string };
export type Authorization = { url: string; expiresAt: string } & (
  | { type: "device_code"; code: string; interval: number }
  | { type: "authorization_code" | "api_key" }
);
export type AuthorizationResult =
  | { status: "pending"; retryAfter: number; state?: string }
  | { status: "connected"; credentials: SubscriptionCredentials };

const names: Record<SubscriptionProvider, string> = {
  openai_codex: "ChatGPT", anthropic_claude_code: "Claude Code", xai_grok: "Grok",
  meta_muse: "Muse Code", opencode_go: "OpenCode Go", vercel_token_pass: "Vercel Token Pass",
};
function method(id: SubscriptionProvider): Authorization["type"] {
  if (id === "anthropic_claude_code") return "authorization_code";
  if (id === "vercel_token_pass") return "api_key";
  return "device_code";
}
export const providers = Object.freeze(SUBSCRIPTION_PROVIDERS.map(id =>
  Object.freeze({ id, name: names[id], authorization: method(id) }),
));
export type DariErrorCode = "unsupported_provider" | "invalid_authorization" | "authorization_expired" |
  "authorization_denied" | "reauthorization_required" | "rate_limited" | "network_error" | "provider_error";
export class DariError extends Error {
  constructor(readonly code: DariErrorCode) { super(code); this.name = "DariError"; }
}

function failure(error: unknown, refreshing = false): never {
  if (error instanceof SubscriptionOAuthProviderError) {
    if (error.networkError) throw new DariError("network_error");
    if (error.status === 429) throw new DariError("rate_limited");
    if ((error.status ?? 0) >= 500) throw new DariError("provider_error");
    if (refreshing && (error.status === 401 || [
      "invalid_grant", "invalid_token", "refresh_token_reused", "refresh_token_expired", "refresh_token_invalidated",
    ].includes(error.errorCode ?? ""))) {
      throw new DariError("reauthorization_required");
    }
    if (!refreshing && error.errorCode === "invalid_grant") throw new DariError("invalid_authorization");
    if (!refreshing && error.errorCode === "access_denied") throw new DariError("authorization_denied");
  }
  if (error instanceof SubscriptionOAuthInputError && error.code !== "authorization_pending" && error.code !== "slow_down") {
    throw new DariError(error.code);
  }
  throw new DariError("provider_error");
}

function serialize({ signInExpiresAt: _, ...value }: OAuthTokens): SubscriptionCredentials {
  if (!Number.isFinite(value.expiresAt.getTime())) throw new DariError("provider_error");
  return { ...value, expiresAt: value.expiresAt.toISOString() };
}

const send = (url: string, init: RequestInit) => fetch(url, init);

/** Keep state private, bound to the authenticated user. Only authorization goes to the browser. */
export async function authorize(provider: SubscriptionProvider): Promise<{ authorization: Authorization; state: string }> {
  if (!SUBSCRIPTION_PROVIDERS.includes(provider)) throw new DariError("unsupported_provider");
  const result = await startOAuth(provider, { fetch: send }).catch(error => failure(error));
  const expiresAt = result.expiresAt.toISOString();
  const interval = result.interval;
  const state = JSON.stringify({ provider, flow: result.flow, expiresAt, interval });
  const type = method(provider);
  const url = result.authorizationUrl;
  if (type !== "device_code") return { state, authorization: { type, url, expiresAt } };
  if (!result.userCode || !interval) throw new DariError("provider_error");
  return { state, authorization: { type, url, expiresAt, code: result.userCode, interval } };
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function readState(state: string) {
  let session: { provider: SubscriptionProvider; flow: Record<string, string>; interval?: number; expiresAt: string };
  try {
    session = JSON.parse(state);
  } catch {
    throw new DariError("invalid_authorization");
  }
  if (!SUBSCRIPTION_PROVIDERS.includes(session?.provider) || !session.flow ||
      typeof session.flow !== "object" || Array.isArray(session.flow) ||
      typeof session.expiresAt !== "string" || !Number.isFinite(Date.parse(session.expiresAt))) {
    throw new DariError("invalid_authorization");
  }
  const { provider, flow, interval = 0, expiresAt } = session;
  if (Date.parse(expiresAt) <= Date.now()) throw new DariError("authorization_expired");
  const type = method(provider);
  if (type === "device_code") {
    const valid = provider === "openai_codex"
      ? nonempty(flow.device_auth_id) && nonempty(flow.user_code)
      : nonempty(flow.device_code);
    if (!valid || !Number.isSafeInteger(interval) || interval <= 0) throw new DariError("invalid_authorization");
  }
  if (type === "authorization_code" && (!nonempty(flow.code_verifier) || !nonempty(flow.state))) {
    throw new DariError("invalid_authorization");
  }
  return { provider, flow, interval, expiresAt, type };
}

/** Poll once. On slow_down replace the private state with result.state before polling again. */
export async function complete(state: string, input?: { code: string } | { key: string }): Promise<AuthorizationResult> {
  const session = readState(state);
  let value = "";
  if (session.type !== "device_code") {
    if (!input || typeof input !== "object") throw new DariError("invalid_authorization");
    const supplied = session.type === "api_key"
      ? ("key" in input ? input.key : undefined)
      : ("code" in input ? input.code : undefined);
    if (!nonempty(supplied)) throw new DariError("invalid_authorization");
    value = supplied;
  } else if (input !== undefined) {
    throw new DariError("invalid_authorization");
  }
  try {
    const tokens = await completeOAuth(session.provider, session.flow, value, { fetch: send });
    return { status: "connected", credentials: serialize(tokens) };
  } catch (error) {
    if (error instanceof SubscriptionOAuthInputError) {
      const { provider, flow, interval, expiresAt } = session;
      if (error.code === "authorization_pending") return { status: "pending", retryAfter: interval };
      if (error.code === "slow_down") {
        const retryAfter = interval + 5;
        return { status: "pending", retryAfter, state: JSON.stringify({ provider, flow, expiresAt, interval: retryAfter }) };
      }
    }
    failure(error);
  }
}

/** Serialize calls for one account and persist the entire result before releasing the lock. */
export async function refresh(credentials: SubscriptionCredentials): Promise<SubscriptionCredentials> {
  if (!SUBSCRIPTION_PROVIDERS.includes(credentials?.provider)) throw new DariError("unsupported_provider");
  if (!nonempty(credentials.refreshToken)) throw new DariError("reauthorization_required");
  const tokens = await refreshOAuth(credentials, { fetch: send }).catch(error => failure(error, true));
  return serialize({ ...tokens, accountEmail: tokens.accountEmail ?? credentials.accountEmail ?? null });
}
