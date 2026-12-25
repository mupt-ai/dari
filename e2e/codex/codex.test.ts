import { localToolTurn } from "../lib/local.ts";
import { expect, test } from "bun:test";
import { DONE } from "../lib/model.ts";
import { agentSuite, expectAnswer } from "../lib/suite.ts";
import { typedWhileBusy } from "../lib/transcripts.ts";
import { launch, CHATGPT_PLAN_TOKEN, DARI_OPENAI_KEY, ON_DARI_GPT, ON_PLAN_GPT } from "../lib/stack.ts";

agentSuite({
  agent: "codex",
  harness: "codex",
  args: (prompt, servedBy) => [
    "exec",
    "--skip-git-repo-check",
    // Codex's own sandbox needs kernel support a CI runner may not give it.
    // The only command the scripted model runs is an `echo`.
    "--sandbox",
    "danger-full-access",
    // Codex asks for OpenAI's hosted web search on every turn, and only an
    // OpenAI model can serve a turn that does. Without the tool the selector
    // may send the turn to Claude too. (The usage-limit test keeps it on.)
    ...(servedBy === "dari" ? ["-c", 'web_search="disabled"'] : []),
    prompt,
  ],
  withModel: (prompt, model) => ["exec", "--skip-git-repo-check", "--sandbox", "danger-full-access", "-m", model, prompt],
  onPlan: { model: ON_PLAN_GPT, token: CHATGPT_PLAN_TOKEN },
  subagentType: "thread_spawn",
  effort: {
    args: (prompt, model, level) => ["exec", "--skip-git-repo-check", "--sandbox", "danger-full-access",
      "-m", model, "-c", `model_reasoning_effort="${level}"`, prompt],
  },
  modelPick: {
    file: ".codex/config.toml",
    own: 'model = "gpt-6.2-sol"\n',
    keeps: ['model = "gpt-6.2-sol"'],
    steps: (model) => [
      { after: "To get started", type: ["/model", "\r"] },
      // Each model is on a numbered row; its number picks it.
      { after: "Select Model", type: (screen) => screen.split(`.${model.replace("dari/model/", "")}`)[0]!.slice(-1) },
      { after: "Model changed", type: ["/quit", "\r"] },
    ],
  },
  atLimit: { plan: "ChatGPT", dariKey: DARI_OPENAI_KEY },
  private: { model: ON_DARI_GPT, reachesTool: true },
  transcripts: {
    again: (prompt) => ["exec", "--skip-git-repo-check", "--sandbox", "danger-full-access", "resume", "--last", prompt],
    also: [
      { name: "compaction", args: ["exec", "--skip-git-repo-check", "--sandbox", "danger-full-access", "-c", "model_auto_compact_token_limit=1", "e2e:compact"] },
      typedWhileBusy({ args: ["--sandbox", "danger-full-access", "-a", "never"], ready: "To get started", leave: ["/quit", "\r"] }),
    ],
  },
});

test("codex auto-compacts between tool calls in the same session", async () => {
  const session = await launch("codex", ["exec", "--skip-git-repo-check", "--sandbox", "danger-full-access",
    "-c", "model_auto_compact_token_limit=1", "e2e:compact"], { model: ON_PLAN_GPT });
  expectAnswer(session, DONE);
  const main = session.activity.find(step => step.requestClass === "main");
  expect(main?.session).toBeTruthy();
  expect(session.activity.find(step => step.requestClass === "compaction")?.session).toBe(main!.session);
}, 180_000);

localToolTurn("codex", ["--local", "qwen4-35b-a3b", "exec", "--skip-git-repo-check", "--sandbox", "danger-full-access", "-c", 'model_reasoning_effort="none"', "e2e:tool"], "none");
