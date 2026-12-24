import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hostedConnectionFromEnv, hostedRouters } from "./connected.js";
import { HostedSync } from "./hosted_sync.js";
import { secretBoxFromEnv } from "./secret_box.js";
import { anthropicReply, chatReply, codexReply } from "./stub_gateway.fixtures.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { tokens } from "./subscriptions/test_support.js";
import { writeRouterSpecs } from "./routers_test_support.js";

// A connected gateway as its own process, against one stand-in for hosted
// Dari, Anthropic, and the Codex backend.
const HOSTED_KEY = "dari-user-key";
const SESSION_ID = crypto.randomUUID();
const SONNET = "anthropic/claude-sonnet-5-5";
const GPT = "openai/gpt-6.3-astra";
const OPUS = "anthropic/claude-opus-5-5";
const SOL = "openai/gpt-6.1-sol";
type HostedCall = {
  method: string;
  path: string;
  authorization: string | null;
  apiKey: string | null;
  headers: Record<string, string>;
  body: string;
};
// A subagent's request, as Claude Code marks it.
const SUBAGENT = {
  "x-claude-code-request-class": "subagent",
  "x-claude-code-agent-id": "agent-1",
  "x-claude-code-parent-agent-id": "agent-0",
  "x-claude-code-agent-type": "Explore",
};
const ROLE_PROMPT = "Delegate exploration to subagents.";
// The request ID hosted Dari logs a request it serves under.
const HOSTED_REQUEST_ID = crypto.randomUUID();
const providerBodies: string[] = [];
const hostedCalls: HostedCall[] = [];
const providerTokens: string[] = [];
const localBodies: string[] = [];
let stub: ReturnType<typeof Bun.serve>;
let gateway: ReturnType<typeof Bun.spawn>;
let baseUrl: string;
let claudePlan: string;
let privateSessions: string;
// What hosted Dari answers a model it serves with instead, when set.
let hostedRefusal: (() => Response) | null = null;

