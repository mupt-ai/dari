import { CustomerDisconnectedError } from "../runtime/customer_disconnect.js";
import type { SubscriptionKind } from "../types.js";

/**
 * How many calls one account of each kind of plan serves at once. A plan
 * rate-limits far below an API key, and a burst past its limit comes back as
 * 429s: one ChatGPT plan answered most of a 113-call burst that way. The cap
 * sits above what the provider's own client sends for one user, so ordinary
 * use never waits, and well below such a burst. A gateway's config overrides
 * it per kind (`planConcurrency`).
 */
export const DEFAULT_PLAN_CONCURRENCY: Record<SubscriptionKind, number> = {
  // Claude Code runs up to 20 subagents at once beside its main thread.
  anthropic_claude_code: 24,
  // Codex runs a handful of agent threads at once; 113 at once failed.
  openai_codex: 32,
  // These plans document no usage-limit signature, so any 429 holds the whole
  // plan until its reset (subscription_limits.ts): a burst must not cause one.
  meta_muse: 8,
  xai_grok: 8,
  vercel_token_pass: 8,
  opencode_go: 8,
};

type Account = {
  running: number;
  // Calls waiting for a slot, oldest first; each takes the slot handed to it.
  waiting: Array<() => void>;
};

const accounts = new Map<string, Account>();

/**
 * Wait, in arrival order, until fewer than `cap` calls run on `account`, and
 * take a slot. Resolves with the function that frees it (once; later calls do
 * nothing). A call whose `signal` aborts while it waits leaves the queue and
 * rejects with CustomerDisconnectedError.
 *
 * In-process: plan calls run only in the gateway holding the plan (this
 * computer's, or a self-hosted one), never in hosted Dari, which reaches a
 * computer's plans through its relay.
 */
export function acquirePlanSlot(account: string, cap: number, signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) return Promise.reject(new CustomerDisconnectedError());
  let state = accounts.get(account);
  if (state === undefined) {
    state = { running: 0, waiting: [] };
    accounts.set(account, state);
  }
  const held = state;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const next = held.waiting.shift();
    // The slot passes straight to the oldest waiter.
    if (next !== undefined) return next();
    held.running -= 1;
    if (held.running === 0) accounts.delete(account);
  };
  if (held.running < cap) {
    held.running += 1;
    return Promise.resolve(release);
  }
  return new Promise((resolve, reject) => {
    const take = () => {
      signal.removeEventListener("abort", leave);
      resolve(release);
    };
    const leave = () => {
      held.waiting.splice(held.waiting.indexOf(take), 1);
      reject(new CustomerDisconnectedError());
    };
    held.waiting.push(take);
    signal.addEventListener("abort", leave, { once: true });
  });
}
