import { HttpError } from "../http/errors.js";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { modelSubscriptions, subscriptionClient } from "../models/subscriptions.js";
import { subscriptionUsageLimitFromFailure } from "../providers/subscription_limits.js";
import type { ClientHarness, OrderedAttempt, ResolvedRouter } from "../types.js";
import { activeModelHolds, isHeld, type SubscriptionCredential, type SubscriptionStore } from "./subscriptions/index.js";

export const ORDERED_PREFIX = "dari-ordered-";

export function orderedOptions(store: SubscriptionStore, harness: ClientHarness | undefined) {
  const plans = store.list();
  return CANONICAL_MODELS.flatMap(({ id, deprecated }) => {
    const accounts = plans.filter((plan) => eligible(id, plan, harness)).map(({ id, name }) => ({ id, name }));
    return deprecated || !accounts.length ? [] : [{ id, accounts }];
  });
}

function eligible(model: string, plan: SubscriptionCredential, harness: ClientHarness | undefined) {
  const client = subscriptionClient(plan.provider);
  return plan.owner === null && (client === undefined || client === harness) && modelSubscriptions(model).includes(plan.provider);
}

type RankedAttempt = () => Promise<Omit<OrderedAttempt, "model"> | null>;

/**
 * Each model's accounts in the order the router ranks them. A usage limit
 * moves to the next account, then the next model; any other failure ends the
 * request. A model the request named never crosses to another, and one that
 * cannot take the request is skipped whole.
 */
export function rankedAttempts(
  models: readonly string[],
  accounts: Record<string, RankedAttempt[]>,
): NonNullable<ResolvedRouter["ordered"]> {
  let attempts: AsyncGenerator<OrderedAttempt> | undefined;
  let unservable = false;
  return async (previous, named) => {
    if (previous && "failure" in previous && !subscriptionUsageLimitFromFailure(previous.failure)) return null;
    unservable = previous !== undefined && "unservable" in previous;
    attempts ??= (async function* () {
      for (const model of models) {
        if (named && named !== model) continue;
        for (const load of accounts[model]!) {
          const attempt = await load();
          if (!attempt) continue;
          yield { model, ...attempt };
          if (unservable) break;
        }
      }
    })();
    return (await attempts.next()).value ?? null;
  };
}

export function availablePlan(store: SubscriptionStore, id: string, model: string, harness: ClientHarness | undefined) {
  const plan = store.get(id);
  const now = new Date();
  return plan &&
    eligible(model, plan, harness) &&
    !isHeld(plan, now) &&
    !activeModelHolds(plan, now).some((h) => h.model === model)
    ? plan
    : null;
}

// The CLI owns engine discovery, offline startup and session locking. Keep its
// stdin open while in use; gateway exit (even a crash) releases the session.
const engines = new Map<string, Promise<{ url: string; touch(): void }>>();
export async function localEndpoint(cli: string | undefined, model: string, window: number): Promise<string> {
  if (process.platform === "win32") {
    throw new HttpError(424, "Subscriptions exhausted. Local inference is unavailable on Windows.", "local_unavailable");
  }
  const unavailable = new HttpError(
    424,
    `Local ${model} unavailable. Check this computer's gateway and run dari local pull ${model}.`,
    "local_unavailable",
  );
  if (!cli) throw unavailable;
  const key = `${model}:${window}`;
  let pending = engines.get(key);
  if (!pending) {
    pending = (async () => {
      const child = Bun.spawn([cli, "local", "fallback-session", model, String(window)], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
        env: {
          HOME: process.env.HOME,
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          DARI_CONFIG_DIR: process.env.DARI_CONFIG_DIR,
          DARI_DISABLE_UPDATE_CHECK: "1",
        },
      });
      let idle: ReturnType<typeof setTimeout>;
      void child.exited.then(() => {
        clearTimeout(idle);
        if (engines.get(key) === pending) engines.delete(key);
      });
      try {
        const reader = child.stdout.getReader();
        let line = "";
        while (!line.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw unavailable;
          line += new TextDecoder().decode(chunk.value);
        }
        const url = line.trim();
        if (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(url)) throw unavailable;
        return {
          url,
          touch() {
            clearTimeout(idle);
            idle = setTimeout(() => {
              engines.delete(key);
              child.stdin.end();
            }, 30 * 60_000);
          },
        };
      } catch (error) {
        child.stdin.end();
        throw error;
      }
    })();
    engines.set(key, pending);
  }
  try {
    const engine = await pending;
    engine.touch();
    return engine.url;
  } catch {
    if (engines.get(key) === pending) engines.delete(key);
    throw unavailable;
  }
}
