import type { ReasoningEffort, RoutingPolicy } from "@mupt-ai/dari-router";
import { RouterCoreError, RouterFrameworkError } from "@mupt-ai/dari-router/primitives";
import { isRecord, nativeModelId, providerForModel } from "@mupt-ai/dari-router/policy-engine";
import { errorResponse, HttpError } from "../http/errors.js";
import { CLIENT_HARNESS_HEADER, clientHeaders } from "../ingress/client_harness.js";
import { anthropicErrorResponse } from "../ingress/anthropic_messages.js";
import { harnessRequest } from "../ingress/harness_request.js";
import { CANONICAL_MODELS, providerModel } from "../models/canonical.js";
import { codexModelConfig, modelSubscriptions, subscriptionClient, subscriptionModelProvider } from "../models/subscriptions.js";
import { withGatewayPlatform, type GatewayPlatform, type RequestAccounting, type RequestRecord } from "../platform/platform.js";
import { DEFAULT_ROUTER_ALIAS } from "../platform/routing_contract.js";
import { explicitModelId, explicitModelSlug } from "../protocol/input/router_model.js";
import { subscriptionUsageLimitFromFailure } from "../providers/subscription_limits.js";
import { createPrioritySelectorBackend } from "../strategies/priority_selector.js";
import type { ClientHarness, OrderedAttempt, OrderedOutcome, ResolvedRouter, ResolvedRouterModelConfig } from "../types.js";
import { serveEndpoint } from "./execute.js";
import { chooseModel } from "./policy.js";
import { poolOrder, type Credentials, type RoutingState, type RoutingUpdate } from "./pool.js";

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
};
// Observers cannot veto routing or discard an already billed response.
async function notify<T>(observer: ((event: T) => unknown) | undefined, event: T) {
  try { await observer?.(event); }
  catch { console.warn("Dari SDK observer failed"); }
}

// Each endpoint, as the gateway names it and as it refuses a request.
const protocols = {
  "chat/completions": { protocol: "chat", source: "openai_chat", refuse: errorResponse },
  responses: { protocol: "responses", source: "openai_responses", refuse: errorResponse },
  messages: { protocol: "messages", source: "anthropic_messages", refuse: anthropicErrorResponse },
} as const;
type Endpoint = keyof typeof protocols;
// What the runtime reads of the caller's request besides each coding agent's
// own headers. Never the caller's credentials.
const FORWARDED_HEADERS = ["user-agent", "anthropic-version", "anthropic-beta", "x-app", "accept", CLIENT_HARNESS_HEADER];
const FREE = { input: 0, output: 0 };

const pool = (route: ModelRoute): readonly Credentials[] => [route.credentials].flat();

function supports(c: Credentials, model: string) {
  if ("baseUrl" in c) return model.startsWith("local/");
  if ("accessToken" in c) return modelSubscriptions(model).includes(c.provider);
  return providerForModel(model) === c.provider || !!providerModel(model, c.provider);
}

export async function listModels(c: Credentials): Promise<string[]> {
  if (!("baseUrl" in c)) return CANONICAL_MODELS.filter(m => !m.deprecated && supports(c, m.id)).map(m => m.id);
  const response = await fetch(`${c.baseUrl.replace(/\/+$/, "")}/models`, { redirect: "error" });
  if (!response.ok) throw new HttpError(response.status, "Local model discovery failed.");
  const body: unknown = await response.json();
  if (!isRecord(body) || !Array.isArray(body.data)) throw new HttpError(502, "Invalid local model list.");
  return body.data.flatMap(m => isRecord(m) && typeof m.id === "string" ? [`local/${m.id}`] : []);
}

