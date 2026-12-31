/**
 * The gateway's routers, each a router spec (see parseRouterSpec): those saved
 * through the gateway's API, which the Dari CLI pushes, then those read at
 * startup from spec files, then for `default` the built-in DEFAULT_ROUTER_SPEC.
 * Saved specs live in SQLite, so a change needs no restart.
 */
import type { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { errorResponse, HttpError } from "../http/errors.js";
import { DEFAULT_ROUTER_ALIAS } from "../platform/routing_contract.js";
import { parseRouterSpec, routerSpecFor, type RouterConfig, type RouterSpec } from "../router_spec.js";
import { DEFAULT_ROUTER_SPEC, ROUTER_ID_PATTERN } from "./config.js";

// A spec as written: its YAML text, kept so it reads back as it was sent.
export type StoredRouterSpec = RouterSpec & { text: string };

// Where a served spec comes from: saved through the API, a spec file, or the
// built-in default router.
export type RouterSource = "saved" | "file" | "default";

const DEFAULT_ROUTER = storedSpec(DEFAULT_ROUTER_SPEC);

export class RouterSpecStore {
  private readonly saved = new Map<string, StoredRouterSpec>();

  constructor(
    private readonly db: Database,
    // Specs from files, which the API cannot change.
    readonly files: ReadonlyMap<string, StoredRouterSpec> = new Map(),
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS router_specs (
      router_id TEXT PRIMARY KEY,
      spec TEXT NOT NULL
    )`);
    const rows = db.query<{ router_id: string; spec: string }, []>("SELECT router_id, spec FROM router_specs").all();
    for (const row of rows) {
      try {
        this.saved.set(row.router_id, storedSpec(row.spec));
      } catch (error) {
        // A spec this version no longer accepts is not served; saving it again
        // with a fix serves it.
        console.warn(
          "dari-gateway saved router spec is not served",
          JSON.stringify({ router: row.router_id, error: error instanceof Error ? error.message : String(error) }),
        );
      }
    }
  }

  /** The spec served for a router id: a saved one, else a file's, else the built-in default. */
  get(routerId: string): (StoredRouterSpec & { source: RouterSource }) | undefined {
    const saved = this.saved.get(routerId);
    if (saved !== undefined) return { ...saved, source: "saved" };
    const file = this.files.get(routerId);
    if (file !== undefined) return { ...file, source: "file" };
    return routerId === DEFAULT_ROUTER_ALIAS ? { ...DEFAULT_ROUTER, source: "default" } : undefined;
  }

  /** The router served for an id. */
  router(routerId: string): RouterConfig | undefined {
    return this.get(routerId)?.router;
  }

  /** Every router id served: `default` first, then the rest by name. */
  ids(): string[] {
    const ids = new Set([...this.files.keys(), ...this.saved.keys()]);
    ids.delete(DEFAULT_ROUTER_ALIAS);
    return [DEFAULT_ROUTER_ALIAS, ...[...ids].sort()];
  }

  /** The ids with a saved spec. */
  savedIds(): string[] {
    return [...this.saved.keys()].sort();
  }

  save(routerId: string, spec: StoredRouterSpec): void {
    this.db
      .query(
        `INSERT INTO router_specs (router_id, spec) VALUES (?, ?)
         ON CONFLICT (router_id) DO UPDATE SET spec = excluded.spec`,
      )
      .run(routerId, spec.text);
    this.saved.set(routerId, spec);
  }

  /** Save a router, as the spec it amounts to under its name. */
  saveRouter(routerId: string, name: string, router: RouterConfig): void {
    this.save(routerId, storedSpec(routerSpecYaml(routerSpecFor(name, router))));
  }

  /** Forget a saved spec; returns it, or undefined when there was none. */
  remove(routerId: string): StoredRouterSpec | undefined {
    const saved = this.saved.get(routerId);
    this.db.query("DELETE FROM router_specs WHERE router_id = ?").run(routerId);
    this.saved.delete(routerId);
    return saved;
  }
}

/** Read a router spec's YAML (or JSON) text; YAML 1.2, so `off` stays a thinking level. */
export function parseRouterSpecText(text: string): unknown {
  try {
    return Bun.YAML.parse(text);
  } catch (error) {
    throw new Error(`The router spec is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A spec as YAML text. */
export function routerSpecYaml(spec: unknown): string {
  // Bun writes "key: " before a nested value; strings never span lines.
  return `${Bun.YAML.stringify(spec, null, 2).replace(/: $/gm, ":")}\n`;
}

export function storedSpec(text: string): StoredRouterSpec {
  const raw = parseRouterSpecText(text);
  const spec = parseRouterSpec(raw);
  if (raw && typeof raw === "object" && ("hosted" in raw || "retries" in raw || "session_pinning" in raw || "native_compaction" in raw)) {
    text = routerSpecYaml(routerSpecFor(spec.name, spec.router));
  }
  return { ...spec, text };
}

/**
 * Read each `*.yaml` or `*.yml` spec in `dir` as the router its file name
 * names: `opus-deepseek.yaml` is router `opus-deepseek`.
 */
export async function loadRouterSpecDirectory(dir: string): Promise<Map<string, StoredRouterSpec>> {
  const specs = new Map<string, StoredRouterSpec>();
  for (const file of readdirSync(dir).sort()) {
    const extension = extname(file);
    if (extension !== ".yaml" && extension !== ".yml") continue;
    const routerId = basename(file, extension);
    if (!ROUTER_ID_PATTERN.test(routerId)) {
      throw new Error(`Router spec ${file}: a router id may use only letters, digits, "-" and "_".`);
    }
    if (specs.has(routerId)) throw new Error(`Router spec ${file}: router ${routerId} has two spec files.`);
    try {
      specs.set(routerId, storedSpec(await Bun.file(join(dir, file)).text()));
    } catch (error) {
      throw new Error(`Router spec ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return specs;
}

export const ROUTERS_ROUTE = /^\/v1\/routers(?:\/([^/]+))?$/;

// Hosted Dari's limit on a spec's text.
const SPEC_TEXT_MAX_LENGTH = 200_000;

/**
 * Serve router specs. The caller authenticates the gateway key.
 *
 * - `GET /v1/routers` lists `{ routers: [{ id, name, source }] }`, where
 *   `source` is `saved` for a spec saved through this API, `file` for a spec
 *   file, and `default` for the built-in default router.
 * - `GET /v1/routers/<id>` answers the router's spec as YAML, as written.
 * - `PUT /v1/routers/<id>` with `{ "spec_yaml": "<YAML>" }` (or a JSON
 *   `{ "spec": {...} }`) saves the spec and serves it at once, in place of any
 *   router of that id, answering `{ id, name }`.
 * - `DELETE /v1/routers/<id>` forgets a saved spec, answering `{ id, name }`;
 *   a spec file of that id, or the built-in default, serves again.
 *
 * `changed` runs after each save or removal. Returns null for any other path.
 */
export async function handleRouterSpecsRequest(
  request: Request,
  deps: { routerSpecs: RouterSpecStore; changed: (routerId: string) => void },
): Promise<Response | null> {
  const route = ROUTERS_ROUTE.exec(new URL(request.url).pathname);
  if (route === null) return null;
  try {
    const routerId = route[1];
    if (routerId === undefined) {
      if (request.method !== "GET") throw new HttpError(405, "Method not allowed.", "method_not_allowed");
      const routers = deps.routerSpecs.ids().map((id) => {
        const spec = deps.routerSpecs.get(id)!;
        return { id, name: spec.name, source: spec.source };
      });
      return Response.json({ routers }, { headers: { "Cache-Control": "no-store" } });
    }
    if (request.method === "GET") {
      const spec = deps.routerSpecs.get(routerId);
      if (spec === undefined) throw routerNotFound(routerId);
      return new Response(spec.text, {
        headers: { "Content-Type": "application/yaml; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (request.method === "PUT") {
      if (!ROUTER_ID_PATTERN.test(routerId)) {
        throw new HttpError(400, `Router id "${routerId}" may use only letters, digits, "-" and "_".`, "invalid_request_error");
      }
      const spec = await requestedSpec(request);
      deps.routerSpecs.save(routerId, spec);
      deps.changed(routerId);
      return Response.json({ id: routerId, name: spec.name });
    }
    if (request.method === "DELETE") {
      if (deps.routerSpecs.get(routerId)?.source !== "saved") {
        if (deps.routerSpecs.get(routerId) === undefined) throw routerNotFound(routerId);
        throw new HttpError(
          400,
          `Router ${routerId} comes from a spec file or is the built-in default; only a saved spec can be removed.`,
          "router_not_saved",
        );
      }
      const removed = deps.routerSpecs.remove(routerId)!;
      deps.changed(routerId);
      return Response.json({ id: routerId, name: removed.name });
    }
    throw new HttpError(405, "Method not allowed.", "method_not_allowed");
  } catch (error) {
    return errorResponse(error);
  }
}

function routerNotFound(routerId: string): HttpError {
  return new HttpError(404, `Router ${routerId} is not configured on this gateway.`, "router_not_found");
}

async function requestedSpec(request: Request): Promise<StoredRouterSpec> {
  const body: unknown = await request.json().catch(() => null);
  const payload = body !== null && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  const extra = Object.keys(payload).filter((key) => key !== "spec" && key !== "spec_yaml");
  if (extra.length > 0 || (payload.spec === undefined) === (payload.spec_yaml === undefined)) {
    throw new HttpError(400, 'Send a JSON body with "spec_yaml", the spec\'s YAML text, or "spec".', "invalid_request_error");
  }
  if (payload.spec_yaml !== undefined && (typeof payload.spec_yaml !== "string" || payload.spec_yaml.length > SPEC_TEXT_MAX_LENGTH)) {
    throw new HttpError(400, `spec_yaml must be text of at most ${SPEC_TEXT_MAX_LENGTH} characters.`, "invalid_request_error", "spec_yaml");
  }
  const text = typeof payload.spec_yaml === "string"
    ? payload.spec_yaml
    : routerSpecYaml(payload.spec);
  try {
    return storedSpec(text);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error), "invalid_router_spec");
  }
}
