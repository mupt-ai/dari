import type { ReasoningEffort, RoutingPolicy } from "@mupt-ai/dari-router";
import { RouterCoreError, RouterFrameworkError } from "@mupt-ai/dari-router/primitives";
import { isRecord, nativeModelId, providerForModel } from "@mupt-ai/dari-router/policy-engine";
import { errorResponse, HttpError } from "../http/errors.js";
import { CANONICAL_MODELS, providerModel } from "../models/canonical.js";
import { modelSubscriptions, subscriptionModelProvider } from "../models/subscriptions.js";
import { createEmbeddedPlatform, type EmbeddedCredential } from "../platform/embedded.js";
import { withGatewayPlatform, type GatewayPlatform } from "../platform/platform.js";
import { DEFAULT_ROUTER_ALIAS } from "../platform/routing_contract.js";
import { explicitModelId, explicitModelSlug } from "../protocol/input/router_model.js";
import { createPrioritySelectorBackend } from "../strategies/priority_selector.js";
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
  onFallback?: (event: FallbackEvent) => void;
  fallbackOnTransient?: boolean;
};
// Observers cannot veto routing or discard an already billed response.
async function notify<T>(observer: ((event: T) => unknown) | undefined, event: T) {
  try { await observer?.(event); }
  catch { console.warn("Dari SDK observer failed"); }
}

const protocols = { "chat/completions": "chat", responses: "responses", messages: "messages" } as const;
type Endpoint = keyof typeof protocols;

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

function credential(c: Credentials): EmbeddedCredential {
  if ("baseUrl" in c) return { kind: "direct", apiKey: "no-key", baseUrl: c.baseUrl };
  if ("apiKey" in c) return { kind: "direct", apiKey: c.apiKey };
  return { kind: "subscription", accessToken: c.accessToken, subscription: c.provider, id: c.id ?? c.accountId ?? crypto.randomUUID(), accountId: c.accountId ?? undefined };
}

async function attempt(request: Request, endpoint: Endpoint, model: string, c: Credentials, options: HandleOptions,
  update: (change: RoutingUpdate) => Promise<void>, thinking?: ReasoningEffort) {
  const provider = "accessToken" in c ? subscriptionModelProvider(c.provider) : c.provider;
  const config = providerModel(model, provider);
  let status: number | undefined;
  let networkFailure = false;
  let retryAfter: string | null = null;
  const platform: GatewayPlatform = createEmbeddedPlatform({
    routerId: DEFAULT_ROUTER_ALIAS, primaryRetries: 0,
    // The gateway maps both provider refusals and transport failures to 502.
    // Keep the upstream status for this attempt only, before translation.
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
    resolveGrant: () => ({ organizationId: "embedded", context: null, models: [{ model, thinking, credentialId: "request" }] }),
    credential: async () => credential(c),
    modelConfig: () => "baseUrl" in c ? {
      // A trusted OpenAI-compatible URL uses the custom HTTP transport,
      // which exposes status and cancellation through providerFetch.
      provider: "custom", native_model_id: nativeModelId(model), api: "openai-completions", base_url: c.baseUrl, cost: { input: 0, output: 0 },
    } : config && { ...config, cost: { input: 0, output: 0 } },
    onUsage: (_, { summary }) => notify(options.onUsage, { id: c.id, model, inputTokens: summary.input_tokens ?? 0, outputTokens: summary.output_tokens ?? 0 }),
    onError: error => { if (error instanceof Error) console.error("Inference failed:", error.name); },
  });
  // Subscription usage and hold callbacks require an attributed execution.
  // This platform lives for one attempt and owns no persistent user records.
  const resolve = platform.resolveRouter;
  platform.resolveRouter = async request => ({ ...await resolve(request), attributed_user_id: "embedded" });
  let exhausted = false;
  let heldModel: string | undefined;
  const refused = () => status !== undefined && status >= 400 && status < 500 && status !== 429 && status !== 408;
  platform.markSubscriptionUnavailable = async ({ limit, signInRefused }) => {
    if (signInRefused || refused()) return false;
    heldModel = limit.model;
    exhausted = true;
    if (c.id) await update({ type: "hold", id: c.id, model: limit.model, until: limit.resetsAt.toISOString() });
    return false;
  };
  platform.recordSubscriptionUsage = async ({ usage }) => {
    if (c.id) await update({ type: "usage", id: c.id, utilization: usage.utilization, until: usage.resetsAt.toISOString() });
  };
  const response = await withGatewayPlatform(platform, () => serveEndpoint(request, {
    routerId: DEFAULT_ROUTER_ALIAS, requestId: crypto.randomUUID(), protocol: protocols[endpoint],
  }, createPrioritySelectorBackend()));
  if (!response) throw new HttpError(404, "Unknown inference endpoint.");
  request.signal.throwIfAborted();
  const limited = !refused() && (exhausted || response.status === 429 || (status === 429 && !("accessToken" in c)));
  if (limited && !exhausted && c.id && retryAfter !== null) {
    const reset = /^\d+$/.test(retryAfter) ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
    const until = new Date(reset);
    if (until.getTime() > Date.now()) await update({ type: "hold", id: c.id, until: until.toISOString() });
  }
  const transient = !refused() && (networkFailure || status === 408 || status === 429 || (status !== undefined && status >= 500));
  // Return the provider status, but keep the sanitized protocol-specific error
  // body. Never relay the provider's raw headers or authentication challenge.
  const result = !response.ok && status !== undefined && status >= 400 && status <= 599 && status !== response.status
    ? new Response(response.body, { status, headers: response.headers }) : response;
  return { response: result, limited, transient, heldModel };
}

