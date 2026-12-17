import { createHash } from "node:crypto";
import { getBuiltinModels } from "@mupt-ai/pi-ai/providers/all";
import { isRecord } from "@mupt-ai/dari-router/policy-engine";
import { createGateway, type Gateway } from "./gateway.js";
import { bearerToken } from "./http/auth.js";
import { CANONICAL_MODELS } from "./models/canonical.js";
import { piPrice } from "./models/catalog.js";
import type { RequestErrorContext, RequestSummary } from "./platform/platform.js";
import { DEFAULT_ROUTER_ALIAS } from "./platform/routing_contract.js";
import { explicitModelSlug } from "./protocol/input/router_model.js";
import type { ResolvedRouterModelConfig } from "./types.js";

// The caller holds the funds. We enforce its ceiling, send at most once per
// operation, and record the cost before returning the completion.
const model = "openai/gpt-6-luna";
const maxBodyBytes = 512 * 1024;
const receipts = "/v1/prepaid";
const prepaidId = "X-Dari-Prepaid-Id";
const maxCost = "X-Dari-Max-Cost-Microusd";
type Send = (url: string, init: RequestInit) => Promise<Response>;

export type PrepaidCaller = { organizationId: string; apiKeyId: string };
export type PrepaidOperation = PrepaidCaller & { id: string };
export type PrepaidReceipt = { cost_microusd: number | null; waived: boolean };

/** Durable, atomic writes keyed by (organizationId, id). Key IDs are audit data only. */
export interface PrepaidStore {
  /** Insert once. Zero ceiling permanently rejects the ID. Commit before returning true. */
  claim(operation: PrepaidOperation, hash: string | null, ceiling: number): Promise<boolean>;
  /** Only settle a pending, unexpired claim, never above its ceiling. */
  settle(operation: PrepaidOperation, cost: number, lifetimeSeconds: number): Promise<boolean>;
  /** Atomically waive an expired pending claim at zero; null means unknown ID. */
  receipt(operation: PrepaidOperation, lifetimeSeconds: number): Promise<PrepaidReceipt | null>;
}

export interface PrepaidGatewayOptions {
  store: PrepaidStore;
  authenticate(token: string): Promise<PrepaidCaller | null | "forbidden">;
  /** Omit to disable dispatch while continuing to serve receipts. */
  providerKey?: string;
  /** Optional trusted catalog override. Missing or unsupported entries disable dispatch. */
  modelConfig?: (model: string) => ResolvedRouterModelConfig | undefined;
  providerFetch?: Send;
  onError?: (error: unknown, context?: RequestErrorContext) => void;
}

const pendingSeconds = 10 * 60;

/** A prepaid-only gateway. No ordinary or BYOK fallback. */
export function createPrepaidGateway(options: PrepaidGatewayOptions): Gateway {
  return { fetch: request => handlePrepaid(request, options) };
}

async function handlePrepaid(request: Request, options: PrepaidGatewayOptions): Promise<Response> {
  const route = prepaidRoute(request);
  if (route instanceof Response) return route;

  let key: string;
  try {
    key = bearerToken(request.headers);
  } catch {
    return reply(401);
  }

  try {
    const { store } = options;
    const auth = await options.authenticate(key);
    if (!auth) return reply(401);
    if (auth === "forbidden") return reply(403);
    const { organizationId, apiKeyId } = auth;
    if (!organizationId || !apiKeyId) return reply(403);

    // Reconciliation must still work when inference is switched off.
    if (route.kind === "receipt" || route.kind === "cancel") {
      const operation = { organizationId, apiKeyId, id: route.id };
      if (route.kind === "cancel") await store.claim(operation, null, 0);
      return await readReceipt(store, operation);
    }

    const providerKey = options.providerKey?.trim();
    if (!providerKey) return reply(403);
    const plan = prepaidPlan(options.modelConfig ?? bundledModel);
    if (!plan) return reply(503);
    if (route.kind === "capabilities") return reply(200, plan.capabilities);

    const operation = { organizationId, apiKeyId, id: route.id };
    return await runChat(request, operation, plan, { ...options, key, providerKey });
  } catch {
    // A failure is not proof of zero spend. The caller must check the receipt.
    return reply(503);
  }
}

