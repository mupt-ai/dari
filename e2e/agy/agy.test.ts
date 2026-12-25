import { realpathSync } from "node:fs";
import { join } from "node:path";
import { localToolTurn } from "../lib/local.ts";
import { DONE } from "../lib/model.ts";
import { agentSuite } from "../lib/suite.ts";
import { typedWhileBusy } from "../lib/transcripts.ts";
import { CHATGPT_PLAN_TOKEN, ON_DARI_GPT, ON_PLAN_GPT } from "../lib/stack.ts";

// Past Antigravity's welcome, in a folder it already trusts.
const settledIn = (home: string) => ({
  ".gemini/antigravity-cli/cache/onboarding.json": JSON.stringify({ consumerOnboardingComplete: true, enterpriseOnboardingComplete: true, onboardingComplete: true }),
  ".gemini/antigravity-cli/settings.json": JSON.stringify({ trustedWorkspaces: [realpathSync(join(home, "work"))] }),
});

// `--dangerously-skip-permissions` runs the scripted model's `echo` without asking.
agentSuite({
  agent: "agy",
  harness: "antigravity",
  args: (prompt) => ["--dangerously-skip-permissions", "-p", prompt],
  withModel: (prompt, model) => ["--model", model, "--dangerously-skip-permissions", "-p", prompt],
  subagentType: "research",
  onPlan: { model: ON_PLAN_GPT, token: CHATGPT_PLAN_TOKEN },
  effort: { args: (prompt, model, level) => ["--model", model, "--effort", level, "--dangerously-skip-permissions", "-p", prompt] },
  transcripts: {
    again: (prompt) => ["--dangerously-skip-permissions", "--continue", "-p", prompt],
    impatient: { args: ["--dangerously-skip-permissions", "--print-timeout", "15s", "-p", "e2e:error"] },
    also: [
      { name: "compaction", args: ["--dangerously-skip-permissions", "-p", "e2e:compact-full"] },
      typedWhileBusy({ args: ["--dangerously-skip-permissions"], ready: "shortcuts", leave: ["/exit", "\r"], seed: settledIn }),
      // It asks before it runs a command, and the person says yes.
      { name: "wait for approval", args: ["--version"], seed: settledIn, drive: { args: ["--mode", "accept-edits"], steps: [
        { after: "shortcuts", type: ["e2e:busy", "\r"] },
        { after: "Run this command?", type: "\r" },
        { after: DONE, type: ["/exit", "\r"] },
      ] } },
    ],
  },
  private: { model: ON_DARI_GPT, reachesTool: true, args: (prompt) => ["-p", prompt] },
});

localToolTurn("agy", ["--local", "inkling-2-mini", "--dangerously-skip-permissions", "-p", "e2e:tool"], "medium");
localToolTurn("agy", ["--private", "qwen4-35b-a3b", "--effort", "high", "--dangerously-skip-permissions", "-p", "e2e:tool"], "high");
