/**
 * How a router picks what serves a request, in one place.
 *
 * A router is a list of steps (router_spec.ts): tiers of models, and
 * reset steps. Subagent requests walk the router's `subagents` steps first,
 * then `main`; every other request walks `main`. The walk has three moments:
 *
 * 1. Resolve (`liveTiers`). The platform knows what can pay for each model
 *    right now: plans, banked resets, keys, credits, local engines. Each tier
 *    keeps the models something can pay for, and a tier with none is skipped.
 *    A reset step reached before any live tier spends its reset, and the walk
 *    starts over from the top.
 * 2. Request (`servingTier`). The first live tier that can take the request
 *    (capabilities, context window) serves it, routing as its `route` says:
 *    auto (Dari's selector, with its leases), ordered (the first model), or
 *    rules; without the Autorouting plan every tier serves in order. Every
 *    request starts from the top, so a conversation moves back
 *    up as soon as a higher tier is live again, ending any lease below it.
 * 3. Mid-request (`fallthrough`). When the serving model runs out with nothing
 *    left to pay for it, the tier's other models serve next in list order,
 *    then each later tier's.
 *
 * What pays for a model, how a reset is spent, and how auto routing and
 * leases choose are the platform's and the selector's; this file only orders
 * them.
 */
import { isBackgroundRequest, type InteractionRequest } from "../interaction/types.js";
import type { RouterConfig, RouterResetStep, RouterStep, RouterTier } from "../router_spec.js";
import { autoroutingRefused } from "../telemetry/usage.js";
import type { ResolvedTier, RouterRole } from "../types.js";

/**
 * The role a request walks the router as: subagents (workflow agents
 * included) walk the subagent tiers first; background work (compaction,
 * auxiliary requests, side replies) and the main agent walk main.
 */
export function requestRole(interaction: InteractionRequest): RouterRole | null {
  if (isBackgroundRequest(interaction)) return null;
  const requestClass = interaction.agentContext?.requestClass;
  return requestClass === "subagent" || requestClass === "workflow" ? "subagent" : "main";
}

/** A step of the walk, with where it sits in the router. */
export type WalkStep = { list: ResolvedTier["list"]; step: RouterStep; tier: number };

/**
 * The steps a request of `role` walks, in order. A subagent walks the
 * subagent steps, then main; a main-agent or background (null) request walks
 * main. With no role, as for a model list, the walk covers both.
 */
export function walkFor(router: Pick<RouterConfig, "main" | "subagents">, role: RouterRole | null | undefined): WalkStep[] {
  const label = (list: ResolvedTier["list"], steps: RouterStep[]): WalkStep[] => {
    let tier = 0;
    return steps.map((step) => ({ list, step, tier: step.kind === "tier" ? ++tier : tier }));
  };
  const main = label("main", router.main);
  if (role === "main" || role === null || router.subagents === undefined) return main;
  return [...label("subagents", router.subagents), ...main];
}

/**
 * The live tiers of a walk, top first. `liveModels` names the tier's models
 * something can pay for now; `spendReset` spends a banked reset on the first
 * plan of each kind and answers whether one was spent.
 */
export async function liveTiers(
  walk: readonly WalkStep[],
  deps: {
    liveModels: (tier: RouterTier) => Promise<string[]>;
    spendReset: (step: RouterResetStep) => Promise<boolean>;
  },
): Promise<ResolvedTier[]> {
  // Each reset step can bring the walk back to the top once.
  for (let restarts = 0; ; restarts += 1) {
    const tiers: ResolvedTier[] = [];
    let spent = false;
    for (const { list, step, tier } of walk) {
      if (step.kind === "reset") {
        if (tiers.length === 0 && restarts < walk.length && await deps.spendReset(step)) {
          spent = true;
          break;
        }
        continue;
      }
      const models = await deps.liveModels(step);
      if (models.length > 0) tiers.push(resolvedTier(list, tier, step, models));
    }
    if (!spent) return tiers;
  }
}

/** The first tier `prepare` can serve the request on, and what it prepared. */
export function servingTier<T>(
  tiers: readonly ResolvedTier[],
  prepare: (tier: ResolvedTier, last: boolean) => T | null,
): { tier: ResolvedTier; prepared: T } | null {
  for (const [index, tier] of tiers.entries()) {
    const prepared = prepare(tier, index === tiers.length - 1);
    if (prepared !== null) return { tier, prepared };
  }
  return null;
}

/**
 * What serves next when `tried` models ran out on `serving`: its other
 * models, then later tiers', each with the tier it serves in.
 */
export function fallthrough(
  tiers: readonly ResolvedTier[],
  serving: ResolvedTier,
  tried: ReadonlySet<string>,
): { tier: ResolvedTier; model: string }[] {
  const seen = new Set(tried);
  const next: { tier: ResolvedTier; model: string }[] = [];
  for (const tier of tiers.slice(tiers.findIndex((tier) => sameTier(tier, serving)))) {
    for (const model of tier.models) {
      if (seen.has(model)) continue;
      seen.add(model);
      next.push({ tier, model });
    }
  }
  return next;
}

/**
 * Whether the serving tier takes its first model instead of selecting: an
 * ordered tier, or any tier while the router's owner is not on the
 * Autorouting plan.
 */
export function servesInOrder(tier: ResolvedTier | undefined, credentials: Parameters<typeof autoroutingRefused>[0]): boolean {
  return tier !== undefined && (tier.route === "ordered" || autoroutingRefused({ ...credentials, enabled_models: tier.models }));
}

/** Where a tier sits, as Activity names it: "Main · Tier 2". */
export function tierLabel(tier: Pick<ResolvedTier, "list" | "tier">): string {
  return `${tier.list === "main" ? "Main" : "Subagents"} · Tier ${tier.tier}`;
}

function sameTier(a: ResolvedTier, b: ResolvedTier): boolean {
  return a.list === b.list && a.tier === b.tier;
}

function resolvedTier(list: ResolvedTier["list"], tier: number, step: RouterTier, models: string[]): ResolvedTier {
  return {
    list,
    tier,
    route: step.route,
    models,
    ...(step.rules === undefined ? {} : { rules: step.rules }),
    ...(step.prompt === undefined ? {} : { prompt: step.prompt }),
  };
}
