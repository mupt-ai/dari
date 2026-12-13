import { explicitModelId, LINK_CHILD_TOKEN_PREFIX, linkTokenModel } from "../protocol/input/router_model.js";
import type { LinkGrant, LinkPlan } from "./client.js";

/** A picker snapshot, not an authorization decision. Null client means any app. */
export type LinkModels = {
  models: { id: string; name?: string; client: string | null }[];
  prefixes: string[];
};

export function linkModelId(name: string): string {
  return explicitModelId(name) ?? name;
}

/** The name Dari receives for a Link call: the same rule a Link token applies,
 * so `dari/routing`, the Anthropic tier names and the Claude app's routing name
 * keep routing and every other name becomes `dari/model/<id>`. */
export function linkRequestName(id: string): string {
  return id.startsWith("dari/") ? id : linkTokenModel(LINK_CHILD_TOKEN_PREFIX, id);
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function planClient(plan: LinkPlan & { serves?: string }): string | null {
  // Older grants described a single-client plan as e.g. claude_code_only.
  return plan.client ?? (plan.serves?.endsWith("_only") ? plan.serves.slice(0, -5) : null);
}

/** Combine the grant's currently available models with every plan's offerings. */
export function linkModels(grant: Pick<LinkGrant, "models" | "plans">): LinkModels {
  const entries = new Map<string, LinkModels["models"][number]>();
  const prefixes = new Set<string>();
  const add = (models: LinkGrant["models"], client: string | null) => {
    for (const model of models) {
      const id = linkModelId(model.id);
      const existing = entries.get(id);
      const restriction = client ?? model.client ?? null;
      if (!existing) entries.set(id, { id, name: model.name, client: restriction });
      else {
        if (!existing.name) existing.name = model.name;
        if (!restriction) existing.client = null;
      }
    }
  };
  add(grant.models, null);
  for (const plan of grant.plans) {
    const client = planClient(plan);
    add(plan.models, client);
    if (!client && plan.model_prefix) prefixes.add(plan.model_prefix);
  }
  return { models: [...entries.values()], prefixes: [...prefixes] };
}

/** Exact membership, including gateway keys. A prefix alone isn't a model. */
export function linkedModel(served: LinkModels, name: string) {
  const id = linkModelId(name);
  const named = served.models.find((model) => model.id === id)
    ?? served.models.find((model) => sameId(model.id, id));
  if (named) return named;
  if (served.prefixes.some((prefix) => id.startsWith(prefix) && id.length > prefix.length)) {
    return { id, client: null };
  }
}

/** Resolve a provider's short name, preferring unrestricted plans. Qualified
 * names may fall back to the first gateway key. Unknown names go to Dari as-is. */
export function resolveLinkModel(served: LinkModels, name: string): string {
  const id = linkModelId(name);
  if (name.startsWith("dari/")) return id;
  const linked = linkedModel(served, id);
  if (linked) return linked.id;
  const matches = served.models.filter((model) => sameId(model.id.slice(model.id.indexOf("/") + 1), id));
  const match = matches.find((model) => !model.client) ?? matches[0];
  if (match) return match.id;
  return id.includes("/") && served.prefixes[0] ? served.prefixes[0] + id : id;
}
