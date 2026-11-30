import type { AgentRequestContext } from "../interaction/types.js";
import type { HarnessConversationIdentity } from "../runtime/harness_identity/conversation.js";
import { boundedIdentity } from "../runtime/harness_identity/ids.js";
import type { Harness } from "./index.js";

export const hermes = {
  id: "hermes",
  headers: ["x-session-affinity", "x-dari-hermes-kind", "x-dari-hermes-root", "x-dari-hermes-parent", "x-dari-hermes-role"],
} as const satisfies Harness;

export function hermesRequest(headers: Headers) {
  const id = (key: string) => boundedIdentity(headers.get(key), key);
  const kind = headers.get("x-dari-hermes-kind");
  const session = id("x-session-affinity");
  if (!session || (kind !== "main" && kind !== "workflow" && kind !== "subagent")) return undefined;
  const root = kind === "subagent" ? id("x-dari-hermes-root") ?? session : session;
  return {
    agentContext: { requestClass: kind, ...(kind !== "main" ? { agentId: session,
      parentAgentId: id("x-dari-hermes-parent"), agentType: id("x-dari-hermes-role") } : {}) } satisfies AgentRequestContext,
    conversationIdentity: { kind: "openai_chat_session", value: root,
      ...(root !== session ? { qualifiers: [session] } : {}) } satisfies HarnessConversationIdentity,
  };
}
