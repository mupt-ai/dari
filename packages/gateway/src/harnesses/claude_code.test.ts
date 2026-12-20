import { expect, test } from "bun:test";
import { anthropicMessagesToInteraction } from "../protocol/input/anthropic_messages.js";
import { selectorMessagesForInteraction } from "../strategies/selector_projection.js";
import { claudeCodeRequestContext } from "./claude_code.js";

for (const requestClass of ["main", "subagent", "workflow", "auxiliary", "compaction", "side_reply"] as const) {
  test(`Claude header classifies ${requestClass}`, () => {
    const headers = new Headers({
      "x-claude-code-request-class": requestClass,
      "x-claude-code-agent-id": "agent-1",
      "x-claude-code-parent-agent-id": "parent-1",
      "x-claude-code-agent-type": "Explore",
    });
    expect(claudeCodeRequestContext(headers)).toEqual({
      requestClass, agentId: "agent-1", parentAgentId: "parent-1", agentType: "Explore",
    });
  });
}

test("missing and future classes stay unknown, not main", () => {
  expect(claudeCodeRequestContext(new Headers()).requestClass).toBe("unknown");
  expect(claudeCodeRequestContext(new Headers({ "x-claude-code-request-class": "future" })).requestClass).toBe("unknown");
});

test("agent loops require stable IDs and reject oversized metadata", () => {
  expect(() => claudeCodeRequestContext(new Headers({ "x-claude-code-request-class": "subagent" }))).toThrow("require");
  expect(() => claudeCodeRequestContext(new Headers({ "x-claude-code-agent-id": "a".repeat(201) }))).toThrow("200");
});

// Trimmed from a real Claude Code 2.1.353 turn in a scratch project.
const CLAUDE_MD = "<system-reminder>\nCodebase and user instructions are shown below.\n\n# Scratch rules\nAlways say SCRATCHRULE.\n</system-reminder>";
const ATTRIBUTION = "<system-reminder>\nAttribution for git commits and pull requests you create from here on.\n</system-reminder>\n";
const capturedRequest = {
  model: "claude-opus-4-5",
  max_tokens: 1024,
  system: [{ type: "text", text: "You are Claude Code." }],
  messages: [
    { role: "user", content: [
      { type: "text", text: CLAUDE_MD },
      { type: "text", text: ATTRIBUTION },
      { type: "text", text: "hello typed text" },
    ] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "second typed message" }] },
    { role: "user", content: [{ type: "text", text: "<system-reminder>\nhook output\n</system-reminder>" }] },
  ],
};

test("routing policy reads the typed prompts, not Claude Code's reminders", () => {
  const { messages } = selectorMessagesForInteraction(
    anthropicMessagesToInteraction(capturedRequest), { harness: "claude_code" });
  const text = JSON.stringify(messages);
  expect(text).toContain("hello typed text");
  expect(text).toContain("second typed message");
  expect(text).toContain("You are Claude Code.");
  expect(text).not.toContain("SCRATCHRULE");
  expect(text).not.toContain("Attribution");
  expect(text).not.toContain("hook output");
  expect(messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
});

test("a reminder tag later in the user's own text is kept", () => {
  const typed = "why does Claude emit <system-reminder> blocks?";
  const { messages } = selectorMessagesForInteraction(anthropicMessagesToInteraction({
    ...capturedRequest, messages: [{ role: "user", content: [{ type: "text", text: typed }] }],
  }), { harness: "claude_code" });
  expect(JSON.stringify(messages)).toContain("blocks?");
});
