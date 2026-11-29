import { describe, expect, test } from "bun:test";

import { antigravityConversationIdentity } from "./antigravity.js";

describe("antigravityConversationIdentity", () => {
  const prompt = "You are Antigravity.\nApp Data Directory: /Users/me/.gemini/antigravity-cli\nConversation ID: 08af35b5-0dfd-4c12-a90a-6f68fd3d4824\nArtifact Directory Path: /x";
  const identity = { kind: "antigravity_conversation", value: "08af35b5-0dfd-4c12-a90a-6f68fd3d4824" } as const;

  test("reads the conversation from the system prompt in Gemini's, Anthropic's, and the Responses API's shapes", () => {
    expect(antigravityConversationIdentity({ systemInstruction: { parts: [{ text: prompt }] } })).toEqual(identity);
    expect(antigravityConversationIdentity({ system: [{ type: "text", text: prompt }] })).toEqual(identity);
    expect(antigravityConversationIdentity({ instructions: prompt })).toEqual(identity);
    expect(antigravityConversationIdentity({ input: [{ role: "developer", content: [{ type: "input_text", text: prompt }] }] })).toEqual(identity);
  });

  test("reads the desktop app's conversation, whose data directory is not the CLI's", () => {
    expect(antigravityConversationIdentity({ systemInstruction: { parts: [{ text: prompt.replace("antigravity-cli", "antigravity") }] } })).toEqual(identity);
  });

  test("names no conversation for another agent's prompt", () => {
    expect(antigravityConversationIdentity({ system: "Conversation ID: 08af35b5-0dfd-4c12-a90a-6f68fd3d4824" })).toBeUndefined();
    expect(antigravityConversationIdentity({ contents: [{ parts: [{ text: prompt }] }] })).toBeUndefined();
  });
});