// How one credential serves a model: its endpoint when that is not the
// catalog's, and what the provider is sent as the key.
function served(model: string, c: Credentials): Pick<OrderedAttempt, "config" | "credential"> {
  if ("baseUrl" in c) return {
    // A trusted OpenAI-compatible URL uses the custom HTTP transport, which
    // exposes status and cancellation through providerFetch.
    config: { provider: "custom", native_model_id: nativeModelId(model), api: "openai-completions", base_url: c.baseUrl, cost: FREE },
    credential: { apiKey: "no-key", baseUrl: c.baseUrl },
  };
  const listed = providerModel(model, "accessToken" in c ? subscriptionModelProvider(c.provider) : c.provider);
  const config: ResolvedRouterModelConfig | undefined = listed && { ...listed, cost: FREE };
  if (!("accessToken" in c)) return { config, credential: { apiKey: c.apiKey } };
  return {
    // A ChatGPT plan runs on the Codex backend. Keep the catalog's limits.
    config: c.provider === "openai_codex" ? { ...config, ...codexModelConfig(model, null) } : config,
    credential: {
      subscription: c.provider, apiKey: c.accessToken,
      credentialId: c.id ?? c.accountId ?? crypto.randomUUID(), accountId: c.accountId ?? undefined,
    },
  };
}

// A route fails the request as itself; a private exception is never echoed.
function terminal(error: unknown) {
  if (error instanceof HttpError) return error;
  if ((error instanceof RouterFrameworkError || error instanceof RouterCoreError) && error.kind === "invalid_request") return error;
  return new HttpError(502, "Routing failed.", "routing_failed");
}

/** The application, not the caller's HTTP headers, authorizes the route list. */
export async function handle(request: Request, options: HandleOptions): Promise<Response> {
  try {
    return await run(request, options);
  } catch (error) {
    request.signal.throwIfAborted();
    return errorResponse(terminal(error));
  }
}

type Step = { model: string; c: Credentials; thinking?: ReasoningEffort };

