import type { ReasoningEffort, RoutingPolicy } from "@mupt-ai/dari-router";
import { RouterCoreError, RouterFrameworkError } from "@mupt-ai/dari-router/primitives";
import { isRecord, nativeModelId, providerForModel } from "@mupt-ai/dari-router/policy-engine";
import { errorResponse, HttpError } from "../http/errors.js";
import { anthropicModelList } from "../ingress/anthropic_models.js";
import { CLIENT_HARNESS_HEADER, clientHeaders, namedClientHarness } from "../ingress/client_harness.js";
import { isAnthropicModelsClient } from "../ingress/models.js";
import { antigravityLabelHeaders, antigravityModel } from "../harnesses/antigravity.js";
import { anthropicErrorResponse } from "../ingress/anthropic_messages.js";
import { geminiErrorResponse, geminiStatus } from "../ingress/gemini.js";
import { harnessRequest } from "../ingress/harness_request.js";
import type { SourceProtocol } from "../interaction/types.js";
import { CANONICAL_MODELS, providerModel } from "../models/canonical.js";
import { chatgptPlanModelConfig, codexModelConfig, modelSubscriptions, subscriptionClient, subscriptionModelProvider } from "../models/subscriptions.js";
import { buildModel, pi } from "../providers/pi.js";
import { withGatewayPlatform, type GatewayPlatform, type RequestAccounting, type RequestRecord } from "../platform/platform.js";
import { DEFAULT_ROUTER_ALIAS, LOCAL_PROVIDER } from "../platform/routing_contract.js";
import { explicitModelId, explicitModelSlug } from "../protocol/input/router_model.js";
import { subscriptionUsageLimitFromFailure } from "../providers/subscription_limits.js";
import { createPrioritySelectorBackend } from "../strategies/priority_selector.js";
import type { ClientHarness, OrderedAttempt, OrderedOutcome, ResolvedRouter, ResolvedRouterModelConfig } from "../types.js";
import { routedEndpoint, serveEndpoint, type RoutedEndpoint } from "./execute.js";
import { chooseModel, type PolicyEndpoint } from "./policy.js";
import { isChatGPTSignIn, type SubscriptionProvider } from "./oauth.js";
import { poolOrder, type Credentials, type LocalCredentials, type RoutingState, type RoutingUpdate } from "./pool.js";

export type ModelRoute = { model?: string; credentials: Credentials | readonly Credentials[] };
export type RouterGroup = { router: RoutingPolicy; candidates: readonly (ModelRoute & { model: string })[] };
export type Route = ModelRoute | RouterGroup;
export type Usage = { id?: string; model: string; inputTokens: number; outputTokens: number };
export type FallbackEvent = { from: { model: string; id?: string }; to: { model: string; id?: string }; reason: "exhausted" | "transient" };
export type HandleOptions = {
  routes: readonly Route[];
  conversationId?: string;
  state?: RoutingState;
  onStateChange?: (update: RoutingUpdate) => void | Promise<void>;
  onUsage?: (usage: Usage) => void;
  /** The whole request once it settles: its conversation, every attempt and what it cost. */
  onRequest?: (record: RequestRecord) => void;
  onFallback?: (event: FallbackEvent) => void;
  fallbackOnTransient?: boolean;
  /** How many calls one plan account serves at once, by kind of plan; the rest wait their turn. */
  planConcurrency?: Partial<Record<SubscriptionProvider, number>>;
};
// Observers cannot veto routing or discard an already billed response.
async function notify<T>(observer: ((event: T) => unknown) | undefined, event: T) {
  try { await observer?.(event); }
  catch { console.warn("Dari SDK observer failed"); }
}

