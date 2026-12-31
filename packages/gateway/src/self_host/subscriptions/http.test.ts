import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { readCodexUsage } from "../../providers/codex_usage.js";
import { handleSubscriptionRequest } from "./http.js";
import { CHATGPT_SIGN_IN_REFUSAL, CLAUDE_ORG_OAUTH_REFUSAL } from "../../providers/subscription_limits.js";
import { SubscriptionStore } from "./store.js";
import { codexAccessToken, fakeFetch, jsonResponse, jwt, tokens, type RecordedCall } from "./test_support.js";
import { refreshStaleUsage } from "../../sdk/plans/usage.js";

const BASE = "http://gateway.test/v1/organizations/current/credentials";
const CLAUDE_USAGE = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const now = new Date("2026-10-20T12:00:00Z");

// The JSON tags of the CLI's `subscriptionCredential` struct
// (internal/cli/credentials.go at the repository root), which it decodes from list results.
const CLI_CREDENTIAL_FIELDS = [
  "name",
  "label",
  "safe_metadata",
  "credential_scope",
  "oauth_provider",
  "created_at",
  "last_used_at",
  "unavailable_until",
  "unavailable_reason",
  "model_holds",
  "subscription_active",
  "usage",
];

function gateway(responses: Array<() => Response> = [], clock = () => now) {
  const store = new SubscriptionStore(new Database(":memory:"));
  const fetch = fakeFetch(responses);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await handleSubscriptionRequest(
      new Request(BASE + path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      }),
      { store, fetch, now: clock },
    );
    return response === null ? null : { status: response.status, body: (await response.json()) as any };
  };
  return { store, fetch, call };
}

async function connectClaude(g: ReturnType<typeof gateway>, credentialName?: string) {
  const started = await g.call("POST", "/oauth/sessions", {
    provider: "anthropic_claude_code",
    ...(credentialName === undefined ? {} : { credential_name: credentialName }),
  });
  const state = new URL(started!.body.authorization_url).searchParams.get("state");
  return g.call("POST", "/oauth/sessions/complete", {
    session_token: started!.body.session_token,
    authorization_response: `pasted-code#${state}`,
  });
}

const claudeToken = (email: string) =>
  jsonResponse({ access_token: "sk-ant-oat01-a", refresh_token: "r", expires_in: 3600, account: { email_address: email } });

