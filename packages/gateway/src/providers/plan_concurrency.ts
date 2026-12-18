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
  // The cap of each running call: the strictest of them bounds the account,
  // so a caller allowing more never pushes past one allowing fewer.
  running: number[];
  // Calls waiting for a slot, oldest first.
  waiting: Array<{ cap: number; take: () => void }>;
};

const accounts = new Map<string, Account>();

function admits(state: Account, cap: number): boolean {
  return state.running.length < Math.min(cap, ...state.running);
}

/**
 * Wait, in arrival order, until fewer calls run on `account` than `cap` and the
 * cap of every running call, and take a slot. Resolves with the function that
 * frees it (once; later calls do nothing). A call whose `signal` aborts while it
 * waits leaves the queue and rejects with CustomerDisconnectedError.
 *
 * In-process: plan calls run only in the gateway holding the plan (this
 * computer's, or a self-hosted one), never in hosted Dari, which reaches a
 * computer's plans through its relay.
 */
export function acquirePlanSlot(account: string, cap: number, signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) return Promise.reject(new CustomerDisconnectedError());
  let state = accounts.get(account);
  if (state === undefined) {
    state = { running: [], waiting: [] };
    accounts.set(account, state);
  }
  const held = state;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    held.running.splice(held.running.indexOf(cap), 1);
    drain();
  };
  // Slots go to waiters oldest first, as many as the caps now allow.
  const drain = () => {
    while (held.waiting.length > 0 && admits(held, held.waiting[0]!.cap)) held.waiting.shift()!.take();
    if (held.running.length === 0 && held.waiting.length === 0) accounts.delete(account);
  };
  if (held.waiting.length === 0 && admits(held, cap)) {
    held.running.push(cap);
    return Promise.resolve(release);
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      cap,
      take: () => {
        signal.removeEventListener("abort", leave);
        held.running.push(cap);
        resolve(release);
      },
    };
    const leave = () => {
      held.waiting.splice(held.waiting.indexOf(waiter), 1);
      reject(new CustomerDisconnectedError());
      drain();
    };
    held.waiting.push(waiter);
    signal.addEventListener("abort", leave, { once: true });
  });
}