type Endpoint = "chat/completions" | "responses" | "messages";
// How each endpoint refuses a request, in its clients' own error shape.
const REFUSALS: Record<RoutedEndpoint["protocol"], (error: unknown) => Response> = {
  chat: errorResponse, responses: errorResponse, models: errorResponse,
  messages: anthropicErrorResponse, gemini: geminiErrorResponse, gemini_models: geminiErrorResponse,
};
// What each endpoint that runs a model is, as the gateway reads its caller.
const SOURCES: Partial<Record<RoutedEndpoint["protocol"], SourceProtocol>> = {
  chat: "openai_chat", responses: "openai_responses", messages: "anthropic_messages", gemini: "gemini_generate_content",
};
// What the runtime reads of the caller's request besides each coding agent's
// own headers. Never the caller's credentials.
const FORWARDED_HEADERS = ["user-agent", "anthropic-version", "anthropic-beta", "x-app", "accept", CLIENT_HARNESS_HEADER];
const FREE = { input: 0, output: 0 };

const pool = (route: ModelRoute): readonly Credentials[] => [route.credentials].flat();
// A plan that serves only its own coding agent is not offered to another caller.
const offered = (c: Credentials, harness: ClientHarness | undefined) =>
  !("accessToken" in c) || [undefined, harness].includes(subscriptionClient(c.provider));

