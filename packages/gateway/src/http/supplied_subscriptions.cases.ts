import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import type { NextSubscription, NextSubscriptionRequest, ProviderCredentialRequest, RequestRecord, SubscriptionHold, SubscriptionUsageReport } from "../platform/platform.js";
import { createPrioritySelectorBackend } from "../strategies/priority_selector.js";
import { testPlatform } from "../test_support/platform.js";
import type { ProviderCredential, ResolvedRouter } from "../types.js";
import { createRequestHandler } from "./handler.js";

// An embedder supplies a subscription per request through
// resolveProviderCredential; a strict router serves its pinned model on it.
type ProviderCall = { url: string; authorization: string | null; apiKey: string | null; model: unknown; clientId?: string; contextManagement?: unknown; beta?: string | null };

const calls: ProviderCall[] = [];
// Each provider request's headers and body, for what a plan sends upstream.
const upstream: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
const records: RequestRecord[] = [];
const holds: SubscriptionHold[] = [];
const nextRequests: NextSubscriptionRequest[] = [];
const usageReports: SubscriptionUsageReport[] = [];
const credentialRequests: ProviderCredentialRequest[] = [];
const resolvedRouterIds: string[] = [];
const resolvedHarnesses: unknown[] = [];
const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;

// Pi tries Codex's WebSocket first and falls back to the HTTP stream these
// tests stub. A socket that refuses at once keeps them off the network, where
// a slow handshake timed tests out.
class RefusingWebSocket extends EventTarget {
  readyState = 3;
  constructor() {
    super();
    setTimeout(() => this.dispatchEvent(Object.assign(new Event("error"), { message: "WebSocket refused in tests" })), 0);
  }
  close() {}
  send() {}
}
let supplied: Record<string, ProviderCredential> = {};
// The plan the platform says serves a retry after a hold; none by default.
let retryPlan: NextSubscription | undefined;
let handler: (request: Request) => Promise<Response>;
let router: ResolvedRouter;

const CLAUDE = "anthropic/claude-sonnet-5-5";
const MUSE = "meta/muse-spark-1.3";
const GPT = "openai/gpt-5.5";
// A ChatGPT access token carries its account id; Pi reads it from the JWT.
const CODEX_TOKEN = [
  "e30",
  Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } })).toString("base64url"),
  "sig",
].join(".");

beforeAll(() => {
  globalThis.WebSocket = RefusingWebSocket as unknown as typeof WebSocket;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await jsonBody(request);
    upstream.push({ headers: request.headers, body });
    calls.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      apiKey: request.headers.get("x-api-key"),
      model: body.model,
      ...(request.headers.has("x-client-id") ? { clientId: request.headers.get("x-client-id")! } : {}),
      ...(body.context_management !== undefined
        ? { contextManagement: body.context_management, beta: request.headers.get("anthropic-beta") }
        : {}),
    });
    return new URL(request.url).pathname.endsWith("/messages")
      ? messagesResponse(String(body.model))
      : responsesResponse(String(body.model));
  }) as typeof fetch;
  handler = createRequestHandler({
    platform: testPlatform({
      resolveRouter: async (request) => {
        resolvedRouterIds.push(request.routerId);
        resolvedHarnesses.push(request.clientHarness);
        return router;
      },
      async resolveProviderCredential(request) {
        credentialRequests.push(request);
        return supplied[request.model];
      },
      async markSubscriptionUnavailable(hold) {
        holds.push(hold);
        return retryPlan !== undefined;
      },
      async nextSubscription(request) {
        nextRequests.push(request);
        return retryPlan;
      },
      async recordSubscriptionUsage(report) {
        usageReports.push(report);
      },
      recordRequest: (record) => {
        records.push(record);
      },
    }),
    selectorBackend: createPrioritySelectorBackend(),
  });
});

afterAll(() => {
  globalThis.fetch = realFetch;
  globalThis.WebSocket = realWebSocket;
});

beforeEach(() => {
  calls.length = 0;
  upstream.length = 0;
  records.length = 0;
  holds.length = 0;
  nextRequests.length = 0;
  usageReports.length = 0;
  credentialRequests.length = 0;
  resolvedRouterIds.length = 0;
  resolvedHarnesses.length = 0;
  supplied = {};
  retryPlan = undefined;
  router = strictRouter({});
});

