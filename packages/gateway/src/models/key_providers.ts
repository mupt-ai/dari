import { getBuiltinProviders } from "@mupt-ai/pi-ai/providers/all";
import { providerForModel } from "@mupt-ai/dari-router/policy-engine";

import { CANONICAL_MODELS } from "./canonical.js";
import { gatewayIds } from "./gateway_metadata.js";
import { gatewayFor } from "./gateways.js";

export type ApiKeyProvider = { id: string; name: string };

/**
 * Whose API key a user can add: each provider with
 * catalog models the gateway can call with a key, named for the models'
 * maker, then the gateways.
 */
export const API_KEY_PROVIDERS: readonly ApiKeyProvider[] = [
  ...[...new Map(CANONICAL_MODELS.map((model) => [providerForModel(model.id), model.maker]))]
    .filter(([provider]) => (getBuiltinProviders() as readonly string[]).includes(provider))
    .map(([provider, name]) => ({ id: provider, name })),
  ...gatewayIds.map((gateway) => ({ id: gateway, name: gatewayFor(gateway)!.label })),
];

/** What a provider is called where a user's key for it is shown: "OpenRouter". */
export function apiKeyProviderName(provider: string): string {
  return API_KEY_PROVIDERS.find((candidate) => candidate.id === provider)?.name ?? provider;
}