async function run(request: Request, options: HandleOptions): Promise<Response> {
  const path = new URL(request.url).pathname;
  const endpoint = (Object.keys(protocols) as Endpoint[]).find(name => path === `/v1/${name}`);
  if (!endpoint || request.method !== "POST") return errorResponse(new HttpError(404, "Unknown inference endpoint."));
  const body: unknown = await request.json().catch(() => null);
  if (!isRecord(body)) return errorResponse(new HttpError(400, "Expected a JSON object."));
  const requested = typeof body.model === "string" ? explicitModelId(body.model) ?? body.model : undefined;
  const state = [...(options.state ?? [])];
  const update = async (change: RoutingUpdate) => { state.push(change); await notify(options.onStateChange, change); };
  const headers = new Headers({ ...clientHeaders(request.headers), "content-type": "application/json" });
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // The caller's coding agent, read with the gateway's own reader before any
  // route is chosen: a plan that serves only its own agent is not offered to
  // another caller, so its pool's next account serves, a policy is never
  // offered a model only that plan could serve, and the request is never
  // named for it. What that reader refuses (an agent's headers, Codex's turn
  // metadata) is refused here, first, in the endpoint's shape. Everything
  // else about the request, the session it names included, is validated in
  // the run, after the first route is chosen.
  let harness: ClientHarness | undefined;
  try { harness = harnessRequest(headers, { sourceProtocol: protocols[endpoint].source, payload: body }).clientHarness; }
  catch (error) { return protocols[endpoint].refuse(error); }
  const offered = (c: Credentials) => !("accessToken" in c) || [undefined, harness].includes(subscriptionClient(c.provider));
  // Even without persisted state, never retry a spent account in this call.
  const spent = new Set<string | Credentials>();
  const modelHolds = new Map<Credentials, Set<string>>();
  function eligible(route: ModelRoute, model: string, inGroup: boolean) {
    const credentials = pool(route);
    const compatible = credentials.filter(c => supports(c, model));
    if (!inGroup && credentials.length && !compatible.length) throw new HttpError(400, "Unsupported model for this credential.", "unsupported_model");
    const available = compatible.filter(c => offered(c) && !spent.has(c.id ?? c) && !modelHolds.get(c)?.has(model));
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
          ? await chooseModel(route.router, choices.map(c => c.model), endpoint!, body as Record<string, unknown>, request.signal)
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
          const outcome = yield current;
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
  if (!first) return errorResponse(new HttpError(424, "No eligible credential.", "credentials_unavailable"));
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
  // Every model a route names, each at the endpoint of the first credential
  // that can serve it, so the request is sized before an attempt is chosen.
  function router(): ResolvedRouter {
    const configs: Record<string, ResolvedRouterModelConfig> = {};
    const models = new Set<string>();
    const add = (model: string, c: Credentials) => {
      if (models.has(model)) return;
      models.add(model);
      const { config } = served(model, c);
      if (config) configs[model] = config;
    };
    add(first!.model, first!.c);
    for (const route of options.routes) {
      for (const candidate of "router" in route ? route.candidates : [route]) {
        const model = candidate.model ?? requested;
        const c = model === undefined ? undefined : pool(candidate).find(c => supports(c, model));
        if (model && c) add(model, c);
      }
    }
    return {
      router_id: DEFAULT_ROUTER_ALIAS, organization_id: "embedded", api_key_id: null,
      // Subscription usage and hold callbacks require an attributed execution.
      attributed_user_id: "embedded",
      enabled_models: [...models], model_configs: configs, provider_keys: {}, primary_retries: 0,
      autorouting_enabled: false, lease_context_enabled: false, zdr: false, ordered,
    };
  }
  const usage = ({ summary }: RequestAccounting) => notify(options.onUsage, {
    id: current?.c.id, model: summary.selected_model ?? first.model,
    inputTokens: summary.input_tokens ?? 0, outputTokens: summary.output_tokens ?? 0,
  });
  const failed = (error: unknown) => { if (error instanceof Error) console.error("Inference failed:", error.name); };
  // This platform lives for one request and owns no persistent user records.
  const platform: GatewayPlatform = {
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
    async resolveRouter() { return router(); },
    async writePrefixState() {},
    async writePendingLease() {},
    async readSessionPin() { return null; },
    async writeSessionPin() {},
    async markSubscriptionUnavailable({ credentialId, limit, signInRefused }) {
      if (signInRefused || refused()) return false;
      heldModel = limit.model;
      exhausted = true;
      const id = plans.get(credentialId ?? "");
      if (id) await update({ type: "hold", id, model: limit.model, until: limit.resetsAt.toISOString() });
      return false;
    },
    async recordSubscriptionUsage({ credentialId, usage }) {
      const id = plans.get(credentialId);
      if (id) await update({ type: "usage", id, utilization: usage.utilization, until: usage.resetsAt.toISOString() });
    },
    async recordUsage() { throw new Error("The SDK serves caller-supplied credentials only."); },
    requestHistory: options.onRequest !== undefined,
    recordAccounting: record => void usage(record),
    recordRequest: record => void usage(record).then(() => notify(options.onRequest, record)),
    captureRequestError: failed,
    captureOperationalError: failed,
  };
  const response = await withGatewayPlatform(platform, () => serveEndpoint(
    // Asked for as the first attempt's model, so the client's own settings
    // for it are kept.
    new Request(request.url, { method: "POST", headers, signal: request.signal,
      body: JSON.stringify({ ...body, model: explicitModelSlug(first.model) }) }),
    { routerId: DEFAULT_ROUTER_ALIAS, requestId: crypto.randomUUID(), protocol: protocols[endpoint].protocol },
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
  return status !== undefined && status >= 400 && status <= 599 && status !== response.status
    ? new Response(response.body, { status, headers: response.headers }) : response;
}

export function inference({ endpoint, body, signal, ...options }: HandleOptions & {
  endpoint: Endpoint; body: Record<string, unknown>; signal?: AbortSignal;
}) {
  return handle(new Request(`https://sdk.invalid/v1/${endpoint}`, { method: "POST", body: JSON.stringify(body), signal }), options);
}
