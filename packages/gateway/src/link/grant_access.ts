import type { InteractionRequest } from "../interaction/types.js";
import { linkGrantError, modelNotServed, noSuchModel } from "./errors.js";
import { CANONICAL_MODELS } from "../models/canonical.js";
import { isGatewayModel } from "../models/gateways.js";
import { explicitModelId, explicitModelSlug } from "../protocol/input/router_model.js";
import { modelMetadataLookup } from "../providers/pi.js";
import type { ProviderCredential, ResolvedRouter } from "../types.js";

/* A Dari Link token is served exactly what its request names, never a
   substitute. `dari/routing` chooses among the router's models the grant
   serves. A named model (`dari/model/<id>`; the ingress names every other
   model a link token asks for this way, see `linkTokenModel`) is the catalog
   model it names, by its full id, its bare id, or a dated snapshot of it. It
   is served as that model when a granted plan serves it, at any level the
   model supports, with the client's own thinking settings and no level chosen
   for it; otherwise the request fails with the reason. A grant with an API
   key for a gateway (OpenRouter, Vercel AI Gateway) is also served any model
   of that gateway by its full id, `openrouter/<id>`, which no catalog lists. A
   child token serves only its models, each at its pinned thinking level when
   it has one. */
export function linkGrantAccess(
  credentials: ResolvedRouter,
  interaction: InteractionRequest,
): { credentials: ResolvedRouter; interaction: InteractionRequest } {
  if (!credentials.link_grant_id) return { credentials, interaction };
  assertGrantCredentials(credentials);
  const pins = credentials.link_pins ?? null;
  const name = explicitModelId(interaction.model);
  // The grant's own models first; a catalog model it does not serve still
  // names the reason it cannot.
  // A gateway's model is named by its full id, which starts with the gateway.
  const gateway = name?.toLowerCase().split("/")[0];
  const viaGateway = gateway !== undefined && credentials.link_key_gateways !== undefined && Object.hasOwn(credentials.link_key_gateways, gateway);
  const named = name === null
    ? null
    : catalogModelFor(name, credentials.link_models ?? [])
      ?? catalogModelFor(name, CANONICAL_MODELS.map((model) => model.id))
      ?? (viaGateway ? name.toLowerCase() : null);
  if (name !== null && named === null) {
    // A gateway's model whose key the grant cannot use now says why.
    throw isGatewayModel(name) ? modelNotServed(credentials, name) : noSuchModel(name);
  }
  // Link aliases must not replace the exact model a strict grant pinned.
  if (credentials.strict && named !== name) {
    throw linkGrantError("model_not_granted", "A strict grant requires the exact Link model ID.");
  }
  const pin = pins === null ? null : pins.find((candidate) => candidate.model === named) ?? null;
  if (pins !== null && pin === null) {
    throw linkGrantError(
      "model_not_granted",
      `This Dari Link child token serves only ${pins.map((candidate) => `'${explicitModelSlug(candidate.model)}'`).join(", ")}.`,
    );
  }
  if (named === null) {
    if (credentials.enabled_models.length > 0) return { credentials, interaction };
    throw linkGrantError(
      "model_not_granted",
      "No subscription this Dari Link grant may use serves a model its router lists. Name one of the grant's models as 'dari/model/<id>'; GET /v1/link/grant lists them.",
    );
  }
  if (!credentials.link_models?.includes(named) && !viaGateway) throw modelNotServed(credentials, named);
  // The router's own choice of thinking levels narrows only what it routes.
  const { [named]: _routed, ...thinkingLevels } = credentials.model_thinking_levels ?? {};
  const endpoint = viaGateway ? credentials.link_key_gateways![gateway!] : null;
  return {
    credentials: {
      ...credentials,
      enabled_models: [...new Set([...credentials.enabled_models, named])],
      model_thinking_levels: thinkingLevels,
      // A gateway the platform points elsewhere is called there.
      ...(endpoint == null
        ? {}
        : {
            model_configs: {
              ...credentials.model_configs,
              [named]: { provider: gateway!, native_model_id: named.slice(gateway!.length + 1), ...endpoint, cost: { input: 0, output: 0 } },
            },
          }),
    },
    interaction: {
      ...interaction,
      model: explicitModelSlug(named),
      reasoning: pin?.thinking
        ? { effort: pin.thinking, enabled: pin.thinking !== "off", clientOnly: true }
        : clientReasoning(credentials, named, interaction.reasoning),
    },
  };
}

// Neither primary nor retry credentials may use managed credits or ambient
// router auth. Link attributes each key and plan to a granted credential.
function assertGrantCredentials(credentials: ResolvedRouter) {
  const ids = credentials.link_key_credential_ids ?? {};
  const invalidPlan = (plan: ProviderCredential) => plan.managed || !plan.subscription || !plan.credentialId;
  if (
    Object.keys(credentials.managed_keys ?? {}).length ||
    Object.keys(credentials.provider_auth ?? {}).length ||
    Object.values(credentials.provider_key_sources ?? {}).includes("managed") ||
    Object.keys(credentials.provider_keys ?? {}).some((provider) => !Object.hasOwn(ids, provider) || !ids[provider]) ||
    Object.values(credentials.provider_credentials ?? {}).some(invalidPlan) ||
    Object.values(credentials.model_fallbacks ?? {}).some((list) =>
      list.some((entry) => entry.managed || (entry.device && invalidPlan(entry.device))))
  ) {
    throw linkGrantError("model_not_granted", "Dari Link requires a granted plan or API key.");
  }
}

// The client's own thinking settings. Anthropic takes `thinking: disabled` on
// every model, so a model with no "off" level is still served it exactly
// rather than refused.
function clientReasoning(
  credentials: ResolvedRouter,
  model: string,
  reasoning: InteractionRequest["reasoning"],
): NonNullable<InteractionRequest["reasoning"]> {
  if (reasoning?.enabled === false && reasoning.effort === "off") {
    const metadata = modelMetadataLookup(credentials.model_configs)(model);
    if (metadata.model.api === "anthropic-messages" && !metadata.supportedThinkingLevels.includes("off")) {
      return { enabled: false, clientOnly: true };
    }
  }
  return { ...reasoning, clientOnly: true };
}

// A snapshot date: Anthropic's `-20251001`, OpenAI's `-2025-08-07`.
const SNAPSHOT_DATE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/* The model id in `models` a name means: the id itself, the one id it is the
   bare form of (`claude-haiku-4-5` is `anthropic/claude-haiku-4-5`), or either
   of those for a dated snapshot of it. A name two models share means neither.
   Names match in any case and answer the catalog's own id: some ids carry
   capitals (`deepseek-ai/DeepSeek-V4.1-Flash-1017`), which a lowercased name
   would never equal. */
export function catalogModelFor(name: string, models: readonly string[]): string | null {
  const lower = models.map((id) => id.toLowerCase());
  for (const candidate of new Set([name.toLowerCase(), name.toLowerCase().replace(SNAPSHOT_DATE, "")])) {
    const exact = lower.indexOf(candidate);
    if (exact >= 0) return models[exact]!;
    const matches = models.filter((_, i) => lower[i]!.endsWith(`/${candidate}`));
    if (matches.length === 1) return matches[0]!;
  }
  return null;
}
