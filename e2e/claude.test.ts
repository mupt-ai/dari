import { test, expect } from "bun:test";
import { agentSuite } from "./suite.ts";
import { launch, CLAUDE_PLAN_TOKEN, ON_PLAN_CLAUDE } from "./stack.ts";

agentSuite({
  agent: "claude",
  workflow: true,
  harness: "claude_code",
  args: (prompt) => ["-p", prompt, "--dangerously-skip-permissions"],
  onPlan: { model: ON_PLAN_CLAUDE, token: CLAUDE_PLAN_TOKEN },
  subagentType: "general-purpose",
});

test("claude's /compact is a separate Activity step in the resumed session", async () => {
  const session = await launch("claude", ["-p", "e2e:tool", "--dangerously-skip-permissions"], {
    model: ON_PLAN_CLAUDE, followUp: ["-p", "/compact", "--continue"],
  });
  expect(session.exitCode).toBe(0);
  const main = session.activity.find(step => step.requestClass === "main");
  expect(main?.session).toBeTruthy();
  expect(session.activity.filter(step => step.requestClass === "compaction").map(step => step.session)).toContain(main!.session);
}, 180_000);
