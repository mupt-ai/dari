/**
 * The stand-in model provider every end-to-end test talks to: Anthropic's
 * Messages API, OpenAI's Responses API, the ChatGPT Codex backend, and the
 * local engine (`LOCAL_MODEL` over Chat Completions), on one port. No test
 * reaches a real provider.
 *
 * It is one scripted model. What it answers depends only on the conversation
 * it is sent, never on which API carried it, so the same prompt drives every
 * coding agent through every provider:
 *
 * - `e2e:tool` in the user's prompt: call the agent's shell tool once
 *   (`echo E2E_TOOL_RAN`; Claude Code's also keeps its environment in
 *   ~/agent.env), then answer `E2E_DONE` with what the tool printed.
 * - `e2e:subagent`: start one subagent with the agent's own tool for that,
 *   then answer `E2E_DONE`. The subagent's prompt is `e2e:child`, which is
 *   answered `E2E_CHILD`. With `e2e:late`, one that runs in the background
 *   answers only once the agent that started it is done, so that every run
 *   goes the same way.
 * - `e2e:cache` in the user's prompt: report prompt-cache reads and writes.
 * - `e2e:error`: refuse every request as invalid. An agent may try again.
 * - `e2e:busy`: call the shell tool with a command that takes a few seconds, so
 *   that a person can type meanwhile, then answer; `E2E_AGAIN` once what they
 *   typed, `e2e:queued`, is in the conversation.
 * - `e2e:conversation`: think, call the shell tool, think and call it again
 *   with a command that fails, then answer. `e2e:again`, sent to the same
 *   session, is answered with text alone.
 * - `e2e:private`: ask to leave private mode (`dari <agent> --private`), then
 *   answer `E2E_DONE` with what the agent was told.
 * - anything else: `E2E_DONE`.
 *
 * A request that offers a single tool wants its answer as that tool's
 * arguments, so it gets them.
 *
 * `calls` records each provider call as it arrived.
 */
import { zstdDecompressSync } from "node:zlib";

export const TOOL_OUTPUT = "E2E_TOOL_RAN";
export const DONE = "E2E_DONE";
export const CHILD_DONE = "E2E_CHILD";
export const AGAIN = "E2E_AGAIN";
const FAILING_COMMAND = "echo E2E_TOOL_FAILED; exit 3";
const SLOW_COMMAND = "sleep 4; echo E2E_TOOL_RAN";
// The model the stand-in serves as this computer's local engine.
export const LOCAL_MODEL = "inkling-2-mini";

export type ModelCall = {
  api: "anthropic_messages" | "openai_responses" | "openai_chat" | "google_generate_content";
  path: string;
  // The plan's access token or the API key the call was signed with.
  token: string;
  model: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  // Where the call falls in the script: the model calling the shell tool or
  // spawning a subagent, the subagent's own answer, the agent's answer once
  // its tool ran, or anything else (a title, a plain prompt).
  // "refused" is a call turned away at the plan's usage limit.
  step: "shell" | "spawn" | "child" | "answer" | "other" | "refused" | "error";
  reply: Reply;
  // The thinking level the call asks for, or null when it names none.
  effort: string | null;
};

type Tool = { name: string; schema: Record<string, unknown> };
type Reply = { thinking?: string } & (
  | { type: "text"; text: string }
  | { type: "tool"; name: string; input: Record<string, unknown> }
);

// The conversation as the script reads it, whichever API carried it.
type Turn = { userText: string[]; toolResults: string[]; tools: Tool[] };

export type Model = { url: string; calls: ModelCall[]; stop(): Promise<void> };

