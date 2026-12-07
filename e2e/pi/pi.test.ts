import { expect, test } from "bun:test";
import { DONE } from "../lib/model.ts";
import { agentSuite, expectAnswer } from "../lib/suite.ts";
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
