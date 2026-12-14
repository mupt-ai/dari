/**
 * A router's model lists, which the Dari CLI's model picker (`dari setup
 * <agent>` on a gateway) reads and saves: the router's own list and each
 * coding agent's. Saving one saves the router's spec with that list changed,
 * so a change needs no restart.
 */
import type { Database } from "bun:sqlite";

import { errorResponse, HttpError } from "../http/errors.js";
import { CLIENT_HARNESSES } from "../harnesses/index.js";
import { DEFAULT_ROUTER_ALIAS } from "../platform/routing_contract.js";
import type { ClientHarness } from "../types.js";
import { parseRouterModels, type RouterConfig, type RouterModelConfig } from "./config.js";
import type { RouterSpecStore } from "./router_specs.js";

/** `/v1/router/models` for the default router, `/<router>/v1/router/models` for another; a coding agent's list is one segment below. */
export const ROUTER_MODELS_ROUTE = /^(?:\/([^/]+))?\/v1\/router\/models(?:\/([^/]+))?$/;

/**
 * Serve a router's model lists. The caller authenticates the gateway key.
 *
 * - `GET /v1/router/models` returns the lists as served.
 * - `PUT /v1/router/models` with `{ "models": [...] }` saves the router's own
 *   list, and `PUT /v1/router/models/<agent>` one coding agent's;
 *   `DELETE /v1/router/models/<agent>` drops the agent's own list.
 *
 * Each answers with the lists as served after the change. `chosen` is false
 * while the router is the built-in default, which nobody chose. Returns null
 * for any other path.
 */
export async function handleRouterModelsRequest(
  request: Request,
  deps: { routerSpecs: RouterSpecStore; changed: (routerId: string) => void },
): Promise<Response | null> {
  const route = ROUTER_MODELS_ROUTE.exec(new URL(request.url).pathname);
  if (route === null) return null;
  try {
    const routerId = route[1] ?? DEFAULT_ROUTER_ALIAS;
    const spec = deps.routerSpecs.get(routerId);
    if (spec === undefined) {
      throw new HttpError(404, `Router ${routerId} is not configured on this gateway.`, "router_not_found");
    }
    const agent = route[2] as ClientHarness | undefined;
    if (agent !== undefined && !CLIENT_HARNESSES.includes(agent)) {
      throw new HttpError(
        404,
        `Unknown coding agent '${agent}'; use ${CLIENT_HARNESSES.join(", ")}.`,
        "coding_agent_not_found",
      );
    }
    let router = spec.router;
    if (request.method === "PUT" || (request.method === "DELETE" && agent !== undefined)) {
      if (router.ordered) {
        throw new HttpError(400, "Change ordered models and account rankings together in the router spec.", "invalid_router_spec");
      }
      const models = request.method === "PUT" ? await requestedModels(request, routerId) : undefined;
      router = withModels(router, agent, models);
      deps.routerSpecs.saveRouter(routerId, spec.name, router);
      deps.changed(routerId);
    } else if (request.method !== "GET" || agent !== undefined) {
      throw new HttpError(405, "Method not allowed.", "method_not_allowed");
    }
    return Response.json(
      {
        models: router.models,
        agent_models: router.agentModels,
        chosen: deps.routerSpecs.get(routerId)!.source !== "default",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

// The router with its own list, or agent's, replaced; no list drops agent's.
function withModels(router: RouterConfig, agent: ClientHarness | undefined, models: RouterModelConfig[] | undefined): RouterConfig {
  if (agent === undefined) return { ...router, models: models! };
  const agentModels = { ...router.agentModels };
  if (models === undefined) delete agentModels[agent];
  else agentModels[agent] = models;
  return { ...router, agentModels };
}

async function requestedModels(request: Request, routerId: string): Promise<RouterModelConfig[]> {
  const body: unknown = await request.json().catch(() => null);
  try {
    return parseRouterModels(routerId, "models", (body as { models?: unknown } | null)?.models);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error), "invalid_request_error", "models");
  }
}

/**
 * Model lists earlier gateways saved beside their routers, each saved now as
 * its router's spec with the lists in place, once. A list for a router no
 * spec serves any more is dropped.
 */
export function migrateSavedModelLists(db: Database, routerSpecs: RouterSpecStore): void {
  const table = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'router_models'").get();
  if (table === null) return;
  const rows = db
    .query<{ router_id: string; agent: string; models: string }, []>("SELECT router_id, agent, models FROM router_models")
    .all();
  // A list that cannot be saved yet is kept for the next start.
  let kept = false;
  for (const routerId of new Set(rows.map((row) => row.router_id))) {
    const spec = routerSpecs.get(routerId);
    if (spec === undefined || spec.source === "saved") continue;
    let router = spec.router;
    for (const row of rows.filter((row) => row.router_id === routerId)) {
      router = withModels(router, row.agent === "" ? undefined : row.agent as ClientHarness, JSON.parse(row.models) as RouterModelConfig[]);
    }
    try {
      routerSpecs.saveRouter(routerId, spec.name, router);
    } catch (error) {
      kept = true;
      console.warn(
        "dari-gateway saved model list is not served",
        JSON.stringify({ router: routerId, error: error instanceof Error ? error.message : String(error) }),
      );
    }
  }
  if (!kept) db.run("DROP TABLE router_models");
}