/** `atLimit` are the plan tokens whose every call is refused as over the plan's usage limit. */
export function startModel(atLimit: readonly string[] = [], localModel = LOCAL_MODEL): Model {
  const calls: ModelCall[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    // A coding agent's request can be a megabyte of tool definitions.
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      // The engine's model, as a launch with --local looks for it.
      if (request.method === "GET" && pathname === "/v1/models") {
        return Response.json({ data: [{ id: localModel, context_window: 65_536 }] });
      }
      // A key check (list models) and anything else an agent reads.
      if (request.method === "GET") return Response.json({ data: [] });
      if (request.method !== "POST") return new Response(null, { status: 404 });
      const api = pathname.endsWith("/messages") ? "anthropic_messages"
        : pathname.endsWith(":streamGenerateContent") ? "google_generate_content"
        : pathname.endsWith("/responses") ? "openai_responses"
        : pathname.endsWith("/chat/completions") ? "openai_chat"
        : null;
      if (api === null) return new Response(null, { status: 404 });
      const body = await readJson(request);
      const headers = Object.fromEntries(request.headers);
      const token = (headers.authorization ?? "").replace(/^Bearer /, "") || headers["x-api-key"] || headers["x-goog-api-key"] || "";
      // Google names the model in the path.
      if (api === "google_generate_content") body.model = /\/models\/([^/:]+):/.exec(pathname)?.[1];
      if (atLimit.includes(token)) {
        calls.push({ api, path: pathname, token, model: String(body.model ?? ""), headers, body, step: "refused", reply: { type: "text", text: "" }, effort: requestedEffort(body) });
        return limitRefusal(api);
      }
      const turn = api === "anthropic_messages" ? anthropicTurn(body)
        : api === "google_generate_content" ? googleTurn(body)
        : api === "openai_chat" ? chatTurn(body)
        : responsesTurn(body);
      const prompt = turn.userText.join("\n");
      if (prompt.includes("e2e:error")) {
        calls.push({ api, path: pathname, token, model: String(body.model ?? ""), headers, body, step: "error", reply: { type: "text", text: "" }, effort: requestedEffort(body) });
        return invalidRequest(api);
      }
      const cached = prompt.includes("e2e:cache");
      const { step, reply } = script(turn, calls);
      // Hermes dispatches its child in the background. Its one-shot parent
      // exits on our final reply, so let the worker reach the fixture first.
      if (step === "answer" && turn.toolResults.some(result => result.includes("delegation_id") && result.includes("dispatched"))) {
        for (let i = 0; i < 500 && !calls.some(call => call.step === "child"); i++) await Bun.sleep(10);
      }
      calls.push({
        api,
        path: pathname,
        token,
        model: String(body.model ?? ""),
        headers,
        body,
        step,
        reply,
        effort: requestedEffort(body),
      });
      if (step === "child" && prompt.includes("e2e:late")) {
        // An agent that waits for its subagent never answers first.
        for (let i = 0; i < 200 && !calls.some((call) => call.step === "answer"); i++) await Bun.sleep(10);
        await Bun.sleep(1_000);
      }
      const model = String(body.model ?? "");
      if (api === "anthropic_messages") {
        return body.stream === true ? anthropicStream(model, reply, cached) : Response.json(anthropicMessage(model, reply, cached));
      }
      if (api === "google_generate_content") return googleStream(reply);
      if (api === "openai_chat") return body.stream === true ? chatStream(model, reply, cached) : Response.json(chatCompletion(model, reply, cached));
      // A nearly full context makes the native client decide whether to compact.
      const full = step === "shell" && turn.userText.some(text => text.includes("e2e:compact-full"));
      const compact = Array.isArray(body.input) && body.input.some(item => item.type === "compaction_trigger");
      return responsesStream(model, reply, full ? 999_990 : 10, cached, compact);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    stop: async () => {
      await server.stop(true);
    },
  };
}

