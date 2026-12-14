import {
  isReasoningEffort,
  isRecord,
  providerForModel,
  type ReasoningEffort,
} from "@mupt-ai/dari-router/policy-engine";

import { CLIENT_HARNESSES } from "../harnesses/index.js";
import { checkSources, DEFAULT_RESET_MIN_HOURS, type Source } from "../models/sources.js";
import { CANONICAL_MODELS, modelKeyProviders, otherModelProviders, providerModel } from "../models/canonical.js";
import { DEVICE_PLAN_KINDS } from "../models/subscriptions.js";
import type { ClientHarness, RouterRole, RouterRoleModels, RouterRolePrompts, SubscriptionKind } from "../types.js";

/**
 * The self-hosted gateway's configuration file (YAML or JSON):
 *
 * ```yaml
 * link:                     # optional: Dari Link
 *   allowHttpRedirectHosts:  # http (not https) redirect URIs allowed on these
 *     - "*.example.ts.net"   # private dev hosts; `*.` matches any subdomain
 *   plans:                   # the plans users may connect, which this gateway
 *     - anthropic_claude_code # then keeps and serves; none unless listed
 * planConcurrency:         # optional: calls one plan account serves at once, by
 *   openai_codex: 16        # kind; the rest wait their turn (default:
 *                           # DEFAULT_PLAN_CONCURRENCY)
 * providers:                # optional: OpenAI-compatible or self-run endpoints
 *   local:
 *     baseUrl: http://localhost:8000/v1
 *     apiKeyEnv: LOCAL_API_KEY
 *   chatgpt:                 # optional: where Sign in with ChatGPT plan requests go (a proxy of OpenAI's API)
 *     baseUrl: https://api.openai.com/v1
 *   openai-codex:            # optional: where Codex sign-in plan requests go (a proxy)
 *     baseUrl: https://chatgpt.com/backend-api
 * ```
 *
 * Routers are not here: each is a router spec (parseRouterSpec), the same
 * document hosted Dari applies. Secrets never live here either: gateway keys
 * come from `DARI_GATEWAY_KEYS`, provider API keys from each provider's
 * standard environment variable, and personal subscriptions from the gateway
 * database.
 */
export type GatewayConfig = {
  providers: Record<string, ProviderEndpointConfig>;
  link?: LinkConfig;
  // Calls one account of each kind of plan serves at once, for the kinds
  // named (GatewayPlatform.planConcurrency).
  planConcurrency?: Partial<Record<SubscriptionKind, number>>;
};

export type LinkConfig = {
  // Hosts besides loopback an app may register an http redirect URI on: exact
  // names, or `*.suffix`. Default none: https or loopback only.
  allowHttpRedirectHosts: string[];
  // The kinds of plan a Dari Link user may connect on the approval page, in
  // the order offered. The gateway keeps each sign-in and serves it to the
  // apps its user allows. Default none: Link takes API keys only.
  plans: SubscriptionKind[];
};

const REDIRECT_HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

// An endpoint for a provider id, used by every model with that prefix. Known
// providers need no entry; their endpoints and API keys come from the model
// catalog and standard environment variables.
export type ProviderEndpointConfig = {
  baseUrl: string;
  // The wire API, e.g. `openai-completions` (default) or `anthropic-messages`.
  api: string;
  // Environment variable holding the endpoint's API key; absent sends none.
  apiKeyEnv?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  // What the endpoint's models read: `text`, and `image` when they see images.
  input?: ModelInput[];
};

export type ModelInput = "text" | "image";

export type OrderedPolicy = {
  accounts: Record<string, string[]>;
  local?: { model: string; window: number; image: boolean };
};

export type RouterConfig = {
  ordered?: OrderedPolicy;
  models: RouterModelConfig[];
  // A coding agent's own models, served to it in place of `models`.
  agentModels: Partial<Record<ClientHarness, RouterModelConfig[]>>;
  retries: number;
  // Spend a banked reset only when the plan would otherwise stay out this long.
  resetMinHours: number;
  sessionPinning: boolean;
  nativeCompaction: boolean;
  zdr: boolean;
  // Fixed models for agent roles (subagents include workflow agents); a role
  // without one is routed.
  roleModels: RouterRoleModels;
  // Text appended to the end of each role's system prompt.
  rolePrompts: RouterRolePrompts;
};

