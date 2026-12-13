import { getBuiltinModels, getBuiltinProviders } from "@mupt-ai/pi-ai/providers/all";
import { HttpError } from "../http/errors.js";
import { explicitModelId } from "../protocol/input/router_model.js";
import type { ResolvedRouter } from "../types.js";
import { modelNotEnabled, strictModelRequired } from "./explicit_model.js";

export function providerGrantsModel(provider: string, model: string): boolean {
  if (!(getBuiltinProviders() as readonly string[]).includes(provider)) {
    throw new HttpError(400, `Unknown strict provider '${provider}'.`, "unknown_provider");
  }
  return getBuiltinModels(provider as never).some(entry => model === `${provider}/${entry.id}`);
}

// A strict request has one candidate before credential resolution. Detach
// its settings and authorized fallbacks from the platform's mutable router.
export function strictProviderAccess(
  credentials: ResolvedRouter,
  model: string | undefined,
): { credentials: ResolvedRouter; refused?: boolean } {
  if (credentials.strict !== true) return { credentials };
  const requested = explicitModelId(model);
  const allowed = requested !== null && (credentials.enabled_models.includes(requested) ||
    credentials.strict_providers?.some(provider => providerGrantsModel(provider, requested)));
  if (!allowed) {
    // Named grants have a routing context. Keep it for strictModelDecision
    // to report a selector_error, without resolving any provider credential.
    if (credentials.enabled_models.length && !credentials.link_grant_id) {
      return { credentials: structuredClone(credentials), refused: true };
    }
    throw requested === null ? strictModelRequired() : modelNotEnabled(requested);
  }
  return { credentials: structuredClone({ ...credentials, enabled_models: [requested] }) };
}