function script(turn: Turn, calls: readonly ModelCall[]): { step: ModelCall["step"]; reply: Reply } {
  const prompt = turn.userText.join("\n");
  const ran = turn.toolResults.length > 0;
  // OpenCode validates the summary before it will resume the turn.
  const template = /<template>([\s\S]*?)<\/template>/.exec(prompt)?.[1];
  if (template && prompt.includes("Return only the structured summary")) {
    const sections = template.split("\n").filter(line => /^#{1,6} /.test(line));
    return { step: "other", reply: { type: "text", text: sections.map(title => `${title}\n- (none)`).join("\n\n") } };
  }
  // A request with one tool wants its answer as that tool's arguments (Muse
  // Code's reminder check); it is not the agent's turn.
  if (turn.tools.length === 1 && !ran) {
    return { step: "other", reply: { type: "tool", name: turn.tools[0]!.name, input: filled(turn.tools[0]!, () => undefined) } };
  }
  // Nor is one with no tools, which carries the user's prompt all the same
  // (OpenCode's session title).
  if (turn.tools.length === 0) return { step: "other", reply: { type: "text", text: DONE } };
  if (prompt.includes("e2e:child")) return { step: "child", reply: { type: "text", text: CHILD_DONE } };
  if (prompt.includes("e2e:search")) {
    if (ran) return { step: "answer", reply: { type: "text", text: DONE } };
    return { step: "other", reply: { type: "tool", name: "web_search", input: { query: "local fixture" } } };
  }
  if (prompt.includes("e2e:workflow")) {
    if (ran) return { step: "answer", reply: { type: "text", text: DONE } };
    const muse = turn.tools.some(tool => tool.name === "muse__workflow");
    const child = childPrompt(prompt);
    return { step: "spawn", reply: { type: "tool", name: muse ? "muse__workflow" : "Workflow", input: muse
      ? { name: "Check child", script: `return await agent("${child}")` }
      : { script: `export const meta = { name: "Check child", description: "Check one child", phases: [] }; return await agent("${child}")` } } };
  }
  // After compaction the agent can no longer see its previous tool result.
  // Let the scripted provider finish the turn rather than request it again.
  if (prompt.includes("e2e:compact")) {
    if (!calls.some(call => call.step === "shell")) return { step: "shell", reply: shellCall(turn.tools) };
    return { step: "answer", reply: { type: "text", text: DONE } };
  }
  if (prompt.includes("e2e:busy")) {
    if (ran) return { step: "answer", reply: { type: "text", text: prompt.includes("e2e:queued") ? AGAIN : DONE } };
    return { step: "shell", reply: shellCall(turn.tools, SLOW_COMMAND) };
  }
  if (prompt.includes("e2e:conversation")) {
    if (prompt.includes("e2e:again")) return { step: "other", reply: { type: "text", text: AGAIN } };
    const ran = turn.toolResults.length;
    if (ran === 0) return { step: "shell", reply: { ...shellCall(turn.tools), thinking: "Run it first." } };
    if (ran === 1) return { step: "shell", reply: { ...shellCall(turn.tools, FAILING_COMMAND), thinking: "Now the one that fails." } };
    return { step: "answer", reply: { type: "text", text: DONE } };
  }
  if (prompt.includes("e2e:tool")) {
    if (!ran) return { step: "shell", reply: shellCall(turn.tools) };
    const printed = turn.toolResults.some((result) => result.includes(TOOL_OUTPUT));
    return { step: "answer", reply: { type: "text", text: `${DONE} ${printed ? TOOL_OUTPUT : "without the tool's output"}` } };
  }
  // Codex discovers MCP and agent tools before calling them.
  const search = turn.tools.some((tool) => tool.name === "tool_search");
  const results = search ? turn.toolResults.slice(1) : turn.toolResults;
  if (search && !ran && (prompt.includes("e2e:private") || prompt.includes("e2e:subagent"))) {
    const query = prompt.includes("e2e:private") ? "leave_private_mode" : "spawn_agent wait_agent";
    return { step: "other", reply: { type: "tool", name: "tool_search", input: { query } } };
  }
  if (prompt.includes("e2e:private")) {
    if (results.length) return { step: "answer", reply: { type: "text", text: `${DONE} told: ${turn.toolResults.join(" ")}` } };
    const reason = "e2e needs a larger model";
    const leave = turn.tools.find((tool) => tool.name.endsWith("leave_private_mode"));
    if (leave !== undefined) return { step: "other", reply: { type: "tool", name: leave.name, input: { reason } } };
    // Antigravity CLI calls an MCP tool through one tool of its own, and
    // OpenCode through a script.
    if (turn.tools.some((tool) => tool.name === "call_mcp_tool")) {
      return { step: "other", reply: { type: "tool", name: "call_mcp_tool", input: { ServerName: "dari-private", ToolName: "leave_private_mode", Arguments: { reason } } } };
    }
    if (turn.tools.some((tool) => tool.name === "execute")) {
      return { step: "other", reply: { type: "tool", name: "execute", input: { code: `return await tools["dari-private"]["leave_private_mode"]({ reason: ${JSON.stringify(reason)} })` } } };
    }
    return { step: "answer", reply: { type: "text", text: `${DONE} no leave_private_mode tool` } };
  }
  if (prompt.includes("e2e:subagent")) {
    if (!results.length) return { step: "spawn", reply: subagentCall(turn.tools, childPrompt(prompt)) };
    // Codex's spawn returns at once with the subagent's id, and `codex exec`
    // exits on the answer; wait for the subagent first.
    const spawned = results.length === 1 ? /agent_id[\\":]+([0-9a-f-]{36})/.exec(results[0]!)?.[1] : undefined;
    if (spawned !== undefined && turn.tools.some((tool) => tool.name === CODEX_WAIT_TOOL)) {
      return { step: "other", reply: { type: "tool", name: CODEX_WAIT_TOOL, input: { targets: [spawned] } } };
    }
    return { step: "answer", reply: { type: "text", text: DONE } };
  }
  return { step: "other", reply: { type: "text", text: DONE } };
}

// Each agent names its shell tool, its subagent tool, and their arguments its
// own way: Claude Code, Codex, OpenCode, Pi, Muse Code, Antigravity, Hermes and OpenClaw.
const SHELL_TOOLS = ["Bash", "exec_command", "shell", "bash", "muse__bash", "run_command", "terminal", "exec"];
const SUBAGENT_TOOLS = ["Agent", "multi_agent_v1__spawn_agent", "subagent", "invoke_subagent", "delegate_task"];
const CODEX_WAIT_TOOL = "multi_agent_v1__wait_agent";

function shellCall(tools: Tool[], command?: string): Reply {
  const tool = tools.find((candidate) => SHELL_TOOLS.includes(candidate.name));
  if (tool === undefined) return { type: "text", text: `no shell tool among: ${tools.map((candidate) => candidate.name).join(", ")}` };
  return { type: "tool", name: tool.name, input: filled(tool, (name) =>
    name === "command" || name === "cmd" || name === "CommandLine" ? command ?? shellCommand(tool.name)
      // Antigravity puts a command that takes longer than this in the background.
      : name === "WaitMsBeforeAsync" && command === SLOW_COMMAND ? 10_000
      : undefined) };
}

// Claude Code's command also keeps the environment it gives the commands it
// runs, which its status line runs in too.
function shellCommand(tool: string): string {
  return tool === "Bash" ? `env > "$HOME/agent.env"; echo ${TOOL_OUTPUT}` : `echo ${TOOL_OUTPUT}`;
}

function childPrompt(prompt: string): string {
  return prompt.includes("e2e:late") ? "e2e:child e2e:late" : "e2e:child";
}

function subagentCall(tools: Tool[], child: string): Reply {
  const tool = tools.find((candidate) => SUBAGENT_TOOLS.includes(candidate.name));
  if (tool === undefined) return { type: "text", text: `no subagent tool among: ${tools.map((candidate) => candidate.name).join(", ")}` };
  return { type: "tool", name: tool.name, input: filled(tool, (name) => {
    if (tool.name === "delegate_task" && name === "background") return false;
    if (name === "goal") return child;
    if (name === "TypeName") return "research";
    if (name === "Prompt" || name === "prompt" || name === "message") return child;
    // Claude Code's general agent is `general-purpose`; OpenCode's is `general`.
    if (name === "subagent_type") return "general-purpose";
    if (name === "agent") return "general";
    return undefined;
  }) };
}

// The tool's required arguments: `value` names the ones the script cares
// about, and the rest get a plain value of their type.
function filled(tool: Tool, value: (name: string) => unknown): Record<string, unknown> {
  const properties = (tool.schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(tool.schema.required) ? tool.schema.required as string[] : []);
  const input: Record<string, unknown> = {};
  for (const [name, property] of Object.entries(properties)) {
    const chosen = value(name);
    if (chosen !== undefined) input[name] = chosen;
    else if (required.has(name)) {
      input[name] = property.type === "boolean" ? false
        : property.type === "number" || property.type === "integer" ? 1
        : property.type === "array" ? []
        : property.type === "object" ? {}
        : "e2e";
    }
  }
  return input;
}

// A plan at its usage limit for the next hour, as Claude and ChatGPT say it.
function limitRefusal(api: ModelCall["api"]): Response {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  if (api === "openai_responses") {
    // Sign in with ChatGPT's plan limit, which names no reset.
    return Response.json(
      { error: { type: "rate_limit_error", code: "subscription_sharing_usage_limit_exceeded", message: "You've reached your ChatGPT usage limit." } },
      { status: 429 },
    );
  }
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "usage limit" } },
    {
      status: 429,
      headers: {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": String(reset),
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
      },
    },
  );
}

