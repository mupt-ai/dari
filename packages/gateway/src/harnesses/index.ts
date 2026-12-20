import type { ChatMessage } from "@mupt-ai/dari-router/policy-engine";

import { antigravity } from "./antigravity.js";
import { claudeCode } from "./claude_code.js";
import { codex } from "./codex.js";
import { hermes } from "./hermes.js";
import { grokBuild } from "./grok_build.js";
import { museCode } from "./muse_code.js";
import { openclaw } from "./openclaw.js";
import { opencode } from "./opencode.js";
import { pi } from "./pi.js";

/** A coding agent the gateway serves. */
export type Harness = {
  id: string;
  // The headers it describes itself and each request with: which agent it
  // is, its session, and what the request is for. A connected gateway passes
  // them on to hosted Dari.
  headers: readonly string[];
  // Its own plan serves only it, so only its own headers name it.
  ownPlanOnly?: true;
  // Whether a user message or text part is one this agent wrote itself
  // (project instructions, memory, environment listings, hook output),
  // recognized whole by the agent's fixed structure. The routing policy reads
  // the conversation without them; provider-bound requests keep them.
  injectedText?: (text: string) => boolean;
};

export const HARNESSES = [claudeCode, codex, museCode, opencode, pi, openclaw, hermes, antigravity, grokBuild] as const;

export type ClientHarness = (typeof HARNESSES)[number]["id"];

export const CLIENT_HARNESSES: readonly string[] = HARNESSES.map((harness) => harness.id);

/** The agents whose own plan serves only them. */
export const OWN_PLAN_HARNESSES: readonly ClientHarness[] = HARNESSES
  .filter((harness) => "ownPlanOnly" in harness)
  .map((harness) => harness.id);

/**
 * The routing policy's view of a conversation from `harness`: without the
 * user messages and text parts the agent wrote itself. A user message left
 * empty goes too. Text is never cut out of a part.
 */
export function harnessSelectorMessages(
  harness: ClientHarness | undefined,
  messages: ChatMessage[],
): ChatMessage[] {
  const injected = (HARNESSES.find((entry) => entry.id === harness) as Harness | undefined)?.injectedText;
  if (injected === undefined) return messages;
  return messages.flatMap((message) => {
    if (message.role !== "user") return [message];
    if (typeof message.content === "string") return injected(message.content) ? [] : [message];
    if (!Array.isArray(message.content)) return [message];
    const content = message.content.filter(
      (part) => !(part.type === "text" && typeof part.text === "string" && injected(part.text)),
    );
    if (content.length === message.content.length) return [message];
    return content.length === 0 ? [] : [{ ...message, content }];
  });
}
