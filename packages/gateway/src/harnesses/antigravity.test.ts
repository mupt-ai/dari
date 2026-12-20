import { describe, expect, test } from "bun:test";

import { geminiGenerateContentToInteraction } from "../protocol/input/gemini_generate_content.js";
import { selectorMessagesForInteraction } from "../strategies/selector_projection.js";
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

// A second turn as Antigravity CLI 1.6.1 sent it with `agy -c`, trimmed.
const firstRequest = "<USER_REQUEST>\nfirst scratch question: check the shell\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-20T09:09:41-08:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Dari Routing.\n</USER_SETTINGS_CHANGE>";
const secondRequest = "<USER_REQUEST>\nsecond scratch question: now summarize\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-20T09:09:41-08:00.\n</ADDITIONAL_METADATA>";
const notice = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-20T17:09:41Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>";
const continuedTurn = {
  model: "dari/routing",
  systemInstruction: { parts: [{ text: "You are Antigravity.\nSCRATCH_AGENTS_RULE: always say banana." }] },
  contents: [
    { role: "user", parts: [{ text: firstRequest }] },
    { role: "model", parts: [{ functionCall: { name: "run_command", args: { CommandLine: "echo scratch-tool-ran" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "run_command", response: { output: "scratch-tool-ran" } } }] },
    { role: "model", parts: [{ text: "Captured." }] },
    { role: "user", parts: [{ text: secondRequest }] },
    { role: "user", parts: [{ text: notice }] },
  ],
};

const selectorView = (request: Record<string, unknown>) =>
  selectorMessagesForInteraction(geminiGenerateContentToInteraction(request, { stream: true }), { harness: "antigravity" }).messages;

describe("the routing policy's view of an Antigravity conversation", () => {
  test("drops the notices Antigravity writes as user turns, so the user's request is the latest one", () => {
    const messages = selectorView(continuedTurn);
    expect(messages.filter((message) => message.role === "user")).toEqual([
      { role: "user", content: [{ type: "text", text: firstRequest }] },
      { role: "user", content: [{ type: "text", text: secondRequest }] },
    ]);
    expect(messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
  });

  test("keeps a request in which the user quotes a notice", () => {
    const quoted = `<USER_REQUEST>\nwhy did I get this?\n${notice}\n</USER_REQUEST>`;
    const messages = selectorView({ ...continuedTurn, contents: [{ role: "user", parts: [{ text: quoted }] }] });
    expect(messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: quoted }] });
  });
});
