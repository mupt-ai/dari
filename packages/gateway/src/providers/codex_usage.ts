import {
  CODEX_USAGE_WINDOWS,
  DEFAULT_USAGE_LIMIT_WINDOW_MS,
  type SubscriptionUsage,
  subscriptionUsageFromWindows,
} from "./subscription_limits.js";

// Codex calls run over a WebSocket that bypasses fetch, so a ChatGPT plan's
// usage never reaches the gateway as response headers. The ChatGPT backend's
// usage report (the endpoint behind the Codex CLI's /status) has the same
// windows. Limit automatic reads to once a minute per subscription; explicit
// refreshes always recheck and restart that interval.
const CODEX_USAGE_INTERVAL_MS = 60_000;
const CODEX_USAGE_TIMEOUT_MS = 8_000;
const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const ACCOUNT_CLAIM = "https://api.openai.com/auth";

type UsageFetch = (url: string, init: RequestInit) => Promise<Response>;

const readAt = new Map<string, number>();

// Whether the subscription's report may be read now; a read is then due again
// only a minute later.
function readDue(credentialId: string, now: number): boolean {
  const last = readAt.get(credentialId);
  return last === undefined || now - last >= CODEX_USAGE_INTERVAL_MS;
}

function takeReadSlot(credentialId: string, now: number, onDemand = false): boolean {
  if (!onDemand && !readDue(credentialId, now)) return false;
  readAt.set(credentialId, now);
  return true;
}

export async function readCodexUsage(args: {
  credentialId: string;
  onDemand?: boolean;
  // Only resolve a stored plan's token when a report is due.
  accessToken: string | (() => Promise<string | null>);
  baseUrl?: string;
  now?: number;
  fetch?: UsageFetch;
}): Promise<SubscriptionUsage | null> {
  if (!args.onDemand && typeof args.accessToken !== "string" && !readDue(args.credentialId, args.now ?? Date.now())) return null;
  const accessToken = typeof args.accessToken === "string" ? args.accessToken : await args.accessToken();
  // A token that vanished or failed to refresh didn't make a report request.
  // Recheck after token resolution in case a call claimed the slot meanwhile.
  const now = args.now ?? Date.now();
  if (accessToken === null || !takeReadSlot(args.credentialId, now, args.onDemand)) return null;
  return codexUsageFromReport(await fetchCodexUsageReport({ ...args, accessToken }), new Date(now));
}

/** What a ChatGPT plan's usage report says after a call on it failed. */
export type CodexPlanReading =
  // ChatGPT refused the plan's sign-in (401 or 403): it serves nothing until
  // signed in again.
  | { signInRefused: true; status: number }
  // Its windows, and when the plan's own limit is spent, when it resets.
  | { signInRefused: false; usage: SubscriptionUsage | null; spentUntil: Date | null };

/**
 * After a call on a ChatGPT plan failed for a reason no rule recognized, the
 * plan's usage report says whether its sign-in is refused or the plan is
 * spent. Read at most once a minute per subscription, shared with
 * `readCodexUsage`; null within that minute or when the report cannot be read.
 */
export async function readCodexPlanAfterFailure(args: {
  credentialId: string;
  accessToken: string;
  baseUrl?: string;
  now?: number;
  fetch?: UsageFetch;
}): Promise<CodexPlanReading | null> {
  const now = args.now ?? Date.now();
  if (!takeReadSlot(args.credentialId, now)) return null;
  let report: unknown;
  try {
    report = await fetchCodexUsageReport(args);
  } catch (error) {
    if (error instanceof CodexUsageReportError && (error.status === 401 || error.status === 403)) {
      return { signInRefused: true, status: error.status };
    }
    console.error("codex usage report after a failure failed", error instanceof Error ? error.message : error);
    return null;
  }
  return {
    signInRefused: false,
    usage: codexUsageFromReport(report, new Date(now)),
    spentUntil: codexPlanLimitResetFromReport(report, new Date(now)),
  };
}

/** When the plan's own limit (`rate_limit`) is spent, its latest spent window's reset; else null. */
export function codexPlanLimitResetFromReport(report: unknown, now: Date): Date | null {
  if (!isRecord(report) || !limitSpent(report.rate_limit)) return null;
  return spentReset([report.rate_limit], now);
}