export type RouterModelConfig = {
  // Canonical `provider/model` id, e.g. `anthropic/claude-sonnet-5-5`.
  id: string;
  // Thinking levels the router offers; absent offers every level the model
  // supports.
  thinking?: ReasoningEffort[];
  // The provider that serves the model when not the one its id names, such as
  // `opencode-go` for `deepseek-ai/DeepSeek-V4.1-Flash-1017`.
  provider?: string;
  // Where the model is served from, in order (models/sources.ts); absent
  // means SELF_HOSTED_DEFAULT_SOURCES.
  sources?: Source[];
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

export const ROUTER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9.-]*$/;
const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9.-]*\/\S+$/;

export const DEFAULT_GATEWAY_CONFIG: GatewayConfig = { providers: {} };

// The router served as `default` until a spec of that id is saved or read.
// A model is served once its provider has a credential (a connected
// subscription or the provider's API key); dari/routing without Auto Routing
// serves the first available one.
export const DEFAULT_ROUTER_SPEC = `name: Default
models:
  - anthropic/claude-sonnet-5-5
  - anthropic/claude-opus-5-5
  - anthropic/claude-fable-5-2
  - anthropic/claude-haiku-5-5
  - openai/gpt-6.2-sol
  - openai/gpt-6.1-terra
`;

export const DEFAULT_CONFIG_PATH = "dari-gateway.yaml";

/**
 * Load the config at `path`, which must exist. Without a path, load
 * `dari-gateway.yaml` from the working directory when present, and otherwise
 * use DEFAULT_GATEWAY_CONFIG.
 */
export async function loadGatewayConfig(path: string | undefined): Promise<GatewayConfig> {
  if (path === undefined) {
    if (!(await Bun.file(DEFAULT_CONFIG_PATH).exists())) return DEFAULT_GATEWAY_CONFIG;
    path = DEFAULT_CONFIG_PATH;
  }
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(
      `Gateway config not found at ${path}. Write one from dari-gateway.example.yaml, `
        + "or unset DARI_GATEWAY_CONFIG to run without one "
        + "(in the container image, mount it at /config/dari-gateway.yaml).",
    );
  }
  const text = await file.text();
  const raw: unknown = path.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
  return parseGatewayConfig(raw);
}

export function parseGatewayConfig(raw: unknown): GatewayConfig {
  if (!isRecord(raw)) throw new Error("Gateway config must be a map.");
  if (raw.routers !== undefined) {
    throw new Error(
      "Gateway config no longer holds routers: write each as a router spec, routers/<id>.yaml beside the config file.",
    );
  }
  const providers: Record<string, ProviderEndpointConfig> = {};
  if (raw.providers !== undefined) {
    if (!isRecord(raw.providers)) throw new Error("`providers` must be a map of provider ids.");
    for (const [id, provider] of Object.entries(raw.providers)) {
      if (!PROVIDER_ID_PATTERN.test(id)) {
        throw new Error(`Provider id "${id}" may use only lowercase letters, digits, "." and "-".`);
      }
      providers[id] = parseProvider(id, provider);
    }
  }
  return {
    providers,
    ...(raw.link === undefined ? {} : { link: parseLink(raw.link) }),
    ...(raw.planConcurrency === undefined ? {} : { planConcurrency: parsePlanConcurrency(raw.planConcurrency) }),
  };
}

function parsePlanConcurrency(raw: unknown): Partial<Record<SubscriptionKind, number>> {
  const usage = `planConcurrency must map kinds of plan (${DEVICE_PLAN_KINDS.join(", ")}) to whole numbers of at least 1.`;
  if (!isRecord(raw)) throw new Error(usage);
  for (const [kind, cap] of Object.entries(raw)) {
    if (!(DEVICE_PLAN_KINDS as readonly string[]).includes(kind) || !Number.isSafeInteger(cap) || (cap as number) < 1) {
      throw new Error(usage);
    }
  }
  return raw as Partial<Record<SubscriptionKind, number>>;
}

