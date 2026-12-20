import { expect, test } from "bun:test";
import { DONE } from "../lib/model.ts";
import { CHATGPT_PLAN_TOKEN, DARI_ANTHROPIC_KEY, launch, ON_PLAN_CLAUDE, ON_PLAN_GPT } from "../lib/stack.ts";
import { expectRoutedOnTypedRequest, expectUnpaid, PROJECT_FILES, TYPED } from "../lib/suite.ts";

test("Grok Build routes through saved CLI setup", async () => {
  const result = await launch("grok", ["-p", "Say hello"], { model: ON_PLAN_CLAUDE, setUp: true });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain(DONE);
  expect(result.calls.some((call) => call.token === DARI_ANTHROPIC_KEY)).toBe(true);
  expect(result.dariRequests.some((headers) => headers["x-dari-client-harness"] === "grok_build")).toBe(true);
}, 120_000);

test("Grok Build setup stops when nothing can pay for its router's models", async () => {
  expectUnpaid(await launch("grok", ["-p", "Say hello"], { model: ON_PLAN_CLAUDE, setUp: true, unpaid: true }));
}, 120_000);

test("grok's routing decisions read the user's request without the agent's injected context", async () => {
  const session = await launch("grok", ["-p", TYPED], { model: ON_PLAN_GPT, setUp: true, seed: () => PROJECT_FILES });
  expectRoutedOnTypedRequest(session);
}, 180_000);

test("grok serves an ordered tier's first model", async () => {
  const result = await launch("grok", ["-p", "Say hello"], { model: ON_PLAN_GPT, ordered: true, setUp: true });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls.length).toBeGreaterThan(0);
  for (const call of result.calls) expect(call.token).toBe(CHATGPT_PLAN_TOKEN);
}, 180_000);