/**
 * When a ChatGPT usage-limit refusal came from a per-model cap rather than the
 * plan's own limit, that cap's reset; null when the plan itself is spent or
 * the report names no spent cap. The report lists those caps as
 * `additional_rate_limits` beside the plan's `rate_limit`.
 */
export async function readCodexModelLimitReset(args: {
  accessToken: string;
  baseUrl?: string;
  now?: Date;
  fetch?: UsageFetch;
}): Promise<Date | null> {
  return codexModelLimitResetFromReport(await fetchCodexUsageReport(args), args.now ?? new Date());
}

export function codexModelLimitResetFromReport(report: unknown, now: Date): Date | null {
  if (!isRecord(report) || limitSpent(report.rate_limit)) return null;
  const spent = (Array.isArray(report.additional_rate_limits) ? report.additional_rate_limits : [])
    .map((limit) => isRecord(limit) ? limit.rate_limit : undefined)
    .filter(limitSpent);
  if (spent.length === 0) return null;
  return spentReset(spent, now);
}

// The latest future reset among the spent limits' full windows; the default
// hold when none names one.
function spentReset(limits: unknown[], now: Date): Date {
  const resets = limits.flatMap((limit) => limitWindows(limit))
    .filter((window) => window.used >= 100 && window.resetAt !== null && window.resetAt > now)
    .map((window) => window.resetAt!.getTime());
  return new Date(resets.length > 0 ? Math.max(...resets) : now.getTime() + DEFAULT_USAGE_LIMIT_WINDOW_MS);
}

function limitSpent(limit: unknown): boolean {
  if (!isRecord(limit)) return false;
  return limit.limit_reached === true || limit.allowed === false
    || limitWindows(limit).some((window) => window.used >= 100);
}

function limitWindows(limit: unknown): Array<{ used: number; resetAt: Date | null }> {
  if (!isRecord(limit)) return [];
  return CODEX_USAGE_WINDOWS.flatMap(([name]) => {
    const window = limit[`${name}_window`];
    if (!isRecord(window) || typeof window.used_percent !== "number") return [];
    return [{
      used: window.used_percent,
      resetAt: typeof window.reset_at === "number" ? new Date(window.reset_at * 1000) : null,
    }];
  });
}

/** Codex's usage report, the endpoint behind the Codex CLI's /status. */
export async function fetchCodexUsageReport(args: {
  accessToken: string;
  baseUrl?: string;
  fetch?: UsageFetch;
}): Promise<unknown> {
  const accountId = codexAccountId(args.accessToken);
  const response = await (args.fetch ?? globalThis.fetch)(
    `${(args.baseUrl ?? DEFAULT_CODEX_BASE_URL).replace(/\/$/, "")}/wham/usage`,
    {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${args.accessToken}`,
        ...(accountId === null ? {} : { "ChatGPT-Account-Id": accountId }),
      },
      signal: AbortSignal.timeout(CODEX_USAGE_TIMEOUT_MS),
    },
  );
  if (!response.ok) throw new CodexUsageReportError(response.status);
  return await response.json();
}

export class CodexUsageReportError extends Error {
  constructor(readonly status: number) {
    super(`Codex usage report failed with status ${status}.`);
  }
}

/** Every Codex window with a future reset, or null when the report has none. */
export function codexUsageFromReport(report: unknown, now: Date): SubscriptionUsage | null {
  const rateLimit = isRecord(report) && isRecord(report.rate_limit) ? report.rate_limit : {};
  return subscriptionUsageFromWindows(CODEX_USAGE_WINDOWS.map(([name, minutes]) => {
    const window = isRecord(rateLimit[`${name}_window`]) ? rateLimit[`${name}_window`] as Record<string, unknown> : {};
    const { used_percent: used, reset_at: resetAt, limit_window_seconds: seconds } = window;
    return {
      minutes: typeof seconds === "number" && seconds > 0 ? Math.round(seconds / 60) : minutes,
      used: typeof used === "number" ? used / 100 : NaN,
      resetsAt: typeof resetAt === "number" ? new Date(resetAt * 1000) : null,
    };
  }), now);
}

function codexAccountId(token: string): string | null {
  const [, payload] = token.split(".");
  if (payload === undefined) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const auth = isRecord(claims) ? claims[ACCOUNT_CLAIM] : undefined;
    const accountId = isRecord(auth) ? auth.chatgpt_account_id : undefined;
    return typeof accountId === "string" && accountId ? accountId : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
