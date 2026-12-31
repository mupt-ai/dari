/**
 * Router specs: a whole router as one document, the same on hosted Dari and
 * on this computer's gateway (see RouterSpec below). runtime/tiers.ts walks
 * the router a spec describes.
 */
import {
  isReasoningEffort,
  isRecord,
  providerForModel,
  type CustomRouterRule,
  type ReasoningEffort,
} from "@mupt-ai/dari-router/policy-engine";

import { checkSources, DEFAULT_RESET_MIN_HOURS, DEFAULT_SOURCES, type Source } from "./models/sources.js";
import { cloudAccountProvider, modelKeyProviders, otherModelProviders, providerModel } from "./models/canonical.js";
import type { SubscriptionProvider } from "./sdk/oauth.js";

export type RouterModelLimits = {
  context_window: number;
  max_output_tokens: number;
  standard_context_limit?: number;
};

export type RouterConfig = {
  // Read alongside a hosted spec, never from user-authored spec fields.
  modelLimits?: ReadonlyMap<string, RouterModelLimits>;
  // The steps main-agent and background requests walk, top to bottom.
  main: RouterStep[];
  // The steps subagent (and workflow agent) requests walk first, then `main`.
  subagents?: RouterStep[];
  // Spend a banked reset only when the plan would otherwise stay out this long.
  resetMinHours: number;
  sessionPinning: boolean;
  nativeCompaction: boolean;
  zdr: boolean;
};

// How a tier picks among its live models: Dari's auto router, the first in
// list order, or the tier's own rules (run only on hosted Dari).
export type RouterRoute = "auto" | "ordered" | "rules";

export type RouterTier = {
  kind: "tier";
  // Each with its sources: the model's own, else the tier's, else plan.
  models: RouterModelConfig[];
  route: RouterRoute;
  // Set exactly when `route` is rules.
  rules?: CustomRouterRule[];
  // Text added to the system prompt when this tier serves.
  prompt?: string;
};

// Reached with nothing above it live: spend a banked reset on the first plan
// of each kind, in plan order, and walk again from the top.
export type RouterResetStep = { kind: "reset"; plans: SubscriptionProvider[] };

export type RouterStep = RouterTier | RouterResetStep;

export type RouterModelConfig = {
  // Canonical `provider/model` id, e.g. `anthropic/claude-sonnet-5-5`.
  id: string;
  // Thinking levels the router offers; absent offers every level the model
  // supports.
  thinking?: ReasoningEffort[];
  // The provider that serves the model when not the one its id names, such as
  // `opencode-go` for `deepseek-ai/DeepSeek-V4.1-Flash-1017`.
  provider?: string;
  // Where the model is served from, in order (models/sources.ts): its own,
  // else its tier's, else DEFAULT_SOURCES.
  sources: Source[];
  // Hosted Dari prefers it when a request asks for speed.
  fast?: boolean;
  allow_long_context?: boolean;
};

/** The provider that serves a router's model, whose credential it needs. */
export function modelProvider(model: RouterModelConfig): string {
  return model.provider ?? providerForModel(model.id);
}

/**
 * The providers whose API key may serve a model, in order: the one its spec
 * names, else those the catalog runs it on (see `modelKeyProviders`).
 */
export function keyProviders(model: RouterModelConfig): string[] {
  return model.provider === undefined ? modelKeyProviders(model.id) : [model.provider];
}

const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9.-]*\/\S+$/;

/** Every model a router names, once each, in the order it first names them. */
export function allRouterModels(router: RouterConfig): RouterModelConfig[] {
  const seen = new Map<string, RouterModelConfig>();
  for (const step of [...router.main, ...(router.subagents ?? [])]) {
    if (step.kind !== "tier") continue;
    for (const model of step.models) if (!seen.has(model.id)) seen.set(model.id, model);
  }
  return [...seen.values()];
}

export const PROMPT_MAX_LENGTH = 4000;
const RULES_MAX_COUNT = 20;
const RULE_WHEN_MAX_LENGTH = 500;

// The kinds of plan a reset step names, and the plans they mean: those that
// bank resets (sdk/plans/resets.ts).
export const RESET_PLAN_KINDS: Readonly<Record<string, SubscriptionProvider>> = {
  claude: "anthropic_claude_code",
  chatgpt: "openai_codex",
};

