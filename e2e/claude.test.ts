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

test("claude's plan requests reach Anthropic as Claude Code sent them", async () => {
  const session = await launch("claude", ["-p", "e2e:tool", "--dangerously-skip-permissions"], { model: ON_PLAN_CLAUDE });
  expect(session.exitCode).toBe(0);
  const onPlan = session.calls.filter((call) => call.token === CLAUDE_PLAN_TOKEN);
  expect(onPlan.length).toBeGreaterThan(0);
  for (const call of onPlan) {
    expect(call.headers["user-agent"]).toStartWith("claude-cli/");
    expect(call.headers["x-claude-code-session-id"]).toBeTruthy();
    // Claude Code's own system prompt, its billing header first, with no stand-in identity before it.
    const system = call.body.system as Array<{ text: string }>;
    expect(system[0]!.text).toStartWith("x-anthropic-billing-header:");
    expect(system.map((block) => block.text)).not.toContain("You are Claude Code, Anthropic's official CLI for Claude.");
  }
}, 180_000);
