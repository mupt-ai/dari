/**
 * What every coding agent must do through Dari, checked for each way a
 * request can be served: on this computer's plan, and by hosted Dari over
 * each of the two APIs this computer reaches it on. Each test launches the
 * real agent once (stack.ts).
 */
import { expect, test } from "bun:test";

import { DONE, TOOL_OUTPUT, type ModelCall } from "./model.ts";
import {
  DARI_ANTHROPIC_KEY,
  DARI_GOOGLE_KEY,
  DARI_OPENAI_KEY,
  launch,
  ON_DARI_CLAUDE,
  ON_DARI_GEMINI,
  ON_DARI_GPT,
  ON_PLAN_CLAUDE,
  ROLE_PROMPTS,
  UNPAID_MODEL,
  type ActivityStep,
  type Agent,
  type Session,
  type Step,
} from "./stack.ts";
import { transcriptTest, type Conversation } from "./transcripts.ts";

export type AgentSpec = {
  agent: Agent;
  // The coding agent as Dari names it.
  harness: string;
  // The `dari <agent>` arguments that run one prompt and exit.
  args(prompt: string, servedBy: ActivityStep["servedBy"]): string[];
  // The plan on this computer that serves the agent, and the model it serves.
  onPlan: { model: string; token: string };
  // The `dari <agent>` arguments that run one prompt on `model`, which the
  // user names with the agent's own model flag.
  withModel?(prompt: string, model: string): string[];
  // The type the agent gives a subagent it starts; absent when it has none.
  subagentType?: string;
  // Background work emitted alongside an ordinary tool turn.
  auxiliaryType?: string;
  workflow?: true;
  compactionAtContextLimit?: "session" | "unscoped";
  // False for an agent `dari setup <agent> --cli` does not set up.
  cliSetup?: false;
  // For an agent whose /model saves a pick as its own default model: the
  // file under the user's home it keeps that default in, with a default of
  // the user's own; what the file still says of theirs after a pick; and how
  // a person picks `model` there, saving it, and leaves.
  modelPick?: {
    file: string;
    own: string;
    keeps: string[];
    seed?: (home: string) => Record<string, string>;
    steps(model: string): Step[];
  };
  // The agent keeps working when its plan is at its usage limit: hosted Dari
  // serves the same model with this key. Absent when the agent has no plan
  // that can run out.
  atLimit?: { plan: string; dariKey: string };
  // The agent runs under `--private`, on the local engine. `reachesTool` is
  // false for an agent that starts its turn before its MCP servers connect
  // (`opencode run`), which cannot reach the tool there.
  // `args` replaces `args(prompt)` for an agent whose permission flag would
  // let it approve leaving private mode itself (agy).
  private?: { model: string; reachesTool: boolean; args?: (prompt: string) => string[] };
  // The `dari <agent>` arguments that run one prompt on `model`, a
  // `dari/model/<id>`, at thinking level `level`, picked the agent's own way.
  effort?: { args(prompt: string, model: string, level: string): string[] };
  // For an agent whose transcripts the `transcripts` package reads: the
  // `dari <agent>` arguments that send another prompt to its last session,
  // and any conversations beyond those every agent has.
  // `impatient` makes it give up on a refused request sooner than the minutes
  // it would try for, by its arguments or its files.
  transcripts?: { again(prompt: string): string[]; impatient?: Partial<Pick<Conversation, "args" | "seed">>; also?: Conversation[] };
};

// A thinking level no model in the stack is served at by default.
export const PICKED_EFFORT = "high";

const TIMEOUT_MS = 180_000;

// What the project's instruction files say, and what the user types.
export const PROJECT_INSTRUCTIONS = "E2E_PROJECT_INSTRUCTIONS_MARKER";
export const TYPED = "e2e:tool E2E_TYPED_REQUEST_MARKER";
// The project files every agent is seeded with, so each reads them.
export const PROJECT_FILES = {
  "work/AGENTS.md": `# Project rules\n${PROJECT_INSTRUCTIONS}\n`,
  "work/CLAUDE.md": `# Project rules\n${PROJECT_INSTRUCTIONS}\n`,
};