test("a strict router serves Muse Code its pinned model on a platform-supplied Meta sign-in", async () => {
  supplied = { [MUSE]: { apiKey: "muse-minted-key", subscription: "meta_muse" } };
  const response = await chat(MUSE, { museCode: true });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-dari-provider-key-source")).toBe("subscription");
  await response.text();
  expect(calls).toEqual([{
    url: "https://api.meta.ai/v1/responses",
    authorization: "Bearer muse-minted-key",
    apiKey: null,
    model: "muse-spark-1.3",
    clientId: "tbh:exec",
  }]);
  expect(credentialRequests[0]!.clientHarness).toBe("muse_code");
  await waitFor(() => records.length === 1);
  expect(records[0]!.summary.provider_key_source).toBe("subscription");
});

test("a supplied plan keeps serving once the org's credits are exhausted", async () => {
  supplied = { [MUSE]: { apiKey: "muse-minted-key", subscription: "meta_muse" } };
  router = strictRouter({ credit_exhausted: true });
  const response = await chat(MUSE, { museCode: true });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-dari-provider-key-source")).toBe("subscription");
  await response.text();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ authorization: "Bearer muse-minted-key" });
});

test("a supplied API key stays gated once the org's credits are exhausted", async () => {
  supplied = { [MUSE]: { apiKey: "meta-tenant-key" } };
  router = strictRouter({ credit_exhausted: true });
  const response = await chat(MUSE);
  expect(response.status).toBe(402);
  await response.text();
  expect(calls).toEqual([]);
});

test("a supplied ChatGPT plan (hosted Dari's) serves OpenAI models through the Codex backend", async () => {
  supplied = { [GPT]: { apiKey: CODEX_TOKEN, subscription: "openai_codex" } };
  const response = await chat(GPT);
  expect(response.status).toBe(200);
  await response.text();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    url: "https://chatgpt.com/backend-api/codex/responses",
    authorization: `Bearer ${CODEX_TOKEN}`,
  });
});

test("a supplied ChatGPT plan keeps the router's catalog limits", async () => {
  supplied = { [GPT]: { apiKey: CODEX_TOKEN, subscription: "openai_codex" } };
  router = strictRouter({
    model_configs: {
      [GPT]: {
        provider: "openai",
        native_model_id: "gpt-5.5",
        api: "openai-responses",
        standard_context_limit: 1,
        cost: { input: 5, output: 30 },
      },
    },
  });
  // The standard-price limit prunes the model before any provider call.
  const response = await chat(GPT);
  expect(response.status).toBe(400);
  expect((await response.json() as { error: { code: string } }).error.code).toBe("context_length_exceeded");
  expect(calls).toEqual([]);
});

test("a supplied Claude Code plan serves Claude Code clients", async () => {
  supplied = { [CLAUDE]: { apiKey: "sk-ant-oat01-plan", subscription: "anthropic_claude_code" } };
  const response = await messages(CLAUDE, { claudeCode: true });
  expect(response.status).toBe(200);
  await response.text();
  expect(credentialRequests[0]!.clientHarness).toBe("claude_code");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ authorization: "Bearer sk-ant-oat01-plan", apiKey: null });
});

for (const code of ["oauth_not_allowed_for_organization", "model_access_denied"]) {
  test(`Claude Code plan rotation on 403: ${code}`, async () => {
    supplied = { [CLAUDE]: { apiKey: "sk-ant-oat01-plan", subscription: "anthropic_claude_code", credentialId: "first" } };
    router = strictRouter({ attributed_user_id: "user_1" });
    retryPlan = { credentialId: "second", apiKey: "sk-ant-oat01-next" };
    const serving = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.headers.get("authorization") === "Bearer sk-ant-oat01-next") return serving(request);
      return Response.json({ error: { type: "permission_error", message: "Denied", details: { error_code: code } } }, { status: 403 });
    }) as typeof fetch;
    try {
      const response = await messages(CLAUDE, { claudeCode: true });
      await response.text();
      if (code === "model_access_denied") {
        expect(holds).toEqual([]);
        expect(nextRequests).toEqual([]);
      } else {
        expect(response.status).toBe(200);
        expect(holds).toMatchObject([{ credentialId: "first", signInRefused: true, limit: { oauthProvider: "anthropic_claude_code" } }]);
        expect(nextRequests).toHaveLength(1);
        expect(nextRequests[0]!.refreshedCredentialId).toBeUndefined();
        expect(calls[0]!.authorization).toBe("Bearer sk-ant-oat01-next");
      }
    } finally {
      globalThis.fetch = serving;
    }
  });
}