function parseLink(raw: unknown): LinkConfig {
  if (!isRecord(raw)) throw new Error("`link` must be a map.");
  const hosts = raw.allowHttpRedirectHosts ?? [];
  if (!Array.isArray(hosts) || !hosts.every((host) => typeof host === "string" && REDIRECT_HOST_PATTERN.test(host.toLowerCase()))) {
    throw new Error("link.allowHttpRedirectHosts must list host names, each optionally starting with `*.`.");
  }
  const plans = raw.plans ?? [];
  if (!Array.isArray(plans) || !plans.every((plan) => (DEVICE_PLAN_KINDS as readonly unknown[]).includes(plan))) {
    throw new Error(`link.plans must list kinds of plan: any of ${DEVICE_PLAN_KINDS.join(", ")}.`);
  }
  return {
    allowHttpRedirectHosts: (hosts as string[]).map((host) => host.toLowerCase()),
    plans: [...new Set(plans as SubscriptionKind[])],
  };
}

function parseProvider(id: string, raw: unknown): ProviderEndpointConfig {
  if (!isRecord(raw) || typeof raw.baseUrl !== "string" || !URL.canParse(raw.baseUrl)) {
    throw new Error(`Provider "${id}" needs a \`baseUrl\` URL.`);
  }
  if (raw.api !== undefined && (typeof raw.api !== "string" || !raw.api.trim())) {
    throw new Error(`providers.${id}.api must be a wire API name.`);
  }
  if (raw.apiKeyEnv !== undefined && (typeof raw.apiKeyEnv !== "string" || !raw.apiKeyEnv.trim())) {
    throw new Error(`providers.${id}.apiKeyEnv must name an environment variable.`);
  }
  const limits: Pick<ProviderEndpointConfig, "contextWindow" | "maxOutputTokens"> = {};
  for (const field of ["contextWindow", "maxOutputTokens"] as const) {
    const n = raw[field];
    if (n === undefined) continue;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
      throw new Error(`providers.${id}.${field} must be a positive token count.`);
    }
    limits[field] = n;
  }
  if (limits.contextWindow && limits.maxOutputTokens && limits.maxOutputTokens > limits.contextWindow) {
    throw new Error(`providers.${id}.maxOutputTokens exceeds the context window.`);
  }
  if (
    raw.input !== undefined &&
    (!Array.isArray(raw.input) || !raw.input.includes("text") || !raw.input.every((kind) => kind === "text" || kind === "image"))
  ) {
    throw new Error(`providers.${id}.input must list text, and image if the models read images.`);
  }
  return {
    ...limits,
    ...(raw.input !== undefined ? { input: [...new Set(raw.input as ModelInput[])] } : {}),
    baseUrl: raw.baseUrl.replace(/\/+$/, ""),
    api: typeof raw.api === "string" ? raw.api.trim() : "openai-completions",
    ...(typeof raw.apiKeyEnv === "string" ? { apiKeyEnv: raw.apiKeyEnv.trim() } : {}),
  };
}

/** The models a router serves a client: its coding agent's own list, else the router's. */
export function routerModelsFor(router: RouterConfig, clientHarness?: ClientHarness): RouterModelConfig[] {
  return (clientHarness === undefined ? undefined : router.agentModels[clientHarness]) ?? router.models;
}

/** Every model a router can serve, to any client. */
export function allRouterModels(router: RouterConfig): RouterModelConfig[] {
  return [router.models, ...Object.values(router.agentModels)].flat();
}

function parseAgentModels(routerId: string, field: string, raw: unknown): RouterConfig["agentModels"] {
  const agentModels: RouterConfig["agentModels"] = {};
  if (raw == null) return agentModels;
  if (!isRecord(raw)) throw new Error(`${field} must map coding agents to model lists.`);
  for (const [agent, models] of Object.entries(raw)) {
    if (!CLIENT_HARNESSES.includes(agent)) {
      throw new Error(
        `Router "${routerId}" has models for an unknown coding agent "${agent}"; use ${CLIENT_HARNESSES.join(", ")}.`,
      );
    }
    agentModels[agent as ClientHarness] = parseRouterModels(routerId, `${field}.${agent}`, models);
  }
  return agentModels;
}