function parseModel(field: string, raw: unknown, tierSources: Source[]): RouterModelConfig {
  const entry = typeof raw === "string" ? { id: raw } : raw;
  if (!isRecord(entry) || typeof entry.id !== "string" || !MODEL_ID_PATTERN.test(entry.id)) {
    throw new Error(`${field} is not a model; use a canonical "provider/model" id.`);
  }
  specMap(field, entry, SPEC_MODEL_FIELDS);
  const model: RouterModelConfig = { id: entry.id, sources: tierSources };
  if (entry.sources != null) {
    const checked = checkSources(entry.sources);
    if ("error" in checked) throw new Error(`${field} (${entry.id}): ${checked.error}`);
    model.sources = checked.sources;
  }
  if (entry.thinking != null) {
    if (!Array.isArray(entry.thinking) || entry.thinking.length === 0 || !entry.thinking.every(isReasoningEffort)) {
      throw new Error(`${field} (${entry.id}) has invalid thinking levels; use off, minimal, low, medium, high, xhigh, or max.`);
    }
    model.thinking = [...new Set(entry.thinking)];
  }
  if (entry.provider != null && entry.provider !== providerForModel(entry.id)) {
    if (typeof entry.provider !== "string"
      || (providerModel(entry.id, entry.provider) === undefined && !cloudAccountProvider(entry.id, entry.provider))) {
      const others = otherModelProviders(entry.id);
      throw new Error(
        `${field} (${entry.id}) cannot be served by provider ${String(entry.provider)}; `
          + `${others.length > 0 ? `use ${others.join(" or ")}, or ` : ""}leave out \`provider\` to use ${providerForModel(entry.id)}.`,
      );
    }
    model.provider = entry.provider;
  }
  if (optionalBoolean(entry.fast ?? undefined, `${field}.fast`) === true) model.fast = true;
  const longContext = optionalBoolean(entry.allow_long_context ?? undefined, `${field}.allow_long_context`);
  if (longContext !== undefined) model.allow_long_context = longContext;
  return model;
}

function parseRules(field: string, raw: unknown, models: readonly RouterModelConfig[]): CustomRouterRule[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > RULES_MAX_COUNT) {
    throw new Error(`${field} must list 1 to ${RULES_MAX_COUNT} rules.`);
  }
  return raw.map((rule, index) => {
    const at = `${field}[${index}]`;
    const { when, use, thinking_level } = specMap(at, rule, ["when", "use", "thinking_level"]);
    if (typeof when !== "string" || !when.trim() || when.length > RULE_WHEN_MAX_LENGTH) {
      throw new Error(`${at}.when must be text of at most ${RULE_WHEN_MAX_LENGTH} characters.`);
    }
    const model = models.find((listed) => listed.id === use);
    if (model === undefined) throw new Error(`${at}.use must be one of the tier's models.`);
    if (thinking_level != null && (!isReasoningEffort(thinking_level) || (model.thinking !== undefined && !model.thinking.includes(thinking_level)))) {
      throw new Error(`${at}.thinking_level must be one of ${model.id}'s thinking levels.`);
    }
    return { when: when.trim(), use: model.id, ...(thinking_level != null ? { thinking_level: thinking_level as ReasoningEffort } : {}) };
  });
}

