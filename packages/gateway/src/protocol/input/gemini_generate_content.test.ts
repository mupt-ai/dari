import { expect, test } from "bun:test";

import { encodeProviderContinuationState } from "../../interaction/provider_continuation_state.js";
import type { InteractionResponseFormat, ReasoningControls } from "../../interaction/types.js";
import { encodeGeminiThoughtSignature } from "../gemini_thought_signature.js";
import { geminiGenerateContentToInteraction } from "./gemini_generate_content.js";

const CONTINUATION = {
  kind: "anthropic_thinking" as const,
  source: { provider: "anthropic", api: "anthropic-messages", model: "claude-opus-4-8" },
  thinking: "Listing first.",
  signature: "sig-1",
};

// A Gemini CLI turn: its history strips call ids, and Dari's signature rides on
// the first function call of the model turn.
test("Gemini contents become ordered interaction items with reasoning restored from Dari's signature", () => {
  const request = geminiGenerateContentToInteraction({
    model: "dari/routing",
    systemInstruction: { role: "user", parts: [{ text: "You are Gemini CLI." }, { text: "Be brief." }] },
    contents: [
      {
        role: "user",
        parts: [
          { text: "Describe this." },
          { inlineData: { mimeType: "image/png", data: "aGVsbG8=" } },
          { inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } },
        ],
      },
      {
        role: "model",
        parts: [
          { text: "Thinking about it", thought: true },
          {
            functionCall: { name: "run_shell_command", args: { command: "ls" } },
            thoughtSignature: encodeGeminiThoughtSignature([encodeProviderContinuationState(CONTINUATION)]),
          },
          { functionCall: { name: "read_file", args: { path: "a.ts" } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "read_file", response: { output: "contents" } } },
          { functionResponse: { name: "run_shell_command", response: { output: "a.ts" } } },
        ],
      },
      // Gemini CLI's own synthetic signature is not Dari's and restores nothing.
      { role: "model", parts: [{ text: "Done.", thoughtSignature: "skip_thought_signature_validator" }, { text: "" }] },
    ],
  }, { stream: true });

  expect(request.model).toBe("dari/routing");
  expect(request.stream).toBe(true);
  expect(request.instructions).toBe("You are Gemini CLI.\nBe brief.");
  expect(request.items).toEqual([
    {
      type: "message",
      role: "user",
      contentShape: "parts",
      content: [
        { type: "text", text: "Describe this." },
        { type: "image", url: "data:image/png;base64,aGVsbG8=" },
        { type: "document", mimeType: "application/pdf", data: "JVBERi0=" },
      ],
    },
    { type: "reasoning", summary: [], content: [], source: CONTINUATION.source, continuation: CONTINUATION },
    { type: "tool_call", callId: "call_1_1", kind: "function", name: "run_shell_command", input: { command: "ls" } },
    { type: "tool_call", callId: "call_1_2", kind: "function", name: "read_file", input: { path: "a.ts" } },
    // Responses without ids pair with the open call of the same name.
    { type: "tool_result", callId: "call_1_2", kind: "function", name: "read_file", output: "{\"output\":\"contents\"}", outputShape: "string" },
    { type: "tool_result", callId: "call_1_1", kind: "function", name: "run_shell_command", output: "{\"output\":\"a.ts\"}", outputShape: "string" },
    { type: "message", role: "assistant", contentShape: "parts", content: [{ type: "text", text: "Done." }] },
  ]);
});

test("Gemini tools, tool config, thinking, and JSON output map to interaction controls", () => {
  const base = { model: "dari/routing", contents: [{ role: "user", parts: [{ text: "hi" }] }] };
  const request = geminiGenerateContentToInteraction({
    ...base,
    tools: [
      { googleSearch: {} },
      { urlContext: {} },
      {
        functionDeclarations: [
          { name: "glob", description: "Find files.", parametersJsonSchema: { type: "object", properties: { pattern: { type: "string" } } } },
          { name: "ls", parameters: { type: "OBJECT", properties: { dir: { type: "STRING" }, depth: { type: "INTEGER" }, names: { type: "ARRAY", items: { type: "STRING" }, maxItems: "12" } } } },
        ],
      },
    ],
    toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["glob"] } },
    generationConfig: {
      temperature: 0,
      topP: 1,
      maxOutputTokens: 512,
      stopSequences: ["END"],
      thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 },
      responseMimeType: "application/json",
      responseSchema: { type: "OBJECT", properties: { ok: { type: "BOOLEAN" } } },
    },
  }, { stream: false });

  expect(request.tools).toEqual([
    { kind: "hosted", type: "web_search", config: {} },
    { kind: "function", name: "glob", description: "Find files.", parameters: { type: "object", properties: { pattern: { type: "string" } } } },
    { kind: "function", name: "ls", parameters: { type: "object", properties: { dir: { type: "string" }, depth: { type: "integer" }, names: { type: "array", items: { type: "string" }, maxItems: 12 } } } },
  ]);
  expect(request.toolChoice).toEqual({ kind: "function", name: "glob" });
  expect(request.generation).toEqual({ temperature: 0, topP: 1, maxOutputTokens: 512, stop: ["END"] });
  expect(request.reasoning).toEqual({ enabled: true });
  expect(request.responseFormat).toEqual({ type: "json_schema", name: "response", schema: { type: "object", properties: { ok: { type: "boolean" } } } });

  const cases: Array<[Record<string, unknown>, ReasoningControls | undefined, InteractionResponseFormat | undefined]> = [
    [{ thinkingConfig: { thinkingLevel: "HIGH" } }, { effort: "high", enabled: true }, undefined],
    [{ thinkingConfig: { thinkingLevel: "XHIGH" } }, { effort: "xhigh", enabled: true }, undefined],
    [{ thinkingConfig: { thinkingBudget: 0 } }, { effort: "off" }, undefined],
    [{ thinkingConfig: { thinkingBudget: -1 } }, { enabled: true }, undefined],
    [{ responseMimeType: "application/json" }, undefined, { type: "json_object" }],
  ];
  for (const [generationConfig, reasoning, responseFormat] of cases) {
    const mapped = geminiGenerateContentToInteraction({ ...base, generationConfig }, { stream: false });
    expect({ reasoning: mapped.reasoning, responseFormat: mapped.responseFormat }).toEqual({ reasoning, responseFormat });
  }
  const choices = [
    [{ mode: "NONE" }, "none"],
    [{ mode: "ANY" }, "required"],
    [{ mode: "AUTO" }, "auto"],
  ] as const;
  for (const [functionCallingConfig, toolChoice] of choices) {
    expect(geminiGenerateContentToInteraction({ ...base, toolConfig: { functionCallingConfig } }, { stream: false }).toolChoice).toBe(toolChoice);
  }
});

test("Gemini parts without an interaction form are rejected", () => {
  const reject = (part: Record<string, unknown>) => () => geminiGenerateContentToInteraction({
    model: "dari/routing",
    contents: [{ role: "user", parts: [part] }],
  }, { stream: false });
  expect(reject({ fileData: { mimeType: "image/png", fileUri: "gs://bucket/a.png" } })).toThrow("send the file as inlineData");
  expect(reject({ executableCode: { language: "PYTHON", code: "print(1)" } })).toThrow("contents.0.parts.0 is not a supported Gemini part.");
  expect(reject({ inlineData: { mimeType: "audio/wav", data: "AAAA" } })).toThrow("inlineData of type 'audio/wav' is not supported.");
});
