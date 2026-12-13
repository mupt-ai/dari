import { gateways, gatewayIds, isGateway, type GatewayId } from "./gateway_metadata.js";
import { isRecord } from "@mupt-ai/dari-router/policy-engine";

// Gateways are the other kind of execution provider next to model providers:
// marketplaces that serve many owners' models behind one key and
// owner-prefixed ids ("openai/gpt-6-astra"). Mirrors the hosted Dari model
// catalog's gateways; keep the two in sync when adding a gateway.
//
// Every gateway speaks OpenAI chat completions with the nested
// `reasoning: { effort }` object and translates it for the upstream it picks,
// so the gateway's dialect, not the model's native one, decides the wire
// format. Gateways differ in endpoint and in the request fields that steer
// their routing.
export type Gateway = {
  label: string;
  baseUrl: string;
  // Pi compat that replaces model-level wire-format overrides.
  compat: Record<string, unknown>;
  // Routing fields merged into every request body; `zdr` restricts upstream
  // routing to zero-data-retention providers.
  requestFields(options: { zdr: boolean }): Record<string, unknown>;
};

// Keep wire behavior server-side; picker metadata and catalog URLs are shared.
const GATEWAYS: Record<GatewayId, Gateway> = {
  openrouter: {
    ...gateways.openrouter,
    compat: { thinkingFormat: "openrouter" },
    requestFields: ({ zdr }) =>
      zdr ? { provider: { data_collection: "deny", zdr: true } } : {},
  },
  // https://vercel.com/docs/ai-gateway/models-and-providers/provider-options
  "vercel-ai-gateway": {
    ...gateways["vercel-ai-gateway"],
    // Pi detects OpenRouter's role, caching, and session conventions from its
    // URL but not Vercel's: the system role reaches every upstream, and
    // x-session-affinity keeps prompt-cache locality.
    compat: {
      thinkingFormat: "openrouter",
      supportsDeveloperRole: false,
      sendSessionAffinityHeaders: true,
      sessionAffinityFormat: "openai",
    },
    // Vercel passes requests through untouched unless asked to place the
    // cache breakpoints Anthropic models need.
    requestFields: ({ zdr }) => ({
      providerOptions: {
        gateway: { caching: "auto", ...(zdr ? { zeroDataRetention: true } : {}) },
      },
    }),
  },
};

/** The gateways a Dari Link user can add an API key for. */
export const LINK_KEY_GATEWAYS: readonly string[] = gatewayIds;

/** A gateway's model by its full id, `<gateway>/<model>`. */
export function isGatewayModel(name: string): boolean {
  const slash = name.indexOf("/");
  return slash > 0 && slash < name.length - 1 && gatewayFor(name.slice(0, slash)) !== undefined;
}

export function gatewayFor(provider: unknown): Gateway | undefined {
  const id = typeof provider === "string" ? provider.toLowerCase() : undefined;
  return isGateway(id) ? GATEWAYS[id] : undefined;
}

/** Deep-merges gateway routing fields into a provider request body. */
export function payloadWithGatewayFields(
  payload: Record<string, unknown>,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...payload };
  for (const [key, value] of Object.entries(fields)) {
    const current = merged[key];
    merged[key] = isRecord(current) && isRecord(value)
      ? payloadWithGatewayFields(current, value)
      : value;
  }
  return merged;
}
