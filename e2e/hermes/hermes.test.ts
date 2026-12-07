import { expect, test } from "bun:test";

import { DONE } from "../lib/model.ts";
import { launch, ON_PLAN_GPT } from "../lib/stack.ts";
import { expectAnswer } from "../lib/suite.ts";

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
