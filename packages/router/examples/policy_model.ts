// Ask the open-weight routing policy (dari-ai/dari-router-1.1) for a decision.
//
// The policy sees anonymous actions (A, B, ...), the benchmark scores you give
// it for each, what each costs, and the coding agent's conversation, and
// answers {"action": "B", "turns": 12}: which candidate to use and for how many
// agent turns. This file builds that prompt from your own evals and candidates
// with the same code Dari's routing uses, then sends it to a server running the
// policy (see https://huggingface.co/dari-ai/dari-router-1.1).
//
// Offline, it prints the prompt and request. With a server it also asks it:
//
//   POLICY_ENDPOINT=https://policy.example.com/v1 POLICY_API_KEY=... \
//     bun run example:policy-model
//
// Your benchmark evidence is examples/policy_model_evals.json (swap in your
// own file with EVALS=path.json). Its numbers are made up.
//
// dari-router-1.1 was trained on the prompt that @mupt-ai/dari-router 0.2.4
// builds. To reproduce it exactly, copy this file and the evals file into a
// project with that version installed and import from
// "@mupt-ai/dari-router/policy-engine" instead of "../src/policy-engine.js".

import { readFileSync } from "node:fs";

import {
  anonymizeSelectorInput,
  assignStableAnonymousActions,
  buildAnonymousPolicyPrompt,
  buildSelectorInput,
  leaseAnswerInstruction,
  parseAnonymousActionSelection,
  reasoningCacheScope,
  sessionRng,
  type ChatMessage,
  type JsonObject,
  type RouterEval,
  type RoutingCandidate,
} from "../src/policy-engine.js";

// 1. The candidates the agent may use, and what each costs. Costs are
//    projections over the next 5, 10 and 30 turns: a cold start (the first
//    turn, before the provider's prompt cache is warm) plus a steady per-turn
//    cost. Derive them from your own pricing and prompt size.
const candidates: Array<RoutingCandidate & { coldStartUsd: number; perTurnUsd: number }> = [
  { model: "acme/small", reasoningEffort: "low", coldStartUsd: 0.04, perTurnUsd: 0.006 },
  { model: "acme/large", reasoningEffort: "low", coldStartUsd: 0.31, perTurnUsd: 0.04 },
  { model: "acme/large", reasoningEffort: "high", coldStartUsd: 0.36, perTurnUsd: 0.07 },
];

// 2. Your benchmark evidence, in the router's eval format. A score row with no
//    thinking_level applies to every level of that model. A candidate with no
//    row is shown without a score: the policy is told missing means unmeasured.
const evals = JSON.parse(
  readFileSync(new URL(process.env["EVALS"] ?? "./policy_model_evals.json", import.meta.url), "utf8"),
) as RouterEval[];

// 3. The agent's conversation so far (OpenAI chat messages).
const messages: ChatMessage[] = [
  { role: "user", content: "The login test fails with a 500. Find out why and fix it." },
  { role: "assistant", content: "I'll start by running the failing test." },
  { role: "user", content: "Run it again with the debug flag, the stack trace was cut off." },
];

// 4. What the server says it was trained on (GET /v1/models).
const endpoint = process.env["POLICY_ENDPOINT"]?.replace(/\/+$/, "");
const apiKey = process.env["POLICY_API_KEY"] ?? "";
const modelId = process.env["POLICY_MODEL"] ?? "dari-router-1.1";
const advertised = endpoint === undefined
  ? { lease_turns: Array.from({ length: 196 }, (_, i) => i + 5), cache_grouped_actions: true }
  : await fetchAdvertisement(endpoint, apiKey, modelId);
const leaseTurns: number[] = advertised.lease_turns;

// 5. Letters are assigned per conversation and stay fixed for it, so give the
//    same session id every turn. Models whose thinking levels share a prompt
//    cache get one letter with a level suffix ("B:low", "B:high").
const sessionId = "demo-session-1";
const slots = assignStableAnonymousActions(
  candidates,
  candidates,
  sessionRng(sessionId),
  advertised.cache_grouped_actions ? (model) => reasoningCacheScope(model) : undefined,
);

// 6. Build the prompt exactly as Dari does.
const selectorInput = buildSelectorInput({
  candidates,
  evals,
  previousDecision: null,
  costEstimates: candidates.map((candidate) => ({
    model: candidate.model,
    reasoning_effort: candidate.reasoningEffort,
    warm_tokens: 0,
    est_prompt_tokens: 0,
    est_input_cost_usd: null,
    output_cost_per_mtok: null,
    pricing_known: true,
    fixed_turn_cost_estimate: {
      output_tokens_per_turn: 0,
      assumed_reasoning_effort: candidate.reasoningEffort,
      cold_start_usd: candidate.coldStartUsd,
      projections: [5, 10, 30].map((turns) => ({
        projected_turns: turns,
        total_cost_usd: candidate.coldStartUsd + (turns - 1) * candidate.perTurnUsd,
      })),
    },
  })),
  messages,
});
const prompt = buildAnonymousPolicyPrompt(
  anonymizeSelectorInput(selectorInput as unknown as JsonObject, slots),
  slots,
);
const [system, user] = prompt.messages;
const request = {
  model: modelId,
  temperature: 0,
  messages: [
    // The policy learned its lease menu from this closing line.
    { ...system, content: `${system.content}\n${leaseAnswerInstruction(leaseTurns)}` },
    user,
  ],
  // The server enforces this schema token by token, so the answer is always a
  // valid action and lease length.
  response_format: {
    type: "json_schema",
    json_schema: {
      name: "anonymous_routing_action",
      strict: true,
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: { type: "string", enum: prompt.actions },
          turns: { type: "integer", enum: leaseTurns },
        },
        required: ["action", "turns"],
      },
    },
  },
};

if (endpoint === undefined) {
  console.log(user.content);
  console.log("\n--- request actions:", prompt.actions.join(", "), "| lease turns:", `${leaseTurns[0]}–${leaseTurns.at(-1)}`);
  console.log("Set POLICY_ENDPOINT and POLICY_API_KEY to ask a running policy server.");
} else {
  // 7. Ask the policy and map its answer back to a candidate.
  const response = await fetch(`${endpoint}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!response.ok) throw new Error(`Policy server returned HTTP ${response.status}: ${await response.text()}`);
  const body = await response.json() as { choices: Array<{ message: { content: string } }> };
  const selected = parseAnonymousActionSelection(body.choices[0]!.message.content, slots, leaseTurns);
  console.log(
    `Action ${selected.action} → ${selected.candidate.model} (${selected.candidate.reasoningEffort}) for ${selected.turns} turns`,
  );
}

async function fetchAdvertisement(
  base: string,
  key: string,
  id: string,
): Promise<{ lease_turns: number[]; cache_grouped_actions: boolean }> {
  const response = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${key}` } });
  if (!response.ok) throw new Error(`GET ${base}/models returned HTTP ${response.status}`);
  const { data } = await response.json() as {
    data: Array<{ id: string; lease_turns?: number[]; cache_grouped_actions?: boolean }>;
  };
  const entry = data.find((model) => model.id === id);
  if (entry?.lease_turns === undefined) throw new Error(`${base} does not serve ${id} with a lease menu`);
  return { lease_turns: entry.lease_turns, cache_grouped_actions: entry.cache_grouped_actions ?? false };
}
