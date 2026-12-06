import { expect, test } from "bun:test";
import { launch, ON_DARI_CLAUDE, ON_DARI_GPT } from "./stack.ts";

// `dari <agent> --private`: the session runs on the local engine whatever its
// router would pick, nothing reaches hosted Dari or Activity, and the agent
// can ask to leave private mode. A run with no one to ask stays private.
//
// `opencode run` starts its turn before its MCP servers connect, so its agent
// cannot reach the tool there; an interactive session can.
const launches = {
  claude: { args: ["-p", "e2e:private", "--dangerously-skip-permissions"], model: ON_DARI_CLAUDE, reachesTool: true },
  codex: { args: ["exec", "--skip-git-repo-check", "--sandbox", "danger-full-access", "e2e:private"], model: ON_DARI_GPT, reachesTool: true },
  opencode: { args: ["run", "e2e:private"], model: ON_DARI_GPT, reachesTool: false },
  pi: { args: ["-p", "e2e:private"], model: ON_DARI_GPT, reachesTool: true },
  agy: { args: ["-p", "e2e:private"], model: ON_DARI_GPT, reachesTool: true },
} as const;

for (const [agent, { args, model, reachesTool }] of Object.entries(launches)) {
  test(`${agent} --private stays on this computer, and asks before it leaves`, async () => {
    const session = await launch(agent as keyof typeof launches, ["--private", ...args], { model });
    expect(session.exitCode, session.stderr).toBe(0);
    if (reachesTool) {
      // The agent had the tool and called it.
      expect(session.calls.some((call) => call.reply.type === "tool")).toBe(true);
    }
    // Every call the agent made, the engine served, before and after.
    expect(session.calls.length).toBeGreaterThan(0);
    expect(session.calls.filter((call) => call.api !== "openai_chat")).toEqual([]);
    expect(session.dariRequests).toEqual([]);
    expect(session.activity).toEqual([]);
  }, 180_000);
}
