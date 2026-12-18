/* Anthropic-compatible model discovery. Claude Desktop, Cowork, and other
   Anthropic-SDK gateway clients list models before first use and parse the
   Anthropic list shape ({data: [{type: "model", ...}]}), not the Codex
   catalog shape. Discovery advertises the tier synonyms from router_model.ts —
   the only ids such clients accept as usable (verified in-app: `dari/routing`
   is rejected, bare tier names classify). Fixed created_at keeps the response
   byte-stable. */

import { ANTHROPIC_ROUTER_MODEL_TIERS } from "../protocol/input/router_model.js";

const ROUTER_MODEL_CREATED_AT = "2026-01-01T00:00:00Z";

const tierLabel = (tier: string) =>
  `Dari Routing (${tier[0].toUpperCase()}${tier.slice(1)} tier)`;

export function anthropicModelsResponse(): Record<string, unknown> {
  return anthropicModelList(ANTHROPIC_ROUTER_MODEL_TIERS.map((tier) => ({ id: tier, displayName: tierLabel(tier) })));
}

// The Anthropic list shape for these models.
export function anthropicModelList(models: readonly { id: string; displayName: string }[]): Record<string, unknown> {
  return {
    data: models.map(({ id, displayName }) => ({
      type: "model",
      id,
      display_name: displayName,
      created_at: ROUTER_MODEL_CREATED_AT,
    })),
    first_id: models[0]?.id ?? null,
    last_id: models.at(-1)?.id ?? null,
    has_more: false,
  };
}
