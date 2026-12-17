import { timingSafeEqual } from "node:crypto";

import {
  isReasoningEffort,
  nativeModelId,
  providerForModel,
  type ReasoningEffort,
  type RouterModelPrice,
  type RouterPrefixHit,
} from "@mupt-ai/dari-router/policy-engine";
import { localChatGPTBinding } from "./local_chatgpt.js";
import { HttpError } from "../http/errors.js";
import type { ResolveRouterRequest } from "../platform/platform.js";
import { DEFAULT_ROUTER_ALIAS, HOSTED_DARI_PROVIDER, PRIVATE_HEADER } from "../platform/routing_contract.js";
import { explicitModelSlug } from "../protocol/input/router_model.js";
import { CLIENT_HARNESS_HEADER } from "../ingress/client_harness.js";
import {
  chatgptPlanModelConfig,
  codexModelConfig,
  modelSubscriptions,
  subscriptionClient,
  subscriptionModelProvider,
} from "../models/subscriptions.js";
import { CANONICAL_MODELS, otherModelProviders, providerModel } from "../models/canonical.js";
import { gatewayFor } from "../models/gateways.js";
import { candidatesFor, DEFAULT_RESET_MIN_HOURS, SELF_HOSTED_DEFAULT_SOURCES, type PlanOption, type Source } from "../models/sources.js";
import {
  credentialsExpired,
  credentialsMissing,
  linkNothingServed,
  mergeLinkUnavailable,
  mostTelling,
  planMoved,
  plansExhausted,
  providersUnavailable,
  withUserLimits,
} from "../link/errors.js";
import { isAppCredentialExpired } from "../link/kept_credentials.js";
import { buildModel, pi, registeredModelPrice } from "../providers/pi.js";
import type {
  LinkUnavailable,
  ModelFallback,
  ResolvedRouter,
  ResolvedRouterModelConfig,
} from "../types.js";
import {
  allRouterModels,
  keyProviders,
  modelProvider,
  routerModelsFor,
  type GatewayConfig,
  type RouterConfig,
  type RouterModelConfig,
} from "./config.js";
import { linkTokenHash, linkTokenAuth, type ActiveLinkGrant } from "../link/grants.js";
import type { HostedConnection } from "./connected.js";
import type { LinkAppCredential, SqliteLinkStore } from "../link/sqlite_store.js";
import { bindChildPlan, linkPlanCredentials, linkPlansWithIds } from "../link/self_hosted.js";
import { linkTokenGrant } from "../link/service.js";
import { deviceGrant } from "./device_plan.js";
import { ORDERED_PREFIX, availablePlan, localEndpoint } from "./ordered.js";
import { readLocalModels } from "./local_models.js";
import type { LinkCredentialVault } from "./credential_store.js";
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
  links: SqliteLinkStore;
  restrictedClient?: string;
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
  // Set on a gateway whose operator keeps Dari Link users' plans and keys in
  // a store of their own (credential_store.ts).
  vault?: LinkCredentialVault;
  // Serve a request that came over the device relay (device_plan.ts): on this
  // one local plan alone, with no router, API key, or hosted Dari.
  devicePlan?: { plan: string; model: string; binding?: string };
  // A directory of the models engines on this computer serve (local_models.ts).
  localModels?: string;
};

// One `app`-kept subscription plan ready to serve from `Dari-Credentials`.
type ServedAppPlan = {
  credential: LinkAppCredential;
  kind: SubscriptionProvider;
  accessToken: string;
  accountId: string | null;
};

// One way to serve a model: a connected plan (gateway-kept or app-kept), its
// provider's API key, or hosted Dari, with the user's Dari key and the endpoint
// that serves it.
type Candidate =
  | { provider: string; plan: SubscriptionCredential }
  | { provider: string; appPlan: ServedAppPlan }
  | { provider: string; key: string }
  | { provider: string; key: string; config: ResolvedRouterModelConfig };

/**
 * Resolve a configured router for one request. Each model is served by the
 * connected personal subscriptions that serve it, when the router allows them,
 * in plan order (see models/subscriptions.ts), then by its provider's API key
 * (on a connected gateway, by hosted Dari): the first available serves and
 * the rest fail over within the request. Models nothing can serve are left
 * out. A coding agent with its own model list on the router is served that
 * list.
 *
 * A Dari Link token is served apart from any router, on its grant's plans and
 * API keys alone: `dari/routing` chooses among every catalog model they
 * serve, which a request may also name explicitly. It comes in on the default
 * router's path. A child token serves only its models.
 */