test("a Claude Code plan sends Claude Code's own identity, betas, and system prompt upstream", async () => {
  supplied = { [CLAUDE]: { apiKey: "sk-ant-oat01-plan", subscription: "anthropic_claude_code" } };
  const response = await messages(CLAUDE, { claudeCode: true });
  expect(response.status).toBe(200);
  await response.text();
  const { headers, body } = upstream[0]!;
  expect(headers.get("user-agent")).toBe("claude-cli/2.1.300 (external, cli)");
  expect(headers.get("x-app")).toBe("cli");
  expect(headers.get("x-claude-code-session-id")).toBe("8f0c2a4e-1b3d-4c5e-9f60-7a8b9c0d1e2f");
  expect(headers.get("x-stainless-package-version")).toBe("0.70.0");
  expect(headers.get("anthropic-beta")?.split(",")).toEqual(
    expect.arrayContaining(["claude-code-20250219", "oauth-2025-04-20", "effort-2025-11-24"]),
  );
  // No stand-in identity: the system prompt is Claude Code's, billing header first.
  expect(body.system).toEqual(CLAUDE_CODE_SYSTEM);
});

test("a Claude Code plan request stays within Anthropic's cache breakpoint limit", async () => {
  supplied = { [CLAUDE]: { apiKey: "sk-ant-oat01-plan", subscription: "anthropic_claude_code" } };
  const marked = { cache_control: { type: "ephemeral" } };
  const system = ["billing", "prompt", "more", "rules"].map((text) => ({ type: "text", text, ...marked }));
  const response = await messages(CLAUDE, { claudeCode: true, system });
  expect(response.status).toBe(200);
  await response.text();
  const { body } = upstream[0]!;
  const marks = [body.system, body.tools, ...(body.messages as Array<{ content: unknown }>).map((message) => message.content)]
    .flatMap((blocks) => Array.isArray(blocks) ? blocks : [])
    .filter((block) => (block as Record<string, unknown>).cache_control !== undefined);
  expect(marks.length).toBeLessThanOrEqual(4);
  // The latest system marks stay.
  expect((body.system as Array<Record<string, unknown>>).at(-1)!.cache_control).toBeDefined();
});

test("a Claude plan keeps its one-hour system breakpoint without an earlier five-minute tool mark", async () => {
  supplied = { [CLAUDE]: { apiKey: "sk-ant-oat01-plan", subscription: "anthropic_claude_code" } };
  const system = [
    { type: "text", text: "billing" },
    { type: "text", text: "rules", cache_control: { type: "ephemeral", ttl: "1h" } },
  ];
  const response = await messages(CLAUDE, { claudeCode: true, system, tools: [
    { name: "lookup", input_schema: { type: "object", properties: {} } },
  ] });
  expect(response.status).toBe(200);
  await response.text();
  const { body } = upstream[0]!;
  expect(body.system).toEqual(system);
  expect(body.tools).toContainEqual(expect.objectContaining({ name: "lookup" }));
  expect((body.tools as Array<Record<string, unknown>>).some(tool => tool.cache_control !== undefined)).toBe(false);
});

test("a five-minute global system breakpoint drops only the earlier org tool mark", async () => {
  supplied = { [CLAUDE]: { apiKey: "sk-ant-oat01-plan", subscription: "anthropic_claude_code" } };
  const system = [
    { type: "text", text: "static rules", cache_control: { type: "ephemeral", scope: "global" } },
    { type: "text", text: "local rules", cache_control: { type: "ephemeral" } },
  ];
  const response = await messages(CLAUDE, { claudeCode: true, system, tools: [
    { name: "lookup", input_schema: { type: "object", properties: {} } },
  ] });
  expect(response.status).toBe(200);
  await response.text();
  const { body } = upstream[0]!;
  expect(body.system).toEqual(system);
  const tools = body.tools as Array<Record<string, unknown>>;
  expect(tools).toContainEqual(expect.objectContaining({ name: "lookup" }));
  expect(tools.filter(tool => tool.cache_control !== undefined)).toEqual([]);
});

