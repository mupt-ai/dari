interface Gateway {
  readonly label: string;
  readonly baseUrl: string;
  /** The variable its key travels under, for Pi. */
  readonly keyVariable: string;
  /**
   * Vendors it spells differently from the catalog, which spells them as OpenRouter does: its
   * spelling to the catalog's ("zai" to "z-ai").
   */
  readonly vendorAliases?: Readonly<Record<string, string>>;
  /** The page describing a model, by the gateway's id for it. */
  modelPage(id: string): string;
}

/** Gateways in the order the model picker merges their models. */
export const gateways = {
  openrouter: {
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    keyVariable: "OPENROUTER_API_KEY",
    modelPage: (id) => `https://openrouter.ai/${id}`,
  },
  "vercel-ai-gateway": {
    label: "Vercel AI Gateway",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    keyVariable: "AI_GATEWAY_API_KEY",
    vendorAliases: {
      alibaba: "qwen",
      bytedance: "bytedance-seed",
      meta: "meta-llama",
      mistral: "mistralai",
      spacexai: "x-ai",
      zai: "z-ai",
    },
    // Model pages drop the vendor: /ai-gateway/models/glm-5.3.
    modelPage: (id) => `https://vercel.com/ai-gateway/models/${id.slice(id.indexOf("/") + 1)}`,
  },
} as const satisfies Record<string, Gateway>;
export type GatewayId = keyof typeof gateways;
export const gatewayIds: readonly GatewayId[] = Object.keys(gateways) as GatewayId[];

export function isGateway(provider: string | undefined): provider is GatewayId {
  return provider !== undefined && Object.hasOwn(gateways, provider);
}

/** The catalog's id for the model a gateway names `id`. */
export function catalogModelId(gateway: GatewayId, id: string): string {
  const { vendorAliases = {} }: Gateway = gateways[gateway];
  return respell(id, (vendor) => (Object.hasOwn(vendorAliases, vendor) ? vendorAliases[vendor] : undefined));
}

/** The gateway's id for the catalog's model `id`. */
export function gatewayModelId(gateway: GatewayId, id: string): string {
  const { vendorAliases = {} }: Gateway = gateways[gateway];
  const aliases = Object.entries(vendorAliases);
  return respell(id, (vendor) => aliases.find(([, catalog]) => catalog === vendor)?.[0]);
}

function respell(id: string, alias: (vendor: string) => string | undefined): string {
  const slash = id.indexOf("/");
  const vendor = slash > 0 ? alias(id.slice(0, slash)) : undefined;
  return vendor ? `${vendor}${id.slice(slash)}` : id;
}

/**
 * The variable a model provider's API key travels under, for Pi and a harness that calls its
 * provider directly. OpenAI-compatible providers (OpenAI, custom endpoints) share OPENAI_API_KEY.
 */
export function modelApiKeyVariable(provider: string): string {
  if (isGateway(provider)) return gateways[provider].keyVariable;
  if (provider === "meta") return "META_API_KEY";
  return provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
}

export const BEDROCK = "amazon-bedrock";

export const bedrockVendors: Readonly<Record<string, string>> = { "z-ai": "zai", "meta-llama": "meta" };
/** The geography a cross-region inference profile's id leads with (`us.`, `global.`). */
const PROFILE = /^(global|us|us-gov|eu|apac|au|jp|in|ca)\./;

/** The catalog vendor of a Bedrock model id: `global.anthropic.claude-opus-5-5` is anthropic. */
export function bedrockVendor(id: string): string {
  const [vendor = ""] = id
    .replace(/^amazon-bedrock\//, "")
    .replace(PROFILE, "")
    .split(".");
  return Object.entries(bedrockVendors).find(([, spelled]) => spelled === vendor)?.[0] ?? vendor;
}
