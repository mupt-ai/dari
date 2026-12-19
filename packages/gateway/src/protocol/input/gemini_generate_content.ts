import { isRecord, type ReasoningEffort } from "@mupt-ai/dari-router/policy-engine";

import { HttpError } from "../../http/errors.js";
import { decodeUntrustedPortableReasoningState } from "../../interaction/portable_reasoning_state.js";
import { decodeUntrustedProviderContinuationState } from "../../interaction/provider_continuation_state.js";
import type {
  InteractionContent,
  InteractionItem,
  InteractionReasoning,
  InteractionRequest,
  InteractionResponseFormat,
  InteractionTool,
  InteractionToolChoice,
  ReasoningControls,
} from "../../interaction/types.js";
import { decodeGeminiThoughtSignature } from "../gemini_thought_signature.js";
import { geminiRouterModel } from "./router_model.js";

/* Gemini API generateContent, as Gemini CLI sends it. The model comes from the
   request path, so the caller sets `payload.model`; `stream` comes from the
   method (`streamGenerateContent`). */
export function geminiGenerateContentToInteraction(
  payload: Record<string, unknown>,
  args: { stream: boolean },
): InteractionRequest {
  const config = optionalRecord(payload.generationConfig, "generationConfig") ?? {};
  return {
    sourceProtocol: "gemini_generate_content",
    model: geminiRouterModel(requiredString(payload.model, "model")),
    instructions: systemInstruction(payload.systemInstruction),
    items: geminiItems(payload.contents),
    tools: geminiTools(payload.tools),
    toolChoice: geminiToolChoice(payload.toolConfig),
    generation: {
      temperature: optionalNumber(config.temperature, "generationConfig.temperature"),
      topP: optionalNumber(config.topP, "generationConfig.topP"),
      maxOutputTokens: optionalNumber(config.maxOutputTokens, "generationConfig.maxOutputTokens"),
      stop: stopSequences(config.stopSequences),
    },
    reasoning: geminiReasoning(config.thinkingConfig),
    responseFormat: geminiResponseFormat(config),
    stream: args.stream,
  };
}

function systemInstruction(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (!isRecord(value) || !Array.isArray(value.parts)) {
    throw invalidRequest("systemInstruction must be a Content object.", "systemInstruction");
  }
  const text = value.parts
    .flatMap((part) => (isRecord(part) && typeof part.text === "string" && part.thought !== true ? [part.text] : []))
    .join("\n");
  return text.length > 0 ? text : undefined;
}

/* Gemini function calls may come without ids (Gemini CLI strips its own), so a
   missing id is synthesized per turn and position, and each functionResponse
   without one pairs with the oldest open call of the same name. */
