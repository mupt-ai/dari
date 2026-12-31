import type { ResolvedRouter, ResolvedRouterModelConfig } from "../types.js";
import { catalogContextLimits } from "./canonical.js";

const DEFAULT_LISTED_CONTEXT_WINDOW = 128_000;

/**
 * The context window a model list states for an entry that `models` serve:
 * the largest prompt any of them takes. Coding agents compact against it.
 */
export function listedContextWindow(
  router: Pick<ResolvedRouter, "model_configs" | "long_context_models">,
  models: readonly string[],
): number {
  const windows = models.map((model) => {
    const config = router.model_configs?.[model];
    // A self-hosted gateway's configs state no limits, and a model its own
    // provider serves there has no config: the catalog's limits apply.
    const limits = config?.context_window == null && config?.standard_context_limit == null
      ? catalogContextLimits(model, config?.provider)
      : config;
    const configured = effectiveContextWindow(limits, router.long_context_models?.includes(model));
    return typeof configured === "number" && Number.isFinite(configured) && configured > 0
      ? Math.floor(configured)
      : DEFAULT_LISTED_CONTEXT_WINDOW;
  });
  return windows.length > 0 ? Math.max(...windows) : DEFAULT_LISTED_CONTEXT_WINDOW;
}

export function effectiveContextWindow(
  config: Pick<ResolvedRouterModelConfig, "context_window" | "standard_context_limit"> | undefined,
  allowLongContext = false,
): number | null {
  const window = config?.context_window;
  const limit = config?.standard_context_limit;
  if (allowLongContext || limit == null) return window ?? null;
  return Math.min(window ?? limit, limit);
}