test("headers a Claude Code session exported never reach the provider", async () => {
  // `dari claude` puts Dari's own key here for the Claude Code process.
  process.env.ANTHROPIC_CUSTOM_HEADERS = "Authorization: Bearer dari_session\nX-Team: core";
  supplied = { [CLAUDE]: { apiKey: "sk-ant-oat01-plan", subscription: "anthropic_claude_code" } };
  const response = await messages(CLAUDE, { claudeCode: true });
  expect(response.status).toBe(200);
  await response.text();
  expect(calls[0]).toMatchObject({ authorization: "Bearer sk-ant-oat01-plan", apiKey: null });
});

test("Claude Code's tool-result clearing reaches its plan with the paired beta", async () => {
  supplied = { [CLAUDE]: { apiKey: "sk-ant-oat01-plan", subscription: "anthropic_claude_code" } };
  const contextManagement = { edits: [{ type: "clear_tool_uses_20250919" }] };
  const response = await messages(CLAUDE, { claudeCode: true, contextManagement });
  expect(response.status).toBe(200);
  await response.text();
  expect(calls[0]!.contextManagement).toEqual(contextManagement);
  expect(calls[0]!.beta).toContain("context-management-2025-06-27");
});

test("a supplied Claude Code plan never serves other clients", async () => {
  supplied = { [CLAUDE]: { apiKey: "sk-ant-oat01-plan", subscription: "anthropic_claude_code" } };
  const response = await messages(CLAUDE, { claudeCode: false });
  expect(response.status).toBe(200);
  await response.text();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ authorization: null, apiKey: "anthropic-key" });
});

test("a supplied Muse Code plan never serves other clients", async () => {
  supplied = { [MUSE]: { apiKey: "muse-minted-key", subscription: "meta_muse" } };
  const response = await chat(MUSE);
  expect(response.status).toBe(200);
  await response.text();
  expect(credentialRequests[0]!.clientHarness).toBeUndefined();
  expect(calls).toEqual([{
    url: "https://api.meta.ai/v1/responses",
    authorization: "Bearer meta-key",
    apiKey: null,
    model: "muse-spark-1.3",
  }]);
});

test("Muse Code is recognized on the Responses API too", async () => {
  supplied = { [MUSE]: { apiKey: "muse-minted-key", subscription: "meta_muse" } };
  const response = await handler(new Request("http://gateway.test/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gw-key", "content-type": "application/json", "x-client-id": "tbh:tui" },
    body: JSON.stringify({ model: `dari/model/${MUSE}`, stream: true, input: "hello" }),
  }));
  expect(response.status).toBe(200);
  await response.text();
  expect(calls[0]).toMatchObject({ authorization: "Bearer muse-minted-key", clientId: "tbh:tui" });
});

test("Muse Code's origin-root model list serves the router's models under the routing key", async () => {
  const response = await handler(new Request("http://gateway.test/muse-code/models", {
    headers: { authorization: "Bearer gw-key", "x-client-id": "tbh:exec" },
  }));
  expect(response.status).toBe(200);
  const body = await response.json() as { data: Array<{ id: string; is_default: boolean }> };
  expect(body.data.map((row) => row.id)).toEqual([
    "dari/routing",
    `dari/model/${CLAUDE}`,
    `dari/model/${MUSE}`,
    `dari/model/${GPT}`,
  ]);
  expect(body.data[0]!.is_default).toBe(true);
  expect(resolvedRouterIds).toEqual(["default"]);
  expect(resolvedHarnesses).toEqual(["muse_code"]);
});

test("a named router's Muse Code model list resolves that router", async () => {
  const response = await handler(new Request("http://gateway.test/rtr_bench/muse-code/models", {
    headers: { authorization: "Bearer gw-key" },
  }));
  expect(response.status).toBe(200);
  expect(((await response.json()) as { data: unknown[] }).data).toHaveLength(4);
  expect(resolvedRouterIds).toEqual(["rtr_bench"]);
});

test("a plan for another provider is ignored", async () => {
  supplied = { [GPT]: { apiKey: "muse-minted-key", subscription: "meta_muse" } };
  const response = await chat(GPT);
  expect(response.status).toBe(200);
  await response.text();
  expect(calls[0]).toMatchObject({ url: "https://api.openai.com/v1/responses", authorization: "Bearer openai-key" });
});

