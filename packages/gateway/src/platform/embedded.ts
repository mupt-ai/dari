import { createHash } from "node:crypto";
import { HttpError } from "../http/errors.js";
import { bedrockAuth, checkKey, type BedrockKey } from "../keys.js";
import { executionProviderForModel } from "../models/execution_provider.js";
import type { RequestUsage } from "../models/pricing.js";
import { customModel, dariRouterModel, endpointProvider, type CustomEndpoint } from "../providers/embedded_endpoint.js";
import { registeredModelPrice } from "../providers/pi.js";
import { providerGrantsModel } from "../runtime/strict_provider_access.js";
import type { AwsProviderAuth, ProviderCredential, ResolvedRouter, ResolvedRouterModelConfig } from "../types.js";
import type { GatewayPlatform, ProviderCredentialRequest, RequestAccounting, RequestErrorContext, RequestRecord } from "./platform.js";

export interface EmbeddedModel extends Omit<CustomEndpoint, "baseUrl"> {
  model: string;
  credentialId: string;
  thinking?: NonNullable<ResolvedRouterModelConfig["default_thinking_level"]> | undefined;
}

export interface EmbeddedGrant<T> {
  organizationId: string;
  context: T;
  models: readonly EmbeddedModel[];
  /** Grant all models of one provider instead of pinning individual models. */
  provider?: { provider: string; credentialId: string };
}

/** Trusted vault data only. Validate endpoint origins before returning a base URL. */
export type EmbeddedCredential =
  | { kind: "subscription"; subscription: NonNullable<ProviderCredential["subscription"]>; accessToken: string; id?: string; accountId?: string }
  | { kind: "direct"; apiKey: string; baseUrl?: string }
  | { kind: "custom"; apiKey: string; baseUrl: string; headers?: Record<string, string> }
  | { kind: "dari"; apiKey: string; baseUrl: string }
  | { kind: "amazon-bedrock"; key: BedrockKey };

export interface StrictGatewayOptions<T> {
  platform?: never;
  selector?: never;
  routerId: string;
  resolveGrant(request: { token: string }): EmbeddedGrant<T> | Promise<EmbeddedGrant<T>>;
  credential(context: T, id: string): Promise<EmbeddedCredential>;
  /** Restrict sends for a grant without replacing gateway protocol translation or pricing. */
  providerFetch?: GatewayPlatform["providerFetch"];
  primaryRetries?: number;
  modelConfig?: (model: string) => ResolvedRouterModelConfig | undefined;
  modelPrice?: (model: string) => ResolvedRouterModelConfig["cost"] | undefined;
  servedModelCost?: (model: string, usage: RequestUsage, provider?: string) => number | undefined;
  onUsage(context: T, record: Pick<RequestRecord, "summary" | "tags">): void;
  onError(error: unknown, request?: RequestErrorContext): void;
}