// Every routing decision read the user's request and none of the project's
// instructions.
export function expectRoutedOnTypedRequest(session: Session): void {
  expect(session.selectorConversations.length).toBeGreaterThan(0);
  for (const conversation of session.selectorConversations) {
    const userTurns = conversation.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content));
    expect(userTurns.some((turn) => turn.includes("E2E_TYPED_REQUEST_MARKER"))).toBe(true);
    expect(userTurns.filter((turn) => turn.includes(PROJECT_INSTRUCTIONS))).toEqual([]);
  }
}

// What each of two tiers of one router tells the model.
const FIRST_TIER = "E2E_FIRST_TIER_PROMPT";
const SECOND_TIER = "E2E_SECOND_TIER_PROMPT";

export function agentSuite(spec: AgentSpec): void {
  test.concurrent(`${spec.agent} serves an ordered tier's first model for a tool turn`, async () => {
    const session = await launch(spec.agent, spec.args("e2e:tool", "computer"), { model: spec.onPlan.model, ordered: true });
    expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
    expect(session.calls.length).toBeGreaterThan(0);
    for (const call of session.calls) expect(call.token).toBe(spec.onPlan.token);
    for (const step of session.activity) expect(step).toMatchObject({ tier: "Main · Tier 1", decisionSource: "ordered_tier" });
  }, TIMEOUT_MS);

  // A tier nothing can pay for is skipped.
  test.concurrent(`${spec.agent} is served by its router's second tier when nothing can pay for the first`, async () => {
    const session = await launch(spec.agent, spec.args("e2e:tool", "computer"), {
      model: spec.onPlan.model,
      tiers: { main: [{ models: [UNPAID_MODEL], prompt: FIRST_TIER }, { models: [spec.onPlan.model], prompt: SECOND_TIER }] },
    });
    expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
    const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
    for (const call of turn) {
      expect(call.token).toBe(spec.onPlan.token);
      expect([timesSent(call, FIRST_TIER), timesSent(call, SECOND_TIER)]).toEqual([0, 1]);
    }
    for (const step of session.activity.filter((step) => step.requestClass === "main")) expect(step.tier).toBe("Main · Tier 2");
  }, TIMEOUT_MS);

  // The routing decision reads what the user typed, not the project
  // instructions and other context the agent writes into user turns.
  test.concurrent(`${spec.agent}'s routing decisions read the user's request without the agent's injected context`, async () => {
    const session = await launch(spec.agent, spec.args(TYPED, "computer"), {
      model: spec.onPlan.model,
      seed: () => PROJECT_FILES,
    });
    expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
    expectRoutedOnTypedRequest(session);
  }, TIMEOUT_MS);

  // A router nothing can pay for stops the launch, saying what would pay,
  // before the agent starts and fails every request.
  test.concurrent(`${spec.agent} stops before it starts when nothing can pay for its router's models`, async () => {
    expectUnpaid(await launch(spec.agent, spec.args("e2e:tool", "computer"), { model: spec.onPlan.model, unpaid: true }));
  }, TIMEOUT_MS);

  if (spec.cliSetup !== false) {
    // Setup writes Dari into the agent's own config, which the agent may
    // prefer over what a launch hands it; the launch must still win.
    test.concurrent(`${spec.agent} runs a prompt after \`dari setup ${spec.agent} --cli\``, async () => {
      const session = await launch(spec.agent, spec.args("e2e:tool", "computer"), { model: spec.onPlan.model, setUp: true });
      expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
      const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
      expect(turn.map((call) => call.step)).toEqual(["shell", "answer"]);
      for (const call of turn) expect(call.token).toBe(spec.onPlan.token);
    }, TIMEOUT_MS);
  }

  if (spec.transcripts) {
    const { again, impatient = {}, also = [] } = spec.transcripts;
    const conversations: Conversation[] = [
      { name: "conversation", args: spec.args("e2e:conversation e2e:cache", "computer"), followUp: again("e2e:again") },
      { name: "error", args: spec.args("e2e:error", "computer"), failure: true, ...impatient },
      ...(spec.subagentType === undefined ? [] : [{ name: "subagent", args: spec.args("e2e:subagent e2e:late", "computer") }]),
      ...(spec.workflow ? [{ name: "workflow", args: spec.args("e2e:workflow e2e:late", "computer") }] : []),
      ...also,
    ];
    for (const conversation of conversations) transcriptTest(spec.agent, spec.onPlan.model, conversation, PROJECT_FILES);
  }

  const withModel = spec.withModel;
  if (withModel) {
    // A model the user names at launch wins over the one Dari starts on.
    test.concurrent(`${spec.agent} starts on the model passed to it`, async () => {
      const session = await launch(spec.agent, withModel("e2e:tool", `dari/model/${spec.onPlan.model}`), {
        // Where dari/routing would send the launch, had the model been lost.
        model: spec.onPlan.model === ON_PLAN_CLAUDE ? ON_DARI_CLAUDE : ON_DARI_GPT,
      });
      expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
      const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
      expect(turn.map((call) => call.step)).toEqual(["shell", "answer"]);
      for (const call of turn) expect(call.token).toBe(spec.onPlan.token);
    }, TIMEOUT_MS);
  }

  const pick = spec.modelPick;
  if (pick) {
    // The agent saves a /model pick as its own default. Left there, the agent
    // run directly, which does not route through Dari, would start on a
    // model its provider does not have.
    test.concurrent(`${spec.agent} run directly keeps its own model after a /model pick, which the next launch starts on`, async () => {
      const session = await launch(spec.agent, spec.args("e2e:tool", "computer"), {
        // Where dari/routing would send the launch, had the pick been lost.
        model: spec.onPlan.model === ON_PLAN_CLAUDE ? ON_DARI_CLAUDE : ON_DARI_GPT,
        seed: (home) => ({ ...pick.seed?.(home), [pick.file]: pick.own }),
        drive: { args: [], steps: pick.steps(`dari/model/${spec.onPlan.model}`) },
        read: [pick.file],
        left: (files) => pick.keeps.every((own) => files[pick.file]?.includes(own)),
      });
      for (const own of pick.keeps) expect(session.files[pick.file]).toContain(own);
      // The models the person picked from are this computer's gateway's.
      expect(session.hostedModelLists).toEqual([]);
      expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
      const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
      expect(turn.map((call) => call.step)).toEqual(["shell", "answer"]);
      for (const call of turn) expect(call.token).toBe(spec.onPlan.token);
    }, TIMEOUT_MS);
  }

  const effort = spec.effort;
  if (effort) {
    // On a model the user picked, the thinking level they picked is the one
    // it is served at, and the one the status line shows.
    test.concurrent(`${spec.agent} serves a dari/model/<id> at the thinking level picked for it`, async () => {
      const model = `dari/model/${spec.onPlan.model}`;
      const session = await launch(spec.agent, effort.args("e2e:tool", model, PICKED_EFFORT), { model: spec.onPlan.model });
      expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
      const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
      expect(turn.map((call) => [call.step, call.effort])).toEqual([["shell", PICKED_EFFORT], ["answer", PICKED_EFFORT]]);
      if (spec.agent === "claude") expect(session.statusLine?.text).toStartWith(`${spec.onPlan.model} · ${PICKED_EFFORT} · `);
    }, TIMEOUT_MS);
  }

  if (spec.compactionAtContextLimit) {
    test.concurrent(`${spec.agent} records automatic compaction and resumes its turn`, async () => {
      const session = await launch(spec.agent, spec.args("e2e:compact-full", "computer"), { model: spec.onPlan.model });
      expectAnswer(session, DONE);
      const turn = session.activity.find(step => step.requestClass === "main");
      expect(turn?.session).toBeTruthy();
      const compact = session.activity.find(step => step.requestClass === "compaction");
      expect(compact).toBeDefined();
      expect(compact!.session).toBe(spec.compactionAtContextLimit === "session" ? turn!.session : null);
    }, TIMEOUT_MS);
  }

  if (spec.workflow) {
    test.concurrent(`${spec.agent} records a workflow worker under the parent session`, async () => {
      const session = await launch(spec.agent, spec.args("e2e:workflow", "computer"), { model: spec.onPlan.model });
      expectAnswer(session, DONE);
      expect(session.calls.some(call => call.step === "child")).toBe(true);
      const parent = session.activity.find(step => step.requestClass === "main");
      const child = session.activity.find(step => step.requestClass === "workflow");
      expect(parent?.session).toBeTruthy();
      expect(child?.agentId).toBeTruthy();
      expect(child?.session).toBe(parent?.session);
    }, TIMEOUT_MS);
  }

  if (spec.atLimit) {
    const { plan, dariKey } = spec.atLimit;
    // A plan at its usage limit must not stop the agent: hosted Dari serves
    // the same model, and the agent never sees the refusal.
    test.concurrent(`hosted Dari serves ${spec.agent} when this computer's ${plan} plan is at its limit`, async () => {
      const session = await launch(spec.agent, spec.args("e2e:tool", "computer"), { model: spec.onPlan.model, plansAtLimit: true });
      expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
      const refused = session.calls.filter((call) => call.step === "refused");
      // Once refused, the plan is held until it resets: it is not asked again.
      expect(refused.map((call) => call.token)).toEqual([spec.onPlan.token]);
      const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
      expect(turn.map((call) => call.token)).toEqual([dariKey, dariKey]);
      // Codex's turn asks for OpenAI's hosted web search; Dari is sent it too.
      const hostedTools = (turn[0]!.body.tools as Array<{ type?: string }>).filter((tool) => tool.type?.startsWith("web_search"));
      expect(hostedTools).toHaveLength(spec.agent === "codex" ? 1 : 0);
      const steps = session.activity.filter((step) => step.model === spec.onPlan.model && step.requestClass === "main");
      expect(steps.map((step) => step.servedBy)).toEqual(["dari", "dari"]);
    }, TIMEOUT_MS);
  }

  if (spec.atLimit) {
    const { plan, dariKey } = spec.atLimit;
    const onDari = spec.onPlan.model === ON_PLAN_CLAUDE ? ON_DARI_CLAUDE : ON_DARI_GPT;
    const planOnly = { id: spec.onPlan.model, sources: ["plan"] };
    const dariOnly = { id: onDari, sources: ["managed"] };
    const falls = [
      { to: "its next model", main: [{ models: [planOnly, dariOnly], prompt: FIRST_TIER }], tier: "Main · Tier 1", prompts: [1, 0] },
      { to: "its next tier", main: [{ models: [planOnly], prompt: FIRST_TIER }, { models: [dariOnly], prompt: SECOND_TIER }], tier: "Main · Tier 2", prompts: [0, 1] },
    ];
    // The tier the plan's model is in is out of models: the next one serves, and its prompt applies.
    for (const fall of falls) {
      test.concurrent(`hosted Dari serves ${spec.agent} from the router's tier after ${fall.to} when this computer's ${plan} plan is at its limit`, async () => {
        const session = await launch(spec.agent, spec.args("e2e:tool", "computer"), {
          model: spec.onPlan.model,
          plansAtLimit: true,
          tiers: { main: fall.main },
        });
        expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
        const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
        for (const call of turn) {
          expect(call.token).toBe(dariKey);
          expect([timesSent(call, FIRST_TIER), timesSent(call, SECOND_TIER)]).toEqual(fall.prompts);
        }
        const steps = session.activity.filter((step) => step.model === onDari && step.requestClass === "main");
        expect(steps.map((step) => [step.servedBy, step.tier])).toEqual([["dari", fall.tier], ["dari", fall.tier]]);
      }, TIMEOUT_MS);
    }
  }

  if (spec.private) {
    const { model, reachesTool } = spec.private;
    const args = spec.private.args ?? ((prompt: string) => spec.args(prompt, "computer"));
    // `dari <agent> --private`: the session runs on the local engine whatever
    // its router would pick, nothing reaches hosted Dari or Activity, and the
    // agent can ask to leave private mode. A run with no one to ask stays private.
    test(`${spec.agent} --private stays on this computer, and asks before it leaves`, async () => {
      const session = await launch(spec.agent, ["--private", ...args("e2e:private")], { model });
      expect(session.exitCode, session.stderr).toBe(0);
      // The agent had the tool and called it.
      if (reachesTool) expect(session.calls.some((call) => call.reply.type === "tool")).toBe(true);
      // Every call the agent made, the engine served, before and after.
      expect(session.calls.length).toBeGreaterThan(0);
      expect(session.calls.filter((call) => call.api !== "openai_chat")).toEqual([]);
      expect(session.dariRequests).toEqual([]);
      expect(session.activity).toEqual([]);
    }, TIMEOUT_MS);
  }

  // Codex's requests ask for OpenAI's hosted web search, which Gemini cannot take: its subagents stay on main.
  if (spec.subagentType !== undefined && spec.agent !== "codex") {
    test.concurrent(`${spec.agent} runs its subagent on the Gemini model its router's subagent tier names`, async () => {
      const session = await launch(spec.agent, spec.args("e2e:subagent", "computer"), {
        model: spec.onPlan.model,
        tiers: { subagents: [{ models: [ON_DARI_GEMINI], sources: ["managed"], prompt: ROLE_PROMPTS.subagent }] },
      });
      expectAnswer(session, DONE);
      const child = session.calls.find((call) => call.step === "child");
      expect(child).toMatchObject({ api: "google_generate_content", model: "gemini-4-carbon", token: DARI_GOOGLE_KEY });
      expect(rolePrompts(child!)).toEqual({ main: 0, subagent: 1 });
      expect(session.activity.find((step) => step.requestClass === "subagent")).toMatchObject({
        model: ON_DARI_GEMINI,
        servedBy: "dari",
        tier: "Subagents · Tier 1",
      });
      expect(session.activity.find((step) => step.requestClass === "main")).toMatchObject({ tier: "Main · Tier 1", decisionSource: "selector" });
    }, TIMEOUT_MS);
  }

  const served = [
    { how: "on this computer's plan", model: spec.onPlan.model, token: spec.onPlan.token, by: "computer" as const },
    { how: "by hosted Dari over Anthropic's API", model: ON_DARI_CLAUDE, token: DARI_ANTHROPIC_KEY, by: "dari" as const },
    { how: "by hosted Dari over the Responses API", model: ON_DARI_GPT, token: DARI_OPENAI_KEY, by: "dari" as const },
  ];

  for (const path of served) {
    test.concurrent(`${spec.agent} runs a prompt and the tool the model calls, served ${path.how}`, async () => {
      const session = await launch(spec.agent, spec.args("e2e:tool", path.by), { model: path.model });
      // The agent ran the model's command and sent its output back.
      expectAnswer(session, `${DONE} ${TOOL_OUTPUT}`);
      const turn = session.calls.filter((call) => call.step === "shell" || call.step === "answer");
      expect(turn.map((call) => call.step)).toEqual(["shell", "answer"]);
      for (const call of turn) {
        expect(call.token).toBe(path.token);
        expect(rolePrompts(call)).toEqual({ main: 1, subagent: 0 });
      }

      // Activity shows both requests as the agent's own turns, in one session.
      const steps = session.activity.filter((step) => step.model === path.model);
      expect(steps.length).toBeGreaterThanOrEqual(2);
      for (const step of steps) {
        expect(step).toMatchObject({ servedBy: path.by, requestClass: "main", agentId: null, tier: "Main · Tier 1" });
      }
      expect(steps[0]!.session).not.toBeNull();
      expect(steps[1]!.session).toBe(steps[0]!.session);
      if (spec.auxiliaryType) {
        const auxiliary = session.activity.filter(step => step.agentType === spec.auxiliaryType);
        expect(auxiliary.length).toBeGreaterThan(0);
        for (const step of auxiliary) {
          expect(step).toMatchObject({ requestClass: "auxiliary", tier: "Main · Tier 1" });
          if (step.servedBy === path.by) expect(step.session).toBe(steps[0]!.session);
          if (step.servedBy === "dari" && path.by === "dari") expect(step.conversationRef).toBe(steps[0]!.conversationRef);
          if (spec.agent === "muse") expect(step.agentId).not.toBeNull();
        }
        // Background work walks the main tiers but is never told their prompts.
        for (const call of session.calls.filter((call) => call.step === "other")) expect(rolePrompts(call).main).toBe(0);
      }
      expectNamed(session, spec, path.by);
      expect(session.hostedModelLists).toEqual([]);

      // The Activity link in Claude Code's status line opens the request
      // where it was served.
      if (spec.agent === "claude") expect(session.statusLine).toMatchObject({ linkOpens: path.by });
    }, TIMEOUT_MS);

    const subagentType = spec.subagentType;
    if (subagentType === undefined) continue;
    test.concurrent(`${spec.agent} runs a subagent as its own agent, served ${path.how}`, async () => {
      const session = await launch(spec.agent, spec.args("e2e:subagent", path.by), { model: path.model });
      expectAnswer(session, DONE);
      const child = session.calls.find((call) => call.step === "child");
      if (child === undefined) throw new Error(`The subagent never ran.\n${describe(session)}`);
      expect(child.token).toBe(path.token);
      expect(rolePrompts(child)).toEqual({ main: 0, subagent: 1 });

      // Activity tells the subagent's request from the main agent's, in the
      // main agent's session.
      const steps = session.activity.filter((step) => step.model === path.model);
      const main = steps.filter((step) => step.requestClass === "main");
      const subagent = steps.filter((step) => step.requestClass === "subagent");
      expect(steps).toHaveLength(main.length + subagent.length);
      expect(main.length).toBeGreaterThanOrEqual(2);
      expect(subagent).toHaveLength(1);
      expect(subagent[0]).toMatchObject({ servedBy: path.by, agentType: subagentType, tier: "Subagents · Tier 1" });
      expect(subagent[0]!.agentId).not.toBeNull();
      for (const step of main) expect(step.agentId).toBeNull();
      expect(main[0]!.session).not.toBeNull();
      expect([...new Set(steps.map((step) => step.session))]).toEqual([main[0]!.session]);
      expectNamed(session, spec, path.by);
    }, TIMEOUT_MS);
  }
}