function parseSteps(field: string, raw: unknown, required: boolean): RouterStep[] | undefined {
  if (raw == null && !required) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${field} must list at least one tier.`);
  const steps = raw.map((item, index): RouterStep => {
    const at = `${field}[${index}]`;
    if (isRecord(item) && "reset" in item) {
      const { reset } = specMap(at, item, ["reset"]);
      const kinds = Object.keys(RESET_PLAN_KINDS);
      if (!Array.isArray(reset) || reset.length === 0 || !reset.every((kind) => typeof kind === "string" && kinds.includes(kind)) || new Set(reset).size !== reset.length) {
        throw new Error(`${at}.reset must list kinds of plan: ${kinds.join(", ")}.`);
      }
      return { kind: "reset", plans: reset.map((kind) => RESET_PLAN_KINDS[kind as string]!) };
    }
    const tier = specMap(at, item, TIER_FIELDS);
    let sources = [...DEFAULT_SOURCES];
    if (tier.sources != null) {
      const checked = checkSources(tier.sources);
      if ("error" in checked) throw new Error(`${at}.sources: ${checked.error}`);
      sources = checked.sources;
    }
    if (!Array.isArray(tier.models) || tier.models.length === 0) throw new Error(`${at}.models must list at least one model.`);
    const models = tier.models.map((model, modelIndex) => parseModel(`${at}.models[${modelIndex}]`, model, sources));
    const duplicate = models.find((model, modelIndex) => models.findIndex((other) => other.id === model.id) !== modelIndex);
    if (duplicate !== undefined) throw new Error(`${at}.models lists ${duplicate.id} twice.`);
    const route = tier.route ?? "auto";
    if (route !== "auto" && route !== "ordered" && route !== "rules") throw new Error(`${at}.route must be auto, ordered, or rules.`);
    if ((route === "rules") !== (tier.rules != null)) throw new Error(`${at}: rules go with route: rules, and route: rules needs rules.`);
    if (tier.prompt != null && (typeof tier.prompt !== "string" || !tier.prompt.trim() || tier.prompt.length > PROMPT_MAX_LENGTH)) {
      throw new Error(`${at}.prompt must be text of at most ${PROMPT_MAX_LENGTH} characters.`);
    }
    return {
      kind: "tier",
      models,
      route,
      ...(route === "rules" ? { rules: parseRules(`${at}.rules`, tier.rules, models) } : {}),
      ...(typeof tier.prompt === "string" ? { prompt: tier.prompt.trim() } : {}),
    };
  });
  if (!steps.some((step) => step.kind === "tier")) throw new Error(`${field} must list at least one tier.`);
  return steps;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${field} must be true or false.`);
  return value;
}

