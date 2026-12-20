import { isRecord, type ReasoningEffort } from "@mupt-ai/dari-router/policy-engine";

import { explicitModelId } from "../protocol/input/router_model.js";
import type { HarnessConversationIdentity } from "../runtime/harness_identity/conversation.js";
import type { AgentRequestContext } from "../interaction/types.js";
import { boundedIdentity } from "../runtime/harness_identity/ids.js";
import type { Harness } from "./index.js";

// Native Gemini requests carry labels; translated requests carry this projection.
export const antigravity = {
  id: "antigravity",
  headers: ["x-dari-agy-cascade", "x-dari-agy-root", "x-dari-agy-source", "x-dari-agy-parent", "x-dari-agy-agent"],
  injectedText: (text) => AGENT_WRITTEN.some((opening) => text.startsWith(opening)),
} as const satisfies Harness;

// Antigravity writes notices into the conversation as user turns of its own
// (stopped subagents and background tasks, reminders), each opening with one
// of these. The user's own turn is one part that opens with `<USER_REQUEST>`.
const AGENT_WRITTEN = [
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
  "The following is an <EPHEMERAL_MESSAGE> not actually sent by the user.",
];

/* Antigravity CLI changes a model's thinking level only between models whose
   names end in its own levels, as `dari/model/<id>-high` shown as
   `<id> (High)`: it lists them as one model with an effort gauge in /model
   and /effort, and shows the level beside the model. */
export const ANTIGRAVITY_LEVELS = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" } as const satisfies Partial<Record<ReasoningEffort, string>>;
const MODEL_AT_LEVEL = new RegExp(`^(.+)-(${Object.keys(ANTIGRAVITY_LEVELS).join("|")})$`);

// The `dari/model/<id>` and thinking level a name from the model list holds.
export function antigravityModel(model: string): { model: string; effort?: ReasoningEffort } {
  if (explicitModelId(model)?.startsWith("local/") && model.endsWith("-none")) return { model: model.slice(0, -5), effort: "off" };
  const match = explicitModelId(model) === null ? null : MODEL_AT_LEVEL.exec(model);
  return match === null ? { model } : { model: match[1]!, effort: match[2] as ReasoningEffort };
}

// Gemini labels do not survive translation to Responses or Messages. Forward
// only these bounded identifiers to Dari, not the client's whole label map.
export function antigravityLabelHeaders(payload: Record<string, unknown>): Record<string, string> {
  const labels = payload.labels;
  if (!isRecord(labels) || (labels.client !== "antigravity-cli" && labels.client !== "antigravity")) return {};
  const headers: Record<string, string> = {};
  for (const [key, name] of [["cascade_id", "x-dari-agy-cascade"], ["root_cascade_id", "x-dari-agy-root"],
    ["parent_cascade_id", "x-dari-agy-parent"], ["subagent_type", "x-dari-agy-agent"],
    ["trajectory_source", "x-dari-agy-source"]] as const) {
    const value = boundedIdentity(labels[key], key);
    if (value !== undefined && /^[\x20-\x7e]+$/.test(value)) headers[name] = value;
  }
  return headers;
}

export function antigravityTrajectory(headers: Headers) {
  const cascade = boundedIdentity(headers.get("x-dari-agy-cascade"), "cascade_id");
  if (!cascade) return undefined;
  const root = boundedIdentity(headers.get("x-dari-agy-root"), "root_cascade_id") ?? cascade;
  const source = headers.get("x-dari-agy-source");
  const child = root !== cascade;
  const agentType = boundedIdentity(headers.get("x-dari-agy-agent"), "subagent_type");
  const parentAgentId = boundedIdentity(headers.get("x-dari-agy-parent"), "parent_cascade_id");
  const requestClass = (child && agentType !== undefined) || source === "CORTEX_TRAJECTORY_SOURCE_SUBAGENT" ? "subagent"
    : source?.startsWith("CORTEX_TRAJECTORY_SOURCE_ASYNC_") ? "auxiliary"
    : ["CORTEX_TRAJECTORY_SOURCE_CLI", "CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE", "CORTEX_TRAJECTORY_SOURCE_VSCODE"].includes(source ?? "") ? "main" : "unknown";
  return {
    agentContext: { requestClass, ...(requestClass === "subagent" ? { agentId: cascade, agentType, parentAgentId } : {}) } satisfies AgentRequestContext,
    conversationIdentity: { kind: "antigravity_conversation", value: root, ...(child ? { qualifiers: [cascade] } : {}) } satisfies HarnessConversationIdentity,
  };
}

// Its system prompt names its app data directory (`antigravity-cli` for the
// CLI, `antigravity` for the desktop app) and the conversation.
const ANTIGRAVITY_CONVERSATION =
  /App Data Directory: [^\n]*antigravity[^\n]*\s+Conversation ID: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

/**
 * Antigravity's conversation, from its system prompt in whichever API
 * carries it: Gemini's from the agent, or Anthropic's or Responses when a
 * connected gateway has hosted Dari serve the model.
 */
export function antigravityConversationIdentity(
  payload: Record<string, unknown>,
): HarnessConversationIdentity | undefined {
  for (const text of systemTexts(payload)) {
    const match = ANTIGRAVITY_CONVERSATION.exec(text);
    if (match !== null) return { kind: "antigravity_conversation", value: match[1]! };
  }
  return undefined;
}

function systemTexts(payload: Record<string, unknown>): string[] {
  const texts: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) for (const part of value) if (isRecord(part) && typeof part.text === "string") texts.push(part.text);
  };
  // Gemini's systemInstruction, Anthropic's system, and the Responses API's
  // instructions or system and developer messages.
  if (isRecord(payload.systemInstruction)) add(payload.systemInstruction.parts);
  add(payload.system);
  add(payload.instructions);
  if (Array.isArray(payload.input)) {
    for (const item of payload.input) {
      if (isRecord(item) && (item.role === "system" || item.role === "developer")) add(item.content);
    }
  }
  return texts;
}