describe("connecting", () => {
  test("Claude Code start and complete match the CLI's shapes", async () => {
    const g = gateway([claudeToken("me@example.com")]);
    const started = await g.call("POST", "/oauth/sessions", { provider: "anthropic_claude_code" });
    expect(started!.status).toBe(201);
    expect(started!.body).toEqual({
      provider: "anthropic_claude_code",
      session_token: expect.any(String),
      authorization_url: expect.stringMatching(/^https:\/\/claude\.com\/cai\/oauth\/authorize\?/),
      expires_at: "2026-10-20T12:15:00.000Z",
      user_code: null,
    });

    const state = new URL(started!.body.authorization_url).searchParams.get("state");
    const completed = await g.call("POST", "/oauth/sessions/complete", {
      session_token: started!.body.session_token,
      authorization_response: `pasted-code#${state}`,
    });
    expect(completed).toEqual({
      status: 200,
      body: {
        id: expect.stringMatching(/^cred_/),
        name: "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN",
        label: null,
        safe_metadata: { account_email: "me@example.com" },
        credential_scope: "user",
        oauth_provider: "anthropic_claude_code",
        created_at: "2026-10-20T12:00:00.000Z",
        last_used_at: null,
        unavailable_until: null,
        unavailable_reason: null,
        model_holds: [],
        needs_reconnect: false,
        sign_in_expires_at: null,
        subscription_active: true,
        usage: null,
      },
    });
    expect(JSON.parse((g.fetch.calls as RecordedCall[])[0]!.body).code).toBe("pasted-code");

    // A completed session cannot be replayed.
    const replay = await g.call("POST", "/oauth/sessions/complete", {
      session_token: started!.body.session_token,
      authorization_response: "x",
    });
    expect(replay).toEqual({ status: 400, body: { detail: "Invalid subscription authorization session." } });
  });

  test("a ChatGPT sign-in returns to the CLI's loopback, which hands back where it landed", async () => {
    const idToken = jwt({ email: "me@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });
    const g = gateway([jsonResponse({
      access_token: "chatgpt-access",
      refresh_token: "rt",
      id_token: idToken,
      expires_in: 3600,
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    })]);
    const started = await g.call("POST", "/oauth/sessions", { provider: "openai_codex", sign_in: "chatgpt" });
    const authorize = new URL(started!.body.authorization_url);
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
    expect(started!.body.user_code).toBeNull();
    // Each sign-in names this gateway the same way.
    const again = await g.call("POST", "/oauth/sessions", { provider: "openai_codex", sign_in: "chatgpt" });
    expect(new URL(again!.body.authorization_url).searchParams.get("ext_agent_host_id"))
      .toBe(authorize.searchParams.get("ext_agent_host_id"));

    const landed = `http://127.0.0.1:1455/auth/callback?code=c&state=${authorize.searchParams.get("state")}&client_id=oaiapp_1`;
    const connected = await g.call("POST", "/oauth/sessions/complete", {
      session_token: started!.body.session_token,
      authorization_response: landed,
    });
    expect(connected!.body).toMatchObject({
      name: "OPENAI_CODEX_OAUTH_TOKEN",
      oauth_provider: "openai_codex",
      safe_metadata: { account_email: "me@example.com", account_id: "acct-1", sign_in: "chatgpt" },
      subscription_active: true,
    });
  });

  test("a ChatGPT plan signed in with Codex's sign-in reports pending until approved, then connects", async () => {
    let elapsed = 0;
    const g = gateway([
      jsonResponse({ device_auth_id: "dev-1", user_code: "ABCD-1234" }),
      jsonResponse({ error: "slow_down" }, 403),
      jsonResponse({ authorization_code: "code", code_verifier: "verifier" }),
      jsonResponse({ access_token: codexAccessToken("acct-1"), refresh_token: "rt", expires_in: 3600 }),
    ], () => new Date(now.getTime() + elapsed));
    const started = await g.call("POST", "/oauth/sessions", { provider: "openai_codex", sign_in: "codex" });
    expect(started!.body).toMatchObject({
      interval: 5,
      authorization_url: "https://auth.openai.com/codex/device",
      user_code: "ABCD-1234",
    });

    const complete = { session_token: started!.body.session_token, authorization_response: "" };
    const pending = await g.call("POST", "/oauth/sessions/complete", complete);
    expect(pending!.status).toBe(400);
    // The CLI retries on exactly this prefix.
    expect(pending!.body.detail.startsWith("OpenAI approval is still pending.")).toBe(true);

    elapsed = 9999;
    expect(await g.call("POST", "/oauth/sessions/complete", complete)).toEqual(pending);
    expect(g.fetch.calls).toHaveLength(2);
    elapsed = 10000;
    const approved = await g.call("POST", "/oauth/sessions/complete", complete);
    expect(approved!.body).toMatchObject({
      name: "OPENAI_CODEX_OAUTH_TOKEN",
      oauth_provider: "openai_codex",
      safe_metadata: { account_id: "acct-1", sign_in: "codex" },
      subscription_active: true,
    });
    // Its stored refresh token is Codex's own, not Sign in with ChatGPT's form.
    expect(g.store.list("openai_codex")[0]).toMatchObject({ accountId: "acct-1", refreshToken: "rt" });
  });

  test("a ChatGPT sign-in with no method is Codex's", async () => {
    const g = gateway([jsonResponse({ device_auth_id: "dev-1", user_code: "ABCD-1234" })]);
    const started = await g.call("POST", "/oauth/sessions", { provider: "openai_codex" });
    expect(started!.body.user_code).toBe("ABCD-1234");
  });

  test("a ChatGPT sign-in names one of two methods", async () => {
    const g = gateway([]);
    expect(await g.call("POST", "/oauth/sessions", { provider: "openai_codex", sign_in: "device" })).toEqual({
      status: 400,
      body: { detail: "sign_in must be chatgpt or codex." },
    });
  });

  test("reconnect targets the named subscription", async () => {
    const g = gateway([claudeToken("one@example.com"), claudeToken("two@example.com"), claudeToken("three@example.com")]);
    await connectClaude(g);
    await connectClaude(g);
    const reconnected = await connectClaude(g, "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN");
    expect(reconnected!.body).toMatchObject({
      name: "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN",
      safe_metadata: { account_email: "three@example.com" },
    });
    expect(g.store.list().map((c) => c.accountEmail)).toEqual(["three@example.com", "two@example.com"]);
  });

  test("bad starts are rejected before contacting the provider", async () => {
    const g = gateway();
    expect(await g.call("POST", "/oauth/sessions", { provider: "gemini" })).toMatchObject({ status: 400 });
    expect(await g.call("POST", "/oauth/sessions", { provider: "openai_codex", credential_name: "MISSING" }))
      .toEqual({ status: 404, body: { detail: 'Unknown subscription credential "MISSING".' } });
    expect(g.fetch.calls).toHaveLength(0);
  });

  test("provider failures are 502s with a detail", async () => {
    const g = gateway([jsonResponse({}, 503)]);
    expect(await g.call("POST", "/oauth/sessions", { provider: "xai_grok" })).toEqual({
      status: 502,
      body: { detail: "xAI device code request failed with provider status 503." },
    });
  });
});

describe("managing", () => {
  test("list carries every field the CLI reads, in connection order", async () => {
    const g = gateway([claudeToken("one@example.com"), claudeToken("two@example.com")]);
    await connectClaude(g);
    await connectClaude(g);
    const [first, second] = g.store.list();
    g.store.markUnavailable(first!.id, new Date("2026-10-20T17:00:00Z"), "usage_limit", now);
    g.store.holdModel(second!.id, "anthropic/claude-fable-5", new Date("2026-10-21T12:00:00Z"), "seven day fable", now);

    const listed = await g.call("GET", "");
    expect(listed!.status).toBe(200);
    expect(listed!.body.autorouting_allowed).toBe(true);
    for (const credential of listed!.body.credentials) {
      expect(Object.keys(credential)).toEqual(expect.arrayContaining(CLI_CREDENTIAL_FIELDS));
      expect(credential).not.toHaveProperty("access_token");
    }
    expect(listed!.body.credentials.map((c: any) => [c.name, c.subscription_active, c.unavailable_until])).toEqual([
      ["ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN", false, "2026-10-20T17:00:00.000Z"],
      ["ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN_2", true, null],
    ]);
    expect(listed!.body.credentials[1].model_holds).toEqual([
      {
        model: "anthropic/claude-fable-5",
        display_name: "Claude Fable 5",
        unavailable_until: "2026-10-21T12:00:00.000Z",
        reason: "seven day fable",
      },
    ]);
  });

  test("usage names every window, when it was read, and shows a held plan's window full", async () => {
    const g = gateway([claudeToken("one@example.com")]);
    await connectClaude(g);
    const id = g.store.list()[0]!.id;
    const fiveHours = new Date("2026-10-20T14:00:00Z");
    const week = new Date("2026-10-24T12:00:00Z");
    g.store.recordUsage(id, {
      utilization: 0.4,
      resetsAt: fiveHours,
      windows: [
        { minutes: 300, utilization: 0.4, resetsAt: fiveHours },
        { minutes: 10080, utilization: 0.01, resetsAt: week },
        { modelFamily: "fable", minutes: 10080, utilization: 0.02, resetsAt: new Date("2026-10-23T12:00:00Z") },
      ],
    }, now);
    const windows = async () => (await g.call("GET", ""))!.body.credentials[0].usage.windows
      .map((window: any) => [window.label, window.utilization]);
    expect(await windows()).toEqual([["5 Hour", 0.4], ["Weekly", 0.01], ["Claude Fable Weekly", 0.02]]);
    // And says when it was read, so a stale reading shows as one.
    expect((await g.call("GET", ""))!.body.credentials[0].usage.observed_at).toBe(now.toISOString());

    // The plan's hold fills its weekly window, never the Fable one.
    g.store.markUnavailable(id, week, "usage_limit", now);
    expect(await windows()).toEqual([["5 Hour", 0.4], ["Weekly", 1], ["Claude Fable Weekly", 0.02]]);
    const reported = (await g.call("GET", "?reported_only=true"))!.body.credentials[0];
    expect(reported.unavailable_until).toBe(week.toISOString());
    expect(reported.needs_reconnect).toBe(false);
    g.store.markSignInRefused(id, week, "Sign in again", now);
    expect((await g.call("GET", "?reported_only=true"))!.body.credentials[0].needs_reconnect).toBe(true);
    expect(reported.usage.windows.map((w: any) => w.utilization)).toEqual([0.4, 0.01, 0.02]);
  });

  test("a refused sign-in asks to reconnect and is never shown as a usage limit", async () => {
    const g = gateway([claudeToken("one@example.com")]);
    await connectClaude(g);
    const id = g.store.list()[0]!.id;
    const week = new Date("2026-10-24T12:00:00Z");
    g.store.recordUsage(id, { utilization: 0.11, resetsAt: week, windows: [{ minutes: 10080, utilization: 0.11, resetsAt: week }] }, now);
    const listed = async () => (await g.call("GET", ""))!.body.credentials[0];
    const until = new Date(now.getTime() + 10 * 60_000);
    g.store.markSignInRefused(id, until, "Sign in again.", now);
    expect(await listed()).toMatchObject({ needs_reconnect: true, unavailable_until: until.toISOString() });
    expect((await listed()).usage.windows.map((w: any) => [w.label, w.utilization])).toEqual([["Weekly", 0.11]]);
  });

  test("a call the provider refused is not shown as a usage limit either", async () => {
    for (const reason of [CLAUDE_ORG_OAUTH_REFUSAL, CHATGPT_SIGN_IN_REFUSAL]) {
      const g = gateway([claudeToken("one@example.com")]);
      await connectClaude(g);
      g.store.markUnavailable(g.store.list()[0]!.id, new Date(now.getTime() + 10 * 60_000), reason, now);
      expect((await g.call("GET", ""))!.body.credentials[0]).toMatchObject({ unavailable_reason: reason, usage: null });
    }
  });

  test("rename, mark-available, and disconnect", async () => {
    const g = gateway([claudeToken("one@example.com")]);
    await connectClaude(g);
    const name = "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN";
    g.store.markUnavailable(g.store.list()[0]!.id, new Date("2026-10-20T17:00:00Z"), "usage_limit", now);

    expect((await g.call("PUT", `/${name}/label`, { label: "Work" }))!.body).toMatchObject({ label: "Work" });
    expect((await g.call("PUT", `/${name}/label`, { label: "x".repeat(121) }))!.status).toBe(400);

    const released = await g.call("POST", `/${name}/mark-available`);
    expect(released!.body).toMatchObject({ unavailable_until: null, unavailable_reason: null, subscription_active: true });

    expect((await g.call("DELETE", `/${name}`))!.status).toBe(400);
    const removed = await g.call("DELETE", `/${name}?scope=user`);
    expect(removed!.body).toMatchObject({ name, subscription_active: false });
    expect(g.store.list()).toHaveLength(0);
    expect(await g.call("POST", `/${name}/mark-available`)).toEqual({
      status: 404,
      body: { detail: `Unknown subscription credential "${name}".` },
    });
  });

  test("other routes are left to the caller", async () => {
    const g = gateway();
    expect(await g.call("DELETE", "/provider-credentials/pc_1")).toBeNull();
    expect(await g.call("POST", "/provider-credentials", {})).toBeNull();
    expect(await g.call("PATCH", "/NAME")).toBeNull();
    const elsewhere = await handleSubscriptionRequest(new Request("http://gateway.test/v1/routers"), {
      store: g.store,
      fetch: g.fetch,
    });
    expect(elsewhere).toBeNull();
  });
});

describe("plan usage reads", () => {
  function routedGateway(routes: Record<string, () => Response>) {
    const store = new SubscriptionStore(new Database(":memory:"));
    const calls: RecordedCall[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init, body: String(init.body) });
      const route = routes[url];
      if (route === undefined) throw new Error(`unexpected request to ${url}`);
      return route();
    };
    const list = async (at: Date, refresh = true) => {
      const response = await handleSubscriptionRequest(
        new Request(`${BASE}${refresh ? "?refresh_usage=true" : ""}`),
        { store, fetch, now: () => at },
      );
      const body = (await response!.json()) as any;
      return Object.fromEntries(body.credentials.map((c: any) => [c.oauth_provider, c.usage]));
    };
    return { store, calls, list };
  }

  const refused = () => Response.json({}, { status: 429 });
  const goUsage = jsonResponse({
    usage: {
      rolling: { status: "ok", percent: 5, resetsAt: "2026-10-20T16:00:00.000Z" },
      weekly: { status: "ok", percent: 40, resetsAt: "2026-10-25T00:00:00.000Z" },
      monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-11-01T00:00:00.000Z" },
    },
  });

  function connectPlans(store: SubscriptionStore) {
    store.connect(tokens({ provider: "meta_muse", accessToken: "meta-minted-key", refreshToken: "meta-sign-in", accountEmail: "muse@example.com" }), null, now);
    store.connect(tokens({ provider: "opencode_go", accessToken: "oc-access", refreshToken: "oc-refresh", accountId: "wrk_go", accountEmail: "go@example.com" }), null, now);
    store.connect(tokens(), null, now);
  }

  test("refresh_usage reads OpenCode Go from its usage report", async () => {
    const g = routedGateway({ "https://opencode.ai/zen/go/v1/usage": goUsage, [CLAUDE_USAGE]: refused });
    connectPlans(g.store);

    expect(await g.list(now, false)).toEqual({ meta_muse: null, opencode_go: null, anthropic_claude_code: null });
    expect(g.calls).toHaveLength(0);

    const usage = await g.list(now);
    // Muse Code reports usage only on the responses it serves.
    expect(usage.meta_muse).toBeNull();
    const goCalls = () => g.calls.filter((call) => call.url.startsWith("https://opencode.ai/"));
    expect(usage.opencode_go.windows.map((w: any) => [w.minutes, w.utilization])).toEqual([
      [300, 0.05], [10080, 0.4], [43200, 1],
    ]);
    expect(goCalls()).toHaveLength(1);
    expect(goCalls()[0]!.init.headers).toMatchObject({ Authorization: "Bearer oc-access", "x-opencode-org-id": "wrk_go" });
    // Reading the plan is not using it.
    expect(g.store.list().every((credential) => credential.lastUsedAt === null)).toBe(true);

    // Explicit refreshes recheck even a recent report.
    await g.list(new Date(now.getTime() + 30_000));
    expect(goCalls()).toHaveLength(2);
  });

  test("refresh_usage reads an idle Claude Code plan from Claude Code's usage report", async () => {
    const g = routedGateway({
      [CLAUDE_USAGE]: jsonResponse({
        five_hour: { utilization: 25, resets_at: "2026-10-20T16:00:00+00:00" },
        seven_day: { utilization: 60, resets_at: "2026-10-24T00:00:00+00:00" },
      }),
    });
    g.store.connect(tokens({ expiresAt: new Date("2026-10-21T00:00:00Z") }), null, now);

    const usage = await g.list(now);
    expect(usage.anthropic_claude_code.windows.map((w: any) => [w.label, w.utilization])).toEqual([["5 Hour", 0.25], ["Weekly", 0.6]]);
    expect(g.calls[0]!.init.headers).toMatchObject({ Authorization: "Bearer sk-ant-oat01-access", "anthropic-beta": "oauth-2025-04-20" });
  });

  const codexBaseUrl = "https://codex.test/backend-api";
  const resetAt = new Date("2026-10-27T12:00:00Z");
  function connectCodex(store: SubscriptionStore) {
    return store.connect(tokens({ provider: "openai_codex", refreshToken: "codex-refresh", accessToken: codexAccessToken("acct-1"), accountId: "acct-1" }), null, now)!;
  }
  function weekUsage(percent: number) {
    return Response.json({ rate_limit: { secondary_window: { used_percent: percent, reset_at: resetAt.getTime() / 1000 } } });
  }
  async function codexList(store: SubscriptionStore, fetch: Parameters<typeof handleSubscriptionRequest>[1]["fetch"], at: Date, refresh = true) {
    const response = await handleSubscriptionRequest(new Request(BASE + (refresh ? "?refresh_usage=true" : "")), {
      store, fetch, now: () => at, baseUrls: { codex: codexBaseUrl },
    });
    expect(response!.status).toBe(200);
    return (await response!.json() as any).credentials;
  }

  test("refresh_usage updates an idle Codex plan, not Sign in with ChatGPT, even within the automatic read interval", async () => {
    const g = gateway();
    const plan = connectCodex(g.store);
    const siwc = g.store.connect(tokens({ provider: "openai_codex", accountId: "acct-2" }), null, now)!;
    const old = new Date(now.getTime() - 2 * 60 * 60_000);
    const record = { utilization: 0.4, resetsAt: resetAt, windows: [{ minutes: 10080, utilization: 0.4, resetsAt: resetAt }] };
    g.store.recordUsage(plan.id, record, old);
    const fetch = fakeFetch([() => weekUsage(3), () => weekUsage(4), refused]);
    const at = (offset: number) => new Date(now.getTime() + offset);
    const list = (offset: number, refresh = true) => codexList(g.store, fetch, at(offset), refresh);
    const call = (offset: number) => readCodexUsage({ credentialId: plan.id, accessToken: plan.accessToken, baseUrl: codexBaseUrl, now: at(offset).getTime(), fetch });

    expect((await list(0, false))[0].usage).toMatchObject({ utilization: 0.4, observed_at: old.toISOString() });
    await refreshStaleUsage(g.store, { fetch, now }); // Idle sync remains unchanged.
    expect(fetch.calls).toHaveLength(0);

    const fresh = await list(0);
    expect(fresh[0].usage).toMatchObject({ utilization: 0.03, observed_at: now.toISOString(), windows: [{ label: "Weekly", utilization: 0.03 }] });
    expect(fresh[1]).toMatchObject({ id: siwc.id, usage: null });
    expect(await call(30_000)).toBeNull();
    const updated = await list(31_000);
    expect(updated[0].usage.utilization).toBe(0.04);
    expect(fetch.calls).toHaveLength(2);
    expect(fetch.calls[0]).toMatchObject({ url: `${codexBaseUrl}/wham/usage`, init: { headers: { "ChatGPT-Account-Id": "acct-1" } } });

    expect(await call(60_000)).toBeNull();
    // A failed refresh preserves the most recent successful reading.
    expect(await list(61_000)).toEqual(updated);
    expect(fetch.calls).toHaveLength(3);
    expect(g.store.get(plan.id)?.lastUsedAt).toBeNull();
  });

  test("a Codex report in flight cannot write usage onto a reconnected account", async () => {
    const { store } = gateway();
    const plan = connectCodex(store);
    const started = Promise.withResolvers<void>();
    const report = Promise.withResolvers<Response>();
    const pending = codexList(store, () => {
      started.resolve();
      return report.promise;
    }, now);
    await started.promise;
    store.connect(tokens({ provider: "openai_codex", accountId: "acct-2" }), plan.name, now);
    report.resolve(weekUsage(3));
    expect((await pending)[0]).toMatchObject({ id: plan.id, safe_metadata: { sign_in: "chatgpt" }, usage: null });
  });

  test("a second listing gets the in-flight Codex report without another provider read", async () => {
    const { store } = gateway();
    const plan = connectCodex(store);
    const started = Promise.withResolvers<void>();
    const report = Promise.withResolvers<Response>();
    let reads = 0;
    const fetch = () => {
      reads++;
      started.resolve();
      return report.promise;
    };
    const first = codexList(store, fetch, now);
    await started.promise;
    const second = codexList(store, fetch, new Date(now.getTime() + 1_000));
    report.resolve(weekUsage(3));
    const expected = { id: plan.id, usage: { utilization: 0.03, observed_at: now.toISOString() } };
    expect((await first)[0]).toMatchObject(expected);
    expect((await second)[0]).toMatchObject(expected);
    expect(reads).toBe(1);
  });

  test("refresh_usage reads Token Pass from its remaining credit", async () => {
    const g = routedGateway({
      "https://ai-gateway.vercel.sh/v1/credits": jsonResponse({
        balance: "10",
        token_pass: { remaining: "112.50", resets_at: "2026-11-01T00:00:00.000Z" },
      }),
    });
    g.store.connect(tokens({ provider: "vercel_token_pass", accessToken: "vck_pass", refreshToken: "vck_pass" }), null, now);

    const usage = await g.list(now);
    expect(usage.vercel_token_pass.windows.map((w: any) => [w.minutes, w.utilization])).toEqual([[43200, 0.25]]);
    expect(g.calls[0]!.init.headers).toMatchObject({ Authorization: "Bearer vck_pass" });
  });

  test("a failed read keeps the listing", async () => {
    const g = routedGateway({ "https://opencode.ai/zen/go/v1/usage": () => Response.json({}, { status: 403 }), [CLAUDE_USAGE]: refused });
    connectPlans(g.store);
    expect(await g.list(now)).toEqual({ meta_muse: null, opencode_go: null, anthropic_claude_code: null });
  });
});

