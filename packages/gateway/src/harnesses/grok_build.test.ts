import { expect, test } from "bun:test";
import type { ChatCompletionRequest } from "@mupt-ai/dari-router/policy-engine";

import { chatCompletionsToInteraction } from "../protocol/input/chat_completions.js";
import { selectorMessagesForInteraction } from "../strategies/selector_projection.js";

// Trimmed from a second-turn request grok 1.0.96 sent from a scratch project
// with its own AGENTS.md, a PostToolUse hook, and a title request appended.
const userInfo = "<user_info>\nOS Version: macos\nShell: /bin/sh\nWorkspace Path: /private/tmp/grokcap/proj\nToday's date: 2026-12-20\n</user_info>\n\n<rules>\n<always_applied_workspace_rules description=\"These are workspace-level rules that the agent must always follow.\">\n<always_applied_workspace_rule name=\"/private/tmp/grokcap/proj/AGENTS.md\">\nSCRATCH_AGENTS_MD: always answer briefly.\n</always_applied_workspace_rule>\n</always_applied_workspace_rules>\n</rules>";
const workflows = "<system-reminder>\nThe following workflows are available:\n\n- deep-research: Research a query with bounded parallelism, cross-check the evidence, and write a cited report\n</system-reminder>";
const hook = "<system-reminder>\nContext from PostToolUse hook 'global/post:post_tool_use[0].hooks[0]':\nSCRATCH_HOOK_CONTEXT\n</system-reminder>";
const title = "<system-reminder>Generate a session title for the conversation above. User-role messages wrapped in reminder tags like this one are injected context, not the user.</system-reminder>";
const first = "<user_query>\nFIRST_TYPED_PROMPT please read notes.txt\n</user_query>";
const second = "<user_query>\nSECOND_TYPED_PROMPT now summarize it\n</user_query>";

const project = (messages: ChatCompletionRequest["messages"]) =>
  selectorMessagesForInteraction(
    chatCompletionsToInteraction({ model: "dari/routing", stream: true, messages }),
    { harness: "grok_build" },
  ).messages;

test("Grok Build's policy view keeps the typed prompts and drops its own user messages", () => {
  const toolCall = { id: "call_8", type: "function", function: { name: "run_terminal_command", arguments: "{\"command\":\"cat notes.txt\"}" } } as const;
  const messages = project([
    { role: "system", content: "You are Grok released by xAI." },
    { role: "user", content: userInfo },
    { role: "user", content: workflows },
    { role: "user", content: first },
    { role: "assistant", content: "", tool_calls: [toolCall] },
    { role: "tool", tool_call_id: "call_8", content: "exit: 0\nhello\n" },
    { role: "user", content: hook },
    { role: "assistant", content: "It says hello." },
    { role: "user", content: second },
    { role: "user", content: title },
  ]);

  expect(messages).toEqual([
    { role: "system", content: "You are Grok released by xAI." },
    { role: "user", content: first },
    { role: "assistant", content: "", tool_calls: [toolCall] },
    { role: "tool", tool_call_id: "call_8", content: "exit: 0\nhello\n" },
    { role: "assistant", content: "It says hello." },
    { role: "user", content: second },
  ]);
});

// Grok puts the saved-image notice and the typed text in one text part, with
// no part boundary between them, so the view keeps that part whole.
test("Grok Build's policy view keeps a prompt sent with an image", () => {
  const typed = "<image_files>\nThe following images were provided by the user and saved to the workspace for future use:\n1. /private/tmp/grokcap/assets/image.png\n</image_files>\n\n<user_query>\nPJ_TYPED_TEXT\n</user_query>";
  const messages = project([
    { role: "user", content: userInfo },
    { role: "user", content: [
      { type: "text", text: typed },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
    ] },
  ]);

  expect(messages).toHaveLength(1);
  expect(messages[0]!.content).toEqual([
    { type: "text", text: typed },
    { type: "image_url", image_url: { url: "<image omitted>" } },
  ]);
});
