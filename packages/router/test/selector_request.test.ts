import { expect, test } from "bun:test";

import { CUSTOM_RULES_PROMPT, SELECTOR_SYSTEM_PROMPT } from "../src/prompts.js";
import { buildSelectorRequest, buildSizedSelectorRequest } from "../src/selector_request.js";
import { selectorSafeMessages } from "../src/selector_input.js";
import type { ChatMessage, RouterEval, RoutingCandidate } from "../src/types.js";

const CANDIDATES: RoutingCandidate[] = [
  { model: "openai/gpt-4.1-mini", reasoningEffort: "medium" },
];

function build(messages: ChatMessage[], contextWindowChars: number) {
  return buildSizedSelectorRequest({
    candidates: CANDIDATES,
    selectorModel: "selector/model",
    contextWindowChars,
    messages,
  });
}

test("small conversations pass through untrimmed", () => {
  const messages: ChatMessage[] = [{ role: "user", content: "hello" }];
  const built = build(messages, 100_000);
  expect(built.selectorInput.messages).toEqual(messages);
  expect(built.selectorRequest.messages?.[0]?.role).toBe("system");
  expect(built.selectorRequest.response_format?.type).toBe("json_schema");
});

test("trimming long startup instructions leaves the first user message as the task", () => {
  const task = { role: "user", content: "fix the parser" } as const;
  const { selectorInput } = build([
    { role: "system", content: "instructions".repeat(4_000) },
    task,
  ], 32_000);
  expect(selectorInput.messages.find((message) => message.role === "user")).toEqual(task);
});

test("oversized conversations trim oldest messages first", () => {
  const built = build(
    [
      { role: "user", content: "x".repeat(24_000) },
      { role: "assistant", content: "old reply" },
      { role: "user", content: "the question that matters" },
    ],
    4_000,
  );
  const sent = built.selectorInput.messages;
  expect(String(sent[0]?.content)).toBe("<earlier messages truncated for routing>");
  expect(sent.some((message) => String(message.content).includes("the question that matters"))).toBe(true);
  expect(sent.some((message) => String(message.content).includes("x".repeat(16_000)))).toBe(false);
});

test("trimming drops older agent turns before the user's earlier requests", () => {
  const built = build(
    [
      { role: "user", content: "first request: add the billing export" },
      { role: "assistant", content: "y".repeat(20_000) },
      { role: "assistant", content: "old reply" },
      { role: "user", content: "follow-up: also cover refunds" },
      { role: "assistant", content: "latest agent turn" },
    ],
    6_000,
  );
  const sent = JSON.stringify(built.selectorInput.messages);
  expect(JSON.stringify(built.selectorRequest.messages).length).toBeLessThanOrEqual(6_000);
  expect(sent).toContain("first request: add the billing export");
  expect(sent).toContain("follow-up: also cover refunds");
  expect(sent).toContain("latest agent turn");
  expect(sent).not.toContain("y".repeat(100));
});

test("an oversized single message keeps its task and tail", () => {
  const built = build([{ role: "user", content: `start-${"x".repeat(300_000)}-end` }], 65_536 * 4);

  expect(JSON.stringify(built.selectorRequest.messages).length).toBeLessThanOrEqual(65_536 * 4);
  expect(String(built.selectorInput.messages[0]?.content)).toStartWith(
    "<earlier messages truncated for routing>",
  );
  expect(String(built.selectorInput.messages[0]?.content)).toContain("start-");
  expect(String(built.selectorInput.messages[0]?.content)).toEndWith("-end");
});

test("throws a configuration error when trimming cannot converge", () => {
  expect(() => build([{ role: "user", content: "hello" }], 10)).toThrow(
    "Selector prompt cannot fit configured context window for selector/model.",
  );
});

test("image bytes never reach the selector serialization", () => {
  const dataUrl = `data:image/png;base64,${"A".repeat(5000)}`;
  const messages = selectorSafeMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "what is in this image?" },
        { type: "image_url", image_url: { url: dataUrl } },
      ],
    },
  ]);
  const built = build(messages, 100_000);
  const serialized = JSON.stringify(built.selectorInput.messages);
  expect(serialized).toContain("<image omitted>");
  expect(serialized).not.toContain("A".repeat(100));
});

