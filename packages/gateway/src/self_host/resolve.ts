import { timingSafeEqual } from "node:crypto";

import {
  nativeModelId,
  providerForModel,
  type ReasoningEffort,
  type RouterModelPrice,
  type RouterPrefixHit,
} from "@mupt-ai/dari-router/policy-engine";
import { localChatGPTBinding } from "./local_chatgpt.js";
import { HttpError } from "../http/errors.js";
import type { ResolveRouterRequest } from "../platform/platform.js";
import { DEFAULT_ROUTER_ALIAS, HOSTED_DARI_PROVIDER, LOCAL_PROVIDER, PRIVATE_HEADER } from "../platform/routing_contract.js";
import { explicitModelSlug } from "../protocol/input/router_model.js";
import { CLIENT_HARNESS_HEADER } from "../ingress/client_harness.js";
import {
  chatgptPlanModelConfig,
  codexModelConfig,
  modelSubscriptions,
  subscriptionClient,
  subscriptionModelProvider,
} from "../models/subscriptions.js";
import { CANONICAL_MODELS, cloudAccountProvider, providerModel } from "../models/canonical.js";
import { candidatesFor, DEFAULT_RESET_MIN_HOURS, type PlanOption, type Source } from "../models/sources.js";
import { modelNotServed, plansExhausted } from "../link/errors.js";
import { buildModel, pi, registeredModelPrice } from "../providers/pi.js";
import type {
  ModelFallback,
  ResolvedRouter,
  ResolvedRouterModelConfig,
} from "../types.js";
import { allRouterModels, keyProviders, type RouterConfig, type RouterModelConfig } from "../router_spec.js";
import { liveTiers, walkFor, type WalkStep } from "../runtime/tiers.js";
import type { GatewayConfig } from "./config.js";
import type { HostedConnection } from "./connected.js";
import { deviceGrant } from "./device_plan.js";
import { localEngine, type LocalEngine } from "./local_engine.js";
import { readLocalModels, type LocalModels } from "./local_models.js";
import { providerBaseUrls, spendResetStep } from "./subscriptions/resets.js";
import { refreshedAccessToken } from "./subscriptions/access.js";
import {
  activeModelHolds,
  freshAccessToken,
  isChatGPTSignIn,
  planAccount,
  type OAuthFetch,
  type SubscriptionCredential,
  type SubscriptionProvider,
  type SubscriptionStore,
} from "./subscriptions/index.js";

// A self-hosted gateway is one tenant; these stand in for the hosted
// organization and the user a personal subscription belongs to.
export const SELF_HOSTED_ORGANIZATION_ID = "self-hosted";
export const SELF_HOSTED_USER_ID = "self-hosted";

export type RouterLookup = { router(routerId: string): RouterConfig | undefined };

export type SelfHostedResolverDeps = {
  config: GatewayConfig;
  // The router served for each id (router_specs.ts).
  routers: RouterLookup;
  gatewayKeys: readonly string[];
  subscriptions: SubscriptionStore;
  prefixHits: (args: {
    routerId: string;
    prefixHashes: readonly string[];
    conversationId?: string;
  }) => RouterPrefixHit[];
  // The provider's API key from its standard environment variable.
  providerApiKey: (provider: string) => Promise<string | undefined>;
  // Dari Auto Routing chooses among models. Without it `dari/routing` serves
  // the first available model, so model lists leave it out.
  autoRouting: boolean;
  env: Record<string, string | undefined>;
  fetch: OAuthFetch;
  // Set on a gateway connected to hosted Dari (connected.ts).
  hosted?: HostedConnection;
  // Serve a request that came over the device relay (device_plan.ts): on this
  // one local plan alone, with no router, API key, or hosted Dari.
  devicePlan?: { plan: string; model: string; binding?: string };
  // A directory of the models engines on this computer serve (local_models.ts).
  localModels?: string;
};

// One way to serve a model: a connected plan, a provider key, or hosted Dari.
type Candidate =
  | { provider: string; plan: SubscriptionCredential }
  | { provider: string; key: string }
  | { provider: string; key: string; config: ResolvedRouterModelConfig };

