import type { AgentRequestContext } from "../interaction/types.js";
import { boundedIdentity } from "../runtime/harness_identity/ids.js";
import type { HarnessConversationIdentity } from "../runtime/harness_identity/conversation.js";
import type { Harness } from "./index.js";

export const museCode = {
  id: "muse_code",
  headers: ["x-client-id", "x-tbh-thread-id", "x-tbh-root-session-id", "x-tbh-parent-thread-id", "x-tbh-agent-role", "x-tbh-invocation-kind"],
  // A Muse Code plan serves only Muse Code.
  ownPlanOnly: true,
} as const satisfies Harness;

// Muse Code names its surface (TUI, `muse exec`, desktop, `muse serve`) in
// x-client-id on every model request.
const MUSE_CODE_CLIENT_IDS = new Set(["tbh:tui", "tbh:exec", "tbh:desktop", "tbh:serve"]);

/** Muse Code's x-client-id when the request comes from Muse Code. */
export function museCodeClientId(headers: Headers): string | undefined {
  const clientId = headers.get("x-client-id")?.trim().toLowerCase();
  return clientId !== undefined && MUSE_CODE_CLIENT_IDS.has(clientId) ? clientId : undefined;
}

export function museCodeRequestContext(headers: Headers): AgentRequestContext {
  const role = boundedIdentity(headers.get("x-tbh-agent-role"), "x-tbh-agent-role");
  const kind = headers.get("x-tbh-invocation-kind");
  const parentAgentId = boundedIdentity(headers.get("x-tbh-parent-thread-id"), "x-tbh-parent-thread-id");
  const agentId = parentAgentId && boundedIdentity(headers.get("x-tbh-thread-id"), "x-tbh-thread-id");
  const requestClass = role === "summarizer" || kind === "side_call:summarizer" ? "compaction"
    : kind?.startsWith("side_call:") || role?.startsWith("reminder:") ? "auxiliary"
    : agentId && role === "workflow-agent" ? "workflow"
    : agentId ? "subagent" : role === "main" ? "main" : "unknown";
  return { requestClass, agentType: role, parentAgentId, agentId };
}

// Children have their own thread and lease, but are browsed in the root session.
export function museCodeConversationIdentity(headers: Headers): HarnessConversationIdentity | undefined {
  const thread = boundedIdentity(headers.get("x-tbh-thread-id"), "x-tbh-thread-id");
  if (!thread) return undefined;
  const root = boundedIdentity(headers.get("x-tbh-root-session-id"), "x-tbh-root-session-id") ?? thread;
  return { kind: "muse_code_thread", value: root, ...(root === thread ? {} : { qualifiers: [thread] }) };
}