test("numbered selector image placeholders survive scrubbing", () => {
  const messages = selectorSafeMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "transcribe this page" },
        { type: "image_url", image_url: { url: "<image 1>", detail: "high" } },
        { type: "image_url", image_url: { url: "https://example.com/page.png" } },
      ],
    },
  ]);
  expect(messages[0]?.content).toEqual([
    { type: "text", text: "transcribe this page" },
    { type: "image_url", image_url: { url: "<image 1>", detail: "high" } },
    { type: "image_url", image_url: { url: "<image omitted>" } },
  ]);
});

test("custom rules append the rules addendum to the shared selector prompt", () => {
  const messages: ChatMessage[] = [{ role: "user", content: "hello" }];
  const plain = buildSelectorRequest({ candidates: CANDIDATES, selectorModel: "selector/model", messages });
  const custom = buildSelectorRequest({
    candidates: CANDIDATES,
    selectorModel: "selector/model",
    messages,
    customRules: [{ when: "planning", use: "openai/gpt-4.1-mini", thinking_level: null }],
    defaultTarget: null,
  });

  expect(plain.selectorRequest.messages?.[0]?.content).toBe(SELECTOR_SYSTEM_PROMPT);
  expect(custom.selectorRequest.messages?.[0]?.content).toBe(
    `${SELECTOR_SYSTEM_PROMPT}\n\n${CUSTOM_RULES_PROMPT}`,
  );
  expect(custom.selectorInput).toMatchObject({
    custom_rules: [{ when: "planning", use: "openai/gpt-4.1-mini", thinking_level: null }],
    default_target: null,
  });
});

// A Link grant that serves every maker's models routes among hundreds of
// candidates, and each eval card scores each one.
const ROSTER: RoutingCandidate[] = Array.from({ length: 60 }, (_, model) =>
  (["low", "medium", "high"] as const).map((reasoningEffort) => ({
    model: `maker/model-${model}`,
    reasoningEffort,
  }))).flat();

function rosterCard(index: number): RouterEval {
  return {
    id: `card-${index}`,
    name: `Benchmark ${index}`,
    min_score: 0,
    max_score: 100,
    scores: ROSTER.map((candidate, rank) => ({
      model_id: candidate.model,
      thinking_level: candidate.reasoningEffort,
      score: 100 - (rank % 97),
    })),
  };
}

test("a large roster sheds eval cards instead of failing the request", () => {
  const evals = Array.from({ length: 12 }, (_, index) => rosterCard(index));
  const window = 100_000;
  const unsized = buildSelectorRequest({
    candidates: ROSTER,
    evals,
    selectorModel: "selector/model",
    messages: [{ role: "user", content: "fix the failing test" }],
  });
  expect(JSON.stringify(unsized.selectorRequest.messages).length).toBeGreaterThan(window);

  const built = buildSizedSelectorRequest({
    candidates: ROSTER,
    evals,
    selectorModel: "selector/model",
    contextWindowChars: window,
    messages: [{ role: "user", content: "fix the failing test" }],
  });
  const kept = built.selectorInput.imported_evals.map((card) => card["id"]);
  expect(JSON.stringify(built.selectorRequest.messages).length).toBeLessThanOrEqual(window);
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.length).toBeLessThan(evals.length);
  expect(kept).toEqual(evals.slice(0, kept.length).map((card) => card.id));
  expect(built.selectorInput.candidate_pairs).toHaveLength(ROSTER.length);
  expect(JSON.stringify(built.selectorInput.messages)).toContain("fix the failing test");
});

test("a large roster keeps room for the conversation", () => {
  const window = 100_000;
  const built = buildSizedSelectorRequest({
    candidates: ROSTER,
    evals: Array.from({ length: 12 }, (_, index) => rosterCard(index)),
    selectorModel: "selector/model",
    contextWindowChars: window,
    messages: [
      { role: "user", content: "start" },
      { role: "assistant", content: "z".repeat(60_000) },
      { role: "user", content: "the question that matters" },
    ],
  });
  expect(JSON.stringify(built.selectorRequest.messages).length).toBeLessThanOrEqual(window);
  expect(JSON.stringify(built.selectorInput.messages)).toContain("the question that matters");
});

