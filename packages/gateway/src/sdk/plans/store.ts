import {
  CHATGPT_SIGN_IN_REFUSAL,
  CLAUDE_ORG_OAUTH_REFUSAL,
  subscriptionUsageFromWindows,
  type SubscriptionUsage,
} from "../../providers/subscription_limits.js";
import type { OAuthTokens, SubscriptionProvider } from "../oauth.js";

export type PlanRecord = {
  id: string;
  provider: SubscriptionProvider;
  // A stable handle the app addresses the plan by.
  name: string;
  // The user's own name for the subscription.
  label: string | null;
  accountEmail: string | null;
  accountId: string | null;
  // The Dari Link user who connected the plan on the approval page; null for
  // the gateway owner's own plans, which alone serve the gateway's keys.
  owner: string | null;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  // Monotonic counter incremented on every token write, for compare-and-swap refresh.
  tokenVersion: number;
  unavailableUntil: Date | null;
  unavailableReason: string | null;
  // The provider refused the refresh token: the sign-in is gone until the
  // user signs in again, which a hold does not say, since it ends on its own.
  // The reason the refusal's hold gave, to tell that hold from a usage limit's.
  signInRefused: string | null;
  // When the sign-in ends, however often it is refreshed; null or absent when
  // the provider did not say.
  signInExpiresAt?: Date | null;
  // Models at their own usage limit on this plan, including expired holds.
  modelHolds: PlanModelHold[];
  // The last usage a response reported, and when.
  usage: (SubscriptionUsage & { observedAt: Date }) | null;
  position: number;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
};

export type PlanModelHold = {
  model: string;
  until: Date;
  reason: string;
};


/**
 * Where an app keeps its plans, the personal subscriptions routing serves
 * from. Every method is synchronous unless it says otherwise and must be safe
 * to call between awaits: one call sees the effects of the one before.
 */
export interface PlanStore {
  /** The plan with this ID, or null when it is not connected. */
  get(id: string): PlanRecord | null;
  /** The plans of a provider (every provider without one), in connection order. */
  list(provider?: SubscriptionProvider): PlanRecord[];
  /**
   * The plan that serves a conversation's next turn, or null when none is
   * connected or every one is held. A conversation stays on the plan it
   * started on while that plan has headroom (so its prompt cache stays warm),
   * and is remembered on the plan chosen; without a conversation the plan used
   * last serves. A plan held, or held for `model`, is never chosen. `only`
   * limits the choice to those plan IDs. Never throws for a missing plan.
   */
  selectCredential(
    provider: SubscriptionProvider,
    conversationId: string | undefined,
    now?: Date,
    only?: ReadonlySet<string>,
    model?: string,
  ): PlanRecord | null;
  /** Keep the usage a response reported; windows it omits age out on their own. */
  recordUsage(id: string, usage: SubscriptionUsage, now?: Date): void;
  /** Hold a plan until `until`; a hold only grows. True when another plan of its provider serves now. */
  markUnavailable(id: string, until: Date, reason: string, now?: Date): boolean;
  /** Hold a plan as `markUnavailable` does and remember its sign-in is gone, past the hold, until it signs in again or a refresh works. */
  markSignInRefused(id: string, until: Date, reason: string, now?: Date): boolean;
  /** Hold one model of a plan at its own limit while its other models serve; a hold only grows. True when the plan is connected. */
  holdModel(id: string, model: string, until: Date, reason: string, now?: Date): boolean;
  /** Clear a plan's holds (those of `owner`'s plan, the app owner's when null). The plan, or null when it is not connected. */
  markAvailable(name: string, now?: Date, owner?: string | null): PlanRecord | null;
  /** Persist refreshed tokens only while the plan's token version is still `expectedVersion`, bumping it. False when another refresh won. */
  compareAndSwapTokens(id: string, expectedVersion: number, tokens: OAuthTokens, now?: Date): Promise<boolean>;
  /** Treat the plan's access token as expired so its next use refreshes it. The plan, or null when it is not connected. */
  expireAccessToken(id: string): PlanRecord | null;
  /** Record that the plan served now. */
  touch(id: string, now?: Date): void;
}

/**
 * A plan's name, as the request it served is shown: the user's label,
 * else its account's email; none when it has neither.
 */
export function planAccount(plan: Pick<PlanRecord, "label" | "accountEmail">): { account?: string } {
  const account = plan.label ?? plan.accountEmail;
  return account ? { account } : {};
}


export function isHeld(credential: PlanRecord, now: Date): boolean {
  return credential.unavailableUntil !== null && credential.unavailableUntil > now;
}

/** Whether a plan's last hold is for its sign-in being refused, not a usage limit. */
export function holdIsSignIn(credential: PlanRecord): boolean {
  const reason = credential.unavailableReason;
  return reason !== null
    && (reason === credential.signInRefused || reason === CHATGPT_SIGN_IN_REFUSAL || reason === CLAUDE_ORG_OAUTH_REFUSAL);
}

/** The models held at their own limit on a subscription now, by model. */
export function activeModelHolds(credential: PlanRecord, now: Date): PlanModelHold[] {
  return credential.modelHolds
    .filter((hold) => hold.until > now)
    .sort((a, b) => a.model.localeCompare(b.model));
}

/** The usage a subscription last reported, while its window has not reset. */
/**
 * The last reported usage of every window that has not reset. A short window
 * resetting leaves the longer ones in force, so the binding window is the
 * most used of those still running.
 */
export function currentUsage(credential: PlanRecord, now: Date): SubscriptionUsage | null {
  const usage = credential.usage;
  if (usage === null) return null;
  // Usage recorded before per-window reports has only the binding window.
  if (usage.windows.length === 0) return usage.resetsAt > now ? usage : null;
  return subscriptionUsageFromWindows(usage.windows.map((window) => ({ ...window, used: window.utilization })), now);
}