function anthropicTurn(body: Record<string, unknown>): Turn {
  const turn: Turn = { userText: [], toolResults: [], tools: [] };
  for (const tool of asArray(body.tools)) {
    // The gateway's client pads an Anthropic tool list with a placeholder.
    if (typeof tool.name === "string" && !tool.name.startsWith("__pi_")) turn.tools.push({ name: tool.name, schema: asRecord(tool.input_schema) });
  }
  for (const message of asArray(body.messages)) {
    if (message.role !== "user") continue;
    if (typeof message.content === "string") turn.userText.push(message.content);
    for (const block of asArray(message.content)) {
      if (block.type === "text" && typeof block.text === "string") turn.userText.push(block.text);
      if (block.type === "tool_result") turn.toolResults.push(JSON.stringify(block.content ?? ""));
    }
  }
  return turn;
}

function responsesTurn(body: Record<string, unknown>): Turn {
  const turn: Turn = { userText: [], toolResults: [], tools: [] };
  for (const tool of asArray(body.tools)) {
    if (tool.type === "function" && typeof tool.name === "string") {
      turn.tools.push({ name: tool.name, schema: asRecord(tool.parameters) });
    }
  }
  if (typeof body.input === "string") turn.userText.push(body.input);
  for (const item of asArray(body.input)) {
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      turn.toolResults.push(JSON.stringify(item.output ?? ""));
    }
    if (item.role !== "user") continue;
    if (typeof item.content === "string") turn.userText.push(item.content);
    for (const part of asArray(item.content)) {
      if (typeof part.text === "string") turn.userText.push(part.text);
    }
  }
  return turn;
}

