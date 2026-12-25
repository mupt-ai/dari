import { localToolTurn } from "../lib/local.ts";
import { test, expect } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { DONE, TOOL_OUTPUT } from "../lib/model.ts";
import { agentSuite, PICKED_EFFORT } from "../lib/suite.ts";
import { typedWhileBusy } from "../lib/transcripts.ts";
import { launch, CLAUDE_PLAN_TOKEN, DARI_ANTHROPIC_KEY, ON_DARI_CLAUDE, ON_PLAN_CLAUDE } from "../lib/stack.ts";

// Past Claude Code's welcome, in a folder it already trusts.
const trusted = (home: string) => ({
  ".claude.json": JSON.stringify({
    hasCompletedOnboarding: true,
    projects: { [realpathSync(join(home, "work"))]: { hasTrustDialogAccepted: true } },
  }),
});

agentSuite({
  agent: "claude",
  workflow: true,
  harness: "claude_code",
  args: (prompt) => ["-p", prompt, "--dangerously-skip-permissions"],
  withModel: (prompt, model) => ["--model", model, "-p", prompt, "--dangerously-skip-permissions"],
  onPlan: { model: ON_PLAN_CLAUDE, token: CLAUDE_PLAN_TOKEN },
  subagentType: "general-purpose",
  effort: { args: (prompt, model, level) => ["--model", model, "--effort", level, "-p", prompt, "--dangerously-skip-permissions"] },
  modelPick: {
    file: ".claude/settings.json",
    own: JSON.stringify({ model: "sonnet" }),
    keeps: ['"model": "sonnet"'],
    seed: trusted,
    steps: (model) => [
      { after: "shift+tab", type: [`/model ${model}`, "\r"] },
      { after: "Set model", type: ["/exit", "\r"] },
    ],
  },
  atLimit: { plan: "Claude Code", dariKey: DARI_ANTHROPIC_KEY },
  private: { model: ON_DARI_CLAUDE, reachesTool: true },
  transcripts: {
    again: (prompt) => ["--continue", "-p", prompt, "--dangerously-skip-permissions"],
    impatient: { seed: () => ({ ".claude/settings.json": JSON.stringify({ env: { CLAUDE_CODE_MAX_RETRIES: "1" } }) }) },
    also: [
      { name: "compaction", args: ["-p", "e2e:tool", "--dangerously-skip-permissions"], followUp: ["-p", "/compact", "--continue"] },
      typedWhileBusy({ args: ["--dangerously-skip-permissions"], ready: "shift+tab", leave: ["/exit", "\r"],
        seed: (home) => ({ ...trusted(home), ".claude/settings.json": JSON.stringify({ skipDangerousModePermissionPrompt: true }) }) }),
    ],
  },
});

// A private router's requests are private, as a --private launch's are:
// served on this computer's plan or by hosted Dari alike, nothing reaches
// Activity, and the status line says private with no link.
for (const model of [ON_PLAN_CLAUDE, ON_DARI_CLAUDE]) {
  test(`claude on a private router is private, served ${model === ON_PLAN_CLAUDE ? "on this computer's plan" : "by hosted Dari"}`, async () => {
    const session = await launch("claude", ["-p", "e2e:tool", "--dangerously-skip-permissions"], { model, privateRouter: true });
    expect(session.exitCode, session.stderr).toBe(0);
    expect(session.calls.length).toBeGreaterThan(0);
    expect(session.activity).toEqual([]);
    expect(session.statusLine?.text).toContain("private");
    expect(session.statusLine?.linkOpens).toBe("no link");
  }, 180_000);
}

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

test("claude serves the turn after /effort at the level it picks, which the status line shows", async () => {
  const session = await launch("claude", ["--version"], {
    model: ON_PLAN_CLAUDE,
    // Its tool runs without asking, as in the launches that print.
    seed: (home) => ({ ...trusted(home), ".claude/settings.json": JSON.stringify({ skipDangerousModePermissionPrompt: true }) }),
    drive: {
      args: ["--model", `dari/model/${ON_PLAN_CLAUDE}`, "--dangerously-skip-permissions"],
      steps: [
        { after: "shift+tab", type: ["hello", "\r"] },
        { after: DONE, type: [`/effort ${PICKED_EFFORT}`, "\r"] },
        // Claude Code may ask first: the conversation is cached at the old level.
        { after: "effortlevel", type: (screen) => [...(screen.includes("Entertoconfirm") ? ["\r"] : []), "e2e:tool", "\r"] },
        { after: `${DONE} ${TOOL_OUTPUT}`, type: ["/exit", "\r"] },
      ],
    },
  });
  const before = session.calls.find((call) => call.step === "other" && call.reply.type === "text" && call.effort !== null);
  expect(before?.effort).not.toBe(PICKED_EFFORT);
  const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
  expect(turn.map((call) => [call.step, call.effort])).toEqual([["shell", PICKED_EFFORT], ["answer", PICKED_EFFORT]]);
  expect(session.statusLine?.text).toStartWith(`${ON_PLAN_CLAUDE} · ${PICKED_EFFORT} · `);
}, 180_000);

localToolTurn("claude", ["--local", "qwen4-35b-a3b", "--effort", "low", "--dangerously-skip-permissions", "-p", "e2e:tool"], "low");
