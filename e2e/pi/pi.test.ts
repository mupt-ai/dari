import { expect, test } from "bun:test";
import inkling from "../../internal/inference/manifests/inkling.json";
import qwen from "../../internal/inference/manifests/qwen4.json";
import { DONE, TOOL_OUTPUT } from "../lib/model.ts";
import { agentSuite, expectAnswer } from "../lib/suite.ts";
import { typedWhileBusy } from "../lib/transcripts.ts";
import { launch, CHATGPT_PLAN_TOKEN, ON_DARI_GPT, ON_PLAN_GPT } from "../lib/stack.ts";

// Pi has no subagents.
agentSuite({
  agent: "pi",
  harness: "pi",
  args: (prompt) => ["-p", prompt],
  withModel: (prompt, model) => ["--model", model, "-p", prompt],
  onPlan: { model: ON_PLAN_GPT, token: CHATGPT_PLAN_TOKEN },
  effort: { args: (prompt, model, level) => ["--model", model, "--thinking", level, "-p", prompt] },
  modelPick: {
    file: ".pi/agent/settings.json",
    own: JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-5-5" }),
    keeps: ['"defaultProvider": "anthropic"', '"defaultModel": "claude-sonnet-5-5"'],
    // Pi downloads `fd` and `rg` at startup when it finds neither, and
    // refuses a command typed before that finishes ("Startup is still in
    // progress"). A runner without them would also reach out to the network.
    seed: () => ({ ".pi/agent/bin/fd": "", ".pi/agent/bin/rg": "" }),
    steps: (model) => [
      { after: "Model scope", type: ["/model", "\r"] },
      // Typing narrows the list to the model; Ctrl+S sets it as the default.
      { after: "to cancel", type: [model.replace("dari/model/", ""), "\x13"] },
      { after: "Default model", type: "\x04" },
    ],
  },
  private: { model: ON_DARI_GPT, reachesTool: true },
  transcripts: {
    again: (prompt) => ["--continue", "-p", prompt],
    also: [
      { name: "compaction", args: ["-p", "e2e:tool"], followUp: ["--mode", "rpc", "--continue"], rpcCommand: "compact" },
      typedWhileBusy({ args: [], ready: "Model scope", leave: "\x04", seed: () => ({ ".pi/agent/bin/fd": "", ".pi/agent/bin/rg": "" }) }),
    ],
  },
});

test("pi records its web search separately from the turn that called it", async () => {
  const session = await launch("pi", ["-p", "e2e:search"], { model: ON_PLAN_GPT });
  expectAnswer(session, DONE);
  expect(session.activity.some(step => step.requestClass === "main")).toBe(true);
  expect(session.activity.some(step => step.requestClass === "auxiliary")).toBe(true);
}, 180_000);

test("pi compacts the resumed session in a separate Activity step", async () => {
  const session = await launch("pi", ["-p", "e2e:tool"], { model: ON_PLAN_GPT,
    followUp: ["--mode", "rpc", "--continue"], rpcCommand: "compact" });
  expect(session.exitCode).toBe(0);
  expect(session.stdout).toContain('"success":true');
  const main = session.activity.find(step => step.requestClass === "main");
  expect(main?.session).toBeTruthy();
  expect(session.activity.find(step => step.requestClass === "compaction")?.session).toBe(main!.session);
}, 180_000);

for (const level of ["off", "low"]) {
  test(`pi --local sends thinking ${level} to the engine across a tool call`, async () => {
    const session = await launch("pi", ["--local", "--thinking", level, "-p", "e2e:tool"], { model: ON_DARI_GPT });
    expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
    const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
    const effort = level === "off" ? "none" : level;
    expect(turn.map((call) => call.effort)).toEqual([effort, effort]);
  }, 180_000);
}

for (const [localModel, { repository, revision }] of Object.entries({ ...inkling, ...qwen })) {
  test(`pi switches thinking levels in one ${localModel} session`, async () => {
    // Shift+Tab cycles the active model. Only the first prompt needs a
    // shell call; subsequent prompts keep its result in the same history.
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max", "off"];
    const session = await launch("pi", ["--version"], {
      model: ON_DARI_GPT,
      localModel,
      seed: () => ({
        ".pi/agent/bin/fd": "", ".pi/agent/bin/rg": "",
        [`.cache/huggingface/hub/models--${repository.replaceAll("/", "--")}/snapshots/${revision}/config.json`]: "{}",
      }),
      drive: {
        args: ["--local", localModel, "--thinking", "off"],
        steps: [
          { after: "Model scope", type: ["e2e:tool start", "\r"] },
          ...levels.flatMap(level => [
            { after: DONE, type: "\x1b[Z" },
            { after: `Thinking level: ${level}`, type: [`e2e:tool ${level}`, "\r"] },
          ]),
          // Accept autocomplete, then submit the exact model reference.
          { after: DONE, type: [`/model dari/model/${ON_PLAN_GPT}`, "\r", "\r"] },
          { after: `Model: dari/model/${ON_PLAN_GPT}`, type: ["e2e:tool away", "\r"] },
          { after: DONE, type: [`/model dari/model/local/${localModel}`, "\r", "\r"] },
          { after: `Model: dari/model/local/${localModel}`, type: "\x1b[Z" },
          { after: "Thinking level: minimal", type: ["e2e:tool back", "\r"] },
          { after: DONE, type: "\x04" },
        ],
      },
    });
    const calls = session.calls.filter(call => call.step === "shell" || call.step === "answer");
    expect(calls.at(-2)?.token).toBe(CHATGPT_PLAN_TOKEN);
    expect(calls.at(-1)?.model).toBe(localModel);
    const local = calls.filter(call => call.model === localModel);
    expect(local.map(call => call.effort)).toEqual(["none", "none", ...levels.slice(0, -1), "none", "minimal"]);
    for (const call of local) {
      expect(JSON.stringify(call.body.messages)).toContain("e2e:tool start");
    }
    expect(JSON.stringify(calls.at(-1)!.body.messages)).toContain(TOOL_OUTPUT);
  }, 180_000);
}