/**
 * Resolve a configured router for one request: the router's live tiers for
 * the request's role (runtime/tiers.ts), and how each of their models is
 * served. A model is served by the user's plans that serve it, in plan order
 * (see models/subscriptions.ts), then by its provider's API key (on a
 * connected gateway, by hosted Dari), as its sources allow: the first
 * available serves and the rest fail over within the request. A `local/`
 * model is served by its engine on this computer, started once every tier
 * above it is out.
 * A relayed device attempt instead serves exactly one plan and model.
 */
export async function resolveSelfHostedRouter(
  deps: SelfHostedResolverDeps,
  request: ResolveRouterRequest,
): Promise<ResolvedRouter> {
  const keyIndex = gatewayKeyIndex(deps.gatewayKeys, request.apiKey);
  const attempt = deps.devicePlan;
  if (keyIndex === null && attempt === undefined) {
    throw new HttpError(401, "Missing or invalid gateway key.", "authentication_error");
  }
  if (attempt !== undefined && request.routerId !== DEFAULT_ROUTER_ALIAS) {
    throw new HttpError(403, "Device requests serve only the default router.", "permission_denied");
  }
  const device = attempt === undefined ? undefined : deviceGrant(attempt);
  const router = attempt === undefined ? deps.routers.router(request.routerId) : undefined;
  if (attempt === undefined && router === undefined) {
    throw new HttpError(404, `Router ${request.routerId} is not configured on this gateway.`, "router_not_found");
  }

  // Only a signed device attempt for this exact shared model may reach its engine.
  let checkLinkPlan: ResolvedRouter["checkLinkPlan"];
  if (attempt?.binding) {
    checkLinkPlan = (model, id, kind) => {
      const current = deps.subscriptions.get(attempt.plan);
      if (id !== attempt.plan || kind !== "openai_codex" || model !== attempt.model || !current
        || current.signInRefused !== null || localChatGPTBinding(deps.subscriptions, current) !== attempt.binding) {
        throw new HttpError(403, "The local ChatGPT account changed.", "plan_not_granted");
      }
    };
    checkLinkPlan(attempt.model, attempt.plan, "openai_codex");
  }
  const shared = attempt !== undefined && attempt.plan.startsWith("local/");
  const local = attempt === undefined || shared ? readLocalModels(deps.localModels, shared) : null;
  if (shared && (attempt.plan !== attempt.model || !local?.models.some(({ id }) => id === attempt.plan))) {
    throw new HttpError(404, "That model is not shared on this Mac.", "link_device_plan_missing");
  }
  // A `local` endpoint in the gateway config serves `local/` models itself.
  const localEndpoint = deps.config.providers[LOCAL_PROVIDER] !== undefined;
  if (local !== null) deps = { ...deps, config: { ...deps.config, providers: { ...deps.config.providers, ...local.providers } } };
  const localIds = new Set(local?.models.map((model) => model.id));
  if (attempt !== undefined && !shared && deps.subscriptions.get(attempt.plan)?.owner !== null) {
    throw new HttpError(404, "That plan is not on this computer.", "link_device_plan_missing");
  }
  // The steps this request walks: the router's for its role, or a device
  // attempt's one model.
  const walk: WalkStep[] = router !== undefined
    ? walkFor(router, request.role)
    : [{ list: "main", tier: 1, step: { kind: "tier", route: "auto", models: deviceModels(attempt!, local) } }];
  const now = new Date();
  const servable = device?.credentialIds;
  // The plan of each kind that serves this conversation, chosen once.
  const conversationPlans = new Map<SubscriptionProvider, SubscriptionCredential | null>();
  const conversationPlan = (kind: SubscriptionProvider) => {
    if (!conversationPlans.has(kind)) {
      conversationPlans.set(kind, deps.subscriptions.selectCredential(kind, request.conversationId, now, servable));
    }
    return conversationPlans.get(kind)!;
  };
  // The conversation's plan of a kind for a model, or with that model held at
  // its own limit there, another plan of the kind that serves it.
  const planFor = (kind: SubscriptionProvider, modelId: string) => {
    const active = conversationPlan(kind);
    if (active !== null && !activeModelHolds(active, now).some((hold) => hold.model === modelId)) return active;
    return deps.subscriptions.selectCredential(kind, undefined, now, servable, modelId);
  };
  const tokens = new Map<string, Promise<string>>();
  const planToken = (plan: SubscriptionCredential) => {
    // A provisional resolve's credentials never serve, so it neither marks
    // the plan used nor refreshes its token.
    if (request.provisional === true) return Promise.resolve(plan.accessToken);
    if (!tokens.has(plan.id)) {
      tokens.set(plan.id, conversationPlans.get(plan.provider)?.id === plan.id
        ? freshAccessToken(deps.subscriptions, plan, { fetch: deps.fetch })
        // A model-only failover must not move the provider-wide rotation anchor.
        : refreshedAccessToken(deps.subscriptions, plan, { fetch: deps.fetch }));
    }
    return tokens.get(plan.id)!;
  };
  const apiKeys = new Map<string, Promise<string | undefined>>();
  const apiKey = (provider: string) => {
    if (shared) return Promise.resolve(provider === LOCAL_PROVIDER ? "no-key" : undefined);
    if (attempt !== undefined) return Promise.resolve(undefined);
    if (!apiKeys.has(provider)) apiKeys.set(provider, configuredProviderApiKey(deps, provider));
    return apiKeys.get(provider)!;
  };

  const resolved: ResolvedRouter = {
    ...(checkLinkPlan ? { checkLinkPlan } : {}),
    router_id: device?.id ?? request.routerId,
    organization_id: SELF_HOSTED_ORGANIZATION_ID,
    api_key_id: device?.id ?? `gateway_key_${keyIndex! + 1}`,
    attributed_user_id: SELF_HOSTED_USER_ID,
    enabled_models: [],
    routing_listed: deps.autoRouting,
    provider_keys: {},
    provider_key_sources: {},
    provider_credentials: {},
    model_fallbacks: {},
    link_grant_id: device?.id ?? null,
    link_app_id: device?.clientId ?? null,
    zdr: router?.zdr ?? false,
    speculative_routing: false,
    session_pinning: router?.sessionPinning ?? false,
    native_compaction: router?.nativeCompaction ?? false,
    primary_retries: router?.retries ?? 0,
    evals: [],
    model_thinking_levels: thinkingLevels([...(router === undefined ? [] : allRouterModels(router)), ...(local?.models ?? [])]),
    model_prices: {},
    model_configs: {},
    model_sources: {},
    reset_min_hours: router?.resetMinHours ?? DEFAULT_RESET_MIN_HOURS,
  };

  // The plan kinds held at their limit and the providers with no credential,
  // for the error when nothing serves.
  const exhausted = new Set<SubscriptionProvider>();
  const unserved = new Set<string>();
  // `local/` models whose engine starts once their tier serves.
  const startable = new Set<string>();

  // Records how a model is served, from the first tier it is live in, and
  // answers whether anything can serve it now with this tier's sources.
  // Running out moves to that tier's other models before a later tier's
  // sources for the same model, which serve it from the next request on.
  const committed = new Set<string>();
  const serveModel = async (model: RouterModelConfig): Promise<boolean> => {
    const isLocal = providerForModel(model.id) === LOCAL_PROVIDER;
    if (isLocal && !localIds.has(model.id) && !localEndpoint) {
      if (attempt !== undefined || deps.env.DARI_LOCAL_CLI === undefined || process.platform === "win32") {
        unserved.add(LOCAL_PROVIDER);
        return false;
      }
      startable.add(model.id);
      serveLocally(resolved, model.id, null);
      return true;
    }
    // A higher tier already pays for this model. This tier still lists it
    // only if its own sources could pay (a tier is what pays for its models),
    // and asks without tying the conversation to a plan.
    const paid = committed.has(model.id);
    const heldKinds: SubscriptionProvider[] = [];
    // A local engine needs no credential but its endpoint.
    const sources: readonly Source[] = isLocal ? ["key"] : attempt !== undefined ? ["plan"] : model.sources;
    const plans: PlanOption<Candidate>[] = [];
    for (const kind of modelSubscriptions(model.id)) {
      const client = subscriptionClient(kind);
      const servesClient = client === undefined || client === request.clientHarness;
      plans.push({
        servesClient,
        candidate: async () => {
          const plan = paid ? deps.subscriptions.selectCredential(kind, undefined, now, servable, model.id) : planFor(kind, model.id);
          if (plan !== null) return { provider: subscriptionModelProvider(kind), plan };
          // Held at its limit: remember why, for the error when nothing serves.
          const connected = servable === undefined ? deps.subscriptions.list(kind) : deps.subscriptions.withIds(servable, kind);
          if (connected.length > 0) heldKinds.push(kind);
          if (attempt !== undefined && connected.length > 0) {
            const held = connected[0]!;
            const until = activeModelHolds(held, now).find((hold) => hold.model === model.id)?.until ?? held.unavailableUntil;
            resolved.link_unavailable = { [model.id]: plansExhausted([kind], until) };
          }
          return null;
        },
      });
    }
    // The first provider with a key serves: the one the spec names, else any
    // the catalog runs the model on.
    const keyed = keyProviders(model);
    let keyCandidate = async (): Promise<Candidate | null> => {
      for (const provider of keyed) {
        // A cloud account's credential lives only on hosted Dari.
        if (cloudAccountProvider(model.id, provider)) continue;
        const key = await apiKey(provider);
        if (key !== undefined) return { provider, key };
      }
      return null;
    };
    // A self-hosted gateway has no managed keys.
    let managedCandidate = async (): Promise<Candidate | null> => null;
    // On a gateway connected to hosted Dari, Dari serves the router's key and
    // managed credits. It holds no plans, so a model only plans serve is left
    // out once this computer's are all at their limit, and the router routes
    // to its other models.
    const hosted = attempt === undefined && !localIds.has(model.id) ? deps.hosted : undefined;
    if (hosted !== undefined) {
      // A ZDR router's request is private, so hosted Dari keeps only what billing needs.
      const dari = async () => hostedCandidate(hosted, { ...request, private: request.private === true || router?.zdr === true }, model.id);
      keyCandidate = dari;
      managedCandidate = dari;
    }
    const candidates = await candidatesFor(sources, plans, { key: keyCandidate, managed: managedCandidate });
    // Dari walks the model's sources itself from there, so its one candidate
    // ends the list.
    const dariAt = candidates.findIndex((candidate) => candidate.provider === HOSTED_DARI_PROVIDER);
    if (dariAt !== -1) candidates.splice(dariAt + 1);

    if (candidates.length === 0) {
      for (const kind of heldKinds) exhausted.add(kind);
      for (const provider of keyed) unserved.add(provider);
      return false;
    }
    if (paid) return true;
    committed.add(model.id);
    resolved.model_sources![model.id] = [...sources];
    const [first, ...rest] = candidates;
    const firstConfig = candidateConfig(deps, model.id, first!);
    const price = priceFor(model.id, first!.provider);
    if (price !== null) resolved.model_prices![model.id] = price;
    if (firstConfig !== undefined) resolved.model_configs![model.id] = firstConfig;
    if ("plan" in first!) {
      resolved.provider_credentials![model.id] = {
        apiKey: await planToken(first.plan),
        subscription: first.plan.provider,
        credentialId: first.plan.id,
        ...planAccount(first.plan),
        ...(first.plan.accountId === null ? {} : { accountId: first.plan.accountId }),
      };
    } else {
      resolved.provider_keys[first!.provider] = first!.key;
      resolved.provider_key_sources![first!.provider] = "user";
    }
    const fallbacks = rest.flatMap((candidate): ModelFallback[] => {
      const config = candidateConfig(deps, model.id, candidate) ?? registryConfig(model.id, candidate.provider);
      if (config === undefined) return [];
      if ("plan" in candidate) return [{ config, subscription: candidate.plan.provider }];
      resolved.provider_keys[candidate.provider] = candidate.key;
      resolved.provider_key_sources![candidate.provider] = "user";
      return [{ config }];
    });
    if (fallbacks.length > 0) resolved.model_fallbacks![model.id] = fallbacks;
    return true;
  };
  // Each model's answer for each set of sources a tier lists it with.
  const live = new Map<string, Promise<boolean>>();
  const serve = (model: RouterModelConfig) => {
    const key = `${model.id} ${model.sources.join(",")}`;
    if (!live.has(key)) live.set(key, serveModel(model));
    return live.get(key)!;
  };

  const tiers = await liveTiers(walk, {
    async liveModels(tier) {
      const models: string[] = [];
      for (const model of tier.models) if (await serve(model)) models.push(model.id);
      return models;
    },
    async spendReset(step) {
      // Only a request that serves spends one; model lists and provisional
      // resolves never do.
      if (request.provisional === true || request.role === undefined || attempt !== undefined) return false;
      for (const kind of step.plans) {
        if (!await spendResetStep({ store: deps.subscriptions, fetch: deps.fetch, baseUrls: providerBaseUrls(deps.config.providers) }, kind, resolved.reset_min_hours ?? DEFAULT_RESET_MIN_HOURS)) continue;
        // A plan serves again: walk with fresh plan choices.
        live.clear();
        committed.clear();
        conversationPlans.clear();
        return true;
      }
      return false;
    },
  });
  // A `local/` model's engine starts only when its tier is the top live one.
  // A model whose engine is not running serves nothing: one that failed to
  // start, or one only lower tiers list, leaves every tier. A provisional
  // resolve starts nothing and keeps them in place.
  if (request.provisional !== true) {
    let failure: unknown;
    const leave = (id: string) => {
      for (const tier of tiers) tier.models = tier.models.filter((model) => model !== id);
      tiers.splice(0, tiers.length, ...tiers.filter((tier) => tier.models.length > 0));
    };
    while (tiers[0]?.models.some((model) => startable.has(model))) {
      for (const id of tiers[0].models.filter((model) => startable.has(model))) {
        startable.delete(id);
        try {
          serveLocally(resolved, id, await localEngine(deps.env.DARI_LOCAL_CLI, nativeModelId(id)));
        } catch (error) {
          failure = error;
          leave(id);
        }
      }
    }
    for (const id of startable) leave(id);
    if (tiers.length === 0 && failure !== undefined) throw failure;
  }

  const models = [...new Set(tiers.flatMap((tier) => tier.models))];
  // An engine running on this computer is also served when asked for by name.
  for (const model of local?.models ?? []) {
    if (!models.includes(model.id) && await serve(model)) models.push(model.id);
  }
  if (models.length === 0) {
    if (attempt !== undefined) throw modelNotServed(resolved, attempt.model);
    throw unavailableRouterError(request.routerId, exhausted, [...unserved]);
  }
  resolved.enabled_models = models;
  if (router !== undefined) resolved.tiers = tiers;
  if (attempt !== undefined) {
    resolved.link_models = resolved.enabled_models;
    resolved.link_pins = [{ model: attempt.model, thinking: null }];
    if (shared) resolved.link_key_credential_ids = { local: attempt.plan };
  }
  resolved.prefix_hits = deps.prefixHits({
    routerId: resolved.router_id,
    prefixHashes: request.prefixHashes ?? [],
    ...(request.conversationId ? { conversationId: request.conversationId } : {}),
  });
  return resolved;
}

