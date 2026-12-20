import { localToolTurn } from "../lib/local.ts";
import { expect, test } from "bun:test";

import { DONE, LOCAL_MODEL } from "../lib/model.ts";
import { CHATGPT_PLAN_TOKEN, launch, ON_PLAN_GPT } from "../lib/stack.ts";
import { expectAnswer, expectRoutedOnTypedRequest, expectUnpaid, PICKED_EFFORT, PROJECT_FILES, TYPED } from "../lib/suite.ts";

test.concurrent("hermes setup routes a native session into Activity", async () => {
  const session = await launch("hermes", ["chat", "-Q", "-q", "hello"], { model: ON_PLAN_GPT });
  expectAnswer(session, DONE);
  expect(session.activity.length).toBeGreaterThan(0);
  for (const step of session.activity) {
    expect(step.session).toBeTruthy();
    expect(step.requestClass).toBe("main");
  }
}, 180_000);

test("hermes groups a delegated worker with the parent turn", async () => {
  const session = await launch("hermes", ["chat", "-Q", "-q", "e2e:subagent"], { model: ON_PLAN_GPT });
  expectAnswer(session, DONE);
  expect(session.calls.some(call => call.step === "child")).toBe(true);
  const parent = session.activity.find(step => step.requestClass === "main");
  const worker = session.activity.find(step => step.requestClass === "subagent");
  expect(parent?.session).toBeTruthy();
  expect(worker?.agentId).toBeTruthy();
  expect(worker?.session).toBe(parent?.session);
}, 180_000);

test("hermes records a scheduled job as workflow activity", async () => {
  const session = await launch("hermes", ["cron", "create", "0m", "hello", "--deliver", "local"], {
    model: ON_PLAN_GPT, followUp: ["cron", "tick"],
  });
  expect(session.exitCode).toBe(0);
  expect(session.activity.find(step => step.requestClass === "workflow")?.session).toBeTruthy();
}, 180_000);

// Hermes takes the thinking level from its config, where `/reasoning` saves it.
test.concurrent("hermes serves a dari/model/<id> at the thinking level picked for it", async () => {
  const model = `dari/model/${ON_PLAN_GPT}`;
  const session = await launch("hermes", ["chat", "-Q", "-m", model, "-q", "hello"], {
    model: ON_PLAN_GPT,
    seed: () => ({ ".hermes/config.yaml": `agent:\n  reasoning_effort: ${PICKED_EFFORT}\n` }),
  });
  expectAnswer(session, DONE);
  expect(session.calls.map((call) => call.effort)).toEqual(session.calls.map(() => PICKED_EFFORT));
}, 180_000);

// `--local` runs Hermes on the local engine, which this computer's gateway
// serves, as it does every other launch.
test.concurrent("hermes --local runs on the local model through this computer's gateway", async () => {
  const session = await launch("hermes", ["--local", "chat", "-Q", "-q", "hello"], { model: ON_PLAN_GPT, viaDari: true });
  expectAnswer(session, DONE);
  expect(session.calls.length).toBeGreaterThan(0);
  for (const call of session.calls) {
    expect(call.api).toBe("openai_chat");
    expect(call.model).toBe(LOCAL_MODEL);
    // The gateway's own key never reaches the engine.
    expect(call.token).not.toBe("");
  }
}, 180_000);

test.concurrent("hermes setup stops when nothing can pay for its router's models", async () => {
  expectUnpaid(await launch("hermes", ["chat", "-Q", "-q", "hello"], { model: ON_PLAN_GPT, unpaid: true }));
}, 180_000);

test("hermes's routing decisions read the user's request without the agent's injected context", async () => {
  const session = await launch("hermes", ["chat", "-Q", "-q", TYPED], { model: ON_PLAN_GPT, seed: () => PROJECT_FILES });
  expectRoutedOnTypedRequest(session);
}, 180_000);

test("hermes serves an ordered tier's first model", async () => {
  const result = await launch("hermes", ["chat", "-Q", "-q", "hello"], { model: ON_PLAN_GPT, ordered: true });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls.length).toBeGreaterThan(0);
  for (const call of result.calls) expect(call.token).toBe(CHATGPT_PLAN_TOKEN);
}, 180_000);

localToolTurn("hermes", ["--private", "qwen4-35b-a3b", "chat", "-Q", "-q", "e2e:tool"], null);