function geminiItems(value: unknown): InteractionItem[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalidRequest("contents must be a non-empty array.", "contents");
  }
  const items: InteractionItem[] = [];
  const openCalls: Array<{ callId: string; name: string }> = [];
  for (const [turnIndex, rawContent] of value.entries()) {
    const param = `contents.${turnIndex}`;
    if (!isRecord(rawContent) || !Array.isArray(rawContent.parts)) {
      throw invalidRequest(`${param} must be a Content object with parts.`, param);
    }
    const role = rawContent.role === "model" ? "assistant" : "user";
    let buffered: InteractionContent[] = [];
    const flush = () => {
      if (buffered.length === 0) return;
      items.push({ type: "message", role, content: buffered, contentShape: "parts" });
      buffered = [];
    };
    let reasoningRestored = false;
    for (const [partIndex, rawPart] of rawContent.parts.entries()) {
      const partParam = `${param}.parts.${partIndex}`;
      if (!isRecord(rawPart)) throw invalidRequest(`${partParam} must be an object.`, partParam);
      // Dari's reasoning state rides on a part's signature; it precedes the turn's content.
      if (role === "assistant" && !reasoningRestored && typeof rawPart.thoughtSignature === "string") {
        const reasoning = signatureReasoning(rawPart.thoughtSignature, `${partParam}.thoughtSignature`);
        if (reasoning !== null) {
          flush();
          items.push(...reasoning);
          reasoningRestored = true;
        }
      }
      // Thought text is display-only; its state travels in the signature.
      if (rawPart.thought === true) continue;
      if (typeof rawPart.text === "string") {
        if (rawPart.text.length > 0) buffered.push({ type: "text", text: rawPart.text });
        continue;
      }
      if (isRecord(rawPart.inlineData)) {
        buffered.push(inlineData(rawPart.inlineData, `${partParam}.inlineData`));
        continue;
      }
      if (isRecord(rawPart.functionCall)) {
        flush();
        const call = rawPart.functionCall;
        const name = requiredString(call.name, `${partParam}.functionCall.name`);
        const callId = typeof call.id === "string" && call.id.length > 0 ? call.id : `call_${turnIndex}_${partIndex}`;
        openCalls.push({ callId, name });
        items.push({
          type: "tool_call",
          callId,
          kind: "function",
          name,
          input: isRecord(call.args) ? call.args : {},
        });
        continue;
      }
      if (isRecord(rawPart.functionResponse)) {
        flush();
        const response = rawPart.functionResponse;
        const name = requiredString(response.name, `${partParam}.functionResponse.name`);
        const callId = pairedCallId(openCalls, response.id, name, turnIndex, partIndex);
        items.push({
          type: "tool_result",
          callId,
          kind: "function",
          name,
          output: JSON.stringify(response.response ?? {}),
          outputShape: "string",
        });
        continue;
      }
      if (isRecord(rawPart.fileData)) {
        throw new HttpError(400, "fileData parts are not supported; send the file as inlineData.", "unsupported_content", partParam);
      }
      // executableCode, codeExecutionResult, and other parts have no interaction form.
      throw new HttpError(400, `${partParam} is not a supported Gemini part.`, "unsupported_content", partParam);
    }
    flush();
  }
  return items;
}

function pairedCallId(
  openCalls: Array<{ callId: string; name: string }>,
  id: unknown,
  name: string,
  turnIndex: number,
  partIndex: number,
): string {
  const index = typeof id === "string" && id.length > 0
    ? openCalls.findIndex((call) => call.callId === id)
    : openCalls.findIndex((call) => call.name === name);
  if (index >= 0) return openCalls.splice(index, 1)[0]!.callId;
  return typeof id === "string" && id.length > 0 ? id : `call_${turnIndex}_${partIndex}`;
}

function signatureReasoning(signature: string, param: string): InteractionReasoning[] | null {
  const states = decodeGeminiThoughtSignature(signature);
  if (states === null) return null;
  return states.map((state) => {
    const continuation = decodeUntrustedProviderContinuationState(state);
    if (continuation) return { type: "reasoning", summary: [], content: [], source: continuation.source, continuation };
    const portable = decodeUntrustedPortableReasoningState(state);
    if (!portable) {
      throw new HttpError(400, `${param} carries an invalid Dari reasoning state.`, "invalid_provider_continuation_state", param);
    }
    return { type: "reasoning", summary: [], content: [], ...(portable.source ? { source: portable.source } : {}) };
  });
}

function inlineData(value: Record<string, unknown>, param: string): InteractionContent {
  const mimeType = requiredString(value.mimeType, `${param}.mimeType`);
  const data = requiredString(value.data, `${param}.data`);
  if (mimeType === "application/pdf") return { type: "document", mimeType, data };
  if (mimeType.startsWith("image/")) return { type: "image", url: `data:${mimeType};base64,${data}` };
  throw new HttpError(400, `inlineData of type '${mimeType}' is not supported.`, "unsupported_content", `${param}.mimeType`);
}

