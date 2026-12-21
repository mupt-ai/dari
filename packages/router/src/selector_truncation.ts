// Selector prompt sizing. The selector can see a front-trimmed view of the
// conversation; the eventual provider call still receives the full request.

import { elideMiddle } from "./routing_history.js";
import { isRecord, type ChatMessage } from "./types.js";

const SELECTOR_TRUNCATION_MARKER = "<earlier messages truncated for routing>";
// Eval relevance reads the first user message as the task, not this notice.
const MARKER_MESSAGE: ChatMessage = { role: "system", content: SELECTOR_TRUNCATION_MARKER };

// The selector request embeds the conversation as JSON inside a string.
// Measure both layers of escaping, just like the request window does.
function wireChars(messages: ChatMessage[]): number {
  return JSON.stringify(JSON.stringify(messages)).length;
}

// First try removing history without shortening the final message. A
// trailing tool exchange yields to the latest user request if both cannot fit.
export function olderMessageChars(messages: ChatMessage[]): number {
  if (messages.length <= 1) return 0;
  return Math.max(
    0,
    wireChars(messages) - wireChars([MARKER_MESSAGE, messages.at(-1)!]),
  );
}

// Drop the oldest agent messages first: the latest turns carry the routing
// signal and the user's messages carry their intent, so user messages go,
// oldest first, only once no older agent message is left.
export function trimMessagesFromFront(messages: ChatMessage[], dropChars: number): ChatMessage[] {
  const targetLength = Math.max(0, wireChars(messages) - Math.max(0, dropChars));
  const kept = [...messages];
  while (kept.length > 1 && wireChars([MARKER_MESSAGE, ...kept]) > targetLength) {
    const agentIndex = kept.findIndex(
      (message, index) => index < kept.length - 1 && message.role !== "user",
    );
    // Once only the request and a trailing agent message remain, keep the
    // request. A large tool result can otherwise fill the entire window.
    if (kept.length === 2 && kept[0]!.role === "user" && kept[1]!.role !== "user") {
      kept.pop();
    } else {
      kept.splice(agentIndex >= 0 ? agentIndex : 0, 1);
    }
  }

  const marked = [MARKER_MESSAGE, ...kept];
  if (wireChars(marked) <= targetLength) return marked;

  if (kept.length === 1) {
    const first = kept[0]!;
    const trimmableContent = trimSourceContent(first);
    if (trimmableContent === null) return [MARKER_MESSAGE];
    const prefix = `${SELECTOR_TRUNCATION_MARKER}\n`;
    let limit = trimmableContent.length;
    let content = prefix + trimmableContent;
    while (limit > 0) {
      const excess = wireChars([{ ...first, content }]) - targetLength;
      if (excess <= 0) break;
      // Escaped text can cost several characters per source character.
      limit -= Math.min(excess, Math.ceil(limit / 2));
      content = prefix + elideMiddle(trimmableContent, limit);
    }
    return [{ ...first, content }];
  }

  return [MARKER_MESSAGE];
}

function trimSourceContent(message: ChatMessage): string | null {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return null;
  return message.content.map(formatContentPartForTrim).join("\n");
}

function formatContentPartForTrim(part: Record<string, unknown>): string {
  if (isRecord(part) && part.type === "text" && typeof part.text === "string") return part.text;
  if (isRecord(part) && part.type === "image_url") return "<image omitted>";
  return JSON.stringify(part);
}