test("a supplied plan at its usage limit is reported, not held", async () => {
  supplied = { [GPT]: { apiKey: CODEX_TOKEN, subscription: "openai_codex" } };
  router = strictRouter({ attributed_user_id: "user_1" });
  const recording = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(
    { error: { code: "usage_limit_reached", message: "You've hit your usage limit." } },
    { status: 429 },
  )) as unknown as typeof fetch;
  try {
    const response = await chat(GPT);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await response.text()).toContain("subscription_usage_limit");
  } finally {
    globalThis.fetch = recording;
  }
  expect(holds).toEqual([]);
});

test("a held plan carries its model's sources and the router's reset threshold", async () => {
  const limited = (async () => Response.json(
    { error: { code: "usage_limit_reached", message: "You've hit your usage limit." } },
    { status: 429 },
  )) as unknown as typeof fetch;
  const recording = globalThis.fetch;
  globalThis.fetch = limited;
  try {
    supplied = { [GPT]: { apiKey: CODEX_TOKEN, subscription: "openai_codex", credentialId: "plan_1" } };
    router = strictRouter({ attributed_user_id: "user_1", model_sources: { [GPT]: ["plan", "reset", "key"] }, reset_min_hours: 6 });
    await (await chat(GPT)).text();
    router = strictRouter({ attributed_user_id: "user_1" });
    await (await chat(GPT)).text();
  } finally {
    globalThis.fetch = recording;
  }
  expect(holds.map((hold) => [hold.credentialId, hold.sources, hold.resetMinHours])).toEqual([
    ["plan_1", ["plan", "reset", "key"], 6],
    // A model with no list never spends a reset.
    ["plan_1", [], 24],
  ]);
});

// A ChatGPT plan whose call fails as `failed` answers, with its usage report
// (the Codex CLI's /status) answering `report`; the warnings logged.
async function failingChatGPTPlan(credentialId: string, failed: Response, report: Response) {
  supplied = { [GPT]: { apiKey: CODEX_TOKEN, subscription: "openai_codex", credentialId } };
  router = strictRouter({ attributed_user_id: "user_1" });
  const recording = globalThis.fetch;
  const realWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, authorization: null, apiKey: null, model: null });
    return (url.endsWith("/wham/usage") ? report : failed).clone();
  }) as typeof fetch;
  try {
    const response = await chat(GPT);
    expect(response.status).toBeGreaterThanOrEqual(400);
    await response.text();
  } finally {
    globalThis.fetch = recording;
    console.warn = realWarn;
  }
  return { warnings, usageReads: calls.filter((call) => call.url.endsWith("/wham/usage")).length };
}

const SECONDS = () => Math.floor(Date.now() / 1000);

test("a ChatGPT plan whose sign-in ChatGPT refuses is held a while and logged, not left serving", async () => {
  const before = Date.now();
  const { warnings } = await failingChatGPTPlan(
    "plan_refused",
    Response.json({ error: { code: "token_invalidated", message: "Your authentication token has been invalidated." } }, { status: 401 }),
    new Response("", { status: 401 }),
  );
  expect(holds).toHaveLength(1);
  expect(holds[0]!.credentialId).toBe("plan_refused");
  expect(holds[0]!.limit.reason).toBe("ChatGPT refused this plan's sign-in. Sign in to it again.");
  expect(holds[0]!.limit.resetsAt.getTime() - before).toBeGreaterThan(5 * 60_000);
  expect(holds[0]!.limit.resetsAt.getTime() - before).toBeLessThanOrEqual(11 * 60_000);
  const logged = warnings.find((line) => line.startsWith("subscription sign-in refused"));
  expect(logged).toContain('"credential_id":"plan_refused"');
  expect(logged).toContain('"status":401');
  expect(logged).not.toContain(CODEX_TOKEN);
});