const ROUTER_ROLES: readonly RouterRole[] = ["main", "subagent"];

// A map of main and subagent to values `read` checks, leaving out nulls.
function parseRoleMap(
  field: string,
  raw: unknown,
  read: (field: string, value: unknown) => string,
): Partial<Record<RouterRole, string>> {
  if (raw == null) return {};
  if (!isRecord(raw)) throw new Error(`${field} must map main and subagent.`);
  const roles: Partial<Record<RouterRole, string>> = {};
  for (const [role, value] of Object.entries(raw)) {
    if (!(ROUTER_ROLES as readonly string[]).includes(role)) {
      throw new Error(`${field} has an unknown role "${role}"; use main or subagent.`);
    }
    if (value !== null) roles[role as RouterRole] = read(`${field}.${role}`, value);
  }
  return roles;
}

function roleModel(field: string, model: unknown, models: readonly RouterModelConfig[]): string {
  if (typeof model !== "string" || !models.some((listed) => listed.id === model)) {
    throw new Error(`${field} must be one of the router's models.`);
  }
  return model;
}

export const ROLE_PROMPT_MAX_LENGTH = 4000;

function rolePrompt(field: string, prompt: unknown): string {
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > ROLE_PROMPT_MAX_LENGTH) {
    throw new Error(`${field} must be text of at most ${ROLE_PROMPT_MAX_LENGTH} characters.`);
  }
  return prompt.trim();
}

/** Read one model list of a router, naming `field` in what it rejects. */
export function parseRouterModels(routerId: string, field: string, raw: unknown): RouterModelConfig[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`Router "${routerId}" needs a non-empty \`${field}\` list.`);
  }
  const models = raw.map((model) => parseModel(routerId, model));
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.id)) throw new Error(`Router "${routerId}" lists ${model.id} twice in \`${field}\`.`);
    seen.add(model.id);
  }
  return models;
}

function parseModel(routerId: string, raw: unknown): RouterModelConfig {
  const entry = typeof raw === "string" ? { id: raw } : raw;
  if (!isRecord(entry) || typeof entry.id !== "string" || !MODEL_ID_PATTERN.test(entry.id)) {
    throw new Error(
      `Router "${routerId}" has an invalid model; use a canonical "provider/model" id.`,
    );
  }
  const model: RouterModelConfig = { id: entry.id };
  if (entry.sources != null) {
    const checked = checkSources(entry.sources);
    if ("error" in checked) throw new Error(`Model ${entry.id} on router "${routerId}": ${checked.error}`);
    model.sources = checked.sources;
  }
  if (entry.thinking != null) {
    if (
      !Array.isArray(entry.thinking) ||
      entry.thinking.length === 0 ||
      !entry.thinking.every(isReasoningEffort)
    ) {
      throw new Error(
        `Model ${entry.id} on router "${routerId}" has invalid thinking levels; use off, minimal, low, medium, high, xhigh, or max.`,
      );
    }
    model.thinking = [...new Set(entry.thinking)];
  }
  if (entry.provider != null && entry.provider !== providerForModel(entry.id)) {
    if (typeof entry.provider !== "string" || providerModel(entry.id, entry.provider) === undefined) {
      const others = otherModelProviders(entry.id);
      throw new Error(
        `Model ${entry.id} on router "${routerId}" cannot be served by provider ${String(entry.provider)} on a self-hosted gateway; `
          + `${others.length > 0 ? `use ${others.join(" or ")}, or ` : ""}leave out \`provider\` to use ${providerForModel(entry.id)}.`,
      );
    }
    model.provider = entry.provider;
  }
  return model;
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

function optionalRetries(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 5) {
    throw new Error(`${field} must be an integer from 0 to 5.`);
  }
  return value;
}

