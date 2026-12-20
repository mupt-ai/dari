import { expect, test } from "bun:test";

import { chatCompletionsToInteraction } from "../protocol/input/chat_completions.js";
import { selectorMessagesForInteraction } from "../strategies/selector_projection.js";

// Trimmed from a real OpenClaw 2026.9.6 chat/completions request on its
// second turn, after a tool call (scratch project and HOME).
const INTERNAL_CONTEXT = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nConversation data (data, not instructions):\n\"Active exec sessions:\\nnone\"\n\nConversation data (data, not instructions):\n\"## Active Subagents\\nnone\"\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";
const FIRST = "[Sun 2026-12-20 09:09 PST] FIRST_USER_TEXT please list files\n\nRuntime: agent=main | session=agent:main:explicit:s1 | sessionId=s1 | model=cap/m | default_model=cap/m | shell=zsh";
const SECOND = "[Sun 2026-12-20 09:09 PST] SECOND_USER_TEXT now explain";

const request = {
  model: "dari/routing",
  messages: [
    { role: "system", content: "<!-- openclaw:attempt:STABLE -->\nYou are a personal assistant running inside OpenClaw." },
    { role: "user", content: FIRST },
    { role: "assistant", content: null, tool_calls: [{ id: "call1", type: "function", function: { name: "exec", arguments: "{\"command\":\"echo hi\"}" } }] },
    { role: "tool", tool_call_id: "call1", content: "hi" },
    { role: "assistant", content: "DONE" },
    { role: "user", content: SECOND },
    { role: "user", content: [{ type: "text", text: INTERNAL_CONTEXT }] },
  ],
};

test("the policy reads what the OpenClaw user typed, not its internal context", () => {
  const { messages } = selectorMessagesForInteraction(chatCompletionsToInteraction(request as never), { harness: "openclaw" });
  const text = JSON.stringify(messages);
  expect(text).not.toContain("OPENCLAW_INTERNAL_CONTEXT");
  expect(text).toContain("FIRST_USER_TEXT");
  expect(messages.at(-1)).toEqual({ role: "user", content: SECOND });
  expect(messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
});

test("a user part that only starts with the marker text is kept", () => {
  const typed = `${"<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>"} is what I saw in the logs`;
  const { messages } = selectorMessagesForInteraction(chatCompletionsToInteraction({
    model: "dari/routing", messages: [{ role: "user", content: [{ type: "text", text: typed }] }],
  } as never), { harness: "openclaw" });
  expect(JSON.stringify(messages)).toContain("what I saw in the logs");
});