// A ChatGPT plan answering `token_expired`, which the platform hands back for
// the retry with a new token that ChatGPT serves or refuses too.
async function refreshedChatGPTPlan(credentialId: string, freshServes: boolean): Promise<Response> {
  const fresh = [
    "e30",
    Buffer.from(JSON.stringify({ iat: 1, "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } })).toString("base64url"),
    "sig",
  ].join(".");
  supplied = { [GPT]: { apiKey: CODEX_TOKEN, subscription: "openai_codex", credentialId } };
  router = strictRouter({ attributed_user_id: "user_1" });
  retryPlan = { credentialId, apiKey: fresh };
  const serving = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const usage = request.url.endsWith("/wham/usage");
    if (freshServes && !usage && request.headers.get("authorization") === `Bearer ${fresh}`) return serving(request);
    return Response.json({ error: { code: "token_expired", message: "Your authentication token has expired. Please try refreshing it." } }, { status: 401 });
  }) as typeof fetch;
  try {
    const response = await chat(GPT);
    await response.text();
    return response;
  } finally {
    globalThis.fetch = serving;
  }
}

test("a ChatGPT plan the platform refreshed after a refused sign-in serves the same request on its new token", async () => {
  expect((await refreshedChatGPTPlan("plan_expired", true)).status).toBe(200);
  expect(holds.map((hold) => [hold.credentialId, hold.signInRefused])).toEqual([["plan_expired", true]]);
  // The platform learns which token was refused by its hash, never the token,
  // and which plan it may answer with on a new token.
  expect(holds[0]!.refusedTokenSha256).toBe(createHash("sha256").update(CODEX_TOKEN).digest("hex"));
  expect(JSON.stringify(holds)).not.toContain(CODEX_TOKEN);
  expect(nextRequests.map((request) => request.refreshedCredentialId)).toEqual(["plan_expired"]);
});

test("a ChatGPT plan refused on its refreshed sign-in too is held at once and not retried again", async () => {
  expect((await refreshedChatGPTPlan("plan_ended", false)).status).toBeGreaterThanOrEqual(400);
  // The second hold needs no usage report, which is read at most once a minute.
  expect(holds.map((hold) => [hold.credentialId, hold.signInRefused])).toEqual([["plan_ended", true], ["plan_ended", true]]);
  // Only the first refusal may be answered with the same plan on a new token.
  expect(nextRequests.map((request) => request.refreshedCredentialId)).toEqual(["plan_ended", undefined]);
});

test("a ChatGPT plan failing for a reason no rule knows is held until its reset when its report says it is spent", async () => {
  const reset = SECONDS() + 86_400;
  await failingChatGPTPlan(
    "plan_spent",
    Response.json({ error: { message: "Something went wrong." } }, { status: 500 }),
    Response.json({ rate_limit: { allowed: false, limit_reached: true, secondary_window: { used_percent: 100, reset_at: reset } } }),
  );
  expect(holds.map((hold) => [hold.credentialId, hold.limit.reason, hold.limit.resetsAt.getTime()])).toEqual([
    ["plan_spent", "ChatGPT usage limit reached.", reset * 1000],
  ]);
});

test("a ChatGPT plan failing for a reason no rule knows records its fresh usage and logs the failure", async () => {
  const reset = SECONDS() + 3600;
  const { warnings, usageReads } = await failingChatGPTPlan(
    "plan_room",
    // A provider that echoes the token back: the log never carries it.
    Response.json({ error: { message: `Something went wrong for ${CODEX_TOKEN}.` } }, { status: 500 }),
    Response.json({ rate_limit: { primary_window: { used_percent: 40, reset_at: reset, limit_window_seconds: 18_000 } } }),
  );
  expect(holds).toEqual([]);
  // Read once, though the call was tried twice: at most once a minute.
  expect(usageReads).toBe(1);
  await waitFor(() => usageReports.length === 1);
  expect(usageReports[0]).toMatchObject({ userId: "user_1", credentialId: "plan_room", usage: { utilization: 0.4 } });
  const logged = warnings.find((line) => line.startsWith("unclassified subscription failure"));
  expect(logged).toContain('"provider":"openai-codex"');
  expect(logged).toContain('"status":500');
  expect(logged).toContain("Something went wrong for");
  expect(logged).not.toContain(CODEX_TOKEN);
});

// The OpenAI config a fallback serves GPT with.
const GPT_CONFIG = { provider: "openai", native_model_id: "gpt-5.5", api: "openai-responses", cost: { input: 1, output: 1, cached_input: 0, cache_write: 0 } };

for (const [status, error] of [
  [401, { code: "invalid_api_key", message: "Incorrect API key." }],
  [429, { code: "insufficient_quota", message: "You exceeded your current quota." }],
] as const) test(`[key, managed] fails over from a saved key answering ${status} to Dari's managed key, billed as managed`, async () => {
  router = strictRouter({
    provider_key_sources: { openai: "user" },
    managed_keys: { openai: "managed-openai-key" },
    model_fallbacks: { [GPT]: [{ config: GPT_CONFIG, managed: true }] },
  });
  const recording = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const authorization = new Request(input, init).headers.get("authorization");
    if (authorization === "Bearer openai-key") {
      calls.push({ url: String(input), authorization, apiKey: null, model: null });
      return Response.json({ error }, { status });
    }
    return await recording(input, init);
  }) as typeof fetch;
  try {
    const response = await chat(GPT);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-dari-provider-key-source")).toBe("managed");
    await response.text();
  } finally {
    globalThis.fetch = recording;
  }
  expect(calls.map((call) => call.authorization)).toEqual(["Bearer openai-key", "Bearer managed-openai-key"]);
});

