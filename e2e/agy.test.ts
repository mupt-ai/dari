import { agentSuite } from "./suite.ts";
import { CHATGPT_PLAN_TOKEN, ON_PLAN_GPT } from "./stack.ts";

// Antigravity CLI says nothing of what each request is for.
// `--dangerously-skip-permissions` runs the scripted model's `echo` without asking.
agentSuite({
  agent: "agy",
  harness: "antigravity",
  args: (prompt) => ["--dangerously-skip-permissions", "-p", prompt],
  onPlan: { model: ON_PLAN_GPT, token: CHATGPT_PLAN_TOKEN },
  mainClass: "unknown",
});
