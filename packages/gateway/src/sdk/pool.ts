import type { ReasoningEffort } from "@mupt-ai/dari-router";
import type { SubscriptionCredentials } from "./auth.js";

// A model a local engine serves, with the limits it was started with.
export type LocalCredentials = {
  provider: "local"; baseUrl: string;
  contextWindow?: number; maxOutputTokens?: number; input?: ("text" | "image")[]; thinking?: ReasoningEffort[];
};
// `baseUrl` serves a key or plan at an endpoint other than its provider's own.
export type Credentials = ((SubscriptionCredentials | { provider: string; apiKey: string }) & { baseUrl?: string } |
  LocalCredentials) & { id?: string };
export type RoutingUpdate =
  | { type: "pin"; id: string; conversationId: string }
  // `reason` is the provider's own words for the limit, when it gave them.
  | { type: "hold"; id: string; model?: string; until: string; reason?: string }
  // `windows` are the provider's per-window readings, shortest first, when it reports several.
  | { type: "usage"; id: string; utilization: number; until: string; windows?: UsageWindow[] }
  // The provider refused the plan's access token: refresh it before its next request.
  | { type: "signInRefused"; id: string };
export type UsageWindow = { minutes: number; utilization: number; until: string; modelFamily?: "fable" };
export type RoutingState = readonly RoutingUpdate[];

/** IDs belong to the application. Never derive a public identifier from a secret. */
export function poolOrder<T extends Credentials>(options: {
  credentials: readonly T[]; model?: string; state?: RoutingState; conversationId?: string;
}) {
  const { credentials, state = [], model, conversationId } = options;
  const now = Date.now();
  const used = new Map<string, number>();
  const held = new Set<string>();
  let pin: string | undefined;
  for (const update of state) {
    if (update.type === "pin") {
      if (conversationId && update.conversationId === conversationId) pin = update.id;
    } else if (update.type === "usage") {
      if (Date.parse(update.until) > now && Number.isFinite(update.utilization)) used.set(update.id, update.utilization);
      else used.delete(update.id);
    } else if (update.type === "hold" && (!update.model || update.model === model)) {
      // A cooldown ending restores eligibility, not a broken conversation pin.
      if (pin === update.id) pin = undefined;
      if (Date.parse(update.until) > now) held.add(update.id);
    }
  }
  const seen = new Set<string | Credentials>();
  const eligible = credentials.filter(c => {
    if (c.id && held.has(c.id)) return false;
    if ("accessToken" in c && !(Date.parse(c.expiresAt) > now)) return false;
    const key = c.id ?? c;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const comparable = eligible.every(c => c.provider === eligible[0].provider && c.id && used.has(c.id));
  return eligible.sort((a, b) => {
    if (pin && a.id !== b.id) {
      if (a.id === pin) return -1;
      if (b.id === pin) return 1;
    }
    return comparable ? used.get(a.id!)! - used.get(b.id!)! : 0;
  });
}

export function selectSubscription(options: {
  credentials: readonly (SubscriptionCredentials & { id?: string })[];
  model?: string; state?: RoutingState; conversationId?: string;
}) {
  return poolOrder(options)[0] ?? null;
}