function geminiTools(value: unknown): InteractionTool[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalidRequest("tools must be an array.", "tools");
  const tools: InteractionTool[] = [];
  for (const [toolIndex, rawTool] of value.entries()) {
    const param = `tools.${toolIndex}`;
    if (!isRecord(rawTool)) throw invalidRequest(`${param} must be an object.`, param);
    if (rawTool.googleSearch !== undefined || rawTool.googleSearchRetrieval !== undefined) {
      tools.push({ kind: "hosted", type: "web_search", config: {} });
    }
    // urlContext has no interaction form; Gemini CLI falls back to fetching the URL itself.
    if (rawTool.functionDeclarations === undefined) continue;
    if (!Array.isArray(rawTool.functionDeclarations)) {
      throw invalidRequest(`${param}.functionDeclarations must be an array.`, `${param}.functionDeclarations`);
    }
    for (const [index, declaration] of rawTool.functionDeclarations.entries()) {
      const declarationParam = `${param}.functionDeclarations.${index}`;
      if (!isRecord(declaration)) throw invalidRequest(`${declarationParam} must be an object.`, declarationParam);
      const parameters = isRecord(declaration.parametersJsonSchema)
        ? declaration.parametersJsonSchema
        : isRecord(declaration.parameters) ? jsonSchema(declaration.parameters) as Record<string, unknown> : undefined;
      tools.push({
        kind: "function",
        name: requiredString(declaration.name, `${declarationParam}.name`),
        ...(typeof declaration.description === "string" ? { description: declaration.description } : {}),
        parameters: parameters ?? { type: "object", properties: {} },
      });
    }
  }
  return tools;
}

// Counts the Gemini API types as int64, which its JSON form writes as a string.
const SCHEMA_COUNTS = new Set(["minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties"]);

// The `parameters` form is OpenAPI with upper-case type names (`OBJECT`) and
// string counts (`"maxItems": "12"`).
function jsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonSchema);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if (key === "type" && typeof entry === "string") return [key, entry.toLowerCase()];
    if (SCHEMA_COUNTS.has(key) && typeof entry === "string" && /^\d+$/.test(entry)) return [key, Number(entry)];
    return [key, jsonSchema(entry)];
  }));
}

function geminiToolChoice(value: unknown): InteractionToolChoice | undefined {
  if (!isRecord(value) || !isRecord(value.functionCallingConfig)) return undefined;
  const { mode, allowedFunctionNames } = value.functionCallingConfig;
  if (mode === "NONE") return "none";
  if (mode === "ANY") {
    return Array.isArray(allowedFunctionNames) && allowedFunctionNames.length === 1
      && typeof allowedFunctionNames[0] === "string"
      ? { kind: "function", name: allowedFunctionNames[0] }
      : "required";
  }
  return mode === "AUTO" || mode === "VALIDATED" ? "auto" : undefined;
}

const THINKING_LEVELS: Record<string, ReasoningEffort> = {
  MINIMAL: "minimal",
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  XHIGH: "xhigh",
};

function geminiReasoning(value: unknown): ReasoningControls | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw invalidRequest("thinkingConfig must be an object.", "generationConfig.thinkingConfig");
  const level = typeof value.thinkingLevel === "string" ? THINKING_LEVELS[value.thinkingLevel.toUpperCase()] : undefined;
  if (level !== undefined) return { effort: level, enabled: true };
  const budget = value.thinkingBudget;
  if (typeof budget !== "number") return undefined;
  // Antigravity CLI sends a zero budget for any model it was not told thinks,
  // so this asks for the "off" level, which a model without one does not take.
  if (budget === 0) return { effort: "off" };
  // -1 asks the model to pick its own budget. A token budget is Gemini's
  // own unit, and the model served may be another maker's, so it only asks
  // for thinking.
  return { enabled: true };
}

function geminiResponseFormat(config: Record<string, unknown>): InteractionResponseFormat | undefined {
  if (config.responseMimeType !== "application/json") return undefined;
  const schema = isRecord(config.responseJsonSchema)
    ? config.responseJsonSchema
    : isRecord(config.responseSchema) ? jsonSchema(config.responseSchema) as Record<string, unknown> : undefined;
  return schema ? { type: "json_schema", name: "response", schema } : { type: "json_object" };
}

function stopSequences(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw invalidRequest("stopSequences must be an array of strings.", "generationConfig.stopSequences");
  }
  return value;
}

function optionalRecord(value: unknown, param: string): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw invalidRequest(`${param} must be an object.`, param);
  return value;
}

function optionalNumber(value: unknown, param: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalidRequest(`${param} must be a number.`, param);
  return value;
}

function requiredString(value: unknown, param: string): string {
  if (typeof value !== "string" || value.length === 0) throw invalidRequest(`${param} must be a non-empty string.`, param);
  return value;
}

function invalidRequest(message: string, param?: string): HttpError {
  return new HttpError(400, message, "invalid_request_error", param);
}
