import { localToolTurn } from "../lib/local.ts";
import { agentSuite } from "../lib/suite.ts";
import { CHATGPT_PLAN_TOKEN, ON_PLAN_GPT } from "../lib/stack.ts";

// Muse runs a goal reminder alongside its normal turn.
agentSuite({
  agent: "muse",
  workflow: true,
  compactionAtContextLimit: "unscoped",
  harness: "muse_code",
  args: (prompt) => ["exec", prompt],
  withModel: (prompt, model) => ["exec", "--model", model, prompt],
  cliSetup: false,
  auxiliaryType: "reminder:goal-reminder",
  onPlan: { model: ON_PLAN_GPT, token: CHATGPT_PLAN_TOKEN },
  effort: { args: (prompt, model, level) => ["exec", "--model", model, "--reasoning-effort", level, prompt] },
  modelPick: {
    file: ".config/muse/settings.json",
    own: JSON.stringify({ schema_version: 1, provider: "meta", model: "muse-spark-1.3" }),
    keeps: ['"model": "muse-spark-1.3"'],
    steps: (model) => [
      { after: "trust this workspace", type: "\r" },
      { after: "Auto-review", type: ["/model", "\r"] },
      {
        after: "Choose model",
        // The list is one model a row, the row the cursor is on marked.
        type: (screen) => {
          const rows = screen.split("Choosemodel").pop()!.split("↑↓")[0]!.split(/(?=⟩?dari\/)/);
          const move = rows.indexOf(model) - rows.findIndex((row) => row.startsWith("⟩"));
          return [...Array<string>(Math.abs(move)).fill(move < 0 ? "\x1b[A" : "\x1b[B"), "\r"];
        },
      },
      { after: "Reasoning Level", type: "\r" },
      { after: `${model}·`, type: ["/exit", "\r"] },
    ],
  },
});

localToolTurn("muse", ["--local", "inkling-2-mini", "exec", "--reasoning-effort", "low", "e2e:tool"], "low");
