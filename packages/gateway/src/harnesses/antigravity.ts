import { isRecord } from "@mupt-ai/dari-router/policy-engine";

import type { HarnessConversationIdentity } from "../runtime/harness_identity/conversation.js";
import type { Harness } from "./index.js";

// Antigravity (the CLI under `dari agy`, and the desktop app) sends no header
// of its own: the gateway tells it apart by its system prompt.
export const antigravity = {
  id: "antigravity",
  headers: [],
} as const satisfies Harness;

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
