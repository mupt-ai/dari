import { parseRouterSpec, type RouterConfig } from "../../router_spec.js";

/** The routers of these specs, by id, as a gateway platform looks them up. */
export function routerLookup(specs: Record<string, Record<string, unknown>>): (routerId: string) => RouterConfig | undefined {
  const routers = new Map(Object.entries(specs).map(([id, spec]) => [id, parseRouterSpec({ name: id, ...spec }).router]));
  return (routerId) => routers.get(routerId);
}

/** Routing memory that remembers nothing, for platforms whose test never reads it back. */
export const noRoutingMemory = {
  prefixes: { hits: () => [], write() {}, writePendingLease() {} },
  sessionPins: { read: () => null, write() {} },
};
