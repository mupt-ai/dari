import { expect, test } from "bun:test";

import { interactionConversationPrefix } from "../context/interaction_fingerprint.js";
import { scopedHarnessAgentId, scopedHarnessConversationId, scopedHarnessSessionId } from "../runtime/harness_identity/conversation.js";
import { openClawRequest } from "./openclaw.js";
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

function keys(session: string, kind = "main", parent?: string, user = "alice", revision = "rev-1") {
  const { agentContext, conversationIdentity: identity } = openClawRequest(new Headers({
    "x-dari-openclaw-session": session,
    "x-dari-openclaw-kind": kind,
    "x-dari-openclaw-revision": revision,
    ...(parent ? { "x-dari-openclaw-parent": parent } : {}),
  }))!;
  const args = {
    identity, sourceProtocol: "openai_chat" as const,
    scope: { organizationId: "org", routerId: "router", apiKeyId: "key", attributedUserId: user },
  };
  return {
    session: scopedHarnessSessionId({ ...args, identity: { ...identity, qualifiers: undefined } }),
    pin: scopedHarnessAgentId(args),
    conversation: (conversationPrefix: string) => scopedHarnessConversationId({
      ...args, requestClass: agentContext.requestClass, conversationPrefix,
    }),
  };
}

test("OpenClaw keeps one conversation and lease lookup after a tool turn, model switch and history rewrite", () => {
  const main = keys("run-1");
  const prefixes = [
    { ...request, messages: request.messages.slice(0, 2) },
    { ...request, messages: request.messages.slice(0, 4) },
    { ...request, model: "dari/model/other" },
    { ...request, messages: [{ role: "user", content: "Compacted history" }] },
  ].map(body => interactionConversationPrefix(chatCompletionsToInteraction(body as never)));
  expect(prefixes[0]).not.toBe(prefixes[3]);
  expect(new Set(prefixes.map(main.conversation)).size).toBe(1);
  for (const other of [keys("run-2"), keys("run-1", "main", undefined, "bob")]) {
    expect(other.session).not.toBe(main.session);
    expect(other.pin).not.toBe(main.pin);
    expect(other.conversation(prefixes[0])).not.toBe(main.conversation(prefixes[0]));
  }
});

test("OpenClaw child and background work never become the main conversation", () => {
  const main = keys("root");
  const child = keys("child", "subagent", "root");
  expect(child.session).toBe(main.session);
  expect(child.pin).not.toBe(main.pin);
  const calls = [main, child, keys("other", "subagent", "root"), keys("root", "auxiliary"),
    keys("root", "compaction"), keys("root", "workflow")];
  expect(new Set(calls.map(call => call.conversation("same"))).size).toBe(calls.length);
  expect(openClawRequest(new Headers({ "x-dari-client-harness": "openclaw" }))).toBeUndefined();
});

test("a reset can keep the session ID but never inherits the old revision's lease", () => {
  const first = keys("root");
  const reset = keys("root", "main", undefined, "alice", "rev-2");
  expect(reset.session).toBe(first.session);
  expect(reset.pin).not.toBe(first.pin);
  expect(reset.conversation("same")).not.toBe(first.conversation("same"));
  const legacy = keys("root", "main", undefined, "alice", "");
  expect(legacy.conversation("a")).not.toBe(legacy.conversation("b"));
});