// What the runtime reads of the caller's request: each coding agent's own
// headers and FORWARDED_HEADERS, never the caller's credentials.
function forwarded(request: Request) {
  const headers = new Headers({ ...clientHeaders(request.headers), "content-type": "application/json" });
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

function failed(error: unknown) {
  if (error instanceof Error) console.error("Inference failed:", error.name);
}
// What every SDK platform keeps: nothing. Each lives for one request and owns
// no persistent user records.
const STATELESS = {
  async writePrefixState() {},
  async writePendingLease() {},
  async readSessionPin() { return null; },
  async writeSessionPin() {},
  async recordUsage() { throw new Error("The SDK serves caller-supplied credentials only."); },
  recordRequest() {},
  captureRequestError: failed,
  captureOperationalError: failed,
} satisfies Partial<GatewayPlatform>;

// The router a request runs on: the models the routes name, each at the
// endpoint of the first credential that can serve it. Nothing is listed as
// `dari/routing`; each model is asked for by its `dari/model/<id>`.
function embeddedRouter(entries: Iterable<[string, Credentials]>, ordered?: ResolvedRouter["ordered"], grant?: EmbeddedGrant): ResolvedRouter {
  const configs: Record<string, ResolvedRouterModelConfig> = {};
  // A local engine's declared levels are the router's, as the CLI registers its launches.
  const levels: Record<string, ReasoningEffort[]> = {};
  const models = new Set<string>();
  for (const [model, c] of entries) {
    if (models.has(model)) continue;
    models.add(model);
    const { config } = served(model, c);
    if (config) configs[model] = config;
    if (isLocal(c) && c.thinking) levels[model] = c.thinking;
  }
  return {
    router_id: DEFAULT_ROUTER_ALIAS, organization_id: "embedded", api_key_id: null,
    // Subscription usage and hold callbacks require an attributed execution.
    attributed_user_id: "embedded",
    enabled_models: [...models], model_configs: configs, model_thinking_levels: levels, provider_keys: {}, primary_retries: 0,
    autorouting_enabled: false, lease_context_enabled: false, zdr: false,
    ...(ordered ? { ordered } : {}),
    // The grant serves exactly the routes' models, at the client's own levels.
    ...(grant ? {
      link_grant_id: grant.id, link_app_id: grant.appId,
      link_models: [...models], link_pins: [...models].map(model => ({ model, thinking: null })),
      ...(grant.checkPlan ? { checkLinkPlan: grant.checkPlan } : {}),
    } : {}),
  };
}

// Every model the routes can serve this caller: a route's own model, or each
// model its credentials serve when it takes the requested one.
async function listedRouter(routes: readonly Route[], harness: ClientHarness | undefined): Promise<ResolvedRouter> {
  const entries: [string, Credentials][] = [];
  for (const route of routes) {
    for (const candidate of "router" in route ? route.candidates : [route]) {
      for (const c of pool(candidate).filter(c => offered(c, harness))) {
        const models = candidate.model === undefined ? await listModels(c) : supports(c, candidate.model) ? [candidate.model] : [];
        for (const model of models) entries.push([model, c]);
      }
    }
  }
  return embeddedRouter(entries);
}

// A model list, or a Gemini token count: nothing runs, so nothing is ranked.
async function serveListing(request: Request, endpoint: RoutedEndpoint, routes: readonly Route[]) {
  // The gateway lists routing's Claude tier names to an Anthropic client;
  // the SDK serves each model by its explicit ID.
  if (endpoint.protocol === "models" && isAnthropicModelsClient(request.headers)) {
    const { enabled_models } = await listedRouter(routes, namedClientHarness(request.headers));
    return Response.json(anthropicModelList(enabled_models.map(id => ({ id: explicitModelSlug(id), displayName: id }))),
      { headers: { "Cache-Control": "no-store" } });
  }
  const platform: GatewayPlatform = { ...STATELESS, resolveRouter: ({ clientHarness }) => listedRouter(routes, clientHarness) };
  const body = request.method === "POST" ? await request.text() : undefined;
  // Only the routes' models are listed, never the whole catalog.
  const url = new URL(request.url);
  url.searchParams.delete("detail");
  return await withGatewayPlatform(platform, () => serveEndpoint(
    new Request(url, { method: request.method, headers: forwarded(request), body, signal: request.signal }),
    { ...endpoint, requestId: crypto.randomUUID() },
    createPrioritySelectorBackend(),
  ));
}

// A local engine's model: neither a key nor a plan.
const isLocal = (c: Credentials): c is LocalCredentials & { id?: string } => !("apiKey" in c) && !("accessToken" in c);

function supports(c: Credentials, model: string) {
  if (isLocal(c)) return model.startsWith("local/");
  if ("accessToken" in c) return modelSubscriptions(model).includes(c.provider);
  return providerForModel(model) === c.provider || !!providerModel(model, c.provider);
}

export async function listModels(c: Credentials): Promise<string[]> {
  if (!isLocal(c)) return CANONICAL_MODELS.filter(m => !m.deprecated && supports(c, m.id)).map(m => m.id);
  const unreachable = () => { throw new HttpError(502, "Local model discovery failed.", "local_discovery_failed"); };
  const response = await fetch(`${c.baseUrl.replace(/\/+$/, "")}/models`, { redirect: "error" }).catch(unreachable);
  if (!response.ok) throw new HttpError(response.status, "Local model discovery failed.");
  const body: unknown = await response.json().catch(unreachable);
  if (!isRecord(body) || !Array.isArray(body.data)) throw new HttpError(502, "Invalid local model list.");
  return body.data.flatMap(m => isRecord(m) && typeof m.id === "string" ? [`local/${m.id}`] : []);
}

// How one credential serves a model: its endpoint when that is not the
// catalog's, and what the provider is sent as the key.
function served(model: string, c: Credentials): Pick<OrderedAttempt, "config" | "credential"> {
  if (isLocal(c)) return {
    config: {
      provider: LOCAL_PROVIDER, native_model_id: nativeModelId(model), api: "openai-completions", base_url: c.baseUrl, cost: FREE,
      ...(c.contextWindow === undefined ? {} : { context_window: c.contextWindow }),
      ...(c.maxOutputTokens === undefined ? {} : { max_output_tokens: c.maxOutputTokens }),
      ...(c.input === undefined ? {} : { input: c.input }),
    },
    credential: { apiKey: "no-key", baseUrl: c.baseUrl },
  };
  const provider = "accessToken" in c ? subscriptionModelProvider(c.provider) : c.provider;
  const listed = providerModel(model, provider) ?? (c.baseUrl === undefined ? undefined : ownEndpoint(model, provider));
  const config: ResolvedRouterModelConfig | undefined = listed && { ...listed, cost: FREE, ...(c.baseUrl === undefined ? {} : { base_url: c.baseUrl }) };
  if (!("accessToken" in c)) return { config, credential: { apiKey: c.apiKey } };
  return {
    // A ChatGPT plan runs on the Codex backend with Codex's sign-in, and on
    // OpenAI's API with ChatGPT's. Keep the catalog's limits.
    config: c.provider !== "openai_codex" ? config
      : isChatGPTSignIn(c.refreshToken) ? { ...config, ...chatgptPlanModelConfig(model, null, c.baseUrl) }
      : { ...config, ...codexModelConfig(model, null, c.baseUrl) },
    credential: {
      subscription: c.provider, apiKey: c.accessToken,
      credentialId: c.id ?? c.accountId ?? crypto.randomUUID(), accountId: c.accountId ?? undefined,
    },
  };
}

// A model on its own provider at another endpoint: the provider's API, as the
// catalog runs the model.
function ownEndpoint(model: string, provider: string): ResolvedRouterModelConfig | undefined {
  let api: unknown;
  try { ({ api } = buildModel(pi, model, null)); } catch { return undefined; }
  return typeof api === "string" ? { provider, native_model_id: nativeModelId(model), api, cost: FREE } : undefined;
}

// A route fails the request as itself; a private exception is never echoed.
function terminal(error: unknown) {
  if (error instanceof HttpError) return error;
  if ((error instanceof RouterFrameworkError || error instanceof RouterCoreError) && error.kind === "invalid_request") return error;
  return new HttpError(502, "Routing failed.", "routing_failed");
}

/**
 * The application, not the caller's HTTP headers, authorizes the route list.
 * Serves `/v1/{chat/completions,responses,messages}` and Gemini's
 * `/v1beta/models/{model}:{method}`, and lists the routes' models at
 * `/v1/models` and Gemini's `/v1beta/models`.
 */
export async function handle(request: Request, options: HandleOptions): Promise<Response> {
  return await serveRequest(request, options);
}

/**
 * Internal, for the CLI's gateway (self_host/device_plan.ts): a Dari Link
 * request served on the computer that holds its plan. The run is the grant's,
 * so it serves only the routes' models, reports its usage to hosted Dari
 * (`X-Dari-Usage`), and `checkPlan` rechecks the plan before every call.
 */
export type EmbeddedGrant = { id: string; appId: string; checkPlan?: ResolvedRouter["checkLinkPlan"] };
export async function handleGranted(request: Request, options: HandleOptions, grant: EmbeddedGrant): Promise<Response> {
  return await serveRequest(request, options, grant);
}

/** Internal: refuse a request before any route runs, in its endpoint's error shape. */
export function refusal(request: Request, error: unknown): Response {
  const endpoint = routedEndpoint(new URL(request.url).pathname);
  return (endpoint ? REFUSALS[endpoint.protocol] : errorResponse)(terminal(error));
}

async function serveRequest(request: Request, options: HandleOptions, grant?: EmbeddedGrant): Promise<Response> {
  const endpoint = routedEndpoint(new URL(request.url).pathname);
  const listing = endpoint?.protocol === "models" || endpoint?.protocol === "gemini_models";
  if (!endpoint || endpoint.routerId !== DEFAULT_ROUTER_ALIAS || request.method !== (listing ? "GET" : "POST")) {
    return errorResponse(new HttpError(404, "Unknown inference endpoint."));
  }
  try {
    if (endpoint.protocol === "models" || endpoint.protocol === "gemini_models"
      || (endpoint.protocol === "gemini" && endpoint.method === "countTokens")) {
      return await serveListing(request, endpoint, options.routes) ?? errorResponse(new HttpError(404, "Unknown inference endpoint."));
    }
    return await run(request, endpoint, options, grant);
  } catch (error) {
    request.signal.throwIfAborted();
    const anthropic = endpoint.protocol === "models" && isAnthropicModelsClient(request.headers);
    return (anthropic ? anthropicErrorResponse : REFUSALS[endpoint.protocol])(terminal(error));
  }
}

type Step = { model: string; c: Credentials; thinking?: ReasoningEffort };

async function run(request: Request, endpoint: RoutedEndpoint, options: HandleOptions, grant?: EmbeddedGrant): Promise<Response> {
  const refuse = REFUSALS[endpoint.protocol];
  const body: unknown = await request.json().catch(() => null);
  if (!isRecord(body)) return refuse(new HttpError(400, "Expected a JSON object."));
  // A Gemini request names its model, and the level it picked, in the path.
  const gemini = endpoint.protocol === "gemini" ? antigravityModel(endpoint.model) : undefined;
  const name = gemini?.model ?? body.model;
  const requested = typeof name === "string" ? explicitModelId(name) ?? name : undefined;
  const policyEndpoint: PolicyEndpoint = endpoint.protocol === "gemini"
    ? { gemini: { model: endpoint.model, stream: endpoint.method === "streamGenerateContent" } }
    : endpoint.protocol === "chat" ? "chat/completions" : endpoint.protocol as "responses" | "messages";
  const state = [...(options.state ?? [])];
  const update = async (change: RoutingUpdate) => { state.push(change); await notify(options.onStateChange, change); };
  const headers = forwarded(request);
  // The caller's coding agent, read with the gateway's own reader before any
  // route is chosen: a plan that serves only its own agent is not offered to
  // another caller, so its pool's next account serves, a policy is never
  // offered a model only that plan could serve, and the request is never
  // named for it. What that reader refuses (an agent's headers, Codex's turn
  // metadata) is refused here, first, in the endpoint's shape. Everything
  // else about the request, the session it names included, is validated in
  // the run, after the first route is chosen.
  let harness: ClientHarness | undefined;
  try {
    // A Gemini caller's labels name its agent, as the gateway reads them.
    const labelled = new Headers(headers);
    if (gemini) for (const [label, value] of Object.entries(antigravityLabelHeaders(body))) labelled.set(label, value);
    harness = harnessRequest(labelled, { sourceProtocol: SOURCES[endpoint.protocol]!, payload: body }).clientHarness;
  } catch (error) { return refuse(error); }
  // Even without persisted state, never retry a spent account in this call.
  const spent = new Set<string | Credentials>();
  const modelHolds = new Map<Credentials, Set<string>>();
  function eligible(route: ModelRoute, model: string, inGroup: boolean) {
    const credentials = pool(route);
    const compatible = credentials.filter(c => supports(c, model));
    if (!inGroup && credentials.length && !compatible.length) throw new HttpError(400, "Unsupported model for this credential.", "unsupported_model");
    const available = compatible.filter(c => offered(c, harness) && !spent.has(c.id ?? c) && !modelHolds.get(c)?.has(model));
    const ranked = poolOrder({ credentials: available, model, state, conversationId: options.conversationId });
    // Expiry is not quota exhaustion. Never silently bill an outer route when
    // the application needs to refresh this subscription first.
    if (!ranked.length && available.some(c => "accessToken" in c && !(Date.parse(c.expiresAt) > Date.now()))) {
      throw new HttpError(401, "Refresh subscription credentials before inference.", "credentials_expired");
    }
    return ranked;
  }

  // What the provider answered the attempt in flight, read before the gateway
  // translates it: the gateway maps both provider refusals and transport
  // failures to 502.
  let current: Step | undefined;
  let status: number | undefined;
  let networkFailure = false;
  let retryAfter: string | null = null;
  let exhausted = false;
  let heldModel: string | undefined;
  let signInRefused = false;
  const refused = () => status !== undefined && status >= 400 && status < 500 && status !== 429 && status !== 408;

  // Every attempt, in the order the routes rank them. The request is one run
  // of the gateway, which resumes each attempt with what became of it; the
  // attempt ends the request unless that allows another.
  async function* attempts(): AsyncGenerator<Step, void, OrderedOutcome> {
    let previous: Pick<FallbackEvent, "from" | "reason"> | undefined;
    for (const route of options.routes) {
      let remaining = "router" in route ? [...route.candidates] : [route];
      while (remaining.length) {
        request.signal.throwIfAborted();
        const choices = remaining.flatMap(candidate => {
          const model = candidate.model ?? requested;
          if (!model) throw new HttpError(400, "Missing model.");
          const ranked = eligible(candidate, model, "router" in route);
          return ranked.length ? [{ model, ranked }] : [];
        });
        if (!choices.length) break;
        const decision = "router" in route
          ? await chooseModel(route.router, choices.map(c => c.model), policyEndpoint, body as Record<string, unknown>, request.signal)
          : { model: choices[0].model };
        const choice = choices.find(c => c.model === decision.model);
        if (!choice) throw new HttpError(502, "Invalid router selection.", "invalid_selection");
        const { model } = choice;
        remaining = "router" in route ? remaining.filter(candidate => candidate.model !== model) : [];
        for (const c of choice.ranked) {
          request.signal.throwIfAborted();
          const target = { model, id: c.id };
          if (previous) await notify(options.onFallback, { ...previous, to: target });
          current = { model, c, thinking: decision.reasoningEffort };
          status = undefined;
          networkFailure = false;
          retryAfter = null;
          exhausted = false;
          heldModel = undefined;
          signInRefused = false;
          const outcome = yield current;
          // The provider refused the plan's token, as the runtime found or as
          // the provider answered: the application refreshes it.
          if ("accessToken" in c && c.id && (signInRefused || status === 401 || status === 403)) {
            await update({ type: "signInRefused", id: c.id });
          }
          if ("unservable" in outcome) throw new HttpError(400, `Model '${model}' cannot serve this request.`, "model_unavailable", "model");
          const limited = !refused() && (exhausted || subscriptionUsageLimitFromFailure(outcome.failure) !== null
            || (status === 429 && !("accessToken" in c)));
          if (limited && !exhausted && c.id && retryAfter !== null) {
            const reset = /^\d+$/.test(retryAfter) ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
            const until = new Date(reset);
            if (until.getTime() > Date.now()) await update({ type: "hold", id: c.id, until: until.toISOString() });
          }
          const transient = !refused() && (networkFailure || status === 408 || status === 429 || (status !== undefined && status >= 500));
          if (!limited && !(options.fallbackOnTransient && transient)) return;
          if (limited) {
            if (!heldModel) spent.add(c.id ?? c);
            else if (!c.id) modelHolds.set(c, new Set(modelHolds.get(c)).add(heldModel));
          }
          previous = { from: target, reason: limited ? "exhausted" : "transient" };
        }
      }
    }
  }

  // Choose the first attempt before anything runs, so a route list nothing
  // can serve fails as itself.
  const steps = attempts();
  const first = (await steps.next()).value;
  if (!first) return refuse(new HttpError(424, "No eligible credential.", "credentials_unavailable"));
  let ended = false;
  // The application's ID for each plan served, by the ID its calls carry: a
  // plan's usage can be read after the next attempt has begun.
  const plans = new Map<string, string | undefined>();
  const ordered: NonNullable<ResolvedRouter["ordered"]> = async previous => {
    let step: Step | undefined = first;
    if (previous !== undefined) {
      if (ended) return null;
      try {
        const next = await steps.next(previous);
        ended = next.done === true;
        step = next.value ?? undefined;
      } catch (error) {
        ended = true;
        // The request now fails for this reason, not the last provider's.
        status = undefined;
        throw terminal(error);
      }
    }
    if (!step) return null;
    const attempt = served(step.model, step.c);
    if (attempt.credential?.credentialId) plans.set(attempt.credential.credentialId, step.c.id);
    if (attempt.credential && !attempt.credential.apiKey?.trim()) {
      status = undefined;
      throw new HttpError(401, "accessToken" in step.c ? "Missing subscription access token." : "Missing provider key.", "invalid_api_key");
    }
    return { model: step.model, reasoningEffort: step.thinking, ...attempt };
  };
  // Every model a route names, first attempt first, so the request is sized
  // before an attempt is chosen.
  function* named(): Generator<[string, Credentials]> {
    yield [first!.model, first!.c];
    for (const route of options.routes) {
      for (const candidate of "router" in route ? route.candidates : [route]) {
        const model = candidate.model ?? requested;
        const c = model === undefined ? undefined : pool(candidate).find(c => supports(c, model));
        if (model && c) yield [model, c];
      }
    }
  }
  const usage = ({ summary }: RequestAccounting) => notify(options.onUsage, {
    id: current?.c.id, model: summary.selected_model ?? first.model,
    inputTokens: summary.input_tokens ?? 0, outputTokens: summary.output_tokens ?? 0,
  });
  const platform: GatewayPlatform = {
    ...STATELESS,
    ...(options.planConcurrency === undefined ? {} : { planConcurrency: options.planConcurrency }),
    async providerFetch(input, init) {
      try {
        const response = await fetch(input, { ...init, redirect: "error" });
        status = response.status;
        retryAfter = response.headers.get("retry-after");
        return response;
      } catch (error) {
        networkFailure = true;
        throw error;
      }
    },
    async resolveRouter() { return embeddedRouter(named(), ordered, grant); },
    async markSubscriptionUnavailable({ credentialId, limit, signInRefused: refusal }) {
      const id = plans.get(credentialId ?? "");
      if (refusal) {
        signInRefused = true;
        return false;
      }
      if (refused()) return false;
      heldModel = limit.model;
      exhausted = true;
      if (id) await update({ type: "hold", id, model: limit.model, until: limit.resetsAt.toISOString(), reason: limit.reason });
      return false;
    },
    async recordSubscriptionUsage({ credentialId, usage }) {
      const id = plans.get(credentialId);
      if (id) await update({
        type: "usage", id, utilization: usage.utilization, until: usage.resetsAt.toISOString(),
        ...(usage.windows.length > 0 ? { windows: usage.windows.map(({ resetsAt, ...window }) => ({ ...window, until: resetsAt.toISOString() })) } : {}),
      });
    },
    requestHistory: options.onRequest !== undefined,
    recordAccounting: record => void usage(record),
    recordRequest: record => void usage(record).then(() => notify(options.onRequest, record)),
  };
  // Asked for as the first attempt's model, so the client's own settings for
  // it are kept: in the body, or for Gemini in place of the path's model,
  // with the level the client picked.
  const forwardedBody = gemini ? body : { ...body, model: explicitModelSlug(first.model) };
  const response = await withGatewayPlatform(platform, () => serveEndpoint(
    new Request(request.url, { method: "POST", headers, signal: request.signal, body: JSON.stringify(forwardedBody) }),
    { ...endpoint, ...(gemini ? { named: { ...gemini, model: explicitModelSlug(first.model) } } : {}), requestId: crypto.randomUUID() },
    createPrioritySelectorBackend(),
  ));
  if (!response) throw new HttpError(404, "Unknown inference endpoint.");
  request.signal.throwIfAborted();
  if (response.ok) {
    const id = current?.c.id;
    if (id && options.conversationId) await update({ type: "pin", id, conversationId: options.conversationId });
    return response;
  }
  // Return the provider status, but keep the sanitized protocol-specific error
  // body. Never relay the provider's raw headers or authentication challenge.
  if (status === undefined || status < 400 || status > 599 || status === response.status) return response;
  if (endpoint.protocol !== "gemini") return new Response(response.body, { status, headers: response.headers });
  // A Gemini error states its status in the body too.
  const refusal = await response.json() as { error: Record<string, unknown> };
  return Response.json({ error: { ...refusal.error, code: status, status: geminiStatus(status) } }, { status, headers: response.headers });
}

export function inference({ endpoint, body, signal, ...options }: HandleOptions & {
  endpoint: Endpoint; body: Record<string, unknown>; signal?: AbortSignal;
}) {
  return handle(new Request(`https://sdk.invalid/v1/${endpoint}`, { method: "POST", body: JSON.stringify(body), signal }), options);
}