/**
 * A router spec: a whole router as one document, the same one hosted Dari
 * applies (`dari router apply`), with no credentials:
 *
 * ```yaml
 * name: Opus 5.5 + DeepSeek Subagents
 * reset_min_hours: 24
 * models:
 *   - id: anthropic/claude-opus-5-5
 *     sources: [plan, reset, key]  # default [plan, key]
 *   - id: deepseek-ai/DeepSeek-V4.1-Flash-1017
 *     thinking: [high]
 *     provider: opencode-go   # served by this provider, not the one its id names
 * roles:
 *   main: { model: anthropic/claude-opus-5-5 }
 *   subagent: { model: deepseek-ai/DeepSeek-V4.1-Flash-1017, prompt: Be brief. }
 * routing: { session_pinning: false, retries: 1 }
 * payment: { allow: [subscription, key, credits] }
 * native_compaction: false
 * private: false              # Dari keeps no record beyond billing; providers asked not to retain
 * agents: { codex: [openai/gpt-6.1-sol] }
 * ```
 *
 * Each model's `sources` decide whether connected plans or provider API keys
 * serve it; the gateway has no credits. `payment` is checked and left unused.
 * `hosted` settings and a model's `fast` apply only on hosted Dari, and are
 * accepted and left unused; `routing.rules` runs only there and is refused.
 * `private` is the gateway's own: on hosted Dari an admin sets it.
 */
export type RouterSpec = { name: string; router: RouterConfig };

const SPEC_FIELDS = ["name", "reset_min_hours", "models", "roles", "routing", "payment", "native_compaction", "private", "agents", "hosted"];
const SPEC_MODEL_FIELDS = ["id", "thinking", "provider", "fast", "sources"];
const PAYMENT_KINDS = ["subscription", "key", "credits"];
const SPEC_NAME_MAX_LENGTH = 120;

