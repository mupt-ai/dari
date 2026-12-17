import { HttpError } from "../http/errors.js";
import { credentialsServedBy, executionTarget } from "../models/execution_provider.js";
import { captureOperationalError } from "../observability/errors.js";
import { gatewayPlatform, type NextSubscription, type NextSubscriptionRequest } from "../platform/platform.js";
import type { ModelFallback, ProviderCredential, ResolvedRouter } from "../types.js";
import { deviceCallUndelivered } from "./hosted_refusal.js";
import type { ProviderExecution } from "./provider_call.js";

// Recheck the actual credential, not just the model the selector chose. A
// connected gateway delegates both key and managed sources using a Dari key.
export function assertCredentialAllowed(candidate: Pick<ProviderExecution, "providerKeySource" | "target" | "sources" | "linkGrantId">): void {
  const { providerKeySource, target, sources, linkGrantId } = candidate;
  const source = providerKeySource === "subscription" ? "plan" : providerKeySource === "user" ? "key" : "managed";
  const delegated = target === "gateway" && source === "key" && sources?.includes("managed");
  if ((linkGrantId && source === "managed") || (sources && !sources.includes(source) && !delegated)) {
    throw new HttpError(403, "This credential source is not allowed for the model.", "credential_source_denied");
  }
}

// Both a rotation within a plan kind and a fallback to another kind use the
// platform's current, grant-scoped selection. A lookup failure is not a reason
// to broaden the search or obscure the original provider failure.
export async function lookupSubscription(request: NextSubscriptionRequest): Promise<NextSubscription | undefined> {
  try {
    return await gatewayPlatform().nextSubscription?.(request);
  } catch (error) {
    captureOperationalError(error, { code: "next_subscription_lookup_failed" });
    return undefined;
  }
}

export async function fallbackCredentials(
  credentials: ResolvedRouter,
  model: string,
  conversationId: string,
  fallback: ModelFallback,
  failure: Record<string, unknown>,
): Promise<ResolvedRouter | undefined> {
  if (credentials.checkLinkPlan) return undefined;
  const { config, subscription, device, managed } = fallback;
  if (!subscription && credentials.credit_exhausted) return undefined;
  if (subscription && credentials.model_sources?.[model]?.includes("plan") === false) return undefined;
  let supplied: ProviderCredential | undefined;
  if (device) {
    // A second computer is safe only before delivery to the first one.
    if (!deviceCallUndelivered(failure) || !subscription || device.subscription !== subscription || managed) return undefined;
    const target = executionTarget(config.provider, config);
    if (target !== "device" && target !== "gateway") return undefined;
    supplied = device;
  } else if (subscription) {
    const userId = credentials.attributed_user_id;
    // A strict router serves only plans supplied up front. Never send a
    // provider token to a relay or to another gateway.
    if (!userId || credentials.strict || managed || executionTarget(config.provider, config) !== "provider") return undefined;
    const next = await lookupSubscription({
      userId,
      provider: config.provider,
      model,
      conversationId,
      ...(credentials.link_grant_id ? { linkGrantId: credentials.link_grant_id } : {}),
    });
    if (!next) return undefined;
    supplied = { ...next, subscription };
  } else if (managed) {
    const apiKey = credentials.managed_keys?.[config.provider];
    if (!apiKey) return undefined;
    supplied = { apiKey, managed: true };
  }
  // Without a supplied credential use the router's own key or AWS auth.
  return credentialsServedBy(credentials, model, config, supplied);
}
