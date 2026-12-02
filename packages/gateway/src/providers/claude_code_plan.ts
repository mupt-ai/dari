import { isRecord } from "@mupt-ai/dari-router/policy-engine";

import type { ClaudeCodeRequest } from "../interaction/types.js";

/**
 * A Claude plan serves only Claude Code, and sends upstream what Claude Code
 * sent: its own identifying headers, betas, and system prompt, never a stand-in
 * for them. Only the plan's token, the model and reasoning the router chose,
 * and the conversation as the gateway serializes it for that model differ.
 */

// Claude Code's headers that identify it to Anthropic. Its Authorization
// carries Dari's key and never goes upstream; its betas go in the payload.
const FORWARDED_HEADERS = new Set(["user-agent", "x-app", "anthropic-version", "anthropic-dangerous-direct-browser-access"]);
const FORWARDED_HEADER_PREFIXES = ["x-claude-", "x-stainless-"];

// Anthropic refuses more cache breakpoints than this in one request.
const MAX_CACHE_BREAKPOINTS = 4;

export function claudeCodeRequest(headers: Headers, payload: Record<string, unknown>): ClaudeCodeRequest {
  const forwarded: Record<string, string> = {};
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (FORWARDED_HEADERS.has(key) || FORWARDED_HEADER_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      forwarded[key] = value;
    }
  });
  const betas = (headers.get("anthropic-beta") ?? "").split(",").map((beta) => beta.trim()).filter(Boolean);
  return { headers: forwarded, betas, ...(payload.system === undefined ? {} : { system: payload.system }) };
}

/** The payload with Claude Code's own system prompt and betas in place of the ones built for it. */
export function payloadAsClaudeCode(
  payload: Record<string, unknown>,
  claudeCode: ClaudeCodeRequest,
): Record<string, unknown> {
  const { system: _, ...rest } = payload;
  const built = Array.isArray(payload.betas) ? payload.betas : [];
  return withinCacheBreakpoints({
    ...rest,
    ...(claudeCode.system === undefined ? {} : { system: claudeCode.system }),
    betas: [...new Set([...claudeCode.betas, ...built])],
  });
}

// Anthropic reads tools, system, then messages. Keep the latest four usable
// breakpoints, with long TTLs before short ones and Claude Code’s global
// marks before org marks. Drop incompatible marks rather than widening them.
function withinCacheBreakpoints(payload: Record<string, unknown>): Record<string, unknown> {
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const system = Array.isArray(payload.system) ? payload.system : [];
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const contents = messages.map(message => isRecord(message) && Array.isArray(message.content) ? message.content : []);
  const marked = (block: unknown): block is Record<string, unknown> => isRecord(block) && block.cache_control !== undefined;
  const marks = [tools, system, ...contents].flat().filter(marked);
  const keep = new Set<number>();
  let sawLong = false;
  let sawGlobal = false;
  for (let i = marks.length - 1; i >= 0 && keep.size < MAX_CACHE_BREAKPOINTS; i--) {
    const control = marks[i]!.cache_control;
    const long = isRecord(control) && control.ttl === "1h";
    const global = isRecord(control) && control.scope === "global";
    if ((sawLong && !long) || (sawGlobal && !global)) continue;
    keep.add(i);
    sawLong ||= long;
    sawGlobal ||= global;
  }
  if (keep.size === marks.length) return payload;
  let index = 0;
  const prune = (blocks: unknown[]) => blocks.map(block => {
    if (!marked(block) || keep.has(index++)) return block;
    const { cache_control: _, ...rest } = block;
    return rest;
  });
  return {
    ...payload,
    ...(Array.isArray(payload.tools) ? { tools: prune(tools) } : {}),
    ...(Array.isArray(payload.system) ? { system: prune(system) } : {}),
    ...(Array.isArray(payload.messages) ? {
      messages: messages.map((message, i) => isRecord(message) && Array.isArray(message.content)
        ? { ...message, content: prune(contents[i]!) } : message),
    } : {}),
  };
}