// A device attempt serves its one model: a shared local engine's, or a
// catalog model on the attempt's plan.
function deviceModels(attempt: NonNullable<SelfHostedResolverDeps["devicePlan"]>, local: LocalModels | null): RouterModelConfig[] {
  if (attempt.plan.startsWith("local/")) return (local?.models ?? []).filter(({ id }) => id === attempt.plan);
  return CANONICAL_MODELS.some(({ id }) => id === attempt.model) ? [{ id: attempt.model, sources: ["plan"] }] : [];
}

// A `local/` model on the engine the CLI starts for it, or before it starts
// (null), as a placeholder that model lists and routing read.
function serveLocally(resolved: ResolvedRouter, id: string, engine: LocalEngine | null): void {
  resolved.provider_keys[LOCAL_PROVIDER] = "no-key";
  resolved.provider_key_sources![LOCAL_PROVIDER] = "user";
  resolved.model_sources![id] = ["key"];
  resolved.model_thinking_levels![id] ??= ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  resolved.model_configs![id] = {
    provider: LOCAL_PROVIDER,
    native_model_id: nativeModelId(id),
    api: "openai-completions",
    base_url: engine?.baseUrl ?? "http://127.0.0.1:0/v1",
    cost: { input: 0, output: 0 },
    ...(engine === null ? {} : {
      context_window: engine.contextWindow,
      max_output_tokens: Math.max(1, Math.min(8192, Math.floor(engine.contextWindow / 4))),
      input: engine.input,
    }),
  };
}

