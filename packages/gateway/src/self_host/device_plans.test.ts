import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { DevicePlans, type DevicePlan, type DevicePlansOptions } from "./device_plans.js";
import { handleSubscriptionRequest, SubscriptionStore, XAI_APPROVAL_PENDING } from "./subscriptions/index.js";
import { fakeFetch, jsonResponse, tokens } from "./subscriptions/test_support.js";

const stops: Array<() => unknown> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

// A computer's plans as another program reaches them: its owner's plan, and a
// plan another user connected, of which only the first is the computer's to offer.
function computer(overrides: Partial<DevicePlansOptions> = {}) {
  const subscriptions = overrides.subscriptions ?? new SubscriptionStore(new Database(":memory:"));
  const plan = overrides.subscriptions ? null : subscriptions.connect(tokens({ accountEmail: "ada@example.com" }), null)!;
  if (plan) subscriptions.connect(tokens({ provider: "anthropic_claude_code", accessToken: "other", accountEmail: "pat@example.com" }), null, new Date(), "lu_pat");
  const served: Array<{ url: string; headers: Headers; body: string; plan: string; model: string; binding: string | undefined }> = [];
  const plans = new DevicePlans({
    subscriptions,
    serve: async (request, id, model, binding) => {
      served.push({ url: request.url, headers: request.headers, body: await request.text(), plan: id, model, binding });
      return new Response("served");
    },
    manage: async () => null,
    openBrowser: () => {},
    ...overrides,
  });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    await plans.handle(new Request(`http://127.0.0.1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  // Calls in flight by a name the test gives them, so some can overlap.
  const calls = new Map<string, Promise<{ status: number; body: string }>>();
  const device = {
    send: (id: string, path: string, body: unknown) => {
      calls.set(id, call("POST", path, body).then(async (response) => ({ status: response!.status, body: await response!.text() })));
    },
    answer: (id: string) => calls.get(id)!,
    plans: async () => (await (await call("GET", "/v1/device/plans"))!.json() as { plans: DevicePlan[] }).plans,
  };
  return { plans, subscriptions, plan, served, call, device };
}

describe("the plans on this computer", () => {
  test("are its owner's, each told by its account and never by its quota", async () => {
    const { subscriptions, plans, plan, device } = computer();
    subscriptions.recordUsage(plan!.id, {
      utilization: 0.5, resetsAt: new Date(Date.now() + 3_600_000),
      windows: [{ minutes: 300, utilization: 0.5, resetsAt: new Date(Date.now() + 3_600_000) }],
    });
    subscriptions.markUnavailable(plan!.id, new Date(Date.now() + 3_600_000), "limit");

    const [reported, ...others] = await device.plans();
    expect(others).toEqual([]);
    expect(reported).toEqual({
      id: plan!.id, provider: "anthropic_claude_code", name: plan!.name, label: null, account_email: "ada@example.com",
      account_id: plan!.accountId, unavailable_until: null, needs_reconnect: false, last_used_at: null,
    });
    expect(plans.list()[0]).toMatchObject({ unavailable_until: expect.any(String), usage: [{ minutes: 300, utilization: 0.5 }] });
  });

  test("report a plan last used to the minute, and one whose sign-in was refused", async () => {
    const { subscriptions, plan, device } = computer();
    subscriptions.touch(plan!.id, new Date("2026-12-10T12:34:56Z"));
    subscriptions.markSignInRefused(plan!.id, new Date(Date.now() + 60_000), "refused", new Date());
    expect(await device.plans()).toMatchObject([{ last_used_at: "2026-12-10T12:34:00.000Z", needs_reconnect: true }]);
  });

  test("tell a ChatGPT sign-in from Codex's, and report it by the account it is bound to", async () => {
    const { subscriptions, plans, device } = computer();
    const gpt = subscriptions.connect(tokens({ provider: "openai_codex", accountId: "workspace" }), null)!;
    const codex = subscriptions.connect(tokens({ provider: "openai_codex", accountEmail: "other@example.com", refreshToken: "codex" }), null)!;
    const unknown = subscriptions.connect(tokens({ provider: "openai_codex", accountEmail: null }), null)!;
    const listed = plans.list();
    expect(listed.find((plan) => plan.id === gpt.id)).toMatchObject({ sign_in: "chatgpt", link_eligible: true });
    expect(listed.find((plan) => plan.id === codex.id)).toMatchObject({ sign_in: "codex", link_eligible: false });
    expect(listed.find((plan) => plan.id === unknown.id)).toMatchObject({ sign_in: "chatgpt", link_eligible: false });
    const reported = await device.plans();
    expect(reported.map((plan) => plan.id).filter((id) => id.startsWith("siwc_"))).toHaveLength(1);
    for (const plan of reported) {
      expect(plan).not.toHaveProperty("sign_in");
      expect(plan).not.toHaveProperty("link_eligible");
    }
  });
});

describe("a call on one plan", () => {
  const message = { model: "dari/model/anthropic/claude-sonnet-5-5" };

  test("is served on it without the caller's credentials", async () => {
    const { plan, served, call } = computer();
    const response = await call("POST", `/v1/device/plans/${plan!.id}/v1/messages?beta=true`, message, {
      authorization: "Bearer gw-key", "x-api-key": "gw-key", "x-dari-client": "claude_code",
    });
    expect(await response!.text()).toBe("served");
    expect(served).toHaveLength(1);
    expect(served[0]).toMatchObject({ url: "http://127.0.0.1/v1/messages?beta=true", plan: plan!.id, model: "anthropic/claude-sonnet-5-5", binding: undefined });
    expect(JSON.parse(served[0]!.body)).toEqual(message);
    expect(served[0]!.headers.get("x-dari-client")).toBe("claude_code");
    expect(served[0]!.headers.has("authorization")).toBe(false);
    expect(served[0]!.headers.has("x-api-key")).toBe(false);
  });

  test("serves a ChatGPT sign-in only by the account it is bound to", async () => {
    const { subscriptions, served, call, device } = computer();
    const gpt = subscriptions.connect(tokens({ provider: "openai_codex", accountId: "workspace" }), null)!;
    const binding = (await device.plans()).find((plan) => plan.id.startsWith("siwc_"))!.id;
    const body = { model: "dari/model/openai/gpt-5.6-sol" };
    expect((await call("POST", `/v1/device/plans/${gpt.id}/v1/responses`, body))!.status).toBe(403);
    expect((await call("POST", `/v1/device/plans/siwc_${"0".repeat(64)}/v1/responses`, body))!.status).toBe(403);
    expect(served).toEqual([]);
    expect((await call("POST", `/v1/device/plans/${binding}/v1/responses`, body))!.status).toBe(200);
    expect(served).toMatchObject([{ plan: gpt.id, model: "openai/gpt-5.6-sol", binding }]);
  });
});

test("signs out of the owner's plans only, and answers without quotas", async () => {
  const { subscriptions, plan, call } = computer({
    // The subscription API removes a plan by its name, as the CLI does.
    manage: async (request) => {
      const { pathname, search } = new URL(request.url);
      return Response.json({ usage: { utilization: 1 }, model_holds: [], unavailable_until: "private", called: `${request.method} ${pathname}${search}` });
    },
  });
  expect(await (await call("DELETE", `/v1/device/plans/${plan!.id}`))!.json()).toEqual({
    called: `DELETE /v1/organizations/current/credentials/${plan!.name}?scope=user`,
  });
  // Another user's plan is not this computer's to remove.
  expect((await call("DELETE", `/v1/device/plans/${subscriptions.owned("lu_pat")[0]!.id}`))!.status).toBe(404);
  expect((await call("DELETE", "/v1/device/plans/nope"))!.status).toBe(404);
});

describe("a sign-in started by another program", () => {
  // A ChatGPT sign-in as the subscription API starts it: the browser comes back to a loopback port.
  function chatgptSignIn(callbackPort: number) {
    const completions: unknown[] = [];
    let connected = false;
    const manage: DevicePlansOptions["manage"] = async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/oauth/sessions")) {
        const redirect = `http://127.0.0.1:${callbackPort}/auth/callback`;
        return Response.json({
          provider: "openai_codex",
          session_token: "sess_1",
          authorization_url: `https://auth.openai.com/authorize?redirect_uri=${encodeURIComponent(redirect)}&state=s`,
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          user_code: null,
        }, { status: 201 });
      }
      completions.push(await request.json());
      connected = true;
      return Response.json({ id: "cred_1", name: "OPENAI_CODEX_OAUTH_TOKEN" });
    };
    return { manage, completions, connected: () => connected };
  }

  async function freePort(): Promise<number> {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    return port;
  }

  test("opens the browser here, and finishes when the browser returns", async () => {
    const port = await freePort();
    const signIn = chatgptSignIn(port);
    const opened: string[] = [];
    const { device, subscriptions } = computer({ manage: signIn.manage, openBrowser: (url) => opened.push(url) });
    const complete = async (id: string, authorizationResponse = "") => {
      device.send(id, "/v1/device/sign-ins/complete", { session_token: "sess_1", authorization_response: authorizationResponse });
      return await device.answer(id);
    };

    device.send("start", "/v1/device/sign-ins", { provider: "openai_codex" });
    const started = await device.answer("start");
    expect(started.status).toBe(201);
    expect(opened).toEqual([JSON.parse(started.body).authorization_url]);

    // Nothing to report until the user finishes at the provider.
    expect((await complete("wait")).status).toBe(202);

    subscriptions.connect(tokens({ provider: "openai_codex", accessToken: "chatgpt", refreshToken: "siwc:app:r", accountId: "acct_1" }), null);
    const landed = await fetch(`http://127.0.0.1:${port}/auth/callback?code=abc&state=s`);
    expect(landed.status).toBe(200);
    expect(await landed.text()).toContain("You are connected");
    expect(signIn.completions).toEqual([{
      session_token: "sess_1",
      authorization_response: `http://127.0.0.1:${port}/auth/callback?code=abc&state=s`,
    }]);

    // With the account's own id, so hosted Dari knows it on the user's other computers.
    expect((await device.plans()).find((plan) => plan.provider === "openai_codex")).toMatchObject({ account_id: "acct_1" });
    expect(JSON.parse((await complete("done")).body)).toMatchObject({ id: "cred_1" });

    // The tab refreshed, and the popup asking again: still connected, and the
    // spent sign-in is not run a second time.
    expect(await (await fetch(`http://127.0.0.1:${port}/auth/callback?code=abc&state=s`)).text()).toContain("You are connected");
    expect(JSON.parse((await complete("again")).body)).toMatchObject({ id: "cred_1" });
    expect(signIn.completions).toHaveLength(1);
  });

  test("a second sign-in takes the callback port from the first, and finishes there", async () => {
    const port = await freePort();
    let sessions = 0;
    const completed: string[] = [];
    const opened: string[] = [];
    const { device } = computer({
      openBrowser: (url) => opened.push(url),
      manage: async (request) => {
        if (new URL(request.url).pathname.endsWith("/oauth/sessions")) {
          sessions += 1;
          const redirect = `http://127.0.0.1:${port}/auth/callback`;
          return Response.json({ session_token: `sess_${sessions}`, authorization_url: `https://auth.openai.com/authorize?redirect_uri=${encodeURIComponent(redirect)}`, user_code: null, expires_at: new Date(Date.now() + 60_000).toISOString() }, { status: 201 });
        }
        completed.push((await request.json() as { session_token: string }).session_token);
        return Response.json({ id: "cred_5", name: "OPENAI_CODEX_OAUTH_TOKEN" });
      },
    });
    for (const id of ["one", "two"]) {
      device.send(id, "/v1/device/sign-ins", { provider: "openai_codex" });
      expect((await device.answer(id)).status).toBe(201);
    }
    expect(opened).toHaveLength(2);
    expect((await fetch(`http://127.0.0.1:${port}/auth/callback?code=abc`)).status).toBe(200);
    expect(completed).toEqual(["sess_2"]);
    // The first sign-in's browser has nowhere to return: an ask is told to start again.
    device.send("first", "/v1/device/sign-ins/complete", { session_token: "sess_1", authorization_response: "" });
    const first = await device.answer("first");
    expect(first.status).toBe(400);
    expect(first.body).toContain("Start again");
  });

  test("a declined sign-in is told to the next ask, and the port is free for another at once", async () => {
    const port = await freePort();
    let sessions = 0;
    const { device } = computer({
      manage: async (request) => {
        if (new URL(request.url).pathname.endsWith("/oauth/sessions")) {
          sessions += 1;
          const redirect = `http://127.0.0.1:${port}/auth/callback`;
          return Response.json({ session_token: `sess_${sessions}`, authorization_url: `https://auth.openai.com/authorize?redirect_uri=${encodeURIComponent(redirect)}`, user_code: null, expires_at: new Date(Date.now() + 60_000).toISOString() }, { status: 201 });
        }
        const body = await request.json() as { session_token: string; authorization_response: string };
        return body.authorization_response.includes("error=")
          ? Response.json({ detail: "ChatGPT did not connect: access_denied. Start again." }, { status: 400 })
          : Response.json({ id: "cred_6", name: "OPENAI_CODEX_OAUTH_TOKEN" });
      },
    });
    const start = async (id: string) => {
      device.send(id, "/v1/device/sign-ins", { provider: "openai_codex" });
      return (await device.answer(id)).status;
    };
    const ask = async (id: string, session: string) => {
      device.send(id, "/v1/device/sign-ins/complete", { session_token: session, authorization_response: "" });
      return await device.answer(id);
    };
    expect(await start("one")).toBe(201);
    expect((await fetch(`http://127.0.0.1:${port}/auth/callback?error=access_denied`)).status).toBe(400);
    const declined = await ask("why", "sess_1");
    expect(declined.status).toBe(400);
    expect(declined.body).toContain("access_denied");

    // Connected, a sign-in's port serves the next one without a wait.
    expect(await start("two")).toBe(201);
    expect((await fetch(`http://127.0.0.1:${port}/auth/callback?code=abc`)).status).toBe(200);
    expect(await start("three")).toBe(201);
    expect((await ask("done", "sess_2")).status).toBe(200);
  });

  test("an ask while the browser's return is being finished gets the plan, even as a newer sign-in starts", async () => {
    const port = await freePort();
    let sessions = 0;
    const { device } = computer({
      manage: async (request) => {
        if (new URL(request.url).pathname.endsWith("/oauth/sessions")) {
          sessions += 1;
          const redirect = `http://127.0.0.1:${port}/auth/callback`;
          return Response.json({ session_token: `sess_${sessions}`, authorization_url: `https://auth.openai.com/authorize?redirect_uri=${encodeURIComponent(redirect)}`, user_code: null, expires_at: new Date(Date.now() + 60_000).toISOString() }, { status: 201 });
        }
        // The provider takes a moment to exchange the code.
        await Bun.sleep(150);
        return Response.json({ id: "cred_7", name: "OPENAI_CODEX_OAUTH_TOKEN" });
      },
    });
    device.send("one", "/v1/device/sign-ins", { provider: "openai_codex" });
    await device.answer("one");
    const landed = fetch(`http://127.0.0.1:${port}/auth/callback?code=abc`);
    await Bun.sleep(30);
    // Mid-exchange: a newer sign-in starts, and the popup asks about the first.
    device.send("two", "/v1/device/sign-ins", { provider: "openai_codex" });
    device.send("ask", "/v1/device/sign-ins/complete", { session_token: "sess_1", authorization_response: "" });
    const asked = await device.answer("ask");
    expect(asked.status).toBe(200);
    expect(JSON.parse(asked.body)).toMatchObject({ id: "cred_7" });
    expect((await landed).status).toBe(200);
    expect((await device.answer("two")).status).toBe(201);
  });

  test("of sign-ins started at once, the last has the port and the others say to start again", async () => {
    const port = await freePort();
    let sessions = 0;
    const { device } = computer({
      manage: async (request) => {
        if (new URL(request.url).pathname.endsWith("/oauth/sessions")) {
          sessions += 1;
          const redirect = `http://127.0.0.1:${port}/auth/callback`;
          return Response.json({ session_token: `sess_${sessions}`, authorization_url: `https://auth.openai.com/authorize?redirect_uri=${encodeURIComponent(redirect)}`, user_code: null, expires_at: new Date(Date.now() + 60_000).toISOString() }, { status: 201 });
        }
        return Response.json({ id: "cred_8", name: "OPENAI_CODEX_OAUTH_TOKEN" });
      },
    });
    for (const id of ["a", "b", "c"]) device.send(id, "/v1/device/sign-ins", { provider: "openai_codex" });
    const started = await Promise.all(["a", "b", "c"].map((id) => device.answer(id)));
    expect(started.map((answer) => answer.status)).toEqual([201, 201, 201]);
    const ask = async (id: string, session: string) => {
      device.send(id, "/v1/device/sign-ins/complete", { session_token: session, authorization_response: "" });
      return (await device.answer(id)).status;
    };
    expect([await ask("q1", "sess_1"), await ask("q2", "sess_2"), await ask("q3", "sess_3")]).toEqual([400, 400, 202]);
    expect((await fetch(`http://127.0.0.1:${port}/auth/callback?code=abc`)).status).toBe(200);
    expect(await ask("q4", "sess_3")).toBe(200);
  });

  test("refuses a sign-in whose callback port another program holds, and opens nothing", async () => {
    const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    stops.push(() => taken.stop(true));
    const opened: string[] = [];
    const { device } = computer({ manage: chatgptSignIn(taken.port!).manage, openBrowser: (url) => opened.push(url) });

    device.send("start", "/v1/device/sign-ins", { provider: "openai_codex" });
    const started = await device.answer("start");
    expect(started.status).toBe(409);
    expect(started.body).toContain(`port ${taken.port}`);
    expect(opened).toEqual([]);
  });

  test("two asks at once for a pasted sign-in share one answer", async () => {
    let completions = 0;
    const { device } = computer({
      manage: async (request) => {
        if (new URL(request.url).pathname.endsWith("/oauth/sessions")) {
          return Response.json({ session_token: "sess_4", authorization_url: "https://claude.ai/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Fcallback", user_code: null, expires_at: new Date(Date.now() + 60_000).toISOString() }, { status: 201 });
        }
        completions += 1;
        await Bun.sleep(50);
        return completions === 1
          ? Response.json({ id: "cred_4", name: "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN" })
          : Response.json({ detail: "Invalid subscription authorization session." }, { status: 400 });
      },
    });
    device.send("start", "/v1/device/sign-ins", { provider: "anthropic_claude_code" });
    await device.answer("start");
    for (const id of ["a", "b"]) {
      device.send(id, "/v1/device/sign-ins/complete", { session_token: "sess_4", authorization_response: "code#state" });
    }
    const [first, second] = await Promise.all([device.answer("a"), device.answer("b")]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(second.body).toBe(first.body);
    expect(completions).toBe(1);
  });

  test("takes a pasted response in place of the browser", async () => {
    const port = await freePort();
    const signIn = chatgptSignIn(port);
    const { device } = computer({ manage: signIn.manage, openBrowser: () => {} });

    device.send("start", "/v1/device/sign-ins", { provider: "openai_codex" });
    await device.answer("start");
    device.send("paste", "/v1/device/sign-ins/complete", {
      session_token: "sess_1",
      authorization_response: "http://127.0.0.1:1455/auth/callback?code=pasted&state=s",
    });

    expect((await device.answer("paste")).status).toBe(200);
    expect(signIn.completions).toHaveLength(1);
    // The browser can no longer finish it.
    await expect(fetch(`http://127.0.0.1:${port}/auth/callback?code=late`)).rejects.toThrow();
  });

  test("leaves a sign-in with no loopback callback to the user", async () => {
    const opened: string[] = [];
    const { device } = computer({
      openBrowser: (url) => opened.push(url),
      manage: async () => Response.json({
        provider: "anthropic_claude_code",
        session_token: "sess_2",
        authorization_url: "https://claude.ai/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Fcallback",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        user_code: null,
      }, { status: 201 }),
    });

    device.send("start", "/v1/device/sign-ins", { provider: "anthropic_claude_code" });
    expect((await device.answer("start")).status).toBe(201);
    expect(opened).toEqual([]);
  });

  // A provider that shows a code: asked while the user has not approved, the
  // computer says it is still waiting, then answers with the plan, and gives
  // that same answer to whoever asks again.
  test("a code sign-in waits for approval, then answers the same to every ask", async () => {
    let asks = 0;
    const { device } = computer({
      manage: async (request) => {
        if (new URL(request.url).pathname.endsWith("/oauth/sessions")) {
          return Response.json({ session_token: "sess_3", authorization_url: "https://accounts.x.ai/device", user_code: "ABCD-1234", expires_at: new Date(Date.now() + 60_000).toISOString() }, { status: 201 });
        }
        asks += 1;
        if (asks === 1) return Response.json({ detail: XAI_APPROVAL_PENDING }, { status: 400 });
        if (asks === 2) return Response.json({ id: "cred_3", name: "XAI_GROK_OAUTH_TOKEN" });
        return Response.json({ detail: "Invalid subscription authorization session." }, { status: 400 });
      },
    });
    device.send("start", "/v1/device/sign-ins", { provider: "xai_grok" });
    expect((await device.answer("start")).status).toBe(201);

    const complete = async (id: string) => {
      device.send(id, "/v1/device/sign-ins/complete", { session_token: "sess_3", authorization_response: "" });
      return await device.answer(id);
    };
    expect((await complete("c1")).status).toBe(202);
    const done = await complete("c2");
    expect(done.status).toBe(200);
    const again = await complete("c3");
    expect(again.status).toBe(200);
    expect(again.body).toBe(done.body);
  });

  // What hosted Dari asks for a ChatGPT plan, against the real subscription
  // API: Sign in with ChatGPT, which has no code and returns to this computer.
  test("a ChatGPT sign-in hosted Dari starts is Sign in with ChatGPT, opened here", async () => {
    const opened: string[] = [];
    const store = new SubscriptionStore(new Database(":memory:"));
    const { device } = computer({
      openBrowser: (url) => opened.push(url),
      manage: (request) => handleSubscriptionRequest(request, { store, fetch: fakeFetch([]), baseUrls: {} }),
    });

    device.send("start", "/v1/device/sign-ins", { provider: "openai_codex", sign_in: "chatgpt" });
    const started = await device.answer("start");
    expect(started.status).toBe(201);
    const session = JSON.parse(started.body) as { session_token: string; authorization_url: string; user_code: string | null };
    expect(session.user_code).toBeNull();
    expect(new URL(session.authorization_url).searchParams.get("redirect_uri")).toStartWith("http://127.0.0.1:");
    expect(opened).toEqual([session.authorization_url]);

    const ask = (id: string, response: string) => {
      device.send(id, "/v1/device/sign-ins/complete", { session_token: session.session_token, authorization_response: response });
      return device.answer(id);
    };
    expect((await ask("wait", "")).status).toBe(202);
    // A response the provider did not send ends the wait, and frees the port.
    expect((await ask("bad", "http://127.0.0.1:1455/auth/callback?error=access_denied&state=x")).status).toBeGreaterThanOrEqual(400);
  });

  // An account the computer already holds (connected with the CLI, say) is
  // the plan the sign-in wanted: it answers with that plan, however often it
  // is asked, and never as a refusal that leaves a spent session behind.
  test("a sign-in for an account already on the computer answers with that plan", async () => {
    const store = new SubscriptionStore(new Database(":memory:"));
    const mine = store.connect(tokens({ provider: "anthropic_claude_code", accountEmail: "ada@example.com" }), null)!;
    const fetch = fakeFetch([
      jsonResponse({ access_token: "sk-ant-oat01-new", refresh_token: "r", expires_in: 3600, account: { email_address: "ada@example.com" } }),
      jsonResponse({}),
      jsonResponse({}),
    ]);
    const { device } = computer({ subscriptions: store, manage: (request) => handleSubscriptionRequest(request, { store, fetch, baseUrls: {} }) });
    device.send("start", "/v1/device/sign-ins", { provider: "anthropic_claude_code" });
    const session = JSON.parse((await device.answer("start")).body) as { session_token: string; authorization_url: string };
    const state = new URL(session.authorization_url).searchParams.get("state");
    const ask = async (id: string) => {
      device.send(id, "/v1/device/sign-ins/complete", { session_token: session.session_token, authorization_response: `code#${state}` });
      return await device.answer(id);
    };
    for (const id of ["first", "again"]) {
      const answer = await ask(id);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toMatchObject({ id: mine.id, oauth_provider: "anthropic_claude_code" });
    }
    expect(store.list("anthropic_claude_code")).toHaveLength(1);
  });

  test("keeps limits out of a duplicate sign-in reply", async () => {
    const { device } = computer({ manage: async () => Response.json({
      detail: "Already connected", connected: { name: "work", usage: { utilization: 1 }, unavailable_until: "private" },
    }, { status: 409 }) });
    device.send("duplicate", "/v1/device/sign-ins/complete", { session_token: "s" });
    const answer = await device.answer("duplicate");
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ name: "work" });
  });
});
