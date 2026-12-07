import { expect, test } from "bun:test";

import { DONE } from "../lib/model.ts";
import { launch, ON_PLAN_GPT } from "../lib/stack.ts";
import { expectAnswer } from "../lib/suite.ts";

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