test("a managed fallback is skipped when credits are exhausted", async () => {
  router = strictRouter({
    credit_exhausted: true,
    managed_keys: { openai: "managed-openai-key" },
    model_fallbacks: { [GPT]: [{ config: GPT_CONFIG, managed: true }] },
  });
  supplied = { [GPT]: { apiKey: CODEX_TOKEN, subscription: "openai_codex" } };
  const recording = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), authorization: new Request(input, init).headers.get("authorization"), apiKey: null, model: null });
    return Response.json({ error: { code: "usage_limit_reached", message: "You've hit your usage limit." } }, { status: 429 });
  }) as typeof fetch;
  try {
    const response = await chat(GPT);
    expect(response.status).toBeGreaterThanOrEqual(400);
    await response.text();
  } finally {
    globalThis.fetch = recording;
  }
  expect(calls.some((call) => call.authorization === "Bearer managed-openai-key")).toBe(false);
});

for (const [keySource, code] of [
  ["user", "provider_credential_rejected"],
  ["managed", "provider_execution_failed"],
] as const) {
  test(`a provider refusing a ${keySource} key answers ${code}`, async () => {
    router = keySource === "user"
      ? strictRouter({ provider_key_sources: { openai: "user" } })
      : strictRouter({ provider_keys: {}, managed_keys: {} });
    if (keySource === "managed") supplied = { [GPT]: { apiKey: "managed-openai-key", managed: true } };
    const recording = globalThis.fetch;
    globalThis.fetch = (async () => Response.json(
      { error: { code: "expired_secret_key", message: "Your API key has expired." } },
      { status: 401 },
    )) as unknown as typeof fetch;
    try {
      const response = await chat(GPT);
      expect(response.status).toBe(502);
      const body = await response.text();
      expect(body).toContain(code);
      // The provider's own words, not its raw body.
      expect(body).toContain(keySource === "user"
        ? "OpenAI rejected your API key (401): Your API key has expired. Update it"
        : "OpenAI returned an error: Your API key has expired.");
    } finally {
      globalThis.fetch = recording;
    }
    await waitFor(() => records.length === 1);
    expect(records[0]!.summary.error_code).toBe(code);
  });
}

for (const message of [
  "Your input exceeds the context window of this model.",
  // Hosted Dari's refusal, as a connected gateway receives it.
  "The prompt exceeds the standard-price context range of all compatible models. Shorten or compact the conversation.",
]) test(`a provider's context overflow answers context_length_exceeded, so the client compacts: ${message}`, async () => {
  router = strictRouter({});
  const recording = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ error: { message } }, { status: 400 })) as unknown as typeof fetch;
  try {
    const response = await chat(GPT);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("context_length_exceeded");
  } finally {
    globalThis.fetch = recording;
  }
});

function strictRouter(overrides: Partial<ResolvedRouter>): ResolvedRouter {
  return {
    router_id: "rtr_bench",
    organization_id: "org_bench",
    api_key_id: null,
    attributed_user_id: null,
    enabled_models: [CLAUDE, MUSE, GPT],
    provider_keys: { anthropic: "anthropic-key", meta: "meta-key", openai: "openai-key" },
    strict: true,
    primary_retries: 0,
    lease_context_enabled: false,
    ...overrides,
  };
}