/** The application, not the caller's HTTP headers, authorizes the route list. */
export async function handle(request: Request, options: HandleOptions): Promise<Response> {
  try {
    return await run(request, options);
  } catch (error) {
    request.signal.throwIfAborted();
    if ((error instanceof RouterFrameworkError || error instanceof RouterCoreError) && error.kind === "invalid_request") return errorResponse(error);
    return errorResponse(error instanceof HttpError ? error : new HttpError(502, "Routing failed.", "routing_failed"));
  }
}

async function run(request: Request, options: HandleOptions): Promise<Response> {
  const path = new URL(request.url).pathname;
  const endpoint = (Object.keys(protocols) as Endpoint[]).find(name => path === `/v1/${name}`);
  if (!endpoint || request.method !== "POST") return errorResponse(new HttpError(404, "Unknown inference endpoint."));
  const body: unknown = await request.json().catch(() => null);
  if (!isRecord(body)) return errorResponse(new HttpError(400, "Expected a JSON object."));
  const requested = typeof body.model === "string" ? explicitModelId(body.model) ?? body.model : undefined;
  const state = [...(options.state ?? [])];
  const update = async (change: RoutingUpdate) => { state.push(change); await notify(options.onStateChange, change); };
  const headers = new Headers({ "content-type": "application/json" });
  for (const name of ["user-agent", "anthropic-version", "anthropic-beta", "x-client-id", "x-app", "x-claude-code-session-id", "accept"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  let previous: Pick<FallbackEvent, "from" | "reason"> | undefined;
  let last: Response | undefined;
  // Even without persisted state, never retry a spent account in this call.
  const spent = new Set<string | Credentials>();
  const modelHolds = new Map<Credentials, Set<string>>();
  function eligible(route: ModelRoute, model: string, inGroup: boolean) {
    const credentials: readonly Credentials[] = Array.isArray(route.credentials) ? route.credentials : [route.credentials];
    const compatible = credentials.filter(c => supports(c, model));
    if (!inGroup && credentials.length && !compatible.length) throw new HttpError(400, "Unsupported model for this credential.", "unsupported_model");
    const available = compatible.filter(c => !spent.has(c.id ?? c) && !modelHolds.get(c)?.has(model));
    const pool = poolOrder({ credentials: available, model, state, conversationId: options.conversationId });
    // Expiry is not quota exhaustion. Never silently bill an outer route when
    // the application needs to refresh this subscription first.
    if (!pool.length && available.some(c => "accessToken" in c && !(Date.parse(c.expiresAt) > Date.now()))) {
      throw new HttpError(401, "Refresh subscription credentials before inference.", "credentials_expired");
    }
    return pool;
  }
  for (const route of options.routes) {
    let remaining = "router" in route ? [...route.candidates] : [route];
    while (remaining.length) {
      request.signal.throwIfAborted();
      const choices = remaining.flatMap(candidate => {
        const model = candidate.model ?? requested;
        if (!model) throw new HttpError(400, "Missing model.");
        const pool = eligible(candidate, model, "router" in route);
        return pool.length ? [{ model, pool }] : [];
      });
      if (!choices.length) break;
      const decision = "router" in route
        ? await chooseModel(route.router, choices.map(c => c.model), endpoint, body, request.signal)
        : { model: choices[0].model };
      const choice = choices.find(c => c.model === decision.model);
      if (!choice) throw new HttpError(502, "Invalid router selection.", "invalid_selection");
      const { model, pool } = choice;
      remaining = "router" in route ? remaining.filter(candidate => candidate.model !== model) : [];
      for (const c of pool) {
        request.signal.throwIfAborted();
        const target = { model, id: c.id };
        if (previous) await notify(options.onFallback, { ...previous, to: target });
        await last?.body?.cancel();
        const next = new Request(request.url, { method: "POST", headers, signal: request.signal,
          body: JSON.stringify({ ...body, model: explicitModelSlug(model) }) });
        const { response, limited, transient, heldModel } = await attempt(next, endpoint, model, c, options, update, decision.reasoningEffort);
        if (response.ok) {
          if (c.id && options.conversationId) await update({ type: "pin", id: c.id, conversationId: options.conversationId });
          return response;
        }
        if (!limited && !(options.fallbackOnTransient && transient)) return response;
        if (limited) {
          if (!heldModel) spent.add(c.id ?? c);
          else if (!c.id) modelHolds.set(c, new Set(modelHolds.get(c)).add(heldModel));
        }
        previous = { from: target, reason: limited ? "exhausted" : "transient" };
        last = response;
      }
    }
  }
  return last ?? errorResponse(new HttpError(424, "No eligible credential.", "credentials_unavailable"));
}

export function inference({ endpoint, body, signal, ...options }: HandleOptions & {
  endpoint: Endpoint; body: Record<string, unknown>; signal?: AbortSignal;
}) {
  return handle(new Request(`https://sdk.invalid/v1/${endpoint}`, { method: "POST", body: JSON.stringify(body), signal }), options);
}
