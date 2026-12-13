import { isRecord } from "../telemetry/ingest_values.js";

// Match dated and provider-prefixed types, not names of client-side functions.
const NETWORK_TOOL = /web_search|web_fetch|^mcp(_toolset)?$/;

/** Fields that switch on provider-side browsing without naming a tool. */
const NETWORK_FIELDS = [
  // Anthropic's MCP connector: the provider calls these servers itself.
  "mcp_servers",
  // OpenAI Chat Completions' search models, and OpenRouter's web search on any model.
  "web_search_options",
] as const;

/**
 * A request body without its provider-side network tools: Anthropic Messages, OpenAI Responses or
 * Chat Completions, and OpenRouter's `web` plugin. Returns the same object when there is nothing to
 * take out. A `tool_choice` that forced a removed tool, or that is left with no tools, goes too, so
 * the provider does not refuse the call.
 */
export function withoutProviderNetworkTools(payload: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...payload };
  let changed = false;
  for (const field of NETWORK_FIELDS) {
    if (field in rest) {
      delete rest[field];
      changed = true;
    }
  }

  const removed = new Set<string>();
  if (Array.isArray(rest.tools)) {
    const kept = rest.tools.filter((tool) => {
      const network = isNetworkTool(tool);
      if (network) removed.add(toolLabel(tool));
      return !network;
    });
    if (removed.size > 0) {
      changed = true;
      if (kept.length > 0) rest.tools = kept;
      else delete rest.tools;
    }
  }
  if (removed.size > 0 && "tool_choice" in rest && forcesRemoved(rest, removed)) {
    delete rest.tool_choice;
  }

  if (Array.isArray(rest.plugins)) {
    const plugins = rest.plugins.filter((plugin) => !(isRecord(plugin) && plugin.id === "web"));
    if (plugins.length !== rest.plugins.length) {
      changed = true;
      if (plugins.length > 0) rest.plugins = plugins;
      else delete rest.plugins;
    }
  }
  return changed ? rest : payload;
}

function isNetworkTool(tool: unknown): boolean {
  if (!isRecord(tool)) return false;
  return typeof tool.type === "string" && NETWORK_TOOL.test(tool.type);
}

/** A removed tool's name when it has one (Anthropic's `web_search`), else its type. */
function toolLabel(tool: unknown): string {
  if (!isRecord(tool)) return "";
  return typeof tool.name === "string" ? tool.name : String(tool.type);
}

/**
 * Whether the call's `tool_choice` can no longer stand: it names a removed tool (Responses'
 * `{type: "web_search_preview"}`, Messages' `{type: "tool", name: "web_search"}`), or it asks for
 * a tool when none are left.
 */
function forcesRemoved(payload: Record<string, unknown>, removed: Set<string>): boolean {
  if (!("tools" in payload)) return true;
  const choice = payload.tool_choice;
  if (!isRecord(choice)) return false;
  if (typeof choice.type === "string" && NETWORK_TOOL.test(choice.type)) return true;
  return typeof choice.name === "string" && removed.has(choice.name);
}
