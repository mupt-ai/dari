import { boundedIdentity } from "../runtime/harness_identity/ids.js";
import type { Harness } from "./index.js";

// Sends nothing of its own that tells it apart, so the Dari CLI sets it up to
// name itself in x-dari-client-harness.
export const openclaw = {
  id: "openclaw",
  headers: ["x-dari-openclaw-kind", "x-dari-openclaw-session", "x-dari-openclaw-parent"],
  injectedText: (text) => text.startsWith(INTERNAL_CONTEXT_START) && text.trimEnd().endsWith(INTERNAL_CONTEXT_END),
} as const satisfies Harness;

// OpenClaw appends a user message of its own on every call (active exec
// sessions, subagents), wrapped whole in these markers.
const INTERNAL_CONTEXT_START = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>";
const INTERNAL_CONTEXT_END = "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";

export function openClawRequest(headers: Headers) {
  const kind = headers.get("x-dari-openclaw-kind");
  const session = boundedIdentity(headers.get("x-dari-openclaw-session"), "x-dari-openclaw-session");
  if (!session || (kind !== "main" && kind !== "workflow" && kind !== "subagent" && kind !== "auxiliary" && kind !== "compaction")) return undefined;
  const parent = boundedIdentity(headers.get("x-dari-openclaw-parent"), "x-dari-openclaw-parent");
  return { agentContext: { requestClass: kind, ...(kind === "workflow" || kind === "subagent" ? { agentId: session, parentAgentId: parent } : {}) },
    conversationIdentity: { kind: "openai_chat_session", value: parent ?? session, ...(parent ? { qualifiers: [session] } : {}) } } as const;
}
