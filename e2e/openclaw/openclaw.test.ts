import { localToolTurn } from "../lib/local.ts";
import { expect, test } from "bun:test";

import { DONE, LOCAL_MODEL } from "../lib/model.ts";
import { CHATGPT_PLAN_TOKEN, launch, ON_PLAN_GPT } from "../lib/stack.ts";
import { expectAnswer, expectRoutedOnTypedRequest, expectUnpaid, PICKED_EFFORT, PROJECT_FILES, TYPED } from "../lib/suite.ts";

test.concurrent("openclaw setup routes a native session into Activity", async () => {
  const session = await launch("openclaw", ["agent", "--local", "--agent", "main", "--message", "hello"], { model: ON_PLAN_GPT });
  expectAnswer(session, DONE);
  expect(session.activity.length).toBeGreaterThan(0);
  for (const step of session.activity) {
    expect(step.session).toBeTruthy();
    expect(step.requestClass).toBe("main");
  }
}, 180_000);

for (const [scope, requestClass] of [["cron", "workflow"], ["subagent", "subagent"], ["heartbeat", "auxiliary"]] as const) {
  test.concurrent(`openclaw identifies a turn in a ${scope} session`, async () => {
    const session = await launch("openclaw", ["agent", "--local", "--agent", "main", "--session-key",
      `agent:main:${scope}:activity-e2e`, "--message", "hello"], { model: ON_PLAN_GPT });
    expectAnswer(session, DONE);
    const step = session.activity.find(step => step.requestClass === requestClass);
    expect(step?.session).toBeTruthy();
    if (scope !== "heartbeat") expect(step?.agentId).toBeTruthy();
  }, 180_000);
}

// OpenClaw takes the thinking level from --thinking, or `/think` in a session.
test.concurrent("openclaw serves a dari/model/<id> at the thinking level picked for it", async () => {
  const model = `dari/model/${ON_PLAN_GPT}`;
  const session = await launch("openclaw", ["agent", "--local", "--agent", "main", "--model", model, "--thinking", PICKED_EFFORT, "--message", "hello"], {
    model: ON_PLAN_GPT,
  });
  expectAnswer(session, DONE);
  expect(session.calls.map((call) => call.effort)).toEqual(session.calls.map(() => PICKED_EFFORT));
}, 180_000);

// `--local` runs OpenClaw on the local engine, which this computer's gateway
// serves, as it does every other launch.
test.concurrent("openclaw --local runs on the local model through this computer's gateway", async () => {
  const session = await launch("openclaw", ["--local", "agent", "--agent", "main", "--message", "hello"], { model: ON_PLAN_GPT, viaDari: true });
  expectAnswer(session, DONE);
  expect(session.calls.length).toBeGreaterThan(0);
  for (const call of session.calls) {
    expect(call.api).toBe("openai_chat");
    expect(call.model).toBe(LOCAL_MODEL);
  }
}, 180_000);

test.concurrent("openclaw setup stops when nothing can pay for its router's models", async () => {
  expectUnpaid(await launch("openclaw", ["agent", "--local", "--agent", "main", "--message", "hello"], { model: ON_PLAN_GPT, unpaid: true }));
}, 180_000);

test("openclaw's routing decisions read the user's request without the agent's injected context", async () => {
  const session = await launch("openclaw", ["agent", "--local", "--agent", "main", "--message", TYPED], { model: ON_PLAN_GPT, seed: () => PROJECT_FILES });
  expectRoutedOnTypedRequest(session);
}, 180_000);

test("openclaw serves an ordered tier's first model", async () => {
  const result = await launch("openclaw", ["agent", "--local", "--agent", "main", "--message", "hello"], { model: ON_PLAN_GPT, ordered: true });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls.length).toBeGreaterThan(0);
  for (const call of result.calls) expect(call.token).toBe(CHATGPT_PLAN_TOKEN);
}, 180_000);

localToolTurn("openclaw", ["--local", "inkling-2-mini", "agent", "--agent", "main", "--thinking", "off", "--message", "e2e:tool"], "none");
localToolTurn("openclaw", ["--local", "qwen4-35b-a3b", "agent", "--agent", "main", "--thinking", "high", "--message", "e2e:tool"], "high");
