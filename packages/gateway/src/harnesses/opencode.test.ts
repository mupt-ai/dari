import { expect, test } from "bun:test";

import { chatCompletionsToInteraction } from "../protocol/input/chat_completions.js";
import { selectorMessagesForInteraction } from "../strategies/selector_projection.js";

// Trimmed from real OpenCode 2.0.31 chat/completions requests (scratch project
// and HOME): `opencode run` quotes the typed text, and the system prompt holds
// AGENTS.md and the environment.
const SYSTEM = "You are an AI agent running in OpenCode, a coding agent harness.\n\nInstructions from: /private/tmp/oc-proj/AGENTS.md\n# Scratch project rules";
const PLAN = "<system-reminder>\nYou are in Plan mode. Discuss the plan with the user directly in the conversation. Do not create or update plan files unless the user explicitly asks you to; when they do, write them only in:\n/tmp/oc-home/.opencode/plan\n\nDo not modify any other files or ask a subagent to do so.\n\nYou remain in Plan mode until the user switches agents. If the user asks you to implement changes, do not do so. Tell them they need to switch agents.\n</system-reminder>";
const NO_LONGER_PLAN = "<system-reminder>\nYou are NO LONGER in Plan mode. The previous Plan restrictions no longer apply. Any Plan mode instructions from earlier in this conversation are no longer active.\n</system-reminder>";

const view = (messages: unknown[]) =>
  selectorMessagesForInteraction(chatCompletionsToInteraction({ model: "dari/routing", messages } as never), { harness: "opencode" }).messages;

test("the policy reads what the OpenCode user typed, not its Plan mode reminders", () => {
  // Two Plan turns, then the user switches to Build in the same session.
  const messages = view([
    { role: "system", content: SYSTEM },
    { role: "user", content: PLAN },
    { role: "user", content: "\"SCRATCH_PLAN_ONE plan it\"" },
    { role: "assistant", content: "SCRATCH_REPLY_8" },
    { role: "user", content: "\"SCRATCH_PLAN_TWO more plan\"" },
    { role: "assistant", content: "SCRATCH_REPLY_10" },
    { role: "user", content: NO_LONGER_PLAN },
    { role: "user", content: "\"SCRATCH_BUILD_THREE now build it\"" },
  ]);
  expect(messages).toEqual([
    { role: "system", content: SYSTEM },
    { role: "user", content: "\"SCRATCH_PLAN_ONE plan it\"" },
    { role: "assistant", content: "SCRATCH_REPLY_8" },
    { role: "user", content: "\"SCRATCH_PLAN_TWO more plan\"" },
    { role: "assistant", content: "SCRATCH_REPLY_10" },
    { role: "user", content: "\"SCRATCH_BUILD_THREE now build it\"" },
  ]);
});

test("files the user attached stay with their typed text", () => {
  const typed = "\"SCRATCH_IMAGE_TURN describe these\"\n\n<file name=\"notes.txt\">\nhello\n\n</file>";
  const messages = view([
    { role: "system", content: SYSTEM },
    { role: "user", content: [
      { type: "text", text: typed },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" } },
    ] },
  ]);
  expect(messages.at(-1)).toEqual({ role: "user", content: [
    { type: "text", text: typed },
    { type: "image_url", image_url: { url: "<image omitted>" } },
  ] });
});

test("a typed message that only mentions a reminder is kept", () => {
  const typed = "<system-reminder> tags keep showing up in my logs, why?";
  expect(view([{ role: "user", content: typed }])).toEqual([{ role: "user", content: typed }]);
});