async function runChat(
  request: Request,
  operation: PrepaidOperation,
  plan: Plan,
  { store, key, providerKey, providerFetch = fetch, onError }: PrepaidGatewayOptions & { key: string; providerKey: string },
) {
  const bytes = await boundedBody(request);
  if (!bytes) return reply(413);
  const cap = request.headers.get(maxCost) ?? "";
  const ceiling = /^[1-9][0-9]*$/.test(cap) ? Number(cap) : 0;
  const hash = createHash("sha256").update(cap + ":").update(bytes).digest("hex");

  // A rejection takes the same ID as a dispatch. A delayed retry can't spend it.
  async function reject() {
    const first = await store.claim(operation, hash, 0);
    return reply(first ? 400 : 409);
  }
  if (!Number.isSafeInteger(ceiling) || ceiling < plan.capabilities.required_microusd) return reject();
  const chat = prepaidChat(parseJson(bytes), plan);
  if (!chat) return reject();

  // Use normal gateway translation and pricing, but only our key and one model.
  let summary: RequestSummary | undefined;
  let claim: Promise<boolean> | undefined;
  const gateway = createGateway<PrepaidOperation>({
    routerId: DEFAULT_ROUTER_ALIAS,
    resolveGrant: () => ({
      organizationId: operation.organizationId,
      context: operation,
      models: [{ model, credentialId: model, thinking: "off" }],
    }),
    async credential() { return { kind: "direct", apiKey: providerKey }; },
    modelConfig: () => plan.config,
    modelPrice: () => plan.config.cost,
    primaryRetries: 0,
    async providerFetch(input, init) {
      if (claim) throw new Error("Prepaid operation already attempted");
      const url = input instanceof Request ? input.url : String(input);
      const outbound = boundedProviderRequest(url, init, plan, chat.max_completion_tokens, operation.id);

      // Only the winner of the database insert may contact the provider.
      claim = store.claim(operation, hash, ceiling);
      if (!await claim) return reply(409);
      return providerFetch(url, outbound);
    },
    onUsage(_, record) { summary = record.summary; },
    onError(error, context) { onError?.(error, context); },
  });

  // In-process only. Don't forward client routing or credential overrides.
  const result = await gateway.fetch(new Request(new URL("/v1/chat/completions", request.url), {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify(chat),
  }));
  if (!claim) return reject(); // Gateway protocol validation failed before dispatch.
  if (!await claim) return reply(409);

  // Once dispatched, missing usage or an interrupted send stays pending, never retried.
  if (!result.ok || !summary) return reply(503);
  const cost = costMicrousd(summary, plan, chat.max_completion_tokens);
  if (cost === null) return reply(503);
  const settled = await store.settle(operation, cost, pendingSeconds);
  if (!settled) return reply(503);
  return reply(200, await result.json(), { [prepaidId]: operation.id, "X-Dari-Cost-Microusd": String(cost) });
}

async function readReceipt(store: PrepaidStore, operation: PrepaidOperation) {
  // The store waives unresolved charges after ten minutes, but keeps the ID.
  const row = await store.receipt(operation, pendingSeconds);
  if (!row) return reply(404);
  const { id } = operation;
  if (row.cost_microusd === null) return reply(202, { id, status: "pending" });
  const status = row.cost_microusd > 0 ? "settled" : row.waived ? "waived" : "rejected";
  return reply(200, { id, status, cost_microusd: row.cost_microusd });
}

// Reserve a full context and maximum output at the highest catalog rates.
// USD per million tokens equals micro-USD per token. No prompt estimates.
type Plan = NonNullable<ReturnType<typeof prepaidPlan>>;
function prepaidPlan(lookup: (id: string) => ResolvedRouterModelConfig | undefined) {
  const config = lookup(model);
  if (!config || config.provider !== "openai" || `openai/${config.native_model_id}` !== model) return null;
  if (!config.supported_thinking_levels?.includes("off") || !config.cost.tiers?.length) return null;
  if (config.api !== "openai-responses" || config.base_url !== "https://api.openai.com/v1" || config.fast_mode) return null;
  if (!config.context_window || !config.max_output_tokens || config.max_output_tokens < 16) return null;

  let inputRate = 0;
  let outputRate = 0;
  for (const price of [config.cost, ...config.cost.tiers]) {
    if (!price.cached_input || !price.cache_write) return null;
    const inputs = [price.input, price.cached_input, price.cache_write];
    if (Math.min(...inputs, price.output) <= 0) return null;
    inputRate = Math.max(inputRate, ...inputs);
    outputRate = Math.max(outputRate, price.output);
  }
  const maxOutput = Math.min(4096, config.max_output_tokens);
  const ceiling = Math.ceil(config.context_window * inputRate + maxOutput * outputRate);
  if (!Number.isSafeInteger(ceiling) || ceiling <= 0) return null;
  return {
    config: {
      ...config, context_window: config.context_window,
      default_thinking_level: "off", supported_thinking_levels: ["off"],
    } satisfies ResolvedRouterModelConfig,
    capabilities: { model, max_output_tokens: maxOutput, max_body_bytes: maxBodyBytes, required_microusd: ceiling },
  };
}