describe("banked resets", () => {
  // Claude Code's and Codex's reset endpoints, answering by method and URL.
  function resetGateway(routes: Record<string, (body: any) => Response>) {
    const store = new SubscriptionStore(new Database(":memory:"));
    const calls: Array<{ key: string; body: any }> = [];
    const fetch = async (url: string, init: RequestInit) => {
      const key = `${init.method ?? "GET"} ${url}`;
      const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({ key, body });
      const route = routes[key];
      if (route === undefined) throw new Error(`unexpected request ${key}`);
      return route(body);
    };
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await handleSubscriptionRequest(
        new Request(BASE + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
        { store, fetch, now: () => now },
      );
      return { status: response!.status, body: (await response!.json()) as any };
    };
    return { store, calls, call };
  }

  const expiresAt = new Date("2026-10-21T00:00:00Z");
  const claudeReport = (grants: unknown[]) => () => Response.json({
    five_hour: { utilization: 10, resets_at: "2026-10-20T16:00:00+00:00" },
    cedar_ember: { eligible: true, next_grant_id: "grant_1", grants },
  });

  test("a Claude Code plan's resets list, and spending one releases the plan", async () => {
    const g = resetGateway({
      [`GET ${CLAUDE_USAGE}`]: claudeReport([
        { id: "grant_1", clears: ["seven_day"], resets_left: 2, usable_now: true, ends_at: "2026-11-01T00:00:00Z" },
        { id: "grant_spent", clears: ["five_hour"], resets_left: 0, usable_now: true },
      ]),
      "GET https://api.anthropic.com/api/oauth/profile": () => Response.json({ organization: { uuid: "org_1" } }),
      "POST https://api.anthropic.com/api/organizations/org_1/reset_rate_limits": () => Response.json({ result: "reset" }),
    });
    const plan = g.store.connect(tokens({ expiresAt }), null, now)!;
    g.store.markUnavailable(plan.id, new Date("2026-10-24T00:00:00Z"), "usage_limit", now);

    expect((await g.call("GET", `/${plan.name}/resets`)).body).toEqual({
      resets: [{ id: "grant_1", label: "Weekly reset", expires_at: "2026-11-01T00:00:00.000Z", usable: true }],
      read_at: null,
    });
    expect((await g.call("POST", `/${plan.name}/resets/grant_missing/use`)).body).toEqual({ result: "unavailable" });

    expect((await g.call("POST", `/${plan.name}/resets/grant_1/use`)).body).toEqual({ result: "reset" });
    const claim = g.calls.find((c) => c.key.startsWith("POST"))!;
    expect(claim.body).toMatchObject({ program: "cedar_ember", grant_id: "grant_1", request_id: expect.any(String) });
    // The plan serves again, with the usage Claude reports after the reset.
    const released = g.store.get(plan.id)!;
    expect(released.unavailableUntil).toBeNull();
    expect(released.usage?.utilization).toBe(0.1);
  });

  test("a ChatGPT plan signed in with Codex's sign-in spends a credit", async () => {
    const codex = "https://chatgpt.com/backend-api";
    const g = resetGateway({
      [`GET ${codex}/wham/rate-limit-reset-credits`]: () => Response.json({
        credits: [
          { id: "credit_1", reset_type: "codex_rate_limits", status: "available", expires_at: "2026-11-01T00:00:00Z" },
          { id: "credit_used", reset_type: "codex_rate_limits", status: "redeemed" },
        ],
      }),
      [`POST ${codex}/wham/rate-limit-reset-credits/consume`]: () => Response.json({ code: "reset" }),
      [`GET ${codex}/wham/usage`]: () => Response.json({ rate_limit: { allowed: true } }),
    });
    const plan = g.store.connect(
      tokens({ provider: "openai_codex", refreshToken: "codex-refresh", accessToken: codexAccessToken("acct_1"), accountId: "acct_1", expiresAt }),
      null,
      now,
    )!;

    expect((await g.call("GET", `/${plan.name}/resets`)).body.resets.map((r: any) => r.id)).toEqual(["credit_1"]);
    expect((await g.call("POST", `/${plan.name}/resets/credit_1/use`)).body).toEqual({ result: "reset" });
    expect(g.calls.find((c) => c.key.startsWith("POST"))!.body).toMatchObject({ credit_id: "credit_1" });
  });

  test("only Claude Code plans and ChatGPT plans signed in with Codex have banked resets", async () => {
    const g = resetGateway({});
    const chatgpt = g.store.connect(tokens({ provider: "openai_codex", accountEmail: "me@example.com", expiresAt }), null, now)!;
    expect((await g.call("GET", `/${chatgpt.name}/resets`)).status).toBe(400);
    const muse = g.store.connect(tokens({ provider: "meta_muse", accountEmail: "muse@example.com", expiresAt }), null, now)!;
    expect((await g.call("GET", `/${muse.name}/resets`)).status).toBe(400);
  });

  test("a provider that fails to list resets is a bad gateway", async () => {
    const g = resetGateway({ [`GET ${CLAUDE_USAGE}`]: () => Response.json({}, { status: 500 }) });
    const plan = g.store.connect(tokens({ expiresAt }), null, now)!;
    expect((await g.call("GET", `/${plan.name}/resets`)).status).toBe(502);
  });
});
