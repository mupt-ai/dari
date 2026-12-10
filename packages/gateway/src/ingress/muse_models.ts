import { bearerToken } from "../http/auth.js";
import { errorResponse } from "../http/errors.js";
import { parseRequestCredentials } from "../link/kept_credentials.js";
import { gatewayPlatform } from "../platform/platform.js";
import { resolveRouter } from "../strategies/routing.js";
import { listedContextWindow } from "../models/context_limits.js";
import type { ResolvedRouter } from "../types.js";

/**
 * Muse Code fetches its model list from its base URL's origin
 * (`/muse-code/models`) before its first request. A list of only the router's
 * models lets Muse Code pick from them and start on the first; `dari/routing`
 * leads it only on the Autorouting plan. Muse Code compacts against the
 * context limit each entry states in its `muse-code` metadata.
 */
export function museCodeModelsResponse(
  router: Pick<ResolvedRouter, "enabled_models" | "model_configs" | "allow_long_context" | "autorouting_enabled" | "routing_listed">,
): Record<string, unknown> {
  const entries = [
    ...(router.autorouting_enabled === false || router.routing_listed === false
      ? []
      : [{ id: "dari/routing", label: "Dari Routing", models: router.enabled_models }]),
    ...router.enabled_models.map((model) => ({ id: `dari/model/${model}`, label: model, models: [model] })),
  ];
  return {
    data: entries.map((entry, index) => ({
      id: entry.id,
      display_label: entry.label,
      is_default: index === 0,
      metadata: { "muse-code": { limit: { context: listedContextWindow(router, entry.models) } } },
    })),
  };
}

export async function handleMuseCodeModels(request: Request, routerId: string): Promise<Response> {
  try {
    // Only Muse Code fetches this list, so its plans apply even without a Meta key.
    const apiKey = bearerToken(request.headers);
    const approval = gatewayPlatform().link?.approval;
    const linkCredentials = parseRequestCredentials(
      request.headers,
      apiKey,
      approval?.sessionSecret ? () => approval.sessionSecret() : undefined,
    );
    const router = await resolveRouter({
      routerId,
      apiKey,
      clientHarness: "muse_code",
      ...(linkCredentials === undefined ? {} : { linkCredentials }),
    });
    return Response.json(museCodeModelsResponse(router), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