function optionalResetMinHours(value: unknown, field: string): number {
  if (value === undefined) return DEFAULT_RESET_MIN_HOURS;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a number of hours, 0 or more.`);
  }
  return value;
}

/**
 * A router spec: a whole router as one document, the same one hosted Dari
 * stores, with no credentials and no plans. Requests walk tiers top to bottom
 * and the first with a live model serves:
 *
 * ```yaml
 * name: Claude, Then OpenAI, Then Local
 * reset_min_hours: 24
 * main:
 *   - models:
 *       - anthropic/claude-opus-5-5
 *       - anthropic/claude-sonnet-5-5
 *     sources:
 *       - plan
 *   - route: ordered
 *     models:
 *       - openai/gpt-6.2-sol
 *       - id: deepseek-ai/DeepSeek-V4.1-Flash-1017
 *         thinking:
 *           - high
 *         provider: opencode-go
 *   - reset:
 *       - claude
 *   - models:
 *       - local/qwen4-35b-a3b
 * subagents:
 *   - models:
 *       - anthropic/claude-sonnet-5-5
 *     prompt: Be brief.
 * session_pinning: false
 * native_compaction: false
 * private: false
 * ```
 *
 * A tier's `route` is auto (default), ordered, or rules (with `rules`, run
 * only on hosted Dari); its `sources` (default plan) apply to each model
 * without its own. A model's `fast` applies only on hosted Dari.
 */
export type RouterSpec = { name: string; router: RouterConfig };

const SPEC_FIELDS = ["name", "main", "subagents", "reset_min_hours", "session_pinning", "retries", "native_compaction", "private", "hosted"];
const TIER_FIELDS = ["models", "route", "rules", "sources", "prompt"];
const SPEC_MODEL_FIELDS = ["id", "thinking", "provider", "fast", "allow_long_context", "sources"];
const SPEC_NAME_MAX_LENGTH = 120;

/** Check a router spec and read it as the router it describes. */
export function parseRouterSpec(raw: unknown): RouterSpec {
  const spec = specMap("The router spec", raw, SPEC_FIELDS);
  if (typeof spec.name !== "string" || !spec.name.trim() || spec.name.length > SPEC_NAME_MAX_LENGTH) {
    throw new Error(`name must be text of at most ${SPEC_NAME_MAX_LENGTH} characters.`);
  }
  const main = parseSteps("main", spec.main, true)!;
  const subagents = parseSteps("subagents", spec.subagents, false);
  // Old saved specs opted every model into long context at once.
  if (isRecord(spec.hosted) && spec.hosted.allow_long_context === true) {
    for (const step of [...main, ...(subagents ?? [])]) {
      if (step.kind === "tier") for (const model of step.models) model.allow_long_context ??= true;
    }
  }
  const router: RouterConfig = {
    main,
    ...(subagents === undefined ? {} : { subagents }),
    resetMinHours: optionalResetMinHours(spec.reset_min_hours ?? undefined, "reset_min_hours"),
    sessionPinning: optionalBoolean(spec.session_pinning ?? undefined, "session_pinning") ?? false,
    nativeCompaction: optionalBoolean(spec.native_compaction ?? undefined, "native_compaction") ?? false,
    zdr: optionalBoolean(spec.private ?? undefined, "private") ?? false,
  };
  // One model reads the same everywhere it is listed: its thinking levels,
  // provider, and speed preference are the router's, its sources the tier's.
  const first = new Map<string, RouterModelConfig>();
  for (const step of [...main, ...(subagents ?? [])]) {
    if (step.kind !== "tier") continue;
    for (const model of step.models) {
      const seen = first.get(model.id);
      if (seen === undefined) first.set(model.id, model);
      else if (String(seen.thinking) !== String(model.thinking) || seen.provider !== model.provider || seen.fast !== model.fast || Boolean(seen.allow_long_context) !== Boolean(model.allow_long_context)) {
        throw new Error(`${model.id} is listed with different thinking, provider, fast, or allow_long_context settings; list it the same way in every tier.`);
      }
    }
  }
  if (spec.hosted != null && !isRecord(spec.hosted)) throw new Error("hosted must be a map.");
  return { name: spec.name.trim(), router };
}

/** The spec a router amounts to. */
export function routerSpecFor(name: string, router: RouterConfig): Record<string, unknown> {
  return {
    name,
    main: router.main.map(specStep),
    ...(router.subagents === undefined ? {} : { subagents: router.subagents.map(specStep) }),
    reset_min_hours: router.resetMinHours,
    session_pinning: router.sessionPinning,
    native_compaction: router.nativeCompaction,
    ...(router.zdr ? { private: true } : {}),
  };
}

function specStep(step: RouterStep): Record<string, unknown> {
  if (step.kind === "reset") {
    return { reset: step.plans.map((plan) => Object.keys(RESET_PLAN_KINDS).find((kind) => RESET_PLAN_KINDS[kind] === plan)!) };
  }
  // The tier's sources are those most of its models share.
  const counts = new Map<string, number>();
  for (const model of step.models) counts.set(String(model.sources), (counts.get(String(model.sources)) ?? 0) + 1);
  const shared = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  const sources = step.models.find((model) => String(model.sources) === shared)!.sources;
  return {
    ...(step.route === "auto" ? {} : { route: step.route }),
    models: step.models.map((model) => {
      const own = String(model.sources) === shared ? undefined : model.sources;
      if (model.thinking === undefined && model.provider === undefined && model.fast === undefined && !model.allow_long_context && own === undefined) return model.id;
      return {
        id: model.id,
        ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
        ...(model.provider === undefined ? {} : { provider: model.provider }),
        ...(model.fast === undefined ? {} : { fast: true }),
        ...(model.allow_long_context ? { allow_long_context: true } : {}),
        ...(own === undefined ? {} : { sources: own }),
      };
    }),
    ...(String(sources) === String(DEFAULT_SOURCES) ? {} : { sources }),
    ...(step.rules === undefined ? {} : { rules: step.rules }),
    ...(step.prompt === undefined ? {} : { prompt: step.prompt }),
  };
}

// A spec section as a map, refusing fields the spec does not have; absent is empty.
function specMap(field: string, raw: unknown, fields: readonly string[]): Record<string, unknown> {
  if (raw == null) return {};
  if (!isRecord(raw)) throw new Error(`${field} must be a map.`);
  const unknown = Object.keys(raw).filter((key) => !fields.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${field} has unknown field${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}; use ${fields.join(", ")}.`);
  }
  return raw;
}