beforeAll(async () => {
  stub = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/anthropic/api/oauth/usage") {
        return Response.json({ five_hour: { utilization: 25, resets_at: new Date(Date.now() + 3600_000).toISOString() } });
      }
      if (pathname.startsWith("/anthropic/")) {
        providerTokens.push((request.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
        providerBodies.push(await request.text());
        return anthropicReply();
      }
      if (pathname === "/local/v1/chat/completions") {
        localBodies.push(await request.text());
        return chatReply("qwen");
      }
      if (pathname === "/chatgpt/responses") {
        providerTokens.push((request.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
        return codexReply("gpt-6.3-astra");
      }
      hostedCalls.push({
        method: request.method,
        path: pathname,
        authorization: request.headers.get("authorization"),
        apiKey: request.headers.get("x-api-key"),
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
      });
      if (pathname === "/v1/gateway/routers/rtr_refresh") {
        const id = "anthropic/claude-opus-future";
        return Response.json({
          spec: { name: "Refresh", main: [{ route: "ordered", models: [id] }] },
          model_limits: { [id]: { context_window: 1_000_000, max_output_tokens: 128_000, base_url: "http://invalid.test" } },
        });
      }
      if (pathname === "/v1/gateway/routers/rtr_1") {
        const models = [
          { id: SONNET, sources: ["plan", "key"] },
          { id: GPT, thinking: ["low", "high"], sources: ["plan", "key"] },
          { id: OPUS, sources: ["managed"] },
          { id: SOL, sources: ["managed"] },
        ];
        return Response.json({
          spec: {
            name: "Hosted",
            main: [{ models }],
            subagents: [{ route: "ordered", models: [models[0]], prompt: ROLE_PROMPT }],
            native_compaction: true,
          },
        });
      }
      if (pathname === "/v1/gateway/routers/rtr_opus") {
        return Response.json({ spec: { name: "Opus", main: [{ models: ["anthropic/claude-opus-5-6"] }] } });
      }
      if (pathname === "/v1/gateway/routers/rtr_opus/select") {
        return Response.json({ selected_model: "anthropic/claude-opus-5-6", reasoning_effort: "low", reason: "Quick question." });
      }
      if (pathname === "/v1/gateway/routers/rtr_rules") {
        return Response.json({
          spec: { name: "Rules", main: [{ route: "rules", models: [SONNET], rules: [{ when: "always", use: SONNET }] }] },
        });
      }
      // Hosted Dari serving a model it was asked for.
      if (pathname === "/rtr_1/v1/messages") return hostedRefusal?.() ?? anthropicReply({ "x-request-id": HOSTED_REQUEST_ID });
      if (pathname === "/rtr_1/v1/responses") return hostedRefusal?.() ?? codexReply("gpt-6.1-sol");
      if (pathname === "/v1/gateway/requests") return Response.json({ stored: ["x"], rejected: [] });
      return Response.json({ served_by: "hosted" });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "dari-connected-"));
  const dbPath = join(dir, "gateway.db");
  const encryptionKey = randomBytes(32).toString("base64");
  const store = new SubscriptionStore(new Database(dbPath), secretBoxFromEnv(encryptionKey));
  const expiresAt = new Date(Date.now() + 86_400_000);
  claudePlan = store.connect({
    provider: "anthropic_claude_code",
    accessToken: "sk-ant-oat01-local",
    refreshToken: "r",
    expiresAt,
    accountId: null,
    accountEmail: "me@example.com",
  }, null)!.id;
  // A ChatGPT plan: it serves GPT here.
  store.connect({
    provider: "openai_codex",
    accessToken: CODEX_TOKEN,
    refreshToken: "siwc:oaiapp_1:r",
    expiresAt,
    accountId: "acct",
    accountEmail: "me@example.com",
  }, null, new Date());
  const configPath = join(dir, "dari-gateway.yaml");
  writeRouterSpecs(join(dir, "routers"), { default: { main: [{ models: ["anthropic/claude-sonnet-5-5"] }] } });
  writeFileSync(configPath, `
providers:
  anthropic:
    baseUrl: http://127.0.0.1:${stub.port}/anthropic
    api: anthropic-messages
  chatgpt:
    baseUrl: http://127.0.0.1:${stub.port}/chatgpt
`);
  privateSessions = join(dir, "private-sessions");
  mkdirSync(privateSessions);
  // An engine on this computer, as a --local launch registers it.
  const localModels = join(dir, "local-models");
  mkdirSync(localModels);
  writeFileSync(join(localModels, "launch.json"), JSON.stringify({
    pid: process.pid, id: "local/qwen", baseUrl: `http://127.0.0.1:${stub.port}/local/v1`, contextWindow: 32768, maxOutputTokens: 4096,
  }));
  writeFileSync(join(localModels, "inkling.json"), JSON.stringify({
    pid: process.pid, id: "local/inkling-2-mini", baseUrl: `http://127.0.0.1:${stub.port}/local/v1`,
    contextWindow: 32768, maxOutputTokens: 4096, thinking: ["off", "low", "max"],
  }));
  const port = await freePort();
  gateway = Bun.spawn(["bun", join(import.meta.dir, "cli.ts")], {
    env: {
      PATH: process.env.PATH ?? "",
      DARI_GATEWAY_KEYS: "local-key",
      DARI_GATEWAY_CONFIG: configPath,
      DARI_GATEWAY_DB: dbPath,
      DARI_GATEWAY_ENCRYPTION_KEY: encryptionKey,
      DARI_HOSTED_URL: `http://127.0.0.1:${stub.port}`,
      DARI_HOSTED_API_KEY: HOSTED_KEY,
      DARI_GATEWAY_ID: "gw_test",
      DARI_GATEWAY_NAME: "test-mac",
      DARI_GATEWAY_LOCAL_MODELS: localModels,
      DARI_GATEWAY_PRIVATE_SESSIONS: privateSessions,
      PORT: String(port),
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  await waitForLine(gateway.stdout as ReadableStream<Uint8Array>, "dari-gateway listening");
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  gateway.kill();
  await gateway.exited;
  await stub.stop(true);
});

const claudeCode = (model: string, key = "local-key", fields: Record<string, unknown> = {}, headers: Record<string, string> = {}, router = "rtr_1") =>
  fetch(`${baseUrl}/${router}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "user-agent": "claude-cli/2.1.300 (external, cli)",
      "x-app": "cli",
      "x-claude-code-session-id": SESSION_ID,
      ...headers,
    },
    body: JSON.stringify({ model, max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }], ...fields }),
  });

const hosted = (path: string) => hostedCalls.filter((call) => call.path === path);

const syncedEntries = () => hosted("/v1/gateway/requests")
  .flatMap((call) => JSON.parse(call.body).requests as Array<{ row: Record<string, unknown>; hosted_request_id?: string }>);

// The requests served here; a request hosted served syncs only its decision.
const syncedModels = () => syncedEntries()
  .filter((request) => request.hosted_request_id === undefined)
  .map((request) => request.row.selected_model);

test("a quota refresh uses the local subscription handler, not hosted Dari or Activity", async () => {
  const path = "/v1/organizations/current/credentials";
  const response = await fetch(`${baseUrl}${path}?refresh_usage=true&reported_only=true`, {
    headers: { authorization: "Bearer local-key" },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    credentials: expect.arrayContaining([expect.objectContaining({
      usage: expect.objectContaining({ windows: [expect.objectContaining({ label: "5 Hour", utilization: 0.25 })] }),
    })]),
  });
  expect(hosted(path)).toEqual([]);
  expect(syncedEntries()).toEqual([]);
});

test("serves a model its plan serves locally and sends the request to hosted Activity", async () => {
  const response = await claudeCode(`dari/model/${SONNET}`);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("hi");
  expect(providerTokens).toEqual(["sk-ant-oat01-local"]);
  // The router comes from hosted Dari with the user's key.
  expect(hosted("/v1/gateway/routers/rtr_1")[0]!.authorization).toBe(`Bearer ${HOSTED_KEY}`);
  expect(hosted("/rtr_1/v1/messages")).toEqual([]);

  await waitFor(() => hosted("/v1/gateway/requests").length > 0);
  const [sync] = hosted("/v1/gateway/requests");
  expect(sync!.authorization).toBe(`Bearer ${HOSTED_KEY}`);
  const body = JSON.parse(sync!.body);
  expect(body.gateway_id).toBe("gw_test");
  expect(body.requests).toHaveLength(1);
  // Under the request ID the client was told, which Activity finds it by.
  expect(body.requests[0].row).toMatchObject({
    router_id: "rtr_1",
    selected_model: SONNET,
    request_id: response.headers.get("x-request-id"),
    // Hosted Activity names the plan, which it otherwise never sees.
    request_metadata: expect.objectContaining({ subscription_account: "me@example.com" }),
  });
});

test("sends a model only Dari serves to hosted Dari as that model, with the Dari key and the client's own headers", async () => {
  const response = await claudeCode(`dari/model/${OPUS}`, "local-key", {
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain("hi");
  // The client is told hosted's request, which is the one Activity has.
  expect(response.headers.get("x-request-id")).toBe(HOSTED_REQUEST_ID);
  expect(text).toContain(`"request_id":"${HOSTED_REQUEST_ID}"`);
  const [served] = hosted("/rtr_1/v1/messages");
  expect(served!.apiKey).toBe(HOSTED_KEY);
  // Hosted Dari tells Claude Code by its own headers, passed on unchanged.
  expect(served!.headers).toMatchObject({
    "x-dari-client-harness": "claude_code",
    "user-agent": "claude-cli/2.1.300 (external, cli)",
    "x-app": "cli",
    "x-claude-code-session-id": SESSION_ID,
  });
  const body = JSON.parse(served!.body);
  expect(body.model).toBe(`dari/model/${OPUS}`);
  expect(body.output_config).toEqual({ effort: "high" });

  // Hosted logs it as a named model; this gateway's decision joins that row.
  await waitFor(() => syncedEntries().some((request) => request.hosted_request_id === HOSTED_REQUEST_ID));
  const decision = syncedEntries().find((request) => request.hosted_request_id === HOSTED_REQUEST_ID)!;
  expect(decision.row).toMatchObject({ selected_model: OPUS, decision_details: expect.objectContaining({ decision_source: "explicit_model" }) });
});

test("hosted Dari's refusal reaches the client with hosted's status and words, not inside a 502", async () => {
  const message = "Your Claude Code subscription hit its usage limit. It resets in 3h.";
  hostedRefusal = () => Response.json(
    { type: "error", error: { type: "rate_limit_error", message, code: "subscription_usage_limit" } },
    { status: 429, headers: { "retry-after": "10800" } },
  );
  try {
    const response = await claudeCode(`dari/model/${OPUS}`);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("10800");
    expect(await response.json()).toEqual({
      type: "error",
      error: { type: "rate_limit_error", message, code: "subscription_usage_limit" },
    });
  } finally {
    hostedRefusal = null;
  }
});

test("Codex gets hosted's ChatGPT limit in the shape it shows its own notice for", async () => {
  const message = "Your ChatGPT subscription hit its usage limit. It resets in 3h.";
  const promo = "Add another ChatGPT subscription with `dari accounts`";
  hostedRefusal = () => Response.json(
    { error: { message, type: "usage_limit_reached", code: "subscription_usage_limit", resets_at: 1_900_000_000 } },
    { status: 429, headers: { "retry-after": "10800", "x-codex-promo-message": promo } },
  );
  try {
    const response = await fetch(`${baseUrl}/rtr_1/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer local-key", "content-type": "application/json" },
      body: JSON.stringify({ model: `dari/model/${SOL}`, stream: true, input: "hi" }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("x-codex-promo-message")).toBe(promo);
    expect(await response.json()).toEqual({
      error: { message, type: "usage_limit_reached", code: "subscription_usage_limit", resets_at: 1_900_000_000 },
    });
  } finally {
    hostedRefusal = null;
  }
});

test("an OpenAI client keeps its own error type when hosted refused in Anthropic's shape", async () => {
  hostedRefusal = () => Response.json(
    { type: "error", error: { type: "api_error", message: "Router resolution failed." } },
    { status: 503 },
  );
  try {
    const response = await fetch(`${baseUrl}/rtr_1/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer local-key", "content-type": "application/json" },
      body: JSON.stringify({ model: `dari/model/${OPUS}`, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { message: "Router resolution failed.", type: "server_error", code: "provider_execution_failed" },
    });
  } finally {
    hostedRefusal = null;
  }
});

test("Gemini clients get hosted's refusal as a Gemini error with its status", async () => {
  const message = "Your Claude Code subscription hit its usage limit. It resets in 3h.";
  hostedRefusal = () => Response.json(
    { type: "error", error: { type: "rate_limit_error", message, code: "subscription_usage_limit" } },
    { status: 429, headers: { "retry-after": "10800" } },
  );
  try {
    const response = await fetch(`${baseUrl}/rtr_1/v1beta/models/${encodeURIComponent(`dari/model/${OPUS}`)}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": "local-key", "content-type": "application/json", "user-agent": "GeminiCLI/0.30.0" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: { code: 429, message, status: "RESOURCE_EXHAUSTED", dari_code: "subscription_usage_limit" },
    });
  } finally {
    hostedRefusal = null;
  }
});

test("in private mode no request syncs, and hosted Dari is asked to keep only what billing needs", async () => {
  const setPrivate = async (on: boolean) => (await fetch(`${baseUrl}/v1/gateway/private`, {
    method: "PUT",
    headers: { authorization: "Bearer local-key", "content-type": "application/json" },
    body: JSON.stringify({ private: on }),
  })).json();
  expect(await setPrivate(true)).toEqual({ private: true });
  const before = hosted("/rtr_1/v1/messages").length;

  // Served here, on the ChatGPT plan: the response says it is private.
  const local = await claudeCode(`dari/model/${GPT}`);
  expect(local.status).toBe(200);
  expect(local.headers.get("x-dari-private")).toBe("true");
  expect(await local.text()).toContain('"private":true');
  expect(providerTokens).toContain(CODEX_TOKEN);
  // Served by hosted Dari, which is told.
  expect((await claudeCode(`dari/model/${OPUS}`)).status).toBe(200);
  expect(hosted("/rtr_1/v1/messages")[before]!.headers).toMatchObject({ "x-dari-private": "true" });
  await Bun.sleep(2_500);
  expect(syncedModels()).toEqual([SONNET]);

  expect(await setPrivate(false)).toEqual({ private: false });
  expect(await (await fetch(`${baseUrl}/v1/gateway/private`, { headers: { authorization: "Bearer local-key" } })).json())
    .toEqual({ private: false });
});

test("hosted Dari is told what a request it serves is for; the serving tier's prompt goes with the call", async () => {
  const before = hosted("/rtr_1/v1/messages").length;
  expect((await claudeCode(`dari/model/${OPUS}`, "local-key", {}, SUBAGENT)).status).toBe(200);
  const served = hosted("/rtr_1/v1/messages")[before]!;
  // Without these hosted Dari files every request under an unknown class,
  // and a subagent under its parent.
  expect(served.headers).toMatchObject(SUBAGENT);
  // A named model skips the tiers, and their prompts.
  expect(served.body).not.toContain(ROLE_PROMPT);

  // The subagent tier serves its plan's model here, with its prompt.
  providerBodies.length = 0;
  expect((await claudeCode("dari/routing", "local-key", {}, SUBAGENT)).status).toBe(200);
  expect(providerBodies).toHaveLength(1);
  expect(providerBodies[0]).toContain(ROLE_PROMPT);
});

test("a request with OpenAI's web search goes to hosted Dari for an OpenAI model only Dari serves", async () => {
  const response = await fetch(`${baseUrl}/rtr_1/v1/responses`, {
    method: "POST",
    headers: { authorization: "Bearer local-key", "content-type": "application/json" },
    body: JSON.stringify({ model: `dari/model/${SOL}`, stream: true, input: "hi", tools: [{ type: "web_search" }] }),
  });
  // Codex asks for the search on every turn; refused here, its session fails.
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("hi");
  const served = hosted("/rtr_1/v1/responses").at(-1);
  expect(JSON.parse(served!.body).tools).toEqual([expect.objectContaining({ type: "web_search" })]);
});

test("lists every model of the router itself", async () => {
  const response = await fetch(`${baseUrl}/rtr_1/v1/models`, { headers: { authorization: "Bearer local-key" } });
  expect(response.status).toBe(200);
  const list = await response.json() as { models: Array<{ slug: string; context_window: number }>; remote_compaction: string };
  const slugs = list.models.map((model) => model.slug);
  for (const id of [SONNET, GPT, OPUS]) expect(slugs).toContain(`dari/model/${id}`);
  // A model hosted Dari serves keeps the window hosted Dari lists for it.
  expect(list.models.find((model) => model.slug === `dari/model/${SOL}`)?.context_window).toBe(272_000);
  // The router lets Codex compact natively, as hosted Dari says.
  expect(list.remote_compaction).toBe("v2");
  expect(hosted("/rtr_1/v1/models")).toEqual([]);
});

test("lists the router's models for Muse Code itself, as its plans here serve them", async () => {
  const response = await fetch(`${baseUrl}/rtr_1/muse-code/models`, { headers: { authorization: "Bearer local-key" } });
  expect(response.status).toBe(200);
  const list = await response.json() as { data: Array<{ id: string }> };
  for (const id of [SONNET, GPT, OPUS, SOL]) expect(list.data.map((model) => model.id)).toContain(`dari/model/${id}`);
  expect(hosted("/rtr_1/muse-code/models")).toEqual([]);
});

test("hands hosted every other call with the user's Dari key", async () => {
  await fetch(`${baseUrl}/rtr_1/v1/dari/git-events`, {
    method: "POST",
    headers: { authorization: "Bearer local-key", "content-type": "application/json" },
    body: "{}",
  });
  expect(hosted("/rtr_1/v1/dari/git-events")[0]!.authorization).toBe(`Bearer ${HOSTED_KEY}`);
});

test("hands hosted Dari a router with a rules tier whole, since only it runs rules", async () => {
  const response = await fetch(`${baseUrl}/rtr_rules/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": "local-key", "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: "dari/routing", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  });
  expect(await response.json()).toEqual({ served_by: "hosted" });
  expect(hosted("/rtr_rules/v1/messages")[0]!.authorization).toBe(`Bearer ${HOSTED_KEY}`);
});

test("router refresh replaces the model and its limits together, leaving active turns alone", async () => {
  const next = "anthropic/claude-opus-future";
  let model = SONNET;
  const read = hostedRouters(
    { url: "https://hosted.test", apiKey: "k", gatewayId: "gw", gatewayName: "mac" },
    (async () => Response.json({
      spec: { name: "Hosted", main: [{ models: [model] }] },
      model_limits: { [model]: { context_window: 500_000, max_output_tokens: 64_000 } },
    })) as unknown as typeof fetch,
  );
  const active = await read("rtr_x");
  model = next;
  expect(await read("rtr_x")).toBe(active);
  try {
    setSystemTime(Date.now() + 61_000);
    const refreshed = await read("rtr_x");
    expect(refreshed.config.main).toMatchObject([{ models: [{ id: next }] }]);
    expect(refreshed.config.modelLimits?.get(next)).toEqual({ context_window: 500_000, max_output_tokens: 64_000 });
    expect(active.config.main).toMatchObject([{ models: [{ id: SONNET }] }]);
    expect(active.config.modelLimits?.size).toBe(0);
  } finally {
    setSystemTime();
  }
});

test("applies the hosted router's spec: its tiers and settings", async () => {
  const read = hostedRouters(
    { url: "https://hosted.test", apiKey: "k", gatewayId: "gw", gatewayName: "mac" },
    (async () => Response.json({
      spec: {
        name: "Hosted",
        main: [{ models: [SONNET] }, { models: [OPUS], sources: ["managed"] }],
        subagents: [{ models: [SONNET], prompt: "Report back briefly." }],
        reset_min_hours: 6,
        private: true,
        session_pinning: true,
        retries: 0,
      },
    })) as unknown as typeof fetch,
  );
  const { config, customRules } = await read("rtr_x");
  expect(customRules).toBe(false);
  expect(config).toMatchObject({
    zdr: true,
    sessionPinning: true,
    retries: 0,
    resetMinHours: 6,
    main: [{ models: [{ id: SONNET, sources: ["plan"] }] }, { models: [{ id: OPUS, sources: ["managed"] }] }],
    subagents: [{ prompt: "Report back briefly." }],
  });
});

test("forwards nothing for a caller without the gateway key", async () => {
  const before = hostedCalls.length;
  const response = await claudeCode("dari/model/openai/gpt-6.3-astra", "wrong");
  expect(response.status).toBe(401);
  // Claude Code reads the error in Anthropic's shape.
  expect(await response.json()).toMatchObject({ type: "error", error: { type: "authentication_error" } });
  expect(hostedCalls.length).toBe(before);
});

test("a request past the row cap loses its images first, then itself, and keeps its response", () => {
  const db = new Database(":memory:");
  const sync = new HostedSync(db, {
    url: "http://hosted.test",
    apiKey: "k",
    gatewayId: "gw",
    gatewayName: "mac",
  }, (async () => Response.json({ stored: [], rejected: [] })) as unknown as typeof fetch);
  const queued = (textMb: number, imageMb: number) => {
    const request = {
      items: [{
        type: "tool_result",
        output: [
          { type: "text", text: "t".repeat(textMb * 1024 * 1024) },
          { type: "image", url: `data:image/png;base64,${"A".repeat(imageMb * 1024 * 1024)}` },
        ],
      }],
    };
    sync.enqueue({
      client_request_json: JSON.stringify(request),
      client_request_format: "interaction_request_v1",
      client_response_json: "{}",
    });
    const { row_json } = db.query("SELECT row_json FROM hosted_request_outbox ORDER BY id DESC LIMIT 1").get() as { row_json: string };
    const row = JSON.parse(row_json);
    expect(row.client_response_json).toBe("{}");
    return { request, stored: JSON.parse(row.client_request_json) };
  };
  const whole = queued(5, 5);
  expect(whole.stored).toEqual(whole.request);
  const trimmed = queued(5, 12);
  expect(trimmed.stored.items[0].output).toEqual([
    trimmed.request.items[0]!.output[0],
    { type: "image", url: "" },
  ]);
  expect(queued(17, 0).stored).toBeNull();
});

test("queued requests wait out a hosted failure and go in batches of 16", async () => {
  let clock = 1_000_000;
  const posts: number[] = [];
  let failing = true;
  const fetchStub = (async (_url: string, init: RequestInit) => {
    posts.push(JSON.parse(String(init.body)).requests.length);
    return failing ? new Response("down", { status: 503 }) : Response.json({ stored: [], rejected: [] });
  }) as unknown as typeof fetch;
  const db = new Database(":memory:");
  const sync = new HostedSync(db, {
    url: "http://hosted.test",
    apiKey: "k",
    gatewayId: "gw",
    gatewayName: "mac",
  }, fetchStub, () => clock);
  for (let index = 0; index < 20; index += 1) sync.enqueue({ request_id: `r${index}` });
  await sync.drain();
  const failed = posts.length;
  // Nothing is due again until the backoff passes.
  await sync.drain();
  expect(posts.length).toBe(failed);

  failing = false;
  clock += 60_000;
  posts.length = 0;
  await sync.drain();
  expect(posts).toEqual([16, 4]);
  expect(db.query("SELECT COUNT(*) AS n FROM hosted_request_outbox").get()).toEqual({ n: 0 });
});

test("a decision waits while hosted has not stored the request it joins", async () => {
  const pending = new Set(["hosted-1"]);
  const sent: Array<Array<{ row: unknown; hosted_request_id?: string }>> = [];
  const fetchStub = (async (_url: string, init: RequestInit) => {
    const requests = JSON.parse(String(init.body)).requests;
    sent.push(requests);
    return Response.json({
      stored: [],
      pending: requests.flatMap((request: { hosted_request_id?: string }) =>
        request.hosted_request_id !== undefined && pending.has(request.hosted_request_id) ? [request.hosted_request_id] : []),
      rejected: [],
    });
  }) as unknown as typeof fetch;
  const db = new Database(":memory:");
  const sync = new HostedSync(db, {
    url: "http://hosted.test", apiKey: "k", gatewayId: "gw", gatewayName: "mac",
  }, fetchStub);
  sync.enqueue({ request_id: "local-1" });
  sync.enqueue({ request_id: "local-2" }, "hosted-1");
  await sync.drain();
  expect(sent).toEqual([[{ row: { request_id: "local-1" } }, { row: { request_id: "local-2" }, hosted_request_id: "hosted-1" }]]);
  expect(db.query("SELECT COUNT(*) AS n FROM hosted_request_outbox").get()).toEqual({ n: 1 });

  pending.clear();
  await sync.drain();
  expect(sent.at(-1)).toEqual([{ row: { request_id: "local-2" }, hosted_request_id: "hosted-1" }]);
  expect(db.query("SELECT COUNT(*) AS n FROM hosted_request_outbox").get()).toEqual({ n: 0 });
});

test("a private session stays on its local model and this computer until the user lets it leave, and private after", async () => {
  const token = randomBytes(16).toString("hex");
  const session = join(privateSessions, `${token}.json`);
  const write = (escalated: boolean) => writeFileSync(session, JSON.stringify({
    model: "dari/model/local/qwen", escalateTo: `dari/model/${OPUS}`, escalated, pid: process.pid,
  }));
  const call = (path: string, model: string) => fetch(`${baseUrl}/private/${token}/rtr_1/v1/${path}`, {
    method: "POST",
    headers: { "x-api-key": "local-key", "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  });
  const servedByHosted = () => hosted("/rtr_1/v1/messages").length;
  write(false);

  // Whatever it names, the engine here serves it.
  const before = servedByHosted();
  const confined = await call("messages", `dari/model/${OPUS}`);
  expect(confined.status).toBe(200);
  expect(confined.headers.get("x-dari-private")).toBe("true");
  expect(localBodies.length).toBe(1);
  expect(servedByHosted()).toBe(before);
  // Nor does a Gemini API call, which names its model in its path.
  const geminiAtHosted = () => hostedCalls.filter((call) => call.path.includes("/v1beta/")).length;
  const geminiBefore = geminiAtHosted();
  const gemini = await fetch(`${baseUrl}/private/${token}/rtr_1/v1beta/models/${encodeURIComponent(`dari/model/${OPUS}`)}:generateContent`, {
    method: "POST",
    headers: { authorization: "Bearer local-key", "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
  });
  expect(gemini.status).toBe(200);
  expect(localBodies.length).toBe(2);
  expect(geminiAtHosted()).toBe(geminiBefore);
  // Nothing else reaches hosted Dari.
  const report = await call("dari/git-events", `dari/model/${OPUS}`);
  expect(report.status).toBe(403);
  expect(hosted("/rtr_1/v1/dari/git-events").length).toBe(1);

  // Let out, its own model is served on the one it would have started on.
  write(true);
  const escalated = await call("messages", "dari/model/local/qwen");
  expect(escalated.status).toBe(200);
  expect(servedByHosted()).toBe(before + 1);
  expect(hosted("/rtr_1/v1/messages").at(-1)!.body).toContain(OPUS);
  expect(hosted("/rtr_1/v1/messages").at(-1)!.headers).toMatchObject({ "x-dari-private": "true" });

  // Its launch gone, it serves nothing.
  rmSync(session);
  expect((await call("messages", "dari/model/local/qwen")).status).toBe(403);
});

test("a connected gateway needs its id and encryption key", () => {
  const env = { DARI_HOSTED_URL: "https://routing.dari.dev", DARI_HOSTED_API_KEY: "k" };
  expect(hostedConnectionFromEnv({})).toBeNull();
  expect(() => hostedConnectionFromEnv({ DARI_HOSTED_URL: "https://routing.dari.dev" })).toThrow("DARI_HOSTED_API_KEY");
  expect(() => hostedConnectionFromEnv(env)).toThrow("DARI_GATEWAY_ID");
  expect(() => hostedConnectionFromEnv({ ...env, DARI_GATEWAY_ID: "gw" })).toThrow("DARI_GATEWAY_ENCRYPTION_KEY");
});

// A ChatGPT access token is a JWT naming its account; the stand-in is unsigned.
const CODEX_TOKEN = ["e30", Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
})).toString("base64url"), "private"].join(".");

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

async function waitForLine(stream: ReadableStream<Uint8Array>, marker: string): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  while (!output.includes(marker)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`Gateway exited before "${marker}":\n${output}`);
    output += decoder.decode(value);
  }
  reader.releaseLock();
  void stream.pipeTo(new WritableStream());
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) await Bun.sleep(50);
  expect(condition()).toBe(true);
}

test("local Inkling distinguishes explicit off from the engine default", async () => {
  for (const effort of [undefined, "none", "low", "ultra"]) {
    const response = await fetch(`${baseUrl}/rtr_1/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer local-key", "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/local/inkling-2-mini", reasoning_effort: effort, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(JSON.parse(localBodies.at(-1)!).reasoning_effort).toBe(effort === "ultra" ? "max" : effort);
  }
});

test("local model pickers offer explicit Off without forcing it on an omitted effort", async () => {
  const headers = { authorization: "Bearer local-key", "x-goog-api-key": "local-key" };
  const model = "dari/model/local/inkling-2-mini";
  const gemini = await fetch(`${baseUrl}/rtr_1/v1beta/models`, { headers });
  expect(await gemini.json()).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ name: `models/${model}-none` })]) });
  const codex = await fetch(`${baseUrl}/rtr_1/v1/models?client_version=0.172.0`, { headers });
  const catalog = await codex.json() as { models: Array<{ slug: string }> };
  expect(catalog.models.find(entry => entry.slug === model)).toMatchObject({
    default_reasoning_level: null,
    supported_reasoning_levels: [{ effort: "none" }, { effort: "low" }, { effort: "max" }],
  });
});

