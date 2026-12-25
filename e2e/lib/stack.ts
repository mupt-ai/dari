/**
 * Everything a real coding agent talks to when it is launched with `dari
 * <agent>`, run on this machine with no network:
 *
 *   dari <agent>              the Dari CLI built from this checkout, which
 *     │                       sets the agent up as a launch does
 *     ▼
 *   the agent's own binary    Claude Code, Codex, OpenCode, Pi, Muse Code,
 *     │                       Antigravity CLI
 *     │
 *     ▼
 *   this computer's gateway   packages/gateway, connected to hosted Dari as
 *     │                       the CLI starts it, with one Claude Code plan
 *     │                       and one ChatGPT plan
 *     ├── the plans ────────► the stand-in provider (model.ts)
 *     ▼
 *   hosted Dari               a stand-in: the routes only hosted Dari has
 *     │                       (the router, the selector, the Activity upload)
 *     │                       are answered here, and a model it serves runs
 *     │                       on a second gateway, which shares hosted Dari's
 *     │                       request handling and keeps its own Activity
 *     ▼
 *   the stand-in provider
 *
 * The router has a model for each way a request can be served: `ON_PLAN_*`
 * on this computer's plans, and `ON_DARI_*` only by hosted Dari. `launch`
 * runs one agent session routed to one of them and returns what every part
 * saw of it.
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { secretBoxFromEnv } from "../../packages/gateway/src/self_host/secret_box.ts";
import { SubscriptionStore } from "../../packages/gateway/src/self_host/subscriptions/index.ts";
import { startModel, type ModelCall } from "./model.ts";

// Served by the Claude Code plan on this computer (to Claude Code only), and
// by hosted Dari when the plan cannot.
export const ON_PLAN_CLAUDE = "anthropic/claude-sonnet-5-5";
// Served by the ChatGPT plan on this computer, and by hosted Dari when the
// plan cannot.
export const ON_PLAN_GPT = "openai/gpt-6.3-astra";
// Served only by hosted Dari, which this computer reaches over Anthropic's API.
export const ON_DARI_CLAUDE = "anthropic/claude-opus-5-5";
// Served only by hosted Dari, which this computer reaches over OpenAI's Responses API.
export const ON_DARI_GPT = "openai/gpt-6.1-sol";

// A Google model, served only by hosted Dari, which this computer reaches over
// the Responses API as for any model but Anthropic's.
export const ON_DARI_GEMINI = "google/gemini-4-carbon";

// Paid for only by a Grok plan, which no test connects.
export const UNPAID_MODEL = "xai/grok-4.3";

// What each model's provider call is signed with.
export const CLAUDE_PLAN_TOKEN = "sk-ant-oat01-e2e";
// A ChatGPT access token is a JWT naming its account; the stand-in is unsigned.
export const CHATGPT_PLAN_TOKEN = ["e30", Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "acct_e2e" },
})).toString("base64url"), "e2e"].join(".");
export const DARI_ANTHROPIC_KEY = "dari-anthropic-key";
export const DARI_OPENAI_KEY = "dari-openai-key";
export const DARI_GOOGLE_KEY = "dari-google-key";

// The router's prompt for each agent role.
export const ROLE_PROMPTS = { main: "E2E_MAIN_ROLE_PROMPT", subagent: "E2E_SUBAGENT_ROLE_PROMPT" };

// The organization's router, by its own ID as a user's routers are, so every
// agent reaches it on its router path (`/<id>/...`) as it does in use.
export const ROUTER_ID = "rtr_e2e";

const GATEWAY_KEY = "e2e-gateway-key";
const DARI_KEY = "dari_e2e_user_key";
const ROOT = join(import.meta.dir, "..", "..");
const GATEWAY_MAIN = join(ROOT, "packages/gateway/src/self_host/cli.ts");

export type Agent = "claude" | "codex" | "opencode" | "pi" | "muse" | "agy" | "hermes" | "openclaw" | "grok";

/** One request as Activity shows it. */
export type ActivityStep = {
  model: string;
  // "unknown" when the agent did not say what the request was for.
  requestClass: string;
  // The router tier that served it ("Main · Tier 2") and how it chose the
  // model ("selector", "ordered_tier"), or null where Activity does not say.
  tier: string | null;
  decisionSource: string | null;
  agentId: string | null;
  agentType: string | null;
  // The agent's session the request belongs to, or null without one.
  session: string | null;
  conversationRef?: string;
  // Who served it: this computer's gateway (which uploads it to hosted
  // Activity) or hosted Dari.
  servedBy: "computer" | "dari";
};