async function chat(model: string, args: { museCode?: boolean } = {}): Promise<Response> {
  return await handler(new Request("http://gateway.test/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer gw-key",
      "content-type": "application/json",
      ...(args.museCode ? { "x-client-id": "tbh:exec" } : {}),
    },
    body: JSON.stringify({
      model: `dari/model/${model}`,
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    }),
  }));
}

const CLAUDE_CODE_SYSTEM = [
  { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.300; cc_entrypoint=cli;" },
  { type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } },
];

async function messages(
  model: string,
  args: { claudeCode: boolean; contextManagement?: Record<string, unknown>; system?: unknown[]; tools?: unknown[] },
): Promise<Response> {
  const claudeCodeHeaders = {
    "user-agent": "claude-cli/2.1.300 (external, cli)",
    "x-app": "cli",
    "x-claude-code-session-id": "8f0c2a4e-1b3d-4c5e-9f60-7a8b9c0d1e2f",
    "x-stainless-package-version": "0.70.0",
  };
  const betas = [
    ...(args.claudeCode ? ["claude-code-20250219", "oauth-2025-04-20", "effort-2025-11-24"] : []),
    ...(args.contextManagement ? ["context-management-2025-06-27"] : []),
  ];
  return await handler(new Request("http://gateway.test/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": "gw-key",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      ...(args.claudeCode ? claudeCodeHeaders : {}),
      ...(betas.length > 0 ? { "anthropic-beta": betas.join(",") } : {}),
    },
    body: JSON.stringify({
      model: `dari/model/${model}`,
      max_tokens: 64,
      stream: true,
      system: args.system ?? CLAUDE_CODE_SYSTEM,
      tools: args.tools,
      messages: [{ role: "user", content: "hello" }],
      ...(args.contextManagement ? { context_management: args.contextManagement } : {}),
    }),
  }));
}

// The Codex backend takes zstd-compressed bodies; only JSON bodies are read.
async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    return await request.json() as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(condition()).toBe(true);
}

function sse(events: Array<Record<string, unknown>>): Response {
  const text = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function responsesResponse(model: string): Response {
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "hi", annotations: [] }],
  };
  const response = { id: "resp_1", object: "response", model, status: "in_progress", output: [] };
  return sse([
    { type: "response.created", sequence_number: 0, response },
    { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...message, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", sequence_number: 2, output_index: 0, item_id: "msg_1", content_index: 0, delta: "hi" },
    { type: "response.output_item.done", sequence_number: 3, output_index: 0, item: message },
    {
      type: "response.completed",
      sequence_number: 4,
      response: {
        ...response,
        status: "completed",
        output: [message],
        usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, total_tokens: 12 },
      },
    },
  ]);
}

function messagesResponse(model: string): Response {
  return sse([
    {
      type: "message_start",
      message: {
        id: "msg_1", type: "message", role: "assistant", model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ]);
}

test("a stale plan rotation cannot loop or spend on an unapproved key", async () => {
  router = strictRouter({
    attributed_user_id: "user_1",
    model_sources: { [GPT]: ["plan", "reset", "key"] },
    managed_keys: { openai: "not-granted" },
    model_fallbacks: { [GPT]: [{ config: GPT_CONFIG, managed: true }, { config: GPT_CONFIG }] },
  });
  supplied = { [GPT]: { apiKey: CODEX_TOKEN, subscription: "openai_codex", credentialId: "a" } };
  const serving = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/wham/usage")) return Response.json({});
    if (request.url.startsWith("https://api.openai.com/")) return serving(request);
    attempts++;
    // B's hold races a stale read of A. Bound the fixture even if rotation breaks.
    retryPlan = attempts > 2 ? undefined : { apiKey: CODEX_TOKEN, credentialId: attempts === 1 ? "b" : "a" };
    return Response.json({ error: { code: "usage_limit_reached", message: "You've hit your usage limit." } }, { status: 429 });
  }) as typeof fetch;
  try {
    const response = await chat(GPT);
    await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("x-dari-provider-key-source")).toBe("user");
  } finally {
    globalThis.fetch = serving;
  }
  expect(holds.map((hold) => hold.credentialId)).toEqual(["a", "b"]);
  expect(attempts).toBe(2);
  expect(calls).toHaveLength(1);
  await waitFor(() => records.length === 1);
  expect(records[0]!.summary.provider_attempt_count).toBe(3);
});