test("evals that fit are all kept", () => {
  const evals = [rosterCard(0), rosterCard(1)];
  const built = buildSizedSelectorRequest({
    candidates: ROSTER,
    evals,
    selectorModel: "selector/model",
    contextWindowChars: 1_000_000,
    messages: [{ role: "user", content: "hello" }],
  });
  expect(built.selectorInput.imported_evals.map((card) => card["id"])).toEqual(["card-0", "card-1"]);
});

test("a roster that imputes still fits, with public cards in both lists", () => {
  const window = 100_000;
  const cards = Array.from({ length: 12 }, (_, index) => {
    const card = rosterCard(index);
    // Every other candidate pair is unscored, which imputation fills from the other cards.
    return { ...card, scores: card.scores.filter((_, rank) => rank % 2 === index % 2) };
  });
  const built = buildSizedSelectorRequest({
    candidates: ROSTER,
    evals: cards,
    imputeEvalScores: true,
    imputationReferenceEvals: cards,
    selectorModel: "selector/model",
    contextWindowChars: window,
    messages: [{ role: "user", content: "fix the failing test" }],
  });
  expect(JSON.stringify(built.selectorRequest.messages).length).toBeLessThanOrEqual(window);
  expect(built.selectorInput.imported_evals.length).toBeGreaterThan(0);
  expect(built.selectorInput.imported_evals.length).toBeLessThan(cards.length);
});

for (const last of [
  { role: "tool", tool_call_id: "read", content: "z".repeat(40_000) },
  { role: "assistant", content: null, tool_calls: [{
    id: "write", type: "function", function: { name: "write", arguments: "z".repeat(40_000) },
  }] },
] satisfies ChatMessage[]) {
  test(`an oversized final ${last.role} cannot displace the latest request`, () => {
    const { selectorInput, selectorRequest } = build([
      { role: "user", content: "old request" },
      { role: "assistant", content: "old reply" },
      { role: "user", content: "fresh request" },
      last,
    ], 32_000);
    expect(selectorInput.messages).toContainEqual({ role: "user", content: "fresh request" });
    expect(JSON.stringify(selectorRequest.messages).length).toBeLessThanOrEqual(32_000);
  });
}

test("escaped user text keeps both ends within the wire budget", () => {
  const { selectorInput, selectorRequest } = build([
    { role: "user", content: `inspect ${'"'.repeat(40_000)} for errors` },
  ], 32_000);
  const text = String(selectorInput.messages[0]?.content);
  expect(text).toContain("inspect ");
  expect(text).toEndWith(" for errors");
  expect(JSON.stringify(selectorRequest.messages).length).toBeLessThanOrEqual(32_000);
});

test("large lease observations are shortened instead of failing the request", () => {
  // Three leases that each ended on a large file read, as a coding agent's do.
  const output = "const line = \"value\";\n".repeat(150);
  const leaseHistory = [1, 2, 3].map((lease) => ({
    candidate: { model: "openai/gpt-4.1-mini", thinking_level: "medium" as const },
    requested_turns: lease,
    completed_turns: lease,
    rationale: `lease ${lease}`,
    last_agent_thought: output,
    last_tool_call: { name: "write", arguments: { content: output } },
    last_tool_result: output,
    tool_errors: null,
    files_changed: null,
    tests: { command: "bun test", status: "unknown" as const, result: output },
  }));

  // The Auto Router's window.
  const { selectorInput, selectorRequest } = buildSizedSelectorRequest({
    candidates: CANDIDATES,
    selectorModel: "selector/model",
    contextWindowChars: 32_000,
    messages: [{ role: "user", content: "fix the failing test" }],
    leaseHistory,
  });

  expect(JSON.stringify(selectorRequest.messages).length).toBeLessThanOrEqual(32_000);
  expect(selectorInput.messages).toEqual([{ role: "user", content: "fix the failing test" }]);
  expect(selectorInput.lease_history?.map((entry) => entry.rationale)).toEqual(["lease 1", "lease 2", "lease 3"]);
  expect(String(selectorInput.lease_history?.[2]?.last_tool_result)).toContain("const line");
});