export async function resolveSelfHostedRouter(
  deps: SelfHostedResolverDeps,
  request: ResolveRouterRequest,
): Promise<ResolvedRouter> {
  const keyIndex = gatewayKeyIndex(deps.gatewayKeys, request.apiKey);
  const grant = deps.devicePlan !== undefined
    ? deviceGrant(deps.devicePlan)
    : keyIndex === null ? await linkTokenGrant(deps.links, { plansWithIds: async (ids) => linkPlansWithIds(deps, ids) }, request.apiKey) : null;
  if (keyIndex === null && grant === null) {
    throw new HttpError(401, "Missing or invalid gateway key or Dari Link access token.", "authentication_error");
  }
  if (grant !== null && request.routerId !== DEFAULT_ROUTER_ALIAS) {
    throw new HttpError(403, "Dari Link tokens serve only the default router.", "permission_denied");
  }
  const pin = grant?.pins?.[0];
  if (deps.restrictedClient && (grant?.clientId !== deps.restrictedClient || (!pin?.plan && !(request.provisional && request.linkInspection)))) {
    throw new HttpError(403, "Use a plan-bound child of the provisioned client.", "plan_required");
  }
  let checkLinkPlan: ResolvedRouter["checkLinkPlan"];
  if (grant && pin?.plan) {
    const plan = pin.plan;
    const hash = linkTokenHash(request.apiKey);
    const checkAccount = () => {
      if (bindChildPlan(deps, grant.id, plan).accountHash !== plan.accountHash) {
        throw new HttpError(403, "The authorized account changed.", "plan_not_granted");
      }
    };
    checkAccount();
    checkLinkPlan = (model, credentialId, kind) => {
      const live = linkTokenAuth(deps.links.tokenRecord(hash), new Date());
      if (live?.status !== "active" || live.grant.id !== grant.id || model !== pin.model
        || credentialId !== plan.id || kind !== plan.kind) {
        throw new HttpError(403, "This child requires its authorized plan and model.", "plan_not_granted");
      }
      checkAccount();
    };
  }
  const router = grant === null ? deps.routers.router(request.routerId) : undefined;
  if (grant === null && router === undefined) {
    throw new HttpError(404, `Router ${request.routerId} is not configured on this gateway.`, "router_not_found");
  }

  const ordered = router?.ordered;
  if (request.routerId.startsWith(ORDERED_PREFIX) && !ordered) {
    throw new HttpError(404, "Ordered policy not configured.", "router_not_found");
  }
  // Only a signed device attempt for this exact shared model may reach its engine.
  const attempt = deps.devicePlan;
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
  const local = !ordered && (grant === null || shared) ? readLocalModels(deps.localModels, shared) : null;
  if (shared && (attempt.plan !== attempt.model || !local?.models.some(({ id }) => id === attempt.plan))) {
    throw new HttpError(404, "That model is not shared on this Mac.", "link_device_plan_missing");
  }
  if (local !== null) deps = { ...deps, config: { ...deps.config, providers: { ...deps.config.providers, ...local.providers } } };
  const localIds = new Set(local?.models.map((model) => model.id));
  const ownModels = router === undefined ? [] : routerModelsFor(router, request.clientHarness);
  const routed = [...ownModels, ...(local?.models ?? []).filter((model) => !ownModels.some((own) => own.id === model.id))];
  const now = new Date();
  // A relayed call is for the owner's own plans, never another user's; a Link
  // grant's are its user's, never the owner's.
  let granted: SubscriptionCredential[] = [];
  const movedDariPlans: SubscriptionCredential[] = [];
  const readyAppPlans: ServedAppPlan[] = [];
  const heldAppPlans: LinkAppCredential[] = [];
  const expiredAppPlans: LinkAppCredential[] = [];
  const missingAppPlans: LinkAppCredential[] = [];
  const movedAppPlans: LinkAppCredential[] = [];
  const readyAppKeys: Array<{ id: string; provider: string; apiKey: string }> = [];
  const missingAppKeys: LinkAppCredential[] = [];
  // Keys kept where the grant's app no longer lets sign-ins be kept.
  const movedKeys: Array<{ id: string; provider: string }> = [];
  // Where the grant's app lets sign-ins be kept now; one it stopped allowing serves nothing.
  // An app that takes only local models, which a self-hosted gateway never runs, serves none of them.
  const grantApp = grant === null ? null : deps.links.appRecord(grant.clientId);
  const appModes = grantApp === null || grantApp.inference === "local" ? [] : grantApp.keepModes;
  if (deps.devicePlan !== undefined) {
    granted = deps.subscriptions.withIds(grant!.credentialIds).filter((credential) => credential.owner === null);
  } else if (grant !== null) {
    const allowedKinds = new Set<SubscriptionProvider>(deps.config.link?.plans ?? []);
    const allDariPlans = deps.subscriptions.withIds(grant.credentialIds).filter((credential) => credential.owner !== null);
    for (const plan of allDariPlans) {
      if (allowedKinds.has(plan.provider) && appModes.includes("dari")) granted.push(plan);
      else movedDariPlans.push(plan);
    }
    const appCreds = deps.links.appCredentialsWithIds(grant.credentialIds)
      .filter((credential) => credential.appClientId === grant.clientId);
    for (const credential of appCreds) {
      const entry = request.linkCredentials?.[credential.id];
      if (!appModes.includes("app")) {
        if (credential.kind !== "api_key") movedAppPlans.push(credential);
        else if (credential.apiKeyProvider !== null) movedKeys.push({ id: credential.id, provider: credential.apiKeyProvider });
        continue;
      }
      if (credential.kind === "api_key") {
        const provider = credential.apiKeyProvider;
        if (provider === null) continue;
        if (entry !== undefined && entry.kind === "api_key" && entry.provider === provider) {
          readyAppKeys.push({ id: credential.id, provider, apiKey: entry.key });
        } else {
          missingAppKeys.push(credential);
        }
        continue;
      }
      const kind = credential.kind as SubscriptionProvider;
      if (!allowedKinds.has(kind)) {
        movedAppPlans.push(credential);
        continue;
      }
      if (entry === undefined || entry.kind !== kind) {
        missingAppPlans.push(credential);
        continue;
      }
      if (isAppCredentialExpired(entry, now)) {
        expiredAppPlans.push(credential);
        continue;
      }
      if (credential.unavailableUntil !== null && credential.unavailableUntil > now) {
        heldAppPlans.push(credential);
        continue;
      }
      readyAppPlans.push({
        credential,
        kind,
        accessToken: entry.access_token,
        accountId: entry.account_id ?? credential.accountId,
      });
    }
  }
  if (deps.devicePlan !== undefined && !shared && granted.length === 0) {
    throw new HttpError(404, "That plan is not on this computer.", "link_device_plan_missing");
  }
  // A grant's API keys (gateway-kept and ready app-kept), by provider or gateway.
  const gatewayKeys = grant === null || deps.devicePlan !== undefined ? [] : deps.links.keysWithIds(grant.credentialIds);
  if (!appModes.includes("dari")) movedKeys.push(...gatewayKeys.map(({ id, provider }) => ({ id, provider })));
  const grantKeys = [...(appModes.includes("dari") ? gatewayKeys : []), ...readyAppKeys];
  const grantedKeys = new Map(grantKeys.map((key) => [key.provider, key.apiKey]));
  const allGrantedPlanKinds = grant === null
    ? []
    : [
        ...granted.map((credential) => credential.provider),
        ...movedDariPlans.map((credential) => credential.provider),
        ...readyAppPlans.map((entry) => entry.kind),
        ...heldAppPlans.map((credential) => credential.kind as SubscriptionProvider),
        ...expiredAppPlans.map((credential) => credential.kind as SubscriptionProvider),
        ...missingAppPlans.map((credential) => credential.kind as SubscriptionProvider),
        ...movedAppPlans.map((credential) => credential.kind as SubscriptionProvider),
      ];
  const allGrantedKeyProviders = grant === null
    ? []
    : [
        ...grantedKeys.keys(),
        ...missingAppKeys.flatMap((credential) => credential.apiKeyProvider === null ? [] : [credential.apiKeyProvider]),
      ];
  const listed = shared ? routed.filter(({ id }) => id === attempt.plan) : grant === null ? routed : grantModels(grant, routed, allGrantedPlanKinds, allGrantedKeyProviders, grantedKeys);
  const servable = grant === null ? undefined : new Set(granted.map((credential) => credential.id));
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
      tokens.set(plan.id, ordered || conversationPlans.get(plan.provider)?.id === plan.id
        ? freshAccessToken(deps.subscriptions, plan, { fetch: deps.fetch })
        // A model-only failover must not move the provider-wide rotation anchor.
        : refreshedAccessToken(deps.subscriptions, plan, { fetch: deps.fetch }));
    }
    return tokens.get(plan.id)!;
  };
  const apiKeys = new Map<string, Promise<string | undefined>>();
  const apiKey = (provider: string) => {
    if (shared) return Promise.resolve(provider === "local" ? "no-key" : undefined);
    if (grant !== null) return Promise.resolve(grantedKeys.get(provider));
    if (!apiKeys.has(provider)) apiKeys.set(provider, configuredProviderApiKey(deps, provider));
    return apiKeys.get(provider)!;
  };

  const resolved: ResolvedRouter = {
    // A grant's requests and prefix state are its own, apart from any router.
    router_id: grant?.id ?? request.routerId,
    organization_id: SELF_HOSTED_ORGANIZATION_ID,
    api_key_id: grant === null ? `gateway_key_${keyIndex! + 1}` : grant.id,
    attributed_user_id: SELF_HOSTED_USER_ID,
    enabled_models: [],
    routing_listed: ordered ? true : deps.autoRouting,
    ...(ordered ? { ordered: {} } : {}),
    provider_keys: {},
    provider_key_sources: {},
    provider_credentials: {},
    model_fallbacks: {},
    link_grant_id: grant?.id ?? null,
    ...(checkLinkPlan ? { checkLinkPlan } : {}),
    link_app_id: grant?.clientId ?? null,
    zdr: router?.zdr ?? false,
    speculative_routing: false,
    session_pinning: router?.sessionPinning ?? false,
    native_compaction: router?.nativeCompaction ?? false,
    ...(deps.devicePlan !== undefined ? { primary_retries: 0 } : router === undefined ? {} : { primary_retries: router.retries }),
    routing_strategy: "dari",
    custom_config: null,
    // A grant's request is served the model it named, never a role's.
    ...(router === undefined ? {} : { role_models: router.roleModels, role_prompts: router.rolePrompts }),
    evals: [],
    model_thinking_levels: thinkingLevels(listed),
    model_prices: {},
    model_configs: {},
    model_sources: {},
    reset_min_hours: router?.resetMinHours ?? DEFAULT_RESET_MIN_HOURS,
  };

  // Each model is served by the user's plans that serve it, in order, then by
  // its provider's API key; the first serves and the rest are its fallbacks.
  // A model nothing can serve is left out.
  const exhausted = new Set<SubscriptionProvider>();
  // The providers of models nothing serves.
  const unserved = new Set<string>();
  // A model held at its own limit (or missing/expired/moved) on every plan that serves it.
  const modelsUnavailable: Record<string, LinkUnavailable> = {};
  const expiredByProvider: Record<string, string[]> = {};
  const missingByProvider: Record<string, string[]> = {};
  const movedByProvider: Record<string, string[]> = {};
  const addIds = (map: Record<string, string[]>, provider: string, ids: readonly string[]) => {
    if (ids.length === 0) return;
    map[provider] = [...new Set([...(map[provider] ?? []), ...ids])];
  };
  const models: RouterModelConfig[] = [];
  for (const model of listed) {
    if (ordered) {
      const attempts = ordered.accounts[model.id]!.flatMap(id => {
        const plan = availablePlan(deps.subscriptions, id, model.id, request.clientHarness);
        if (!plan) return [];
        const provider = subscriptionModelProvider(plan.provider);
        const config = candidateConfig(deps, model.id, { provider, plan }) ?? registryConfig(model.id, provider);
        if (!config) return [];
        const catalog = CANONICAL_MODELS.find(({ id }) => id === model.id);
        config.context_window ??= catalog?.context_window ?? undefined;
        config.standard_context_limit ??= catalog?.standard_context_limit ?? undefined;
        return [{ plan, config }];
      });
      const first = attempts[0];
      if (!first) continue;
      models.push(model);
      resolved.model_configs![model.id] = first.config;
      resolved.model_sources![model.id] = ["plan"];
      resolved.provider_credentials![model.id] = { apiKey: first.plan.accessToken, subscription: first.plan.provider, credentialId: first.plan.id };
      resolved.ordered![model.id] = attempts.map(({ plan, config }) => async () => {
        // A previous model may just have exhausted this account.
        const current = availablePlan(deps.subscriptions, plan.id, model.id, request.clientHarness);
        if (!current) return null;
        return { config, credential: {
          apiKey: await planToken(current), subscription: current.provider, credentialId: current.id,
          ...planAccount(current), ...(current.accountId === null ? {} : { accountId: current.accountId }),
        } };
      });
      continue;
    }
    const base = modelProvider(model);
    const heldKinds: SubscriptionProvider[] = [];
    const modelHolds: Date[] = [];
    // A grant serves its plans, then its keys; a router model its own list.
    let sources: readonly Source[] = model.sources ?? SELF_HOSTED_DEFAULT_SOURCES;
    if (grant !== null) sources = checkLinkPlan ? ["plan"] : SELF_HOSTED_DEFAULT_SOURCES;
    const plans: PlanOption<Candidate>[] = [];
    for (const kind of modelSubscriptions(model.id)) {
      const client = subscriptionClient(kind);
      const servesClient = client === undefined || client === request.clientHarness;
      plans.push({
        servesClient,
        candidate: async () => {
          const plan = planFor(kind, model.id);
          if (plan !== null) return { provider: subscriptionModelProvider(kind), plan };
          // Held at its limit: remember why, for the error when nothing serves.
          const connected = servable === undefined ? deps.subscriptions.list(kind) : deps.subscriptions.withIds(servable, kind);
          if (connected.length > 0) heldKinds.push(kind);
          for (const credential of connected) {
            for (const hold of activeModelHolds(credential, now)) {
              if (hold.model === model.id) modelHolds.push(hold.until);
            }
          }
          const appReady = readyAppPlans.filter((entry) => entry.kind === kind);
          const chosenApp = appReady.find((entry) =>
            !entry.credential.modelHolds.some((hold) => hold.model === model.id && hold.until > now)
          );
          if (chosenApp !== undefined) return { provider: subscriptionModelProvider(kind), appPlan: chosenApp };
          if (appReady.length > 0 || heldAppPlans.some((credential) => credential.kind === kind)) {
            heldKinds.push(kind);
          }
          for (const entry of appReady) {
            for (const hold of entry.credential.modelHolds) {
              if (hold.model === model.id && hold.until > now) modelHolds.push(hold.until);
            }
          }
          return null;
        },
      });
    }
    // The first provider with a key serves: the one the spec names, else any
    // the catalog runs the model on. A grant's keys serve as grantModels set.
    const keyed = grant === null ? keyProviders(model) : [base];
    let keyCandidate = async (): Promise<Candidate | null> => {
      for (const provider of keyed) {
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
    const hosted = !checkLinkPlan && deps.devicePlan === undefined && !localIds.has(model.id) ? deps.hosted : undefined;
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
      // A granted plan may serve another maker's model: name the plan's provider too.
      if (grant !== null) {
        for (const kind of heldKinds) unserved.add(subscriptionModelProvider(kind));
        const causes: LinkUnavailable[] = [];
        if (modelHolds.length > 0) {
          causes.push(plansExhausted(heldKinds, new Date(Math.min(...modelHolds.map((until) => until.getTime())))));
        }
        for (const kind of modelSubscriptions(model.id)) {
          const client = subscriptionClient(kind);
          if (client !== undefined && client !== request.clientHarness) continue;
          const kindProvider = subscriptionModelProvider(kind);
          const expiredIds = expiredAppPlans.filter((c) => c.kind === kind).map((c) => c.id);
          const missingIds = missingAppPlans.filter((c) => c.kind === kind).map((c) => c.id);
          const movedIds = [
            ...movedAppPlans.filter((c) => c.kind === kind).map((c) => c.id),
            ...movedDariPlans.filter((c) => c.provider === kind).map((c) => c.id),
          ];
          if (expiredIds.length > 0) {
            causes.push(credentialsExpired(expiredIds));
            addIds(expiredByProvider, kindProvider, expiredIds);
          }
          if (missingIds.length > 0) {
            causes.push(credentialsMissing(missingIds));
            addIds(missingByProvider, kindProvider, missingIds);
          }
          if (movedIds.length > 0) {
            causes.push(planMoved(movedIds));
            addIds(movedByProvider, kindProvider, movedIds);
          }
        }
        const missingKeyIds = missingAppKeys.filter((c) => c.apiKeyProvider !== null && keyed.includes(c.apiKeyProvider)).map((c) => c.id);
        if (missingKeyIds.length > 0) {
          causes.push(credentialsMissing(missingKeyIds));
          addIds(missingByProvider, base, missingKeyIds);
        }
        const winner = mostTelling(causes);
        if (winner !== undefined) {
          const samePlans = causes.filter((c) => c.code === winner.code).flatMap((c) => c.plans ?? []);
          modelsUnavailable[model.id] = samePlans.length > 0 ? { ...winner, plans: [...new Set(samePlans)] } : winner;
        }
      } else if (modelHolds.length > 0) {
        modelsUnavailable[model.id] = plansExhausted(heldKinds, new Date(Math.min(...modelHolds.map((until) => until.getTime()))));
      }
      continue;
    }
    models.push(model);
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
    } else if ("appPlan" in first!) {
      if (request.provisional !== true) deps.links.touchAppCredential(first.appPlan.credential.id, now);
      resolved.provider_credentials![model.id] = {
        apiKey: first.appPlan.accessToken,
        subscription: first.appPlan.kind,
        credentialId: first.appPlan.credential.id,
        ...planAccount(first.appPlan.credential),
        ...(first.appPlan.accountId === null ? {} : { accountId: first.appPlan.accountId }),
      };
    } else {
      resolved.provider_keys[first!.provider] = first!.key;
      resolved.provider_key_sources![first!.provider] = "user";
    }
    const fallbacks = rest.flatMap((candidate): ModelFallback[] => {
      const config = candidateConfig(deps, model.id, candidate) ?? registryConfig(model.id, candidate.provider);
      if (config === undefined) return [];
      if ("plan" in candidate) return [{ config, subscription: candidate.plan.provider }];
      if ("appPlan" in candidate) return [{ config, subscription: candidate.appPlan.kind }];
      resolved.provider_keys[candidate.provider] = candidate.key;
      resolved.provider_key_sources![candidate.provider] = "user";
      return [{ config }];
    });
    if (fallbacks.length > 0) resolved.model_fallbacks![model.id] = fallbacks;
  }

  if (ordered?.local) {
    const { model, window, image } = ordered.local;
    const id = `local/${model}`;
    models.push({ id });
    resolved.provider_keys.local = "no-key";
    resolved.provider_key_sources!.local = "user";
    resolved.model_sources![id] = ["key"];
    const config: ResolvedRouterModelConfig = {
      provider: "local", native_model_id: model, api: "openai-completions", base_url: "http://127.0.0.1:0/v1",
      cost: { input: 0, output: 0 }, context_window: window, max_output_tokens: Math.max(1, Math.min(8192, Math.floor(window / 4))),
      input: image ? ["text", "image"] : ["text"],
    };
    resolved.model_configs![id] = config;
    resolved.model_thinking_levels![id] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    resolved.ordered![id] = [async () => ({ config: { ...config, base_url: await localEndpoint(deps.env.DARI_LOCAL_CLI, model, window) } })];
  }

  // A grant's keys are all the user's: a gateway key serves any model of its
  // gateway a request names, listed or not.
  for (const [provider, key] of grantedKeys) {
    resolved.provider_keys[provider] = key;
    resolved.provider_key_sources![provider] = "user";
  }
  // Missing app-kept gateway keys (e.g. OpenRouter) have no catalog models, so
  // record their unavailability per gateway provider directly.
  for (const key of missingAppKeys) {
    if (key.apiKeyProvider !== null) addIds(missingByProvider, key.apiKeyProvider, [key.id]);
  }
  for (const key of movedKeys) addIds(movedByProvider, key.provider, [key.id]);
  // A provider the request wanted that no granted plan served.
  const linkUnavailable = grant === null
    ? {}
    : mergeLinkUnavailable(
        withUserLimits(
          providersUnavailable(
            [
              ...granted.map((credential) => ({ kind: credential.provider, unavailableUntil: credential.unavailableUntil })),
              ...heldAppPlans.map((credential) => ({ kind: credential.kind as SubscriptionProvider, unavailableUntil: credential.unavailableUntil })),
            ],
            unserved,
            now,
          ),
          grant.limited,
        ),
        Object.fromEntries(Object.entries(expiredByProvider).map(([provider, ids]) => [provider, credentialsExpired(ids)])),
        Object.fromEntries(Object.entries(missingByProvider).map(([provider, ids]) => [provider, credentialsMissing(ids)])),
        Object.fromEntries(Object.entries(movedByProvider).map(([provider, ids]) => [provider, planMoved(ids)])),
        modelsUnavailable,
      );

  const gatewayKeyed = [...grantedKeys.keys()].some((provider) => gatewayFor(provider) !== undefined);
  if (models.length === 0 && !gatewayKeyed) {
    if (grant !== null) throw linkNothingServed(linkUnavailable, grant.pins);
    throw unavailableRouterError(request.routerId, exhausted, [...unserved]);
  }
  resolved.enabled_models = models.map((model) => model.id);
  if (grant !== null) {
    Object.assign(resolved, {
      link_models: models.map((model) => model.id),
      link_key_credential_ids: shared ? { local: attempt.plan } : Object.fromEntries(grantKeys.map((key) => [key.provider, key.id])),
      link_key_gateways: Object.fromEntries(
        [...grantedKeys.keys()].filter((provider) => gatewayFor(provider) !== undefined).map((gateway) => {
          const endpoint = deps.config.providers[gateway];
          return [gateway, endpoint === undefined ? null : { api: endpoint.api, base_url: endpoint.baseUrl }];
        }),
      ),
      link_unavailable: linkUnavailable,
      link_pins: grant.pins === undefined
        ? null
        : grant.pins.map((pin) => ({ model: pin.model, thinking: isReasoningEffort(pin.thinking) ? pin.thinking : null })),
      link_tags: grant.tags ?? null,
    });
  }
  resolved.prefix_hits = deps.prefixHits({
    routerId: grant?.id ?? request.routerId,
    prefixHashes: request.prefixHashes ?? [],
    ...(request.conversationId ? { conversationId: request.conversationId } : {}),
  });
  return resolved;
}