function costMicrousd(summary: RequestSummary, plan: Plan, limit: number) {
  if (summary.status !== "completed" || summary.provider_attempt_count !== 1 || summary.selected_model !== model) return null;
  if (summary.cost_source !== "pricing" || !summary.total_cost_usd) return null;
  const { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens } = summary;
  const counts = [input_tokens, output_tokens, cache_read_tokens, cache_write_tokens];
  if (counts.some(n => n == null || !Number.isSafeInteger(n) || n < 0)) return null;
  const prompt = (input_tokens ?? 0) + (cache_read_tokens ?? 0) + (cache_write_tokens ?? 0);
  if (!prompt || prompt > plan.config.context_window || !output_tokens || output_tokens > limit) return null;
  if (total_tokens !== prompt + output_tokens) return null;

  // Remove floating-point drift before rounding up once to whole micro-USD.
  const cost = Math.ceil(Math.round(summary.total_cost_usd * 1e9) / 1000);
  if (!Number.isSafeInteger(cost) || cost <= 0 || cost > plan.capabilities.required_microusd) return null;
  return cost;
}

const allowed = new Set(["model", "messages", "tools", "tool_choice", "max_completion_tokens", "stream"]);
function textOrToolCall(message: unknown) {
  if (!isRecord(message)) return false;
  if (typeof message.content === "string") return true;
  return message.role === "assistant" && message.content == null && Array.isArray(message.tool_calls);
}

// Only constrain billable features here. Gateway ingress validates chat syntax.
function prepaidChat(body: unknown, plan: Plan) {
  if (!isRecord(body) || body.model !== model || Object.keys(body).some(k => !allowed.has(k))) return null;
  const limit = body.max_completion_tokens;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 16 || limit > plan.capabilities.max_output_tokens) return null;
  if (body.stream !== undefined && body.stream !== false) return null;
  if (!Array.isArray(body.messages) || !body.messages.length || !body.messages.every(textOrToolCall)) return null;
  if (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(t => isRecord(t) && t.type === "function"))) return null;
  return { ...body, model: explicitModelSlug(model), max_completion_tokens: limit };
}

// The SDK can omit the chat token limit. Pin it again on the actual provider POST.
function boundedProviderRequest(url: string, init: RequestInit | undefined, plan: Plan, limit: number, id: string): RequestInit {
  if (url !== `${plan.config.base_url}/responses` || init?.method !== "POST" || typeof init.body !== "string") {
    throw new Error("Unsupported prepaid transport");
  }
  const payload = JSON.parse(init.body);
  if (payload.model !== plan.config.native_model_id || payload.tools?.some((tool: { type: string }) => tool.type !== "function")) {
    throw new Error("Unsupported prepaid payload");
  }
  const headers = new Headers(init.headers);
  headers.set("X-Client-Request-Id", id);
  return {
    ...init, headers, redirect: "error", keepalive: false,
    body: JSON.stringify({ ...payload, max_output_tokens: limit, service_tier: "default" }),
  };
}

function bundledModel(id: string): ResolvedRouterModelConfig | undefined {
  // The SDK's contextWindow is the standard tier, not the full context limit.
  const catalog = CANONICAL_MODELS.find(m => m.id === id);
  const native = getBuiltinModels("openai").find(m => `openai/${m.id}` === id);
  if (!catalog || catalog.deprecated || !catalog.thinking_levels.includes("off") || !native) return;
  return {
    provider: native.provider, native_model_id: native.id, api: native.api, base_url: native.baseUrl,
    context_window: catalog.context_window, standard_context_limit: catalog.standard_context_limit,
    max_output_tokens: native.maxTokens, supported_thinking_levels: ["off"], cost: piPrice(native.cost),
  };
}

function isRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

function prepaidRoute(request: Request) {
  const path = new URL(request.url).pathname;
  if (path === "/v1/chat/completions") {
    const id = request.headers.get(prepaidId);
    if (!isRequestId(id) || !request.headers.has(maxCost)) return reply(400);
    return request.method === "POST" ? { kind: "chat", id } as const : reply(405);
  }
  if (path === receipts) return request.method === "GET" ? { kind: "capabilities" } as const : reply(405);
  const id = path.split("/")[3];
  if (!isRequestId(id)) return reply(404);
  if (path === `${receipts}/${id}`) return request.method === "GET" ? { kind: "receipt", id } as const : reply(405);
  if (path === `${receipts}/${id}/cancel`) return request.method === "POST" ? { kind: "cancel", id } as const : reply(405);
  return reply(404);
}

function reply(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}

async function boundedBody(request: Request) {
  const bytes = new Uint8Array(maxBodyBytes);
  const reader = request.body?.getReader();
  let length = 0;
  while (reader) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (chunk.value.length > bytes.length - length) {
      void reader.cancel().catch(() => {});
      return null;
    }
    bytes.set(chunk.value, length);
    length += chunk.value.length;
  }
  return bytes.subarray(0, length);
}