export type Session = {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Every provider call, in order. */
  calls: ModelCall[];
  /** Every request in Activity, in order within each server. */
  activity: ActivityStep[];
  /** The headers of each request hosted Dari was asked to serve. */
  dariRequests: Array<Record<string, string>>;
  /**
   * Each model list hosted Dari was asked for. An agent's list belongs to
   * this computer's gateway, which knows the plans here: hosted Dari holds
   * none, so its list would not be the router's as the agent is served it.
   */
  hostedModelLists: string[];
  /** The conversation each routing decision hosted Dari was asked for read. */
  selectorConversations: Array<Array<{ role: string; content: unknown }>>;
  /**
   * Claude Code's status line after its latest session, as Dari renders it in the
   * environment Claude Code runs commands in, and where the Activity link at
   * its end opens: the request this computer uploaded under that ID, the one
   * hosted Dari served under it, or nothing. Null for other agents, and when
   * the agent ran no command.
   */
  statusLine: { text: string; linkOpens: ActivityStep["servedBy"] | "nothing" | "no link" } | null;
  /** Each file asked for with `read`, or null where there is none. */
  files: Record<string, string | null>;
  /** What the transcripts package read of the agent's sessions as it ran, asked for with `transcripts`. */
  transcripts: Transcript[];
};

/** One of the agent's saved threads, as the transcripts package reads it. */
export type Transcript = {
  path: string;
  thread: { id: string; session: string; parent?: string; class: string; agent_type?: string; title?: string; dir?: string; finished?: boolean };
  events: Array<Record<string, unknown> & { seq: number; kind: string; time: string }>;
  // How many of the events were read before the agent exited.
  live: number;
  // The agent was seen waiting for a person, which it does not say afterward.
  waited: boolean;
};

/**
 * One thing a person does in an agent's screen: once it shows `after`, or the
 * model has answered the call `after` names, they type `type`, which may depend on what the screen shows. Several entries are
 * typed a moment apart, as a person presses one key after another.
 */
export type Step = { after: string | { call: ModelCall["step"] }; type: string | string[] | ((screen: string) => string | string[]) };