/**
 * The launch stopped on a router nothing can pay for, naming the plan that
 * would, and the agent never called a model.
 */
export function expectUnpaid(session: Session): void {
  expect(session.exitCode, session.stderr).not.toBe(0);
  expect(session.stderr).toContain(`no connected plan pays for any model on Default (${UNPAID_MODEL})`);
  expect(session.stderr).toContain("`dari accounts subscription connect grok`");
  expect(session.calls).toEqual([]);
}

/** The agent exited cleanly having printed `text`, the model's answer. */
export function expectAnswer(session: Session, text: string): void {
  if (session.exitCode !== 0 || !session.stdout.includes(text)) {
    throw new Error(`Expected the agent to print ${JSON.stringify(text)} and exit 0.\n${describe(session)}`);
  }
}

// Hosted Dari is told which coding agent each request it serves comes from.
function expectNamed(session: Session, spec: AgentSpec, servedBy: ActivityStep["servedBy"]): void {
  if (servedBy !== "dari") return;
  expect(session.dariRequests.length).toBeGreaterThan(0);
  for (const headers of session.dariRequests) expect(headers["x-dari-client-harness"]).toBe(spec.harness);
}

// How many times the model was sent each role's prompt.
function rolePrompts(call: ModelCall): { main: number; subagent: number } {
  return { main: timesSent(call, ROLE_PROMPTS.main), subagent: timesSent(call, ROLE_PROMPTS.subagent) };
}

function timesSent(call: ModelCall, prompt: string): number {
  return JSON.stringify(call.body).split(prompt).length - 1;
}

function describe(session: Session): string {
  return [
    `exit ${session.exitCode}`,
    `stdout: ${session.stdout.slice(-2000)}`,
    `stderr: ${session.stderr.slice(-4000)}`,
    `provider calls: ${JSON.stringify(session.calls.map((call) => [call.model, call.step, call.reply]))}`,
  ].join("\n");
}
