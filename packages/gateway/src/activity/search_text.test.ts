import { expect, test } from "bun:test";

import type { InteractionItem, InteractionRequest } from "../interaction/types.js";
import { encodeRetainedInteractionRequest } from "../telemetry/requests/retained_interaction_request.js";
import { stepSearchText } from "./search_text.js";

const user = (text: string): InteractionItem => ({ type: "message", role: "user", content: [{ type: "text", text }], contentShape: "parts" });
const assistant = (text: string): InteractionItem => ({ type: "message", role: "assistant", content: [{ type: "text", text }], contentShape: "parts" });
const call: InteractionItem = { type: "tool_call", callId: "c1", kind: "function", name: "Bash", input: { command: "ls" } };
const result: InteractionItem = { type: "tool_result", callId: "c1", kind: "function", output: "README.md", outputShape: "string" };

function textOf(items: InteractionItem[], extra: Partial<InteractionRequest> = {}): string | null {
  const retained = encodeRetainedInteractionRequest({
    sourceProtocol: "anthropic_messages", items, tools: [], generation: {}, stream: false, ...extra,
  });
  return stepSearchText(retained.json, retained.format);
}

test("a step's text is the model's previous turn and the person's new message", () => {
  const first = user("<system-reminder>CLAUDE.md says hi</system-reminder>fix the stripe webhook");
  expect(textOf([first])).toBe("fix the stripe webhook");
  // A tool result adds the model's turn before it, not the tool's output.
  expect(textOf([first, assistant("Looking."), call, result])).toBe("Looking.");
  // The next message adds the model's reply and itself, not the earlier steps.
  expect(textOf([first, assistant("Looking."), call, result, assistant("Fixed it."), user("thanks")])).toBe("Fixed it.\n\nthanks");
});

test("background requests and other stored formats add no text", () => {
  expect(textOf([user("summarize this")], { agentContext: { requestClass: "compaction" } })).toBeNull();
  expect(textOf([user("<environment_context>cwd</environment_context>")])).toBeNull();
  expect(stepSearchText('{"messages":[]}', "chat_projection_v1")).toBeNull();
  expect(stepSearchText(null, null)).toBeNull();
});

test("text Postgres would reject is cleaned so a stored report cannot fail", () => {
  expect(textOf([user("a\u0000b")])).toBe("ab");
  const long = `${"x".repeat(31_999)}😀tail`;
  const cut = textOf([user(long)])!;
  expect(cut.length).toBe(31_999);
  expect(/[\ud800-\udbff]$/.test(cut)).toBe(false);
  expect(textOf([user("lone \ud800 surrogate")])).toBe("lone � surrogate");
});