// Configured endpoints read their own key variable, or send a placeholder
// when they take none; known providers use their standard variable.
export async function configuredProviderApiKey(
  deps: Pick<SelfHostedResolverDeps, "config" | "providerApiKey" | "env">,
  provider: string,
): Promise<string | undefined> {
  const endpoint = deps.config.providers[provider];
  if (endpoint === undefined) return (await deps.providerApiKey(provider))?.trim() || undefined;
  if (endpoint.apiKeyEnv === undefined) return "no-key";
  return deps.env[endpoint.apiKeyEnv]?.trim() || undefined;
}

export function gatewayKeyIndex(keys: readonly string[], presented: string): number | null {
  const candidate = Buffer.from(presented);
  for (const [index, key] of keys.entries()) {
    const expected = Buffer.from(key);
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
      return index;
    }
  }
  return null;
}

// How a candidate runs a model: hosted Dari's endpoint, a ChatGPT plan on
// OpenAI's API with its Sign in with ChatGPT token or on the Codex backend
// with a Codex sign-in's, a provider that serves another maker's model as
// its own model, a configured endpoint, or (undefined) the model's own
// provider as the catalog has it.
function candidateConfig(
  deps: Pick<SelfHostedResolverDeps, "config">,
  modelId: string,
  candidate: Candidate,
): ResolvedRouterModelConfig | undefined {
  if ("config" in candidate) return candidate.config;
  const { provider } = candidate;
  const price = priceFor(modelId, provider);
  if ("plan" in candidate && candidate.plan.provider === "openai_codex") {
    return isChatGPTSignIn(candidate.plan.refreshToken)
      ? chatgptPlanModelConfig(modelId, price, deps.config.providers.chatgpt?.baseUrl)
      : codexModelConfig(modelId, price, deps.config.providers["openai-codex"]?.baseUrl);
  }
  const served = providerModel(modelId, provider);
  const endpoint = deps.config.providers[provider];
  const limits = {
    ...(endpoint?.contextWindow !== undefined ? { context_window: endpoint.contextWindow } : {}),
    ...(endpoint?.maxOutputTokens !== undefined ? { max_output_tokens: endpoint.maxOutputTokens } : {}),
    ...(endpoint?.input !== undefined ? { input: endpoint.input } : {}),
  };
  if (served !== undefined) {
    return {
      provider,
      ...limits,
      native_model_id: served.native_model_id,
      api: endpoint?.api ?? served.api,
      base_url: endpoint?.baseUrl ?? served.base_url,
      cost: price ?? { input: 0, output: 0 },
    };
  }
  if (endpoint === undefined) return undefined;
  return {
    provider,
    ...limits,
    native_model_id: nativeModelId(modelId),
    api: endpoint.api,
    base_url: endpoint.baseUrl,
    cost: price ?? { input: 0, output: 0 },
  };
}

