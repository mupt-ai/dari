import { expect, test } from "bun:test";
import { openAIResponsesToInteraction } from "../protocol/input/openai_responses.js";
import { selectorMessagesForInteraction } from "../strategies/selector_projection.js";
import { codexConversationIdentity, codexRequestContext } from "./codex.js";

for (const [kind, requestClass] of [["turn", "main"], ["prewarm", "auxiliary"], ["memory", "auxiliary"], ["compaction", "compaction"], ["future", "unknown"]] as const) {
  test(`Codex ${kind} is ${requestClass}`, () => {
    expect(codexRequestContext(new Headers({ "x-codex-turn-metadata": JSON.stringify({ request_kind: kind }) }), {})?.requestClass).toBe(requestClass);
  });
}

test("Codex actual task subagents remain routable, maintenance agents do not", () => {
  for (const [agentKind, requestClass] of [["collab_spawn", "subagent"], ["review", "subagent"], ["compact", "compaction"], ["memory_consolidation", "auxiliary"]] as const) {
    expect(codexRequestContext(new Headers(), { client_metadata: {
      "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", subagent_kind: agentKind,
        thread_id: "11111111-2222-4333-8444-555555555555" }),
    } })?.requestClass).toBe(requestClass);
  }
});

test("Codex classification prefers the header projection when they conflict", () => {
  expect(codexRequestContext(new Headers({ "x-codex-turn-metadata": '{"request_kind":"turn"}' }), {
    client_metadata: { "x-codex-turn-metadata": '{"request_kind":"memory"}' },
  })?.requestClass).toBe("main");
  expect(codexRequestContext(new Headers({ "x-codex-turn-metadata": "{}" }), {
    client_metadata: { "x-codex-turn-metadata": '{"request_kind":"compaction"}' },
  })?.requestClass).toBe("compaction");
});


test("Codex parent browsing identity is extracted without replacing the child thread", () => {
  const metadata = { request_kind: "turn", subagent_kind: "thread_spawn",
    thread_id: "11111111-2222-4333-8444-555555555555",
    parent_thread_id: "22222222-2222-4333-8444-555555555555" };
  const headers = new Headers({ "x-codex-turn-metadata": JSON.stringify(metadata) });
  expect(codexConversationIdentity(headers, {})).toEqual({
    kind: "codex_thread", value: metadata.thread_id, parentThreadId: metadata.parent_thread_id,
  });
  // Fields never mix across conflicting projections.
  expect(codexConversationIdentity(headers, { client_metadata: {
    "x-codex-turn-metadata": JSON.stringify({ ...metadata,
      parent_thread_id: "33333333-2222-4333-8444-555555555555" }),
  } })).toEqual({
    kind: "codex_thread", value: metadata.thread_id, parentThreadId: metadata.parent_thread_id,
  });
  expect(codexConversationIdentity(
    new Headers({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn",
      thread_id: metadata.thread_id }) }),
    { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ ...metadata,
      thread_id: "33333333-2222-4333-8444-555555555555" }) } },
  )).toEqual({ kind: "codex_thread", value: metadata.thread_id });
});

// Trimmed from real codex-cli 0.177.4 requests in a scratch project: a first
// turn naming a skill, a spawned subagent, an interrupted turn, a `!` shell
// command, and a later turn.
const userText = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const capturedRequest = {
  model: "dari/routing",
  input: [
    { type: "message", role: "developer", content: [{ type: "input_text", text: "You are a coding agent running in the Codex CLI." }] },
    { type: "message", role: "user", content: [
      { type: "input_text", text: "# AGENTS.md instructions for /private/tmp/codex-cap/proj\n\n<INSTRUCTIONS>\n# Scratch project rules\nAlways answer briefly. SCRATCH-AGENTS-MARKER.\n\n</INSTRUCTIONS>" },
      { type: "input_text", text: "<environment_context>\n  <cwd>/private/tmp/codex-cap/proj</cwd>\n  <shell>zsh</shell>\n</environment_context>" },
    ] },
    userText("FIRST-TURN: use $skill-creator to make a greet skill"),
    userText("<skill>\n<name>skill-creator</name>\n<path>/private/tmp/codex-cap/codexhome/skills/.system/skill-creator/SKILL.md</path>\nSKILL-BODY\n</skill>"),
    { type: "function_call", call_id: "call_1", namespace: "multi_agent_v1", name: "spawn_agent", arguments: "{\"message\":\"SUBAGENT-TASK: say hi\"}" },
    { type: "function_call_output", call_id: "call_1", output: "{\"agent_id\":\"01a29471-a4d0-71a0-8f70-cb6b2a4550a0\"}" },
    userText("<subagent_notification>\n{\"agent_path\":\"01a29471-a4d0-71a0-8f70-cb6b2a4550a0\",\"status\":{\"completed\":\"SUBAGENT-DONE\"}}\n</subagent_notification>"),
    userText("<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>"),
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
    userText("<user_shell_command>\n<command>\necho SHELL-OUTPUT\n</command>\n<result>\nExit code: 0\nOutput:\nSHELL-OUTPUT\n\n</result>\n</user_shell_command>"),
    userText("SECOND-TURN: now make it print bye"),
  ],
};

test("routing policy reads the typed prompts, not Codex's injected context", () => {
  const { messages } = selectorMessagesForInteraction(
    openAIResponsesToInteraction(capturedRequest), { harness: "codex" });
  const text = JSON.stringify(messages);
  for (const kept of ["Codex CLI", "FIRST-TURN", "SECOND-TURN", "SUBAGENT-TASK", "agent_id"]) expect(text).toContain(kept);
  for (const gone of ["SCRATCH-AGENTS-MARKER", "<cwd>", "SKILL-BODY", "SUBAGENT-DONE", "interrupted", "SHELL-OUTPUT"]) {
    expect(text).not.toContain(gone);
  }
  expect(messages.map((message) => message.role)).toEqual(["developer", "user", "assistant", "tool", "assistant", "user"]);
});

test("a marker the user types is kept unless it wraps the whole part", () => {
  const typed = "<environment_context> is what Codex sends; why does it repeat?";
  const { messages } = selectorMessagesForInteraction(openAIResponsesToInteraction({
    ...capturedRequest, input: [userText(typed)],
  }), { harness: "codex" });
  expect(JSON.stringify(messages)).toContain("why does it repeat?");
});
