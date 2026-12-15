import { expect, test } from "bun:test";
import { TOOL_OUTPUT } from "./model.ts";
import { launch, ON_PLAN_GPT, type Agent } from "./stack.ts";

// Leave a working plan beside the local model: a launch that quietly falls
// back to routing would still get the right answer, but from the wrong API.
export function localToolTurn(agent: Agent, args: ["--local" | "--private", string, ...string[]], effort: string | null): void {
  const [mode, model] = args;
  test(`${agent} ${mode} keeps ${model} at ${effort ?? "engine default"} across a tool call`, async () => {
    const session = await launch(agent, args, { model: ON_PLAN_GPT, localModel: model, viaDari: true });
    expect(session.exitCode, session.stderr).toBe(0);
    expect(session.dariRequests).toHaveLength(0);
    for (const call of session.calls) {
      expect(call.api).toBe("openai_chat");
      expect(call.model).toBe(model);
    }
    const turn = session.calls.filter(call => call.step === "shell" || call.step === "answer");
    expect(turn.map(call => [call.step, call.effort, call.body.stream])).toEqual([["shell", effort, true], ["answer", effort, true]]);
    expect(JSON.stringify(turn[1]!.body.messages)).toContain(TOOL_OUTPUT);
  }, 180_000);
}