// The grant a live link token belongs to, or null for a token that is not
// one. A dead token is refused with the reason.

/**
 * The models a grant's request may be served: a child token's one model, or
 * the router's own models followed by every other catalog model of the
 * providers its API keys serve and every one a granted plan has an offering
 * of, whoever makes it (every OpenCode Go model is another maker's).
 */
function grantModels(
  grant: ActiveLinkGrant,
  routed: readonly RouterModelConfig[],
  planKinds: readonly SubscriptionProvider[],
  keyProvidersList: readonly string[],
  grantedKeys: ReadonlyMap<string, string>,
): RouterModelConfig[] {
  const providers = new Set([
    ...planKinds.map((kind) => subscriptionModelProvider(kind)),
    ...keyProvidersList,
  ]);
  const kinds = new Set(planKinds);
  const routedIds = new Set(routed.map((model) => model.id));
  const models = [
    ...routed,
    ...CANONICAL_MODELS.flatMap((model): RouterModelConfig[] => {
      if (routedIds.has(model.id)) return [];
      if (providers.has(providerForModel(model.id))) return registeredModelPrice(model.id) !== null ? [{ id: model.id }] : [];
      if (!modelSubscriptions(model.id).some((kind) => kinds.has(kind))) return [];
      // The plans serve it first, then a granted key of a provider that runs it.
      const keyed = otherModelProviders(model.id).find((provider) => grantedKeys.has(provider) && gatewayFor(provider) === undefined);
      return [keyed === undefined ? { id: model.id } : { id: model.id, provider: keyed }];
    }),
  ];
  if (grant.pins === undefined) return models;
  // A pinned level replaces the router's own choice of levels for the model.
  const pinned = new Set(grant.pins.map((pin) => pin.model));
  return models.filter((model) => pinned.has(model.id)).map((model) => ({ id: model.id }));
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
  if ("appPlan" in candidate && candidate.appPlan.kind === "openai_codex") {
    return codexModelConfig(modelId, price, deps.config.providers["openai-codex"]?.baseUrl);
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
    const sources = model.sources ?? SELF_HOSTED_DEFAULT_SOURCES;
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
