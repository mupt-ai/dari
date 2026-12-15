import { localToolTurn } from "../lib/local.ts";
import { agentSuite } from "../lib/suite.ts";
import { CHATGPT_PLAN_TOKEN, ON_DARI_GPT, ON_PLAN_GPT } from "../lib/stack.ts";

// `--dangerously-skip-permissions` runs the scripted model's `echo` without asking.
agentSuite({
  agent: "agy",
  harness: "antigravity",
  args: (prompt) => ["--dangerously-skip-permissions", "-p", prompt],
  withModel: (prompt, model) => ["--model", model, "--dangerously-skip-permissions", "-p", prompt],
  subagentType: "research",
  onPlan: { model: ON_PLAN_GPT, token: CHATGPT_PLAN_TOKEN },
  effort: { args: (prompt, model, level) => ["--model", model, "--effort", level, "--dangerously-skip-permissions", "-p", prompt] },
  private: { model: ON_DARI_GPT, reachesTool: true, args: (prompt) => ["-p", prompt] },
});

localToolTurn("agy", ["--local", "inkling-2-mini", "--dangerously-skip-permissions", "-p", "e2e:tool"], "medium");
localToolTurn("agy", ["--private", "qwen4-35b-a3b", "--effort", "high", "--dangerously-skip-permissions", "-p", "e2e:tool"], "high");
