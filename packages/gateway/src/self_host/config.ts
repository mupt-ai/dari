import { isRecord } from "@mupt-ai/dari-router/policy-engine";

import { DEVICE_PLAN_KINDS } from "../models/subscriptions.js";
import type { SubscriptionKind } from "../types.js";
import type { ModelInput, ProviderEndpointConfig } from "../sdk/router/resolve.js";

/**
 * The self-hosted gateway's configuration file (YAML or JSON):
 *
 * ```yaml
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
  // Calls one account of each kind of plan serves at once, for the kinds
  // named (GatewayPlatform.planConcurrency).
  planConcurrency?: Partial<Record<SubscriptionKind, number>>;
};

export const ROUTER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9.-]*$/;

export const DEFAULT_GATEWAY_CONFIG: GatewayConfig = { providers: {} };

// The router served as `default` until a spec of that id is saved or read.
// A model is served once its provider has a credential (a connected
// subscription or the provider's API key); dari/routing without Auto Routing
// serves the first available one.
export const DEFAULT_ROUTER_SPEC = `name: Default
main:
  - models:
      - anthropic/claude-sonnet-5-6
      - anthropic/claude-opus-5-6
      - anthropic/claude-fable-5-2
      - anthropic/claude-haiku-5-5
      - openai/gpt-6.2-sol
      - openai/gpt-6.1-terra
    sources:
      - plan
      - key
`;

export async function loadGatewayConfig(path: string | undefined): Promise<GatewayConfig> {
  if (path === undefined) return DEFAULT_GATEWAY_CONFIG;
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`Gateway config not found at ${path}.`);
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


// Configured endpoints read their own key variable, or send a placeholder
// when they take none; known providers use their standard variable.
export async function configuredProviderApiKey(
  deps: {
    config: GatewayConfig;
    providerApiKey: (provider: string) => Promise<string | undefined>;
    env: Record<string, string | undefined>;
  },
  provider: string,
): Promise<string | undefined> {
  const endpoint = deps.config.providers[provider];
  if (endpoint === undefined) return (await deps.providerApiKey(provider))?.trim() || undefined;
  if (endpoint.apiKeyEnv === undefined) return "no-key";
  return deps.env[endpoint.apiKeyEnv]?.trim() || undefined;
}