// This checkout's Go programs, each built once per run.
const binaries = new Map<string, Promise<string>>();
function goBuild(source: string): Promise<string> {
  let binary = binaries.get(source);
  if (binary === undefined) {
    binary = (async () => {
      const out = join(mkdtempSync(join(tmpdir(), "dari-e2e-bin-")), basename(source));
      const build = Bun.spawn(["go", "build", "-o", out, source], { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
      if (await build.exited !== 0) throw new Error(`go build ${source} failed`);
      return out;
    })();
    binaries.set(source, binary);
  }
  return binary;
}

// A tier of a router spec, as the spec writes it.
export type Tier = {
  models: Array<string | { id: string; sources: string[] }>;
  sources?: string[];
  prompt?: string;
};

/**
 * Run `dari <agent> <args>` as a new user on a new machine, with `dari/routing`
 * picking `model`, and wait for the agent to exit.
 */
export async function launch(agent: Agent, args: string[], options: {
  model: string;
  localModel?: string;
  // The router's one main tier is ordered, `model` first: it serves without
  // the selector.
  ordered?: boolean;
  // The plans on this computer are at their usage limit.
  plansAtLimit?: boolean;
  // `dari setup <agent> --cli` runs first.
  setUp?: boolean;
  // Every model on the router is paid for only by a plan no one connected,
  // so nothing can serve the agent. A setup that refuses it ends the launch.
  unpaid?: boolean;
  // The router's main or subagent tiers, in place of its default one tier of each.
  tiers?: { main?: Tier[]; subagents?: Tier[] };
  // The organization's router is private (ZDR).
  privateRouter?: boolean;
  // Run `dari <agent>` itself, as Hermes and OpenClaw otherwise run directly
  // on their setup.
  viaDari?: boolean;
  // Continue the same saved session (e.g. a native /compact command).
  followUp?: string[];
  // A single Pi RPC command: close stdin only after its reply.
  rpcCommand?: "compact";
  // Files the new user already has, by path under their home.
  seed?: (home: string) => Record<string, string>;
  // A session a person drives on the agent's own screen, before the launch.
  drive?: { args: string[]; steps: Step[] };
  // Files under the user's home to return as that session left them, and
  // what they hold once it has: a hook the agent ran on its way out may
  // still be writing a moment after it exits.
  read?: string[];
  left?: (files: Session["files"]) => boolean;
  // Read the agent's transcripts with the transcripts package while it runs.
  transcripts?: true;
}): Promise<Session> {
  const dari = await goBuild("./cmd/dari");
  const dir = mkdtempSync(join(tmpdir(), "dari-e2e-"));
  const model = startModel(options.plansAtLimit ? [CLAUDE_PLAN_TOKEN, CHATGPT_PLAN_TOKEN] : [], options.localModel);

  // Hosted Dari's own serving: a gateway on API keys, with Activity. Its
  // router is a spec beside its config (JSON is YAML).
  const dariConfig = join(dir, "dari.json");
  mkdirSync(join(dir, "routers"));
  writeFileSync(join(dir, "routers", `${ROUTER_ID}.yaml`), JSON.stringify({
    name: ROUTER_ID,
    main: [{ models: [ON_PLAN_CLAUDE, ON_PLAN_GPT, ON_DARI_CLAUDE, ON_DARI_GPT, ON_DARI_GEMINI], sources: ["key"] }],
  }));
  writeFileSync(dariConfig, JSON.stringify({
    providers: {
      anthropic: { baseUrl: `${model.url}/anthropic`, api: "anthropic-messages", apiKeyEnv: "ANTHROPIC_API_KEY" },
      openai: { baseUrl: `${model.url}/openai/v1`, api: "openai-responses", apiKeyEnv: "OPENAI_API_KEY" },
      google: { baseUrl: `${model.url}/google/v1beta`, api: "google-generative-ai", apiKeyEnv: "GEMINI_API_KEY" },
    },
  }));
  const dariGateway = await startGateway({
    DARI_GATEWAY_KEYS: DARI_KEY,
    DARI_GATEWAY_CONFIG: dariConfig,
    DARI_GATEWAY_DB: join(dir, "dari.db"),
    ANTHROPIC_API_KEY: DARI_ANTHROPIC_KEY,
    OPENAI_API_KEY: DARI_OPENAI_KEY,
    GEMINI_API_KEY: DARI_GOOGLE_KEY,
  });

  // Hosted Dari's Activity, where this computer's decision for each request
  // hosted served joins hosted's own row of it.
  const hostedActivity = new Database(join(dir, "dari.db"));
  // The hosted gateway process writes the same file: wait out its writes.
  hostedActivity.exec("PRAGMA busy_timeout = 5000");
  // The routes only hosted Dari has; everything else is its serving.
  const uploads: Array<Record<string, unknown>> = [];
  const dariRequests: Session["dariRequests"] = [];
  const hostedModelLists: string[] = [];
  const selectorConversations: Session["selectorConversations"] = [];
  // A plan first; hosted Dari when no plan can serve.
  const onPlan = (id: string) => ({ id, sources: ["plan", "managed"] });
  const models = [onPlan(ON_PLAN_CLAUDE), onPlan(ON_PLAN_GPT), { id: ON_DARI_CLAUDE, sources: ["managed"] }, { id: ON_DARI_GPT, sources: ["managed"] }];
  const routed = options.ordered
    ? [models.find((entry) => entry.id === options.model)!, ...models.filter((entry) => entry.id !== options.model)]
    : models;
  const router = {
    name: "Default",
    main: options.tiers?.main ?? [{ ...(options.ordered ? { route: "ordered" } : {}), models: routed, prompt: ROLE_PROMPTS.main }],
    subagents: options.tiers?.subagents ?? [{ models, prompt: ROLE_PROMPTS.subagent }],
    retries: 0,
    private: options.privateRouter === true,
  };
  const enabled = [...new Set([...router.main, ...router.subagents].flatMap((tier) => tier.models.map((entry) => typeof entry === "string" ? entry : entry.id)))];
  const hosted = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      // This stand-in has no Link relay. Don't proxy a background WebSocket
      // upgrade to the inference server while it may be shutting down.
      if (url.pathname === "/v1/link/devices/relay") return new Response(null, { status: 404 });
      // The routing key a launch issues itself.
      if (url.pathname === "/v1/organizations/current/api-keys") return Response.json({ api_key: DARI_KEY });
      // The organization's one router, which every agent is assigned.
      if (url.pathname === "/v1/organizations/current/routers") {
        return Response.json({ routers: [{
          id: ROUTER_ID,
          name: "Default",
          is_default: true,
          coding_agents: ["antigravity", "claude_code", "codex", "grok_build", "hermes", "muse_code", "openclaw", "opencode", "pi"],
          ...options.unpaid
            // Only a Grok plan pays for its one model, and none is connected.
            ? { enabled_models: [UNPAID_MODEL], spec: { name: "Default", main: [{ models: [UNPAID_MODEL] }] } }
            : { enabled_models: enabled, spec: router },
        }] });
      }
      // The plans are on this computer, none on hosted Dari.
      if (url.pathname === "/v1/organizations/current/credentials") return Response.json({ credentials: [] });
      // The router by its ID, and as the default a launch on no router of its
      // own (`--local`) reaches.
      if (url.pathname === `/v1/gateway/routers/${ROUTER_ID}` || url.pathname === "/v1/gateway/router") return Response.json({ spec: router });
      if (url.pathname === "/v1/gateway/requests") {
        const body = await request.json() as { requests: Array<{ row: Record<string, unknown>; hosted_request_id?: string }> };
        // A request hosted served is already hosted's row; its decision only joins it.
        const served = body.requests.filter((entry) => entry.hosted_request_id === undefined);
        uploads.push(...served.map((entry) => entry.row));
        const pending = body.requests.flatMap((entry) => entry.hosted_request_id === undefined || hostedActivity.run(
          "update routing_requests set decision_details = ? where request_id = ?",
          [JSON.stringify(entry.row.decision_details), entry.hosted_request_id],
        ).changes > 0 ? [] : [entry.hosted_request_id]);
        return Response.json({
          stored: body.requests.map((entry) => entry.hosted_request_id ?? entry.row.request_id),
          pending,
          rejected: [],
        });
      }
      if (url.pathname === `/v1/gateway/routers/${ROUTER_ID}/select` || url.pathname === "/v1/gateway/routers/default/select") {
        // The selector picks among the pairs it is offered: the model the
        // test wants if it is offered, else the first, at the first thinking
        // level this request may use.
        const body = await request.json() as { messages: Array<{ role: string; content: string }> };
        const input = JSON.parse(body.messages.find((message) => message.role === "user")!.content) as {
          candidate_pairs: Array<{ model: string; thinking_level: string }>;
          messages: Session["selectorConversations"][number];
        };
        selectorConversations.push(input.messages);
        const pair = input.candidate_pairs.find((candidate) => candidate.model === options.model) ?? input.candidate_pairs[0]!;
        return Response.json({ selected_model: pair.model, reasoning_effort: pair.thinking_level, reason: "e2e", lease_turns_remaining: 1 });
      }
      if (request.method === "POST" && /\/(messages|responses|chat\/completions)$/.test(url.pathname)) {
        dariRequests.push(Object.fromEntries(request.headers));
      }
      if (request.method === "GET" && url.pathname.endsWith("/models")) hostedModelLists.push(url.pathname);
      if (process.env.E2E_DEBUG) console.error(`hosted: ${request.method} ${url.pathname}${url.search}`);
      const headers = new Headers(request.headers);
      headers.delete("host");
      headers.delete("content-length");
      const response = await fetch(`${dariGateway.url}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer(),
      });
      const responseHeaders = new Headers(response.headers);
      responseHeaders.delete("content-encoding");
      responseHeaders.delete("content-length");
      if (request.method === "GET" && url.pathname === "/v1/models" && response.ok) {
        // Hosted Dari lists dari/routing first on a router the organization
        // may autoroute, as this one may.
        const catalog = await response.json() as { models: Array<{ slug: string }> };
        if (!catalog.models.some((entry) => entry.slug === "dari/routing")) catalog.models.unshift({ slug: "dari/routing" });
        return Response.json(catalog, { headers: responseHeaders });
      }
      // Through a stream of our own: an agent can exit with background work
      // (a title, a subagent) still streaming, and Bun never finishes a
      // response it relays straight from a fetch once its client is gone, so
      // the server would never finish stopping.
      return new Response(response.body?.pipeThrough(new TransformStream()), { status: response.status, headers: responseHeaders });
    },
  });

  // This computer's gateway, as a launch signed in to Dari runs it: the CLI
  // starts the gateway installed in its config directory, on the key saved
  // there, connected to hosted Dari with the user's key. Here it is installed
  // beforehand, with its plans and the stand-in provider.
  const home = join(dir, "home");
  const work = join(home, "work");
  if (agent === "pi" && options.rpcCommand === "compact") {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
  }
  mkdirSync(work, { recursive: true });
  for (const [path, content] of Object.entries(options.seed?.(home) ?? {})) {
    mkdirSync(join(home, path, ".."), { recursive: true });
    writeFileSync(join(home, path), content);
  }
  const gatewayDir = join(home, ".config/dari/gateway");
  mkdirSync(join(gatewayDir, "bin"), { recursive: true });
  // Its installed path is in its command, which is how the CLI knows the
  // process is its gateway. Bun runs it directly: a wrapper that execs Bun has
  // no command for a moment, and a CLI looking then takes the gateway for gone.
  writeFileSync(
    join(gatewayDir, "bin/dari-gateway"),
    `#!${process.execPath}\nimport { runCli } from ${JSON.stringify(GATEWAY_MAIN)};\nawait runCli();\n`,
    { mode: 0o755 },
  );
  const encryptionKey = randomBytes(32).toString("base64");
  writeFileSync(join(gatewayDir, "settings.json"), JSON.stringify({
    mode: "hosted",
    local_key: GATEWAY_KEY,
    gateway_id: "gw_e2e",
    encryption_key: encryptionKey,
  }));
  const plans = new SubscriptionStore(new Database(join(gatewayDir, "gateway.db")), secretBoxFromEnv(encryptionKey));
  const expiresAt = new Date(Date.now() + 86_400_000);
  plans.connect({
    provider: "anthropic_claude_code",
    accessToken: CLAUDE_PLAN_TOKEN,
    refreshToken: "refresh",
    expiresAt,
    accountId: null,
    accountEmail: "e2e@example.com",
  }, null);
  plans.connect({
    provider: "openai_codex",
    accessToken: CHATGPT_PLAN_TOKEN,
    // Sign in with ChatGPT's stored form: the issued client, then the token.
    refreshToken: "siwc:oaiapp_e2e:refresh",
    expiresAt,
    accountId: "acct_e2e",
    accountEmail: "e2e@example.com",
  }, null);
  writeFileSync(join(gatewayDir, "config.json"), JSON.stringify({
    providers: {
      anthropic: { baseUrl: `${model.url}/anthropic`, api: "anthropic-messages" },
      chatgpt: { baseUrl: `${model.url}/chatgpt` },
    },
  }));
  const hostedURL = `http://127.0.0.1:${hosted.port}`;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    LANG: "en_US.UTF-8",
    TERM: "dumb",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    // Signed in to hosted Dari, which is the stand-in.
    DARI_API_KEY: DARI_KEY,
    DARI_API_URL: hostedURL,
    DARI_ROUTING_URL: hostedURL,
    // This computer's gateway, on a port of its own.
    DARI_GATEWAY_PORT: String(await gatewayPort()),
    // The local engine a launch with --local or --private uses is the stand-in.
    DARI_INFERENCE_PORT: new URL(model.url).port,
    // No agent updates itself mid-run.
    DISABLE_AUTOUPDATER: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    MUSE_NO_AUTO_UPDATE: "1",
    GROK_DISABLE_AUTOUPDATER: "1",
    // Antigravity's background updater rewrites the binary the next test starts.
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
  const run = async (command: string[], extra: Record<string, string> = {}, rpc?: "compact") => {
    const child = Bun.spawn(command, { cwd: work, env: { ...env, ...extra }, stdin: rpc ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    const [stdout, stderr, exitCode] = await Promise.all([
      (async () => {
        if (!rpc || typeof child.stdin !== "object") return new Response(child.stdout).text();
        child.stdin.write(JSON.stringify({ id: "e2e", type: rpc }) + "\n");
        let output = "", pending = "", replied = false;
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) {
          const text = decoder.decode(chunk, { stream: true });
          output += text;
          if (replied) continue;
          const lines = (pending + text).split("\n");
          pending = lines.pop()!;
          if (lines.some(line => {
            try { return JSON.parse(line).id === "e2e"; } catch { return false; }
          })) {
            replied = true;
            child.stdin.end();
          }
        }
        return output + decoder.decode();
      })(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(timer);
    if (process.env.E2E_DEBUG) console.error(`${command.slice(1).join(" ")}: exit ${exitCode}\n${stderr}`);
    return { exitCode, stdout, stderr };
  };

  // The command on a terminal of its own, with a person at it: `steps` are
  // what they do. A screen draws by moving the cursor as much as by writing
  // text, so what a step waits for is best one word.
  const drive = async (command: string[], steps: Step[]) => {
    let screen = "", transcript = "";
    const decoder = new TextDecoder();
    const child = Bun.spawn(command, {
      cwd: work,
      env: { ...env, TERM: "xterm-256color" },
      terminal: {
        cols: 160,
        rows: 50,
        data(terminal, chunk) {
          const text = decoder.decode(chunk, { stream: true });
          // The terminal answers what a screen asks before it draws: where
          // the cursor is, and what the terminal is.
          if (text.includes("\x1b[6n")) terminal.write("\x1b[1;1R");
          if (text.includes("\x1b[c") || text.includes("\x1b[0c")) terminal.write("\x1b[?62;c");
          screen += text;
          transcript += text;
        },
      },
    });
    let exited = false;
    void child.exited.then(() => { exited = true; });
    const timer = setTimeout(() => child.kill("SIGKILL"), Number(process.env.E2E_DRIVE_MS ?? 120_000));
    for (const { after, ...step } of steps) {
      const reached = () => typeof after === "string"
        ? shown(screen).includes(after.replaceAll(" ", ""))
        : model.calls.some((call) => call.step === after.call);
      while (!exited && !reached()) await Bun.sleep(50);
      if (exited) break;
      // Until the screen has finished drawing what the step waited for.
      await Bun.sleep(500);
      const typed = typeof step.type === "function" ? step.type(shown(screen)) : step.type;
      screen = "";
      for (const keys of [typed].flat()) {
        child.terminal!.write(keys);
        await Bun.sleep(200);
      }
    }
    const exitCode = await child.exited;
    clearTimeout(timer);
    child.terminal!.close();
    if (process.env.E2E_DEBUG) console.error(`${command.slice(1).join(" ")}: exit ${exitCode}\n${shown(transcript)}`);
    if (exitCode !== 0) {
      throw new Error(`The session a person drives exited ${exitCode} waiting at:\n${shown(screen).slice(-3000)}${gatewayLog(gatewayDir)}`);
    }
  };

  let reading: Awaited<ReturnType<typeof readTranscripts>> | undefined;
  try {
    const setupOnly = agent === "hermes" || agent === "openclaw";
    if (options.setUp || setupOnly) {
      // `dari setup <agent> --cli`, so the agent run directly routes through
      // Dari too, before the launch. Antigravity CLI's goes in the profile of
      // the shell it is told.
      const setup = await run([dari, "setup", agent, "--cli"], { SHELL: "/bin/bash" });
      if (setup.exitCode !== 0 && options.unpaid) {
        return { ...setup, calls: model.calls, activity: [], dariRequests, hostedModelLists, selectorConversations, statusLine: null, files: {}, transcripts: [] };
      }
      if (setup.exitCode !== 0) throw new Error(`dari setup ${agent} --cli failed:\n${setup.stderr}${gatewayLog(gatewayDir)}`);
    }
    if (options.transcripts) reading = await readTranscripts(agent, env);
    if (options.drive) await drive([dari, agent, ...options.drive.args], options.drive.steps);
    const read = (): Session["files"] => Object.fromEntries((options.read ?? []).map((path) => {
      try {
        return [path, readFileSync(join(home, path), "utf8")];
      } catch {
        return [path, null];
      }
    }));
    let files = read();
    // Up to 30 seconds: a hook that runs after the agent exits shares a loaded
    // CI runner with everything else, and this stops as soon as it is done.
    for (let attempt = 0; attempt < 300 && options.left && !options.left(files); attempt += 1) {
      await Bun.sleep(100);
      files = read();
    }
    const direct = setupOnly && !options.viaDari;
    let result = await run(direct ? [agent, ...args] : [dari, agent, ...args]);
    if (options.followUp && result.exitCode === 0) result = await run([...(direct ? [agent] : [dari, agent]), ...options.followUp], {}, options.rpcCommand);
    const { exitCode, stdout } = result;
    const transcripts = await reading?.finish() ?? [];
    const stderr = exitCode === 0 ? result.stderr : result.stderr + gatewayLog(gatewayDir);

    // The gateway uploads what it served in the background, a moment after
    // it answers.
    const onPlan = model.calls.filter((call) => call.step !== "refused"
      && (call.token === CLAUDE_PLAN_TOKEN || call.token === CHATGPT_PLAN_TOKEN)).length;
    for (let attempt = 0; attempt < 100 && uploads.length < onPlan; attempt += 1) await Bun.sleep(100);
    // And each decision for a request hosted served joins its row.
    const undecided = hostedActivity.query("select 1 from routing_requests where json_extract(decision_details, '$.tier') is null");
    for (let attempt = 0; attempt < 100 && undecided.get() !== null; attempt += 1) await Bun.sleep(100);
    const activity = [
      ...uploads.map(uploadedStep),
      ...await dariActivity(dariGateway.url),
    ];
    const statusLine = agent === "claude" ? await claudeStatusLine(dari, home, uploads, dariGateway.url) : null;
    return { exitCode, stdout, stderr, calls: model.calls, activity, dariRequests, hostedModelLists, selectorConversations, statusLine, files, transcripts };
  } finally {
    reading?.stop();
    stopGateway(gatewayDir);
    await dariGateway.stop();
    hostedActivity.close();
    await hosted.stop(true);
    await model.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

// Follows the agent's transcripts from now on. `finish`, once the agent has
// exited, gives what was read.
async function readTranscripts(agent: Agent, env: Record<string, string>) {
  const reader = Bun.spawn([await goBuild("./e2e/lib/transcripts"), agent], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(reader.stdout).text(), new Response(reader.stderr).text(), reader.exited]);
  return {
    stop: () => reader.kill(),
    async finish(): Promise<Transcript[]> {
      reader.stdin.end();
      const [stdout, stderr, exitCode] = await output;
      if (exitCode !== 0) throw new Error(`Reading ${agent}'s transcripts failed:\n${stderr}`);
      return JSON.parse(stdout) as Transcript[];
    },
  };
}

// What a terminal shows of what was written to it: the text, without the
// codes that move the cursor and color it, and without the spaces, which a
// screen as often leaves by moving the cursor as by writing them.
function shown(written: string): string {
  return written.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b[@-_()][0-9A-Za-z]?| /g, "");
}

// Claude Code's status line: Dari's status command, run as Claude Code runs it
// (in its environment, given the latest session's transcript), and where the
// Activity link it ends with opens.
async function claudeStatusLine(
  dari: string,
  home: string,
  uploads: Array<Record<string, unknown>>,
  dariURL: string,
): Promise<Session["statusLine"]> {
  let agentEnv: Record<string, string>;
  try {
    agentEnv = Object.fromEntries(readFileSync(join(home, "agent.env"), "utf8").split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  } catch {
    return null;
  }
  // A session a person drove leaves a transcript before the launch's.
  const transcript = [...new Bun.Glob(".claude/projects/*/*.jsonl").scanSync({ cwd: home, absolute: true, dot: true })]
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs).at(-1);
  if (transcript === undefined) throw new Error("Claude Code left no session transcript");
  const status = Bun.spawn([dari, "agent-status", "--claude"], {
    env: agentEnv,
    stdin: new TextEncoder().encode(JSON.stringify({ transcript_path: transcript })),
    stdout: "pipe",
  });
  const text = (await new Response(status.stdout).text()).split("\n")[0]!.trim();
  const linked = /\/activity\/conversations\/(\S+)$/.exec(text)?.[1];
  if (linked === undefined) return { text, linkOpens: "no link" };
  const id = decodeURIComponent(linked);
  if (uploads.some((row) => row.request_id === id)) return { text, linkOpens: "computer" };
  const hosted = await fetch(`${dariURL}/v1/organizations/current/routing/activity/conversations/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${DARI_KEY}` },
  });
  return { text, linkOpens: hosted.ok ? "dari" : "nothing" };
}

// What this computer's gateway logged, for a failed run's report.
function gatewayLog(gatewayDir: string): string {
  try {
    return `\ngateway.log:\n${readFileSync(join(gatewayDir, "gateway.log"), "utf8").slice(-2000)}`;
  } catch {
    return ""; // never started
  }
}

// Stops the gateway a launch started in the background, by the pid it saved.
function stopGateway(gatewayDir: string): void {
  if (process.env.E2E_DEBUG) process.stderr.write(gatewayLog(gatewayDir));
  try {
    process.kill(Number(readFileSync(join(gatewayDir, "gateway.pid"), "utf8")));
  } catch { /* never started, or already stopped */ }
}

// A request this computer's gateway served, as it uploads it to hosted Activity.
function uploadedStep(row: Record<string, unknown>): ActivityStep {
  const details = (row.decision_details ?? {}) as { tier?: string; decision_source?: string };
  const metadata = (row.request_metadata ?? {}) as { agent_context?: { requestClass?: string; agentId?: string; agentType?: string } };
  return {
    model: String(row.selected_model),
    requestClass: metadata.agent_context?.requestClass ?? "unknown",
    tier: details.tier ?? null,
    decisionSource: details.decision_source ?? null,
    agentId: metadata.agent_context?.agentId ?? null,
    agentType: metadata.agent_context?.agentType ?? null,
    session: typeof row.agent_session_id === "string" ? row.agent_session_id : null,
    servedBy: "computer",
  };
}

// The requests hosted Dari served, read from its Activity API.
async function dariActivity(url: string): Promise<ActivityStep[]> {
  const range = `from=${encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString())}`
    + `&to=${encodeURIComponent(new Date(Date.now() + 3_600_000).toISOString())}`;
  const read = async (path: string) => {
    const response = await fetch(`${url}/v1/organizations/current/routing/activity/${path}&${range}`, {
      headers: { authorization: `Bearer ${DARI_KEY}` },
    });
    if (!response.ok) throw new Error(`Activity ${path}: HTTP ${response.status} ${await response.text()}`);
    return await response.json() as Record<string, unknown>;
  };
  const list = await read("conversations?limit=100") as {
    conversations: Array<{ conversation_ref: string }>;
  };
  const steps = new Map<string, ActivityStep & { at: string }>();
  for (const listed of list.conversations) {
    const detail = await read(`conversations/${listed.conversation_ref}?limit=100`) as {
      conversation: { agent_session_id: string | null };
      steps: Array<{ id: string; received_at: string; selected_model: string; request_class: string; agent_id: string | null; agent_type: string | null; tier: string | null; decision_source: string | null }>;
    };
    for (const step of detail.steps) {
      steps.set(step.id, {
        model: step.selected_model,
        requestClass: step.request_class,
        tier: step.tier,
        decisionSource: step.decision_source,
        agentId: step.agent_id,
        agentType: step.agent_type,
        session: detail.conversation.agent_session_id,
        conversationRef: listed.conversation_ref,
        servedBy: "dari",
        at: step.received_at,
      });
    }
  }
  return [...steps.values()].sort((a, b) => a.at.localeCompare(b.at)).map(({ at: _, ...step }) => step);
}

async function startGateway(env: Record<string, string>): Promise<{ url: string; stop(): Promise<void> }> {
  const child = Bun.spawn(["bun", GATEWAY_MAIN], {
    env: { PATH: process.env.PATH ?? "", PORT: "0", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  // Kept for a gateway that exits before listening; E2E_DEBUG=1 shows both
  // gateways' logs as they run.
  let errors = "";
  const logged = child.stderr.pipeTo(new WritableStream({
    write(chunk) {
      errors = (errors + new TextDecoder().decode(chunk)).slice(-2000);
      if (process.env.E2E_DEBUG) process.stderr.write(chunk);
    },
  }));
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let listening: RegExpExecArray | null;
  while (!(listening = /dari-gateway listening (.+)\n/.exec(output))) {
    const { value, done } = await reader.read();
    if (done) {
      await logged;
      throw new Error(`The gateway exited before listening (exit ${await child.exited}):\n${output}${errors}`);
    }
    output += decoder.decode(value);
  }
  const { port } = JSON.parse(listening[1]!) as { port: number };
  reader.releaseLock();
  void child.stdout.pipeTo(new WritableStream({
    write(chunk) {
      if (process.env.E2E_DEBUG) process.stderr.write(chunk);
    },
  }));
  return {
    url: `http://127.0.0.1:${port}`,
    stop: async () => {
      child.kill();
      await child.exited;
    },
  };
}

// A port for this computer's gateway, which the CLI binds only later in the
// launch. It comes from below the ephemeral range, where the servers started
// meanwhile on port 0 (in this launch and the ones running alongside it)
// never land, and is never handed out twice.
let nextGatewayPort = 20_000 + Math.floor(Math.random() * 5_000);
async function gatewayPort(): Promise<number> {
  for (;;) {
    const port = nextGatewayPort++;
    try {
      const probe = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() });
      await probe.stop(true);
      return port;
    } catch { /* taken; try the next */ }
  }
}
