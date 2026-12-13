import { catalogModelId, gatewayIds, type GatewayId } from "./gateway_metadata.js";
import type { ListedModel, ModelRegistry } from "./registry.js";

export interface GatewayRoutes {
  id: string;
  label: string;
  gateways: Partial<Record<GatewayId, string>>;
}

/** Merge in listing order, followed by unlisted reference models. Match exact routes first,
 * then unambiguous vendor/name pairs. Keep per-gateway metadata for reasoning and limits. */
export function mergeGatewayModels(registry: ModelRegistry, reference: readonly GatewayRoutes[] = []) {
  type Merged = GatewayRoutes & { listings: Map<GatewayId, ListedModel> };
  const curated = new Map<string, Merged>();
  for (const model of reference) {
    const gateways = { ...model.gateways };
    for (const gateway of gatewayIds) {
      const route = gateways[gateway];
      if (route && !registry.gatewayServes(gateway, route)) delete gateways[gateway];
    }
    curated.set(model.id, { ...model, gateways, listings: new Map() });
  }
  const merged = new Map<string, Merged>();
  /** Catalog ids by name, for a model a later gateway lists under an id of its own. */
  const named = new Map<string, string[]>();
  for (const [id, model] of curated) addName(named, model.label, id);
  for (const gateway of gatewayIds) {
    const listed = registry.listedModels(gateway);
    const exact = new Set(listed.map((entry) => catalogModelId(gateway, entry.id)));
    // A vendor's name, as this gateway lists it: "mistralai/mistral large 4".
    const vendorName = (entry: ListedModel) =>
      `${catalogModelId(gateway, entry.id).split("/")[0]}/${nameKey(entry.label)}`;
    const names = new Map<string, number>();
    for (const entry of listed) names.set(vendorName(entry), (names.get(vendorName(entry)) ?? 0) + 1);
    // A curated model's route here, by the id this gateway gives it. A vendor alias can read that
    // id as another catalog id: Vercel's meta is OpenRouter's meta-llama, but its Muse is meta's.
    const routed = new Map(
      [...curated, ...merged].flatMap(([key, model]) => {
        const route = model.gateways?.[gateway];
        return route ? [[route, key] as const] : [];
      }),
    );
    for (const entry of listed) {
      let id = catalogModelId(gateway, entry.id);
      const claimed = routed.get(entry.id);
      if (!merged.has(id) && !curated.has(id) && claimed) id = claimed;
      // A name stands for one model only where it is unambiguous: this gateway lists the vendor's
      // name once, and exactly one other model of that vendor and name, which this gateway does
      // not list by id, awaits a route here. Otherwise listing order would pick the pair.
      else if (!merged.has(id) && !curated.has(id) && names.get(vendorName(entry)) === 1) {
        const entryVendors = vendors({ [gateway]: entry.id });
        const [twin, ...others] = (named.get(nameKey(entry.label)) ?? []).filter((candidate) => {
          const routes = (merged.get(candidate) ?? curated.get(candidate))?.gateways ?? {};
          return (
            !routes[gateway] &&
            !exact.has(candidate) &&
            [...vendors(routes)].some((vendor) => entryVendors.has(vendor))
          );
        });
        if (twin && others.length === 0) id = twin;
      }
      const known = merged.get(id) ?? curated.get(id);
      const model: Merged = known ?? { id, label: entry.label, gateways: {}, listings: new Map() };
      model.gateways[gateway] = entry.id;
      model.listings.set(gateway, entry);
      if (!known) addName(named, entry.label, id);
      curated.delete(id);
      merged.set(id, model);
    }
  }
  return [...merged.values(), ...curated.values()];
}

/** A name as gateways spell it either way: "Qwen3-14B" is "Qwen3 14B". */
function nameKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim();
}

function addName(named: Map<string, string[]>, label: string, id: string): void {
  const key = nameKey(label);
  named.set(key, [...(named.get(key) ?? []), id]);
}

/**
 * The vendors a model's gateway ids name, as each gateway spells them and as the catalog does:
 * a vendor alias can stand for more than one of OpenRouter's vendors ("meta" and "meta-llama").
 */
function vendors(routes: Partial<Record<GatewayId, string>>): Set<string> {
  return new Set(
    Object.entries(routes).flatMap(([gateway, id]) =>
      [id, catalogModelId(gateway as GatewayId, id)].map((name) => name.split("/")[0] ?? ""),
    ),
  );
}