/** Read a router spec's YAML (or JSON) text; YAML 1.2, so `off` stays a thinking level. */
export function parseRouterSpecText(text: string): unknown {
  try {
    return Bun.YAML.parse(text);
  } catch (error) {
    throw new Error(`The router spec is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Check a router spec and read it as the router `id` serves it. */
export function parseRouterSpec(id: string, raw: unknown): RouterSpec {
  const spec = specMap("The router spec", raw, SPEC_FIELDS);
  if (typeof spec.name !== "string" || !spec.name.trim() || spec.name.length > SPEC_NAME_MAX_LENGTH) {
    throw new Error(`name must be text of at most ${SPEC_NAME_MAX_LENGTH} characters.`);
  }
  if (Array.isArray(spec.models)) {
    for (const [index, model] of spec.models.entries()) {
      if (!isRecord(model)) continue;
      specMap(`models[${index}]`, model, SPEC_MODEL_FIELDS);
      optionalBoolean(model.fast ?? undefined, `models[${index}].fast`);
    }
  }
  const models = parseRouterModels(id, "models", spec.models);
  const agentModels = parseAgentModels(id, "agents", spec.agents);
  const roles = specMap("roles", spec.roles, ROUTER_ROLES);
  const roleSpecs = Object.fromEntries(
    ROUTER_ROLES.map((role) => [role, specMap(`roles.${role}`, roles[role], ["model", "prompt"])]),
  );
  const roleValues = (key: string) =>
    Object.fromEntries(ROUTER_ROLES.map((role) => [role, roleSpecs[role]![key] ?? null]));
  const routing = specMap("routing", spec.routing, ["session_pinning", "retries", "rules", "ordered"]);
  if (routing.rules != null && (!Array.isArray(routing.rules) || routing.rules.length > 0)) {
    throw new Error("routing.rules runs only on hosted Dari; remove it to serve this router on a self-hosted gateway.");
  }
  let ordered: OrderedPolicy | undefined;
  if (routing.ordered !== undefined) {
    const policy = specMap("routing.ordered", routing.ordered, ["accounts", "local"]);
    if (!isRecord(policy.accounts) || !models.length || spec.agents || spec.roles || routing.session_pinning) {
      throw new Error("Ordered routing requires models and accounts without overrides or pins.");
    }
    ordered = { accounts: {} };
    for (const model of models) {
      const ids = policy.accounts[model.id];
      if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length || !CANONICAL_MODELS.some(({ id }) => id === model.id) || model.provider) {
        throw new Error(`Expected distinct subscription IDs for ${model.id}.`);
      }
      ordered.accounts[model.id] = ids;
      model.sources = ["plan"];
    }
    if (policy.local !== undefined) {
      const { model, window, image } = specMap("ordered.local", policy.local, ["model", "window", "image"]);
      if (typeof model !== "string" || !/^[a-zA-Z0-9][\w.-]*$/.test(model) || typeof window !== "number" || !Number.isSafeInteger(window) || window < 1 || typeof image !== "boolean") throw new Error("Invalid ordered local model.");
      ordered.local = { model, window, image };
    }
  }
  const payment = specMap("payment", spec.payment, ["allow"]);
  const allow = payment.allow ?? PAYMENT_KINDS;
  if (!Array.isArray(allow) || !allow.every((kind) => PAYMENT_KINDS.includes(kind))) {
    throw new Error(`payment.allow must list ${PAYMENT_KINDS.join(", ")}.`);
  }
  if (allow.length === 0) throw new Error("payment.allow needs at least one way to pay.");
  if (spec.hosted != null && !isRecord(spec.hosted)) throw new Error("hosted must be a map.");
  return {
    name: spec.name.trim(),
    router: {
      models,
      agentModels,
      roleModels: parseRoleMap("roles", roleValues("model"), (field, model) =>
        roleModel(`${field}.model`, model, [models, ...Object.values(agentModels)].flat())),
      rolePrompts: parseRoleMap("roles", roleValues("prompt"), (field, prompt) => rolePrompt(`${field}.prompt`, prompt)),
      ...(ordered ? { ordered } : {}),
      retries: ordered ? 0 : optionalRetries(routing.retries ?? undefined, "routing.retries") ?? 1,
      resetMinHours: optionalResetMinHours(spec.reset_min_hours ?? undefined, "reset_min_hours"),
      sessionPinning: optionalBoolean(routing.session_pinning ?? undefined, "routing.session_pinning") ?? false,
      nativeCompaction: optionalBoolean(spec.native_compaction ?? undefined, "native_compaction") ?? false,
      zdr: optionalBoolean(spec.private ?? undefined, "private") ?? false,
    },
  };
}

/** The spec a router amounts to, such as one whose model lists were just changed. */
export function routerSpecFor(name: string, router: RouterConfig): Record<string, unknown> {
  const roles = Object.fromEntries(ROUTER_ROLES.flatMap((role) => {
    const model = router.roleModels[role];
    const prompt = router.rolePrompts[role];
    if (model == null && prompt == null) return [];
    return [[role, { ...(model == null ? {} : { model }), ...(prompt == null ? {} : { prompt }) }]];
  }));
  const agents = Object.entries(router.agentModels);
  return {
    name,
    reset_min_hours: router.resetMinHours,
    models: router.models.map(specModel),
    ...(Object.keys(roles).length > 0 ? { roles } : {}),
    routing: { session_pinning: router.sessionPinning, retries: router.retries, ...(router.ordered ? { ordered: router.ordered } : {}) },
    // The gateway pays with plans and API keys; it has no credits.
    payment: { allow: ["subscription", "key"] },
    native_compaction: router.nativeCompaction,
    ...(router.zdr ? { private: true } : {}),
    ...(agents.length > 0
      ? { agents: Object.fromEntries(agents.map(([agent, models]) => [agent, models!.map(specModel)])) }
      : {}),
  };
}

/** A spec as YAML text. */
export function routerSpecYaml(spec: unknown): string {
  // Bun writes "key: " before a nested value; strings never span lines.
  return `${Bun.YAML.stringify(spec, null, 2).replace(/: $/gm, ":")}\n`;
}

function specModel(model: RouterModelConfig): string | Record<string, unknown> {
  return model.thinking === undefined && model.provider === undefined && model.sources === undefined ? model.id : { ...model };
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