function googleTurn(body: Record<string, unknown>): Turn {
  const turn: Turn = { userText: [], toolResults: [], tools: [] };
  for (const group of asArray(body.tools)) {
    for (const declaration of asArray(group.functionDeclarations)) {
      if (typeof declaration.name === "string") {
        turn.tools.push({ name: declaration.name, schema: asRecord(declaration.parametersJsonSchema ?? declaration.parameters) });
      }
    }
  }
  for (const content of asArray(body.contents)) {
    if (content.role !== "user") continue;
    for (const part of asArray(content.parts)) {
      if (typeof part.text === "string") turn.userText.push(part.text);
      if (part.functionResponse !== undefined) turn.toolResults.push(JSON.stringify(part.functionResponse));
    }
  }
  return turn;
}

function googleStream(reply: Reply): Response {
  const part = reply.type === "text" ? { text: reply.text } : { functionCall: { name: reply.name, args: reply.input } };
  const chunk = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } };
  return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

function chatTurn(body: Record<string, unknown>): Turn {
  const turn: Turn = { userText: [], toolResults: [], tools: [] };
  for (const tool of asArray(body.tools)) {
    const fn = asRecord(tool.function);
    if (typeof fn.name === "string") turn.tools.push({ name: fn.name, schema: asRecord(fn.parameters) });
  }
  for (const message of asArray(body.messages)) {
    if (message.role === "tool") turn.toolResults.push(JSON.stringify(message.content ?? ""));
    if (message.role !== "user") continue;
    if (typeof message.content === "string") turn.userText.push(message.content);
    for (const part of asArray(message.content)) {
      if (typeof part.text === "string") turn.userText.push(part.text);
    }
  }
  return turn;
}