/**
 * Hosted Dari as the provider of a model: the request's router on hosted Dari,
 * called for `dari/model/<id>` with the user's Dari key, in Anthropic's API
 * for Anthropic's models and OpenAI's Responses API for the rest, with the
 * client's own identifying headers and the coding agent it named, so hosted
 * sees the same client. Hosted Dari bills and logs what it serves; a private
 * request asks it to keep only what billing needs.
 */
function hostedCandidate(hosted: HostedConnection, request: ResolveRouterRequest, modelId: string): Candidate {
  let routerUrl = hosted.url;
  if (request.routerId !== DEFAULT_ROUTER_ALIAS) routerUrl = `${hosted.url}/${encodeURIComponent(request.routerId)}`;
  let api = "openai-responses";
  let baseUrl = `${routerUrl}/v1`;
  // Anthropic's client adds /v1 itself.
  if (providerForModel(modelId) === "anthropic") {
    api = "anthropic-messages";
    baseUrl = routerUrl;
  }
  const headers: Record<string, string> = { ...request.clientHeaders };
  if (request.clientHarness !== undefined) headers[CLIENT_HARNESS_HEADER] = request.clientHarness;
  if (request.private === true) headers[PRIVATE_HEADER] = "true";
  return {
    provider: HOSTED_DARI_PROVIDER,
    key: hosted.apiKey,
    config: {
      provider: HOSTED_DARI_PROVIDER,
      native_model_id: explicitModelSlug(modelId),
      api,
      base_url: baseUrl,
      headers,
      cost: registeredModelPrice(modelId) ?? { input: 0, output: 0 },
    },
  };
}

