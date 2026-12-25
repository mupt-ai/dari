/**
 * What the Go `transcripts` package reads of each agent's saved sessions,
 * checked against a golden file per conversation (`e2e/<agent>/transcripts/`).
 *
 * The agent runs a scripted conversation (model.ts) while `./transcripts`
 * follows the files it writes. That program itself fails unless reading live,
 * restarting mid-run, reading from the start, and paging back all agree, so
 * what is left to compare here is the events themselves.
 *
 * `UPDATE_GOLDEN=1 bun test e2e/<agent>/ -t transcript` writes the files.
 */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { AGAIN } from "./model.ts";
import { launch, type Agent, type Session, type Step, type Transcript } from "./stack.ts";

type Seed = (home: string) => Record<string, string>;

export type Conversation = {
  name: string;
  args: string[];
  followUp?: string[];
  rpcCommand?: "compact";
  seed?: Seed;
  drive?: { args: string[]; steps: Step[] };
  // The provider refuses every request.
  failure?: true;
};

/** How a person types on an agent's own screen. */
export type Screen = {
  // The `dari <agent>` arguments that open it, and what it shows once it can be typed in.
  args: string[];
  ready: string;
  // What closes it.
  leave: string | string[];
  // The files of a user who is past its welcome.
  seed?: Seed;
};

/** A person sends a second message while the first one's command still runs. */
export function typedWhileBusy({ args, ready, leave, seed }: Screen): Conversation {
  return { name: "message sent while busy", args: ["--version"], ...(seed ? { seed } : {}), drive: { args, steps: [
    { after: ready, type: ["e2e:busy", "\r"] },
    // Not once the command is on the screen: some versions show it only when it is over.
    { after: { call: "shell" }, type: ["e2e:queued", "\r"] },
    { after: AGAIN, type: leave },
  ] } };
}

export function transcriptTest(agent: Agent, model: string, { name, failure, ...run }: Conversation, files: Record<string, string>): void {
  test.concurrent(`${agent}'s transcript of a ${name} reads as its golden one`, async () => {
    const began = Date.now();
    const session = await launch(agent, run.args, { model, transcripts: true, ...run, seed: (home) => ({ ...files, ...run.seed?.(home) }) });
    // Refused, some agents exit with an error and others do not, but each gives up by itself.
    if (failure) expect(session.exitCode).not.toBe(137);
    else expect(session.exitCode, session.stderr).toBe(0);
    expectTranscripts(session, began);
    const golden = join(import.meta.dir, "..", agent, "transcripts", `${name.replaceAll(" ", "-")}.txt`);
    // How often an agent tries again changes with its version.
    const read = failure ? once(render(session.transcripts)) : render(session.transcripts);
    if (process.env.UPDATE_GOLDEN) {
      mkdirSync(dirname(golden), { recursive: true });
      writeFileSync(golden, read);
    }
    expect(read).toBe(readFileSync(golden, "utf8"));
  }, 180_000);
}

// What holds whatever was said.
function expectTranscripts(session: Session, began: number): void {
  expect(session.transcripts.length).toBeGreaterThan(0);
  // It was read as it was written, not only once it was over.
  expect(session.transcripts.reduce((count, transcript) => count + transcript.live, 0)).toBeGreaterThan(0);
  for (const { events } of session.transcripts) {
    for (const [index, event] of events.entries()) {
      if (index > 0) expect(event.seq).toBeGreaterThan(events[index - 1]!.seq);
      // Some keep whole seconds.
      const at = Date.parse(event.time);
      expect(at).toBeGreaterThan(began - 2_000);
      expect(at).toBeLessThan(Date.now() + 1_000);
    }
  }
}

function once(rendered: string): string {
  const seen = new Set<string>();
  return rendered.split("\n").filter((text) => {
    const said = text.replace(/ response_\d+/, "");
    return text === "" || !seen.has(said) && seen.add(said);
  }).join("\n");
}

/**
 * The transcripts as text that is the same on every run: IDs are numbered in
 * the order they appear, and of the context an agent adds, which differs by
 * machine and version, only the words of the test's own files are kept.
 */
function render(transcripts: Transcript[]): string {
  const names = new Map<string, string>();
  const name = (kind: string, id: unknown): string => {
    const key = `${kind} ${String(id)}`;
    if (!names.has(key)) names.set(key, `${kind}_${[...names.keys()].filter((other) => other.startsWith(`${kind} `)).length + 1}`);
    return names.get(key)!;
  };
  // The session first, then its subagents as they began.
  const threads = transcripts.filter(({ events }) => events.length > 0)
    .sort((a, b) => Number(a.thread.class !== "main") - Number(b.thread.class !== "main") || a.events[0]!.time.localeCompare(b.events[0]!.time));
  for (const { thread } of threads) name("thread", thread.id);
  return threads.map(({ thread, events, waited }) => {
    const header = ["thread", name("thread", thread.id), `class=${thread.class}`, `session=${name("thread", thread.session)}`,
      ...(thread.parent ? [`parent=${name("thread", thread.parent)}`] : []),
      ...(thread.agent_type ? [`type=${thread.agent_type}`] : []),
      ...(thread.dir?.endsWith("/work") ? ["dir=work"] : [`dir=${thread.dir}`]),
      ...(thread.finished ? ["finished"] : []),
      ...(waited ? ["waited"] : [])];
    const lines = events.map((event) => ({ event, text: line(event, name) }))
      .filter(({ event, text }) => event.from !== "harness" || SCRIPTED.test(text))
      .map(({ text }) => `  ${text}`);
    return `${[header.join(" "), ...lines].join("\n")}\n`;
  }).join("\n");
}

function line(event: Record<string, unknown>, name: (kind: string, id: unknown) => string): string {
  const { kind, seq: _seq, time: _time, response, call, agent, text, error, input, usage, context, routing: _routing, ...rest } = event as Record<string, unknown>;
  const words = [String(kind)];
  for (const [key, value] of Object.entries(rest)) words.push(value === true ? key : `${key}=${String(value)}`);
  if (response) words.push(name("response", response));
  if (call) words.push(name("call", call));
  if (agent) words.push(`agent=${name("thread", agent)}`);
  if (input !== undefined) words.push(`input=${plain(JSON.stringify(input))}`);
  if (text) words.push(`text=${scripted(plain(JSON.stringify(text)))}`);
  if (error) words.push(`error=${scripted(plain(JSON.stringify(error)))}`);
  if (usage) {
    const { id: _id, started: _started, routing: _routing, ...totals } = usage as Record<string, unknown>;
    words.push(...Object.entries(totals).filter(([, value]) => value !== 0).map(([key, value]) => value === true ? key : `${key}=${String(value)}`));
  }
  if (Array.isArray(context)) words.push(`context=[${context.map((item) => `${String(item.kind)} from=${String(item.from)}`).join(", ")}]`);
  return words.join(" ");
}

function plain(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
    .replace(/(nickname\\?":\\?")\w+/g, "$1<name>");
}

const SCRIPTED = /E2E_[A-Z_]*[A-Z]|e2e:[a-z-]*[a-z]/;

// Long text is the script's words among the agent's own, which change with
// its version: only the script's are kept.
function scripted(text: string): string {
  if (text.length <= 60) return text;
  return `…${(text.match(new RegExp(SCRIPTED, "g")) ?? []).join("…")}…`;
}
