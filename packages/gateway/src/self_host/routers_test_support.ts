import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { routerSpecYaml } from "./config.js";
import { RouterSpecStore, storedSpec, type StoredRouterSpec } from "./router_specs.js";

/** Router spec files by router id, each spec named after its id unless it names itself. */
export function routerSpecFiles(specs: Record<string, Record<string, unknown>>): Map<string, StoredRouterSpec> {
  return new Map(Object.entries(specs).map(([id, spec]) => [id, storedSpec(id, routerSpecYaml({ name: id, ...spec }))]));
}

/** A gateway's routers, served from these spec files. */
export function testRouters(
  specs: Record<string, Record<string, unknown>> = {},
  db: Database = new Database(":memory:"),
): RouterSpecStore {
  return new RouterSpecStore(db, routerSpecFiles(specs));
}

/** Write each spec as `<dir>/<id>.yaml`, for a gateway to read at startup. */
export function writeRouterSpecs(dir: string, specs: Record<string, Record<string, unknown>>): void {
  mkdirSync(dir, { recursive: true });
  for (const [id, spec] of routerSpecFiles(specs)) writeFileSync(join(dir, `${id}.yaml`), spec.text);
}