// A fallback names its endpoint even on the model's own provider, as the
// catalog has it; undefined when the catalog has none.
function registryConfig(modelId: string, provider: string): ResolvedRouterModelConfig | undefined {
  try {
    const model = buildModel(pi, modelId, null);
    if (typeof model.api !== "string" || typeof model.baseUrl !== "string") return undefined;
    return {
      provider,
      native_model_id: nativeModelId(modelId),
      api: model.api,
      base_url: model.baseUrl,
      cost: priceFor(modelId, provider) ?? { input: 0, output: 0 },
    };
  } catch {
    return undefined;
  }
}

// A model's price as a provider serves it, for estimates; a plan bills no
// tokens.
function priceFor(modelId: string, provider: string): RouterModelPrice | null {
  const served = providerModel(modelId, provider);
  return served === undefined
    ? registeredModelPrice(modelId)
    : registeredModelPrice(`${provider}/${served.native_model_id}`);
}

function thinkingLevels(models: readonly RouterModelConfig[]): Record<string, ReasoningEffort[]> {
  return Object.fromEntries(
    models.flatMap((model) => model.thinking ? [[model.id, model.thinking]] : []),
  );
}

const SUBSCRIPTION_PLAN_NAMES: Record<SubscriptionProvider, string> = {
  anthropic_claude_code: "Claude Code",
  openai_codex: "ChatGPT",
  meta_muse: "Muse Code",
  opencode_go: "OpenCode Go",
  xai_grok: "Grok",
  vercel_token_pass: "Vercel Token Pass",
};