test("a plan uses hosted limits for a new Claude model on a long turn without changing endpoints", async () => {
  const response = await claudeCode("dari/routing", "local-key", {
    max_tokens: 32_000,
    messages: [{ role: "user", content: "a".repeat(900_000) }],
  }, {}, "rtr_refresh");
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("hi");
  expect(JSON.parse(providerBodies.at(-1)!)).toMatchObject({ model: "claude-opus-future", max_tokens: 32_000 });
  expect(providerTokens.at(-1)).toBe("sk-ant-oat01-local");
});

// Opus 5.6 is newer than the pinned Pi: only Dari's catalog has its price.
test("hosted Dari's policy gets each choice's cost, and the conversation and roster that keep its letters fixed", async () => {
  const response = await claudeCode("dari/routing", "local-key", {}, {}, "rtr_opus");
  expect(response.status).toBe(200);
  await response.text();
  const request = JSON.parse(hosted("/v1/gateway/routers/rtr_opus/select").at(-1)!.body);
  const input = JSON.parse(request.messages.find((message: { role: string }) => message.role === "user").content);
  expect(input.candidate_pairs.length).toBeGreaterThan(1);
  expect(request.all_candidate_pairs).toEqual(input.candidate_pairs);
  expect(request.session_id).toEqual(expect.any(String));
  expect(input.cost_estimates).toHaveLength(input.candidate_pairs.length);
  for (const { fixed_turn_cost_estimate } of input.cost_estimates) {
    expect(fixed_turn_cost_estimate.cold_start_usd).toBeGreaterThan(0);
  }
});

test("Activity gets the spend of a model Pi does not list yet", async () => {
  const model = "anthropic/claude-opus-5-6";
  const response = await claudeCode(`dari/model/${model}`, "local-key", {}, {}, "rtr_opus");
  expect(response.status).toBe(200);
  await response.text();
  const requestId = response.headers.get("x-request-id");
  const row = () => syncedEntries().find((entry) => entry.row.request_id === requestId)?.row;
  await waitFor(() => row() !== undefined);
  expect(row()!.selected_model).toBe(model);
  const { usage } = row()!.provider_call as { usage: Record<string, unknown> };
  expect(usage.pricing_known).toBe(true);
  expect(Number(usage.total_cost_usd)).toBeGreaterThan(0);
  const { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens } = usage as Record<string, number>;
  const spend = (input_tokens! * 4 + output_tokens! * 20 + cache_read_tokens! * 0.2 + cache_write_tokens! * 5) / 1e6;
  expect(Number(usage.total_cost_usd)).toBeCloseTo(spend, 9);
});