function authFor(credential: EmbeddedCredential, config?: ResolvedRouterModelConfig): ProviderCredential | AwsProviderAuth {
  if (credential.kind === "amazon-bedrock") {
    if (!credential.key || typeof credential.key !== "object" || checkKey("amazon-bedrock", credential.key)) throw new HttpError(401, "Invalid Bedrock credential.", "invalid_api_key");
    return bedrockAuth(credential.key);
  }
  if (credential.kind === "subscription") {
    if (!credential.accessToken?.trim()) throw new HttpError(401, "Missing subscription access token.", "invalid_api_key");
    return { subscription: credential.subscription, apiKey: credential.accessToken, credentialId: credential.id, accountId: credential.accountId };
  }
  const { apiKey, baseUrl } = credential;
  if (!apiKey?.trim()) throw new HttpError(401, "Missing provider key.", "invalid_api_key");
  if (credential.kind !== "custom") return { apiKey, ...(baseUrl ? { baseUrl } : {}) };
  const headers = {
    ...credential.headers,
    ...(config?.api === "anthropic-messages" ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  return {
    apiKey,
    baseUrl: config?.base_url ?? credential.baseUrl,
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

/** One request's authorization snapshot. Never share decrypted credentials between requests. */
export function createEmbeddedPlatform<T>(options: StrictGatewayOptions<T>) {
  async function resolve(apiKey: string, id: string) {
    const result = options.resolveGrant({ token: apiKey });
    const grant = "then" in result ? await result : result;
    // Copy all access decisions before the first vault lookup. Context is an
    // opaque application handle and must pass through by identity.
    const { context, organizationId } = grant;
    const models = grant.models.map(target => ({ ...target }));
    const provider = grant.provider && { provider: grant.provider.provider, credentialId: grant.provider.credentialId };
    const distinct = new Set(models.map(m => m.model));
    if (provider ? models.length !== 0 || !provider.provider.trim() : !models.length || distinct.size !== models.length) {
      throw new HttpError(401, "Expected distinct models or one provider.", "invalid_api_key");
    }
    const credentials = new Map<string, EmbeddedCredential>();
    const auth = new Map<string, ProviderCredential>();
    const unlisted = new Map<string, string | undefined>();
    const router: ResolvedRouter = {
      router_id: options.routerId, organization_id: organizationId, api_key_id: id,
      attributed_user_id: null, enabled_models: models.map(m => m.model), provider_keys: {},
      ...(options.primaryRetries === undefined ? {} : { primary_retries: options.primaryRetries }),
      strict: true, autorouting_enabled: false, ...(provider ? { strict_providers: [provider.provider] } : {}),
      lease_context_enabled: false, zdr: false,
    };
    for (const target of provider ? [provider] : models) {
      const { credentialId } = target;
      if (!credentialId?.trim()) throw new HttpError(401, "Missing credential ID.", "invalid_api_key");
      const credential = credentials.get(credentialId) ?? structuredClone(await options.credential(context, credentialId));
      credentials.set(credentialId, credential);
      const name = "model" in target ? target.model : target.provider;
      let endpoint: ResolvedRouterModelConfig | undefined;
      if ("model" in target) {
        const { model, thinking } = target;
        let config = structuredClone(options.modelConfig?.(model));
        if (credential.kind === "custom") {
          if (model.startsWith("custom/") || !config) {
            endpoint = customModel(model, { ...target, baseUrl: credential.baseUrl });
            config ??= endpoint;
          }
          if (endpoint?.provider === "custom") unlisted.set(model, endpointProvider(credential.baseUrl));
        } else if (credential.kind === "dari") config ??= dariRouterModel(credential.baseUrl);
        const price = options.modelPrice?.(model) ?? (endpoint && endpoint.provider !== "custom"
          ? registeredModelPrice(model, endpoint.provider) : null);
        const pinned = thinking ?? endpoint?.default_thinking_level;
        if (config) (router.model_configs ??= {})[model] = pinned ? { ...config, default_thinking_level: pinned } : config;
        if (price) (router.model_prices ??= {})[model] = structuredClone(price);
        if (pinned) (router.model_thinking_levels ??= {})[model] = [pinned];
      }
      if (credential.kind === "amazon-bedrock" &&
          (provider?.provider ?? executionProviderForModel(router, name)) !== "amazon-bedrock") {
        throw new HttpError(401, "Bedrock credentials require a Bedrock target.", "invalid_api_key");
      }
      const resolved = authFor(credential, endpoint);
      if ("type" in resolved) router.provider_auth = { "amazon-bedrock": resolved };
      else auth.set(name, resolved);
    }
    if (router.provider_auth && [...credentials.values()].filter(c => c.kind === "amazon-bedrock").length > 1) {
      throw new HttpError(400, "Signed Bedrock models must share one credential.", "invalid_request_error");
    }
    return { id, context, router, auth, unlisted };
  }

  // This low-level adapter belongs to one request. Reserve it before the first await so
  // even accidental reuse cannot overwrite another caller's credentials or attribution.
  type Snapshot = Awaited<ReturnType<typeof resolve>>;
  let active: { id: string; pending: Promise<Snapshot>; value?: Snapshot } | undefined;
  async function snapshot(apiKey: string) {
    const id = createHash("sha256").update(apiKey).digest("base64url").slice(0, 22);
    if (active) {
      if (active.id !== id) throw new HttpError(401, "Conflicting request credential.", "invalid_api_key");
      return active.pending;
    }
    active = { id, pending: resolve(apiKey, id) };
    try {
      active.value = await active.pending;
      return active.value;
    } catch (error) {
      active = undefined;
      throw error;
    }
  }
  function recordAccounting({ summary, tags }: RequestAccounting) {
    const current = active?.value;
    if (!current || summary.api_key_id !== current.id) return;
    active = undefined;
    const { context, router, unlisted } = current;
    const model = summary.selected_model ?? router.enabled_models[0];
    try {
      if (model && unlisted.has(model) && summary.cost_source !== "provider") {
        const cost = summary.served_model ? options.servedModelCost?.(summary.served_model, {
          input: summary.input_tokens ?? 0, output: summary.output_tokens ?? 0,
          cacheRead: summary.cache_read_tokens ?? 0, cacheWrite: summary.cache_write_tokens ?? 0,
        }, unlisted.get(model)) : undefined;
        summary = { ...summary, total_cost_usd: cost ?? null, cost_source: cost === undefined ? null : "pricing" };
      }
      void Promise.resolve(options.onUsage(context, { summary, tags })).catch(error => options.onError(error));
    } catch (error) { options.onError(error); }
  }
  return {
    ...(options.providerFetch ? { providerFetch: options.providerFetch } : {}),
    async resolveRouter({ apiKey }: { apiKey: string }) { return structuredClone((await snapshot(apiKey)).router); },
    async resolveProviderCredential(request: ProviderCredentialRequest) {
      const { apiKey, model, organizationId, routerId, provider: requestedProvider } = request;
      const { auth, router } = await snapshot(apiKey);
      const provider = router.strict_providers?.[0];
      if (
        !(provider ? providerGrantsModel(provider, model) : router.enabled_models.includes(model)) ||
        organizationId !== router.organization_id ||
        routerId !== router.router_id ||
        requestedProvider !== executionProviderForModel(router, model)
      ) {
        throw new HttpError(401, `No credential for ${model}.`, "invalid_api_key");
      }
      const credential = auth.get(provider ?? model);
      if (credential !== undefined) return structuredClone(credential);
      // Signed Bedrock requests use the router's AWS auth, never a bearer key.
      if (requestedProvider === "amazon-bedrock" && router.provider_auth?.["amazon-bedrock"]) {
        return undefined;
      }
      throw new HttpError(401, `No credential for ${model}.`, "invalid_api_key");
    },
    async writePrefixState() {},
    async writePendingLease() {},
    async readSessionPin() { return null; },
    async writeSessionPin() {},
    async markSubscriptionUnavailable() { return false; },
    async recordUsage() { throw new Error("Embedded gateways require caller-supplied credentials."); },
    requestHistory: false,
    recordAccounting,
    recordRequest: recordAccounting,
    captureRequestError(error: unknown, context: RequestErrorContext) { options.onError(error, context); },
    captureOperationalError(error: unknown) { options.onError(error); },
  } satisfies GatewayPlatform;
}