/**
 * Providers a router lists models of that no credential can serve: no API key
 * and no connected subscription the router allows that serves them. Startup
 * uses this, so it counts a held subscription as connected (the request-time
 * 424 reports holds) and ignores which client a plan is limited to, since
 * startup does not know the client.
 */
export async function providersWithoutCredentials(
  deps: Pick<SelfHostedResolverDeps, "subscriptions" | "providerApiKey" | "config" | "env">,
  router: RouterConfig,
): Promise<string[]> {
  const missing = new Set<string>();
  for (const model of allRouterModels(router)) {
    if (providerForModel(model.id) === LOCAL_PROVIDER) continue;
    const sources = model.sources;
    const plans = sources.includes("plan") ? modelSubscriptions(model.id) : [];
    if (plans.some((plan) => deps.subscriptions.list(plan).length > 0)) continue;
    // Any of its key providers serves it, so each is named when none can.
    const providers = keyProviders(model);
    let keyed = false;
    for (const provider of providers) {
      if (await configuredProviderApiKey(deps, provider) !== undefined) keyed = true;
    }
    if (!keyed) for (const provider of providers) missing.add(provider);
  }
  return [...missing];
}

function unavailableRouterError(
  routerId: string,
  exhausted: ReadonlySet<SubscriptionProvider>,
  missing: readonly string[],
): HttpError {
  const missingNote = missing.length > 0 ? ` Missing providers: ${missing.join(", ")}.` : "";
  if (exhausted.size > 0) {
    const plans = [...exhausted]
      .map((provider) => SUBSCRIPTION_PLAN_NAMES[provider])
      .join(" and ");
    return new HttpError(
      424,
      `Every connected ${plans} subscription is at its usage limit for the models router ${routerId} lists, and no API key can serve them instead.${missingNote}`,
      "personal_subscription_unavailable",
    );
  }
  return new HttpError(
    424,
    `No credentials can serve router ${routerId}.${missingNote} Set each provider's API key or connect a subscription that can serve it.`,
    "provider_credentials_missing",
  );
}
