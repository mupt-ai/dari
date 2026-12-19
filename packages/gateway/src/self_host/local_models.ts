import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isReasoningEffort, providerForModel } from "@mupt-ai/dari-router/policy-engine";
import { LOCAL_PROVIDER } from "../platform/routing_contract.js";
import type { RouterModelConfig } from "../router_spec.js";
import type { ModelInput, ProviderEndpointConfig } from "./config.js";

/**
 * Models an engine on this computer serves, which the Dari CLI registers for
 * the length of a launch (`DARI_GATEWAY_LOCAL_MODELS` names the directory):
 * one `<anything>.json` per launch, naming the launch's process, so a launch
 * that dies unregistered leaves nothing behind. A router's `local/` tier
 * models are served by them, every router serves them when asked for by name,
 * and they are served by their engine, never by hosted Dari.
 */
export type LocalModels = {
  models: RouterModelConfig[];
  // The endpoint of each model's provider, such as `local`.
  providers: Record<string, ProviderEndpointConfig>;
};

const NONE: LocalModels = { models: [], providers: {} };

export function readLocalModels(dir: string | undefined, sharedOnly = false): LocalModels {
  if (dir === undefined) return NONE;
  let files: string[];
  try {
    files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
  } catch {
    return NONE;
  }
  const local: LocalModels = { models: [], providers: {} };
  for (const file of files) {
    const entry = parseEntry(join(dir, file), sharedOnly);
    if (entry === null || local.models.some((model) => model.id === entry.model.id)) continue;
    // Models share their provider's one endpoint, so an engine at another
    // address is not offered: a model is never served by another's engine.
    const provider = providerForModel(entry.model.id);
    if (local.providers[provider] !== undefined && local.providers[provider]!.baseUrl !== entry.endpoint.baseUrl) continue;
    local.models.push(entry.model);
    local.providers[provider] ??= entry.endpoint;
  }
  return local;
}

function parseEntry(path: string, sharedOnly: boolean): { model: RouterModelConfig; endpoint: ProviderEndpointConfig } | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (sharedOnly && raw?.share !== true) return null;
  const { pid, id, baseUrl, contextWindow, maxOutputTokens, input, thinking } = raw;
  if (typeof pid !== "number" || !alive(pid)) return null;
  if (typeof id !== "string" || providerForModel(id) !== LOCAL_PROVIDER || typeof baseUrl !== "string" || !URL.canParse(baseUrl)) return null;
  if (!Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(maxOutputTokens)) return null;
  return {
    model: {
      id,
      sources: ["key"],
      ...(Array.isArray(thinking) ? { thinking: thinking.filter(isReasoningEffort) } : {}),
    },
    endpoint: {
      baseUrl: baseUrl.replace(/\/+$/, ""),
      api: "openai-completions",
      contextWindow: contextWindow as number,
      maxOutputTokens: maxOutputTokens as number,
      ...(Array.isArray(input) ? { input: input.filter((kind): kind is ModelInput => kind === "text" || kind === "image") } : {}),
    },
  };
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Another user's process still runs.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