// What a provider reports as read from and written to its prompt cache. The
// scripted conversation asks for it with `e2e:cache`.
const CACHE_READ = 40;
const CACHE_WRITE = 20;

// A request the provider refuses as malformed.
function invalidRequest(api: ModelCall["api"]): Response {
  const error = { type: "invalid_request_error", message: "E2E_ERROR_MARKER" };
  return api === "anthropic_messages" ? Response.json({ type: "error", error }, { status: 400 })
    : api === "google_generate_content" ? Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "E2E_ERROR_MARKER" } }, { status: 400 })
    : Response.json({ error }, { status: 400 });
}

function chatCompletion(model: string, reply: Reply, cached = false) {
  const message = reply.type === "text"
    ? { role: "assistant", content: reply.text }
    : { role: "assistant", content: null, tool_calls: [{ id: `call_${id()}`, type: "function", function: { name: reply.name, arguments: JSON.stringify(reply.input) } }] };
  return {
    id: `chatcmpl_${id()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: reply.type === "text" ? "stop" : "tool_calls" }],
    usage: { prompt_tokens: 10 + (cached ? CACHE_READ : 0), completion_tokens: 5, total_tokens: 15, ...(cached ? { prompt_tokens_details: { cached_tokens: CACHE_READ } } : {}) },
  };
}

function chatStream(model: string, reply: Reply, cached = false): Response {
  const completion = chatCompletion(model, reply, cached);
  const { message, finish_reason } = completion.choices[0]!;
  const delta = message.tool_calls === undefined
    ? { role: "assistant", content: message.content }
    : { role: "assistant", tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })) };
  const chunk = (choice: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({ id: completion.id, object: "chat.completion.chunk", created: completion.created, model, choices: [choice], ...extra })}\n\n`;
  const text = chunk({ index: 0, delta, finish_reason: null })
    + chunk({ index: 0, delta: {}, finish_reason }, { usage: completion.usage })
    + "data: [DONE]\n\n";
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function anthropicMessage(model: string, reply: Reply, cached = false) {
  return {
    id: `msg_${id()}`,
    type: "message",
    role: "assistant",
    model,
    content: [
      ...(reply.thinking === undefined ? [] : [{ type: "thinking" as const, thinking: reply.thinking, signature: "e2e" }]),
      reply.type === "text"
        ? { type: "text" as const, text: reply.text }
        : { type: "tool_use" as const, id: `toolu_${id()}`, name: reply.name, input: reply.input },
    ],
    stop_reason: reply.type === "text" ? "end_turn" : "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 10, cache_read_input_tokens: cached ? CACHE_READ : 0, cache_creation_input_tokens: cached ? CACHE_WRITE : 0, output_tokens: 5 },
  };
}

function anthropicStream(model: string, reply: Reply, cached = false): Response {
  const message = anthropicMessage(model, reply, cached);
  const blocks = message.content.flatMap((block, index) => {
    const start = block.type === "text" ? { type: "text", text: "" }
      : block.type === "thinking" ? { type: "thinking", thinking: "", signature: "" }
      : { ...block, input: {} };
    const deltas = block.type === "text" ? [{ type: "text_delta", text: block.text }]
      : block.type === "thinking" ? [{ type: "thinking_delta", thinking: block.thinking }, { type: "signature_delta", signature: block.signature }]
      : [{ type: "input_json_delta", partial_json: JSON.stringify(block.input) }];
    return [
      { type: "content_block_start", index, content_block: start },
      ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
      { type: "content_block_stop", index },
    ];
  });
  return sse([
    { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } },
    ...blocks,
    { type: "message_delta", delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);
}

function responsesStream(model: string, reply: Reply, inputTokens: number, cached: boolean, compact: boolean): Response {
  const response = { id: `resp_${id()}`, object: "response", model, status: "in_progress", output: [] as unknown[] };
  const item = compact ? { id: `cmp_${id()}`, type: "compaction", encrypted_content: "e2e" } : reply.type === "text"
    ? { id: `msg_${id()}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text, annotations: [] }] }
    : { id: `fc_${id()}`, type: "function_call", status: "completed", call_id: `call_${id()}`, name: reply.name, arguments: JSON.stringify(reply.input) };
  const events: Array<Record<string, unknown>> = [{ type: "response.created", response }];
  const output: unknown[] = [item];
  if (reply.thinking !== undefined) {
    const part = { type: "summary_text", text: reply.thinking };
    const reasoning = { id: `rs_${id()}`, type: "reasoning", summary: [part], encrypted_content: "e2e" };
    events.push(
      { type: "response.output_item.added", output_index: 0, item: { ...reasoning, summary: [] } },
      { type: "response.reasoning_summary_part.added", output_index: 0, item_id: reasoning.id, summary_index: 0, part: { ...part, text: "" } },
      { type: "response.reasoning_summary_text.delta", output_index: 0, item_id: reasoning.id, summary_index: 0, delta: part.text },
      { type: "response.reasoning_summary_text.done", output_index: 0, item_id: reasoning.id, summary_index: 0, text: part.text },
      { type: "response.reasoning_summary_part.done", output_index: 0, item_id: reasoning.id, summary_index: 0, part },
      { type: "response.output_item.done", output_index: 0, item: reasoning },
    );
    output.unshift(reasoning);
  }
  const output_index = output.length - 1;
  if (item.type === "compaction") {
    events.push({ type: "response.output_item.added", output_index, item });
  } else if (item.type === "message") {
    events.push(
      { type: "response.output_item.added", output_index, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.content_part.added", output_index, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index, item_id: item.id, content_index: 0, delta: item.content![0]!.text },
      { type: "response.output_text.done", output_index, item_id: item.id, content_index: 0, text: item.content![0]!.text },
      { type: "response.content_part.done", output_index, item_id: item.id, content_index: 0, part: item.content![0] },
    );
  } else {
    events.push(
      { type: "response.output_item.added", output_index, item: { ...item, status: "in_progress", arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index, item_id: item.id, delta: item.arguments },
      { type: "response.function_call_arguments.done", output_index, item_id: item.id, arguments: item.arguments },
    );
  }
  events.push(
    { type: "response.output_item.done", output_index, item },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output,
        usage: { input_tokens: inputTokens + (cached ? CACHE_READ : 0), input_tokens_details: { cached_tokens: cached ? CACHE_READ : 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: inputTokens + 5 },
      },
    },
  );
  return sse(events.map((event, index) => ({ ...event, sequence_number: index })));
}

function sse(events: Array<Record<string, unknown>>): Response {
  const text = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

// The Codex transport sends zstd-compressed bodies.
async function readJson(request: Request): Promise<Record<string, unknown>> {
  const bytes = new Uint8Array(await request.arrayBuffer());
  const text = request.headers.get("content-encoding") === "zstd"
    ? zstdDecompressSync(bytes).toString("utf8")
    : new TextDecoder().decode(bytes);
  return asRecord(JSON.parse(text));
}

// OpenAI's `reasoning.effort` or `reasoning_effort`. Anthropic models that
// take a per-turn effort carry it in the latest system message with an
// `output_config`, their top-level one fixed to keep the prompt cache; others
// in the top-level `output_config.effort`.
function requestedEffort(body: Record<string, unknown>): string | null {
  const perTurn = asArray(body.messages).filter((message) => message.role === "system" && message.output_config !== undefined).at(-1);
  const effort = asRecord(perTurn?.output_config).effort ?? asRecord(body.output_config).effort
    ?? asRecord(body.reasoning).effort ?? body.reasoning_effort;
  return typeof effort === "string" ? effort : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

function id(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 24);
}
