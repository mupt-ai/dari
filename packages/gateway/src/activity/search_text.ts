/* The text a step adds to its conversation, stored for trace search: the
   model's previous reply and the person's new message, read from the
   step's retained request. A conversation's last reply reaches no later
   request, so it is the one reply search does not find. Tool calls and
   their output, and what an agent injects into a user message, are left
   out. */

import { isBackgroundRequest, type InteractionContent, type InteractionItem, type InteractionRequest } from "../interaction/types.js";
import { RETAINED_INTERACTION_REQUEST_FORMAT } from "../telemetry/requests/retained_interaction_request.js";

/** A step's text past this length is cut. */
export const SEARCH_TEXT_MAX_CHARS = 32_000;

// What Claude Code and Codex add to a user message around what the person typed.
const INJECTED = /<(system-reminder|environment_context|user_instructions|INSTRUCTIONS)>[\s\S]*?<\/\1>/g;

/** A step's searchable text, from its retained request; null when it adds none. */
export function stepSearchText(clientRequestJson: string | null, clientRequestFormat: string | null): string | null {
  if (clientRequestJson === null || clientRequestFormat !== RETAINED_INTERACTION_REQUEST_FORMAT) return null;
  let request: InteractionRequest;
  try {
    request = JSON.parse(clientRequestJson) as InteractionRequest;
  } catch {
    return null;
  }
  if (!Array.isArray(request.items) || isBackgroundRequest(request)) return null;
  const text = newText(request.items).join("\n\n").trim();
  return text === "" ? null : clean(text);
}

// Postgres rejects NUL in text and invalid UTF-8, and a failed insert would
// roll back the whole report, so drop NULs, cut on a character boundary, and
// replace lone surrogates.
function clean(text: string): string {
  let cut = text.replaceAll("\u0000", "").slice(0, SEARCH_TEXT_MAX_CHARS);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

// The text of the request's last two parts: the model's latest turn and
// what followed it, walking back from the end.
function newText(items: readonly InteractionItem[]): string[] {
  const texts: string[] = [];
  let inModelTurn = false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    const fromModel = item.type === "tool_call" || item.type === "reasoning" || item.type === "hosted_tool_call"
      || (item.type === "message" && item.role === "assistant");
    if (fromModel) inModelTurn = true;
    else if (inModelTurn && (item.type === "tool_result" || (item.type === "message" && item.role === "user"))) break;
    if (item.type !== "message" || (item.role !== "user" && item.role !== "assistant")) continue;
    const text = contentText(item.content).replace(INJECTED, "").trim();
    if (text !== "") texts.push(text);
  }
  return texts.reverse();
}

function contentText(content: InteractionContent[] | string | null | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}
