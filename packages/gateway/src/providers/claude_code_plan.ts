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

// Claude Code marks its system prompt for caching and the gateway marks the
// tools and conversation; past Anthropic's limit, the earliest marks go, in
// prompt order (system, tools, then messages).
function withinCacheBreakpoints(payload: Record<string, unknown>): Record<string, unknown> {
  const marked = (block: unknown) => isRecord(block) && block.cache_control !== undefined;
  const system = Array.isArray(payload.system) ? payload.system : [];
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const contents = messages.map((message) => isRecord(message) && Array.isArray(message.content) ? message.content : []);
  let excess = [system, tools, ...contents].flat().filter(marked).length - MAX_CACHE_BREAKPOINTS;
  if (excess <= 0) return payload;
  const unmark = (blocks: unknown[]) => blocks.map((block) => {
    if (excess <= 0 || !marked(block)) return block;
    excess -= 1;
    const { cache_control: _, ...rest } = block as Record<string, unknown>;
    return rest;
  });
  return {
    ...payload,
    ...(Array.isArray(payload.system) ? { system: unmark(system) } : {}),
    ...(Array.isArray(payload.tools) ? { tools: unmark(tools) } : {}),
    ...(Array.isArray(payload.messages) ? {
      messages: messages.map((message, index) =>
        isRecord(message) && Array.isArray(message.content) ? { ...message, content: unmark(contents[index]!) } : message
      ),
    } : {}),
  };
}
