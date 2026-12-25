import { localToolTurn } from "../lib/local.ts";
import { expect, test } from "bun:test";

import { DONE } from "../lib/model.ts";
import { agentSuite, expectAnswer, PICKED_EFFORT } from "../lib/suite.ts";
import { typedWhileBusy } from "../lib/transcripts.ts";
import { CHATGPT_PLAN_TOKEN, launch, ON_DARI_GPT, ON_PLAN_GPT } from "../lib/stack.ts";

// On a model and variant, as a /models pick and Ctrl+T leave OpenCode.
const onVariant = { ".local/state/opencode/model.json": JSON.stringify({
  recent: [{ providerID: "dari", modelID: `model/${ON_PLAN_GPT}` }],
  variant: { [`dari/model/${ON_PLAN_GPT}`]: PICKED_EFFORT },
}) };

agentSuite({
  agent: "opencode",
  compactionAtContextLimit: "session",
  harness: "opencode",
  args: (prompt) => ["run", prompt],
  withModel: (prompt, model) => ["run", "-m", model, prompt],
  auxiliaryType: "title",
  onPlan: { model: ON_PLAN_GPT, token: CHATGPT_PLAN_TOKEN },
  subagentType: "general",
  transcripts: {
    again: (prompt) => ["run", "--continue", prompt],
    also: [
      { name: "compaction", args: ["run", "e2e:compact-full"] },
      // It ignores Enter until its models have loaded, when it shows the variant.
      typedWhileBusy({ args: [], ready: `·${PICKED_EFFORT}`, leave: "\x03", seed: () => onVariant }),
    ],
  },
  private: { model: ON_DARI_GPT, reachesTool: false },
});

// OpenCode does not mark its requests; the plugin `dari opencode` installs does.
test.concurrent("opencode's session title is background work, not a turn", async () => {
  const session = await launch("opencode", ["run", "name this session"], { model: ON_PLAN_GPT });
  expectAnswer(session, DONE);
  const titles = session.activity.filter((step) => step.agentType === "title");
  expect(titles).toHaveLength(1);
  expect(titles[0]!.requestClass).toBe("auxiliary");
  // Background work never goes to the selector: the turn alone was routed.
  expect(session.activity.filter((step) => step.model === ON_PLAN_GPT).map((step) => step.requestClass)).toEqual(["main"]);
}, 180_000);

// OpenCode picks a model's thinking level, its variant, only on its screen
// (Ctrl+T), and `opencode run` does not use it.
test.concurrent("opencode serves a dari/model/<id> at the variant picked for it", async () => {
  const session = await launch("opencode", ["--version"], {
    model: ON_PLAN_GPT,
    seed: () => onVariant,
    drive: {
      args: [],
      steps: [
        { after: `·${PICKED_EFFORT}`, type: ["e2e:tool", "\r"] },
        { after: DONE, type: "\x03" },
      ],
    },
  });
  expect(session.exitCode).toBe(0);
  const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
  expect(turn.map((call) => [call.step, call.effort])).toEqual([["shell", PICKED_EFFORT], ["answer", PICKED_EFFORT]]);
}, 180_000);

localToolTurn("opencode", ["--local", "qwen4-35b-a3b", "run", "-m", "dari/model/local/qwen4-35b-a3b#none", "e2e:tool"], "none");
