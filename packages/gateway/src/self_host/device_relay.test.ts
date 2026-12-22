import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { DEVICE_PLAN_HEADER } from "../link/device_attempt.js";
import { DeviceRelay, type DeviceRelayOptions } from "./device_relay.js";
import { fakeRelay } from "./device_relay_test_support.js";
import { handleSubscriptionRequest, SubscriptionStore, XAI_APPROVAL_PENDING } from "./subscriptions/index.js";
import { fakeFetch, jsonResponse, tokens } from "./subscriptions/test_support.js";

const FAST = { pingMs: 20, deadMs: 5_000, plansMs: 20, backoffMinMs: 10, backoffMaxMs: 40 };

const stops: Array<() => unknown> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

// A computer on a fake relay, with its owner's plan and a plan another user
// connected, of which only the first is the computer's to offer.
function computer(overrides: Partial<DeviceRelayOptions> = {}, relay = fakeRelay()) {
  const subscriptions = new SubscriptionStore(new Database(":memory:"));
  const plan = subscriptions.connect(tokens({ accountEmail: "ada@example.com" }), null)!;
  subscriptions.connect(tokens({ provider: "anthropic_claude_code", accessToken: "other", accountEmail: "pat@example.com" }), null, new Date(), "lu_pat");
  const served: Array<{ method: string; url: string; headers: Headers; body: string; signal: AbortSignal; plan: string; model: string }> = [];
  const device = new DeviceRelay({
    relay: { url: relay.url, credential: "ldv_secret" },
    gateway: { id: "gw_ada", name: "Ada’s MacBook", version: "1.2.3" },
    subscriptions,
    serve: async (request, plan, model) => {
      served.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: await request.text(),
        signal: request.signal,
        plan, model,
      });
      return new Response("served", { headers: { "content-type": "text/plain;charset=utf-8", "x-codex-primary-used-percent": "42", "anthropic-ratelimit-unified-reset": "123", "retry-after": "99" } });
    },
    manage: async () => null,
    openBrowser: () => {},
    timing: FAST,
    ...overrides,
  });
  device.start();
  stops.push(() => device.stop(), () => relay.stop());
  return { relay, device, subscriptions, plan, served };
}

describe("a computer on the relay", () => {
  test("local status distinguishes ChatGPT sign-ins without changing relay metadata", async () => {
    const { relay, subscriptions, device } = computer();
    const gpt = subscriptions.connect(tokens({ provider: "openai_codex", accountId: "workspace" }), null)!;
    const codex = subscriptions.connect(tokens({ provider: "openai_codex", accountEmail: "other@example.com", refreshToken: "codex" }), null)!;
    const unknown = subscriptions.connect(tokens({ provider: "openai_codex", accountEmail: null }), null)!;
    const plans = device.status().plans;
    expect(plans.find(p => p.id === gpt.id)).toMatchObject({ sign_in: "chatgpt", link_eligible: true });
    expect(plans.find(p => p.id === codex.id)).toMatchObject({ sign_in: "codex", link_eligible: false });
    expect(plans.find(p => p.id === unknown.id)).toMatchObject({ sign_in: "chatgpt", link_eligible: false });
    await relay.until(() => relay.plans()?.some(p => String(p.id).startsWith("siwc_")));
    for (const plan of relay.plans()!) {
      expect(plan).not.toHaveProperty("sign_in");
      expect(plan).not.toHaveProperty("link_eligible");
    }
  });

  test("introduces itself and reports the plans that live on it, never another user's", async () => {
    const { relay, plan } = computer();
    const plans = await relay.until(() => relay.plans());

    expect(relay.handshakes[0]?.get("authorization")).toBe("Bearer ldv_secret");
    expect(relay.handshakes[0]?.get("x-dari-gateway-id")).toBe("gw_ada");
    expect(decodeURIComponent(relay.handshakes[0]?.get("x-dari-gateway-name") ?? "")).toBe("Ada’s MacBook");
    expect(relay.handshakes[0]?.get("x-dari-gateway-version")).toBe("1.2.3");
    expect(plans).toEqual([{
      id: plan.id,
      provider: "anthropic_claude_code",
      name: plan.name,
      label: null,
      account_email: "ada@example.com",
      account_id: null,
      unavailable_until: null,
      needs_reconnect: false,
      last_used_at: null,
    }]);
  });

  test("reports a plan that changes, once, and keeps the connection alive", async () => {
    const { relay, subscriptions, plan } = computer();
    await relay.until(() => relay.plans());
    const before = relay.frames.filter((frame) => frame.type === "plans").length;

    subscriptions.rename(plan.name, "Work");
    await relay.until(() => relay.plans()?.[0]?.label === "Work");
    await relay.until(() => relay.frames.some((frame) => frame.type === "ping"));

    expect(relay.frames.filter((frame) => frame.type === "plans").length).toBe(before + 1);
  });

  test("reports when a plan last served, to the minute", async () => {
    const { relay, subscriptions, plan } = computer();
    await relay.until(() => relay.plans());

    subscriptions.touch(plan.id, new Date("2026-12-05T18:42:37.250Z"));
    await relay.until(() => relay.plans()?.[0]?.last_used_at !== null);

    expect(relay.plans()?.[0]?.last_used_at).toBe("2026-12-05T18:42:00.000Z");
  });

  test("quotas and holds stay on loopback, even on a later plans frame", async () => {
    const { device, relay, subscriptions, plan } = computer();
    await relay.until(() => relay.plans());
    const observedAt = new Date();
    const resetsAt = new Date(observedAt.getTime() + 3_600_000);
    subscriptions.recordUsage(plan.id, { utilization: 0.4, resetsAt, windows: [
      { minutes: 10080, utilization: 0.4, resetsAt, modelFamily: "fable" },
    ] }, observedAt);
    subscriptions.holdModel(plan.id, "anthropic/claude-fable-5", resetsAt, "limit", observedAt);
    subscriptions.markUnavailable(plan.id, resetsAt, "limit", observedAt);
    subscriptions.rename(plan.name, "Work");
    await relay.until(() => relay.plans()?.[0]?.label === "Work");
    expect(device.status().plans[0]).toMatchObject({
      usage: [expect.objectContaining({ label: "Claude Fable Weekly", observed_at: observedAt.toISOString() })],
      model_holds: [expect.objectContaining({ model: "anthropic/claude-fable-5" })],
      unavailable_until: resetsAt.toISOString(),
    });
    const reported = relay.plans()![0]!;
    for (const key of ["usage", "usage_observed_at", "model_holds"]) expect(reported).not.toHaveProperty(key);
    expect(reported.unavailable_until).toBeNull();
  });

  test("reports a plan whose sign-in the provider refused as needing to reconnect", async () => {
    const { relay, plan, subscriptions } = computer();
    await relay.until(() => relay.plans());
    expect(relay.plans()?.[0]).toMatchObject({ needs_reconnect: false });

    subscriptions.markSignInRefused(plan.id, new Date(Date.now() + 600_000), "Sign in again.");
    await relay.until(() => relay.plans()?.[0]?.needs_reconnect === true);
    expect(relay.plans()?.[0]).toMatchObject({ needs_reconnect: true, unavailable_until: null });
  });

  test("reconnects with the same credential after the relay drops it, and stops when it is revoked", async () => {
    const { relay, device } = computer();
    await relay.until(() => relay.plans());

    relay.close(1012);
    await relay.until(() => relay.handshakes.length === 2 && relay.connected());
    expect(relay.handshakes[1]?.get("authorization")).toBe("Bearer ldv_secret");
    expect(device.status().relay).toBe("connected");

    relay.close(4001);
    await relay.until(() => device.status().relay === "refused");
    await Bun.sleep(150);
    expect(relay.handshakes.length).toBe(2);
  });

  test("waits its longest before reconnecting after another connection takes the computer", async () => {
    const { relay } = computer({ timing: { ...FAST, backoffMaxMs: 400 } });
    await relay.until(() => relay.plans());

    relay.close(4002);
    await Bun.sleep(150);
    expect(relay.handshakes.length).toBe(1);
    await relay.until(() => relay.handshakes.length === 2);
  });

  test("keeps trying while the relay is down", async () => {
    const { relay, device } = computer();
    await relay.until(() => relay.plans());
    relay.refuse(503);
    relay.close(1012);
    await relay.until(() => relay.handshakes.length >= 3);
    expect(device.status().relay).toBe("connecting");

    relay.refuse(null);
    await relay.until(() => device.status().relay === "connected");
  });

  test("answers the menu bar app with what this computer serves", async () => {
    const { relay, device, plan } = computer();
    await relay.until(() => relay.plans());

    expect(device.status()).toEqual({
      relay: "connected",
      device: { id: "gw_ada", name: "Ada’s MacBook" },
      plans: [{
        id: plan.id,
        provider: "anthropic_claude_code",
        name: plan.name,
        label: null,
        account_email: "ada@example.com",
        account_id: null,
        unavailable_until: null,
        needs_reconnect: false,
        model_holds: [],
        usage: [],
        usage_observed_at: null,
        last_used_at: null,
      }],
      serving: { active: 0 },
      apps: [],
    });
  });

  test("asks where the relay is before each connection, and keeps asking until it is told", async () => {
    let asked = 0;
    const relay = fakeRelay();
    stops.push(() => relay.stop());
    const { device } = computer({
      relay: {
        url: async () => {
          asked += 1;
          if (asked === 1) throw new Error("hosted Dari is down");
          return relay.url.replace("ws://", "http://");
        },
        credential: "dari_key",
      },
      userEmail: "ada@example.com",
    });

    await relay.until(() => relay.plans());
    expect(asked).toBe(2);
    expect(relay.handshakes[0]?.get("authorization")).toBe("Bearer dari_key");
    expect(device.status()).toMatchObject({ relay: "connected", user_email: "ada@example.com" });
  });

  test("with no relay, serves nothing and says it is off", () => {
    const { device } = computer({ relay: null });
    expect(device.status().relay).toBe("off");
  });
});

describe("a relayed request", () => {
  test("keeps limits out of a duplicate sign-in reply", async () => {
    const { relay } = computer({ manage: async () => Response.json({
      detail: "Already connected", connected: { name: "work", usage: { utilization: 1 }, unavailable_until: "private" },
    }, { status: 409 }) });
    await relay.until(() => relay.plans());
    relay.send(relay.request("duplicate", "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: "s" }));
    const answer = await relay.answer("duplicate");
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ name: "work" });
  });

  test("is served in process on its plan, and its answer streams back", async () => {
    const { relay, served, plan } = computer();
    await relay.until(() => relay.plans());

    relay.send(relay.inference("r1", "/v1/responses", {
      "X-Dari-Device-Plan": plan.id,
      "Content-Type": "application/json",
      Authorization: "Bearer relay-secret",
      "X-Api-Key": "relay-secret",
      "X-Dari-Client": "codex",
    }, { model: "dari/model/openai/gpt-5.5" }));
    const answer = await relay.answer("r1");

    expect(answer).toMatchObject({ status: 200, body: "served" });
    expect(relay.frames.find(frame => frame.type === "response" && frame.id === "r1")?.headers).toEqual({ "content-type": "text/plain;charset=utf-8" });
    expect(served).toHaveLength(1);
    expect(served[0]!.method).toBe("POST");
    expect(new URL(served[0]!.url).pathname).toBe("/v1/responses");
    expect(JSON.parse(served[0]!.body)).toEqual({ model: "dari/model/openai/gpt-5.5" });
    expect(served[0]!.headers.get("x-dari-client")).toBe("codex");
    // The relay's own credential never reaches the gateway; the request is the plan's.
    expect(served[0]!.plan).toBe(plan.id);
    expect(served[0]!.model).toBe("openai/gpt-5.5");
    expect(served[0]!.headers.get("authorization")).toBeNull();
    expect(served[0]!.headers.get("x-api-key")).toBeNull();
    expect(served[0]!.headers.get("x-dari-device-plan")).toBeNull();
  });

  test("names its plan, and may make only the calls a plan serves", async () => {
    const { relay, served, plan } = computer();
    await relay.until(() => relay.plans());

    relay.send(relay.request("no-plan", "POST", "/v1/messages", {}, {}));
    expect((await relay.answer("no-plan")).status).toBe(400);
    for (const [id, method, path] of [
      ["models", "GET", "/v1/models"],
      ["keys", "GET", "/v1/organizations/current/credentials"],
      ["status", "GET", "/v1/device/status"],
      ["grants", "POST", "/v1/link/token"],
      ["get", "GET", "/v1/responses"],
    ] as const) {
      relay.send(relay.request(id, method, path, { "X-Dari-Device-Plan": plan.id }));
      expect((await relay.answer(id)).status).toBe(403);
    }
    expect(served).toEqual([]);
  });

  test("refuses missing, stale, or out-of-scope attempts before serving", async () => {
    const { relay, plan, served } = computer();
    await relay.until(() => relay.plans());
    const headers = { "x-dari-device-plan": plan.id };
    const path = "/v1/messages";
    const message = { model: "dari/model/anthropic/claude-sonnet-5-5", max_tokens: 16 };
    const frame = relay.inference("original", path, headers, message);
    const key = "x-dari-device-attempt";
    const attempt = JSON.parse(Buffer.from(frame.headers[key]!, "base64url").toString());
    for (const [id, patch] of Object.entries({ expired: { expires: 1 }, owner: { owner: "device" },
      device: { device: "other" }, plan: { plan: "other" }, model: { model: "openai/gpt-5.5" } })) {
      const encoded = Buffer.from(JSON.stringify({ ...attempt, ...patch })).toString("base64url");
      relay.send({ ...frame, id, headers: { ...headers, [key]: encoded } });
      expect((await relay.answer(id)).status).toBe(403);
    }
    for (const invalid of [
      relay.request("missing", "POST", path, headers, message),
      relay.request("limits", "POST", path, frame.headers, { ...message, max_tokens: 1024 }),
      { ...frame, id: "path", path: "/v1/responses" },
    ]) {
      relay.send(invalid);
      expect((await relay.answer(invalid.id)).status).toBe(403);
    }
    expect(served).toEqual([]);
  });

  test("is aborted when the relay cancels it", async () => {
    let signal: AbortSignal | undefined;
    const { relay, plan, device } = computer({
      serve: async (request) => {
        signal = request.signal;
        await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
        return new Response("late");
      },
    });
    await relay.until(() => relay.plans());

    const frame = relay.inference("slow", "/v1/messages", { "X-Dari-Device-Plan": plan.id });
    relay.send(frame);
    await relay.until(() => device.status().serving.active === 1);
    relay.send({ type: "cancel", id: "slow" });

    await relay.until(() => signal?.aborted === true);
    await relay.until(() => device.status().serving.active === 0);
    expect(device.status().serving.last_at).toBeString();
    relay.send({ ...frame, id: "after-cancel" });
    expect((await relay.answer("after-cancel")).status).toBe(403);
  });

  test("cancellation closes a stalled response without waiting for another token", async () => {
    let cancelled = false;
    const { relay, plan, device } = computer({
      serve: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } })),
    });
    await relay.until(() => relay.plans());
    relay.send(relay.inference("stall", "/v1/messages", { "X-Dari-Device-Plan": plan.id }));
    await relay.until(() => relay.frames.some(frame => frame.type === "response" && frame.id === "stall"));
    relay.send({ type: "cancel", id: "stall" });
    await relay.until(() => cancelled && device.status().serving.active === 0);
  });

  test("reports a stream that broke part way", async () => {
    const { relay, plan } = computer({
      serve: async () => {
        let pulled = 0;
        return new Response(new ReadableStream({
          pull(controller) {
            if (pulled++ === 0) controller.enqueue(new TextEncoder().encode("part"));
            else controller.error(new Error("upstream reset"));
          },
        }));
      },
    });
    await relay.until(() => relay.plans());

    relay.send(relay.inference("broken", "/v1/messages", { "X-Dari-Device-Plan": plan.id }));
    expect(await relay.answer("broken")).toMatchObject({ status: 200, body: "part", error: "upstream reset" });
  });

  test("removes a plan on this computer, and reports what is left", async () => {
    const { relay, subscriptions, plan } = computer({
      manage: async (request) => {
        // The subscription API removes a plan by its name, as the CLI does.
        const { pathname, search } = new URL(request.url);
        return Response.json({ usage: { utilization: 1 }, model_holds: [], unavailable_until: "private", called: `${request.method} ${pathname}${search}` });
      },
    });
    await relay.until(() => relay.plans());

    relay.send(relay.request("rm", "DELETE", `/v1/subscriptions/${plan.id}?scope=user`, {}));
    expect(JSON.parse((await relay.answer("rm")).body)).toEqual({
      called: `DELETE /v1/organizations/current/credentials/${plan.name}?scope=user`,
    });

    // Another user's plan is not this computer's to remove.
    const other = subscriptions.owned("lu_pat")[0]!;
    relay.send(relay.request("rm2", "DELETE", `/v1/subscriptions/${other.id}?scope=user`, {}));
    expect((await relay.answer("rm2")).status).toBe(404);
    relay.send(relay.request("rm3", "DELETE", "/v1/subscriptions/nope?scope=user", {}));
    expect((await relay.answer("rm3")).status).toBe(404);
  });
});

describe("a sign-in over the relay", () => {
  // A ChatGPT sign-in as the subscription API starts it: the browser comes back to a loopback port.
  function chatgptSignIn(callbackPort: number) {
    const completions: unknown[] = [];
    let connected = false;
    const manage: DeviceRelayOptions["manage"] = async (request) => {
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

  test("opens the browser here, finishes when the browser returns, and tells the relay the plan", async () => {
    const port = await freePort();
    const signIn = chatgptSignIn(port);
    const opened: string[] = [];
    const { relay, subscriptions } = computer({ manage: signIn.manage, openBrowser: (url) => opened.push(url) });
    await relay.until(() => relay.plans());
    const complete = async (id: string, authorizationResponse = "") => {
      relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: "sess_1", authorization_response: authorizationResponse }));
      return await relay.answer(id);
    };

    relay.send(relay.request("start", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "openai_codex" }));
    const started = await relay.answer("start");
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

    // The relay hears of the new plan before it asks again, and the answer is the plan.
    await relay.until(() => relay.plans()?.some((plan) => plan.provider === "openai_codex"));
    // With the account's own id, so hosted Dari knows it on the user's other computers.
    expect(relay.plans()?.find((plan) => plan.provider === "openai_codex")).toMatchObject({ account_id: "acct_1" });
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
    const { relay } = computer({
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
    await relay.until(() => relay.plans());
    for (const id of ["one", "two"]) {
      relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "openai_codex" }));
      expect((await relay.answer(id)).status).toBe(201);
    }
    expect(opened).toHaveLength(2);
    expect((await fetch(`http://127.0.0.1:${port}/auth/callback?code=abc`)).status).toBe(200);
    expect(completed).toEqual(["sess_2"]);
    // The first sign-in's browser has nowhere to return: an ask is told to start again.
    relay.send(relay.request("first", "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: "sess_1", authorization_response: "" }));
    const first = await relay.answer("first");
    expect(first.status).toBe(400);
    expect(first.body).toContain("Start again");
  });

  test("a declined sign-in is told to the next ask, and the port is free for another at once", async () => {
    const port = await freePort();
    let sessions = 0;
    const { relay } = computer({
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
    await relay.until(() => relay.plans());
    const start = async (id: string) => {
      relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "openai_codex" }));
      return (await relay.answer(id)).status;
    };
    const ask = async (id: string, session: string) => {
      relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: session, authorization_response: "" }));
      return await relay.answer(id);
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
    const { relay } = computer({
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
    await relay.until(() => relay.plans());
    relay.send(relay.request("one", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "openai_codex" }));
    await relay.answer("one");
    const landed = fetch(`http://127.0.0.1:${port}/auth/callback?code=abc`);
    await Bun.sleep(30);
    // Mid-exchange: a newer sign-in starts, and the popup asks about the first.
    relay.send(relay.request("two", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "openai_codex" }));
    relay.send(relay.request("ask", "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: "sess_1", authorization_response: "" }));
    const asked = await relay.answer("ask");
    expect(asked.status).toBe(200);
    expect(JSON.parse(asked.body)).toMatchObject({ id: "cred_7" });
    expect((await landed).status).toBe(200);
    expect((await relay.answer("two")).status).toBe(201);
  });

  test("of sign-ins started at once, the last has the port and the others say to start again", async () => {
    const port = await freePort();
    let sessions = 0;
    const { relay } = computer({
      manage: async (request) => {
        if (new URL(request.url).pathname.endsWith("/oauth/sessions")) {
          sessions += 1;
          const redirect = `http://127.0.0.1:${port}/auth/callback`;
          return Response.json({ session_token: `sess_${sessions}`, authorization_url: `https://auth.openai.com/authorize?redirect_uri=${encodeURIComponent(redirect)}`, user_code: null, expires_at: new Date(Date.now() + 60_000).toISOString() }, { status: 201 });
        }
        return Response.json({ id: "cred_8", name: "OPENAI_CODEX_OAUTH_TOKEN" });
      },
    });
    await relay.until(() => relay.plans());
    for (const id of ["a", "b", "c"]) relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "openai_codex" }));
    const started = await Promise.all(["a", "b", "c"].map((id) => relay.answer(id)));
    expect(started.map((answer) => answer.status)).toEqual([201, 201, 201]);
    const ask = async (id: string, session: string) => {
      relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: session, authorization_response: "" }));
      return (await relay.answer(id)).status;
    };
    expect([await ask("q1", "sess_1"), await ask("q2", "sess_2"), await ask("q3", "sess_3")]).toEqual([400, 400, 202]);
    expect((await fetch(`http://127.0.0.1:${port}/auth/callback?code=abc`)).status).toBe(200);
    expect(await ask("q4", "sess_3")).toBe(200);
  });

  test("refuses a sign-in whose callback port another program holds, and opens nothing", async () => {
    const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    stops.push(() => taken.stop(true));
    const opened: string[] = [];
    const { relay } = computer({ manage: chatgptSignIn(taken.port!).manage, openBrowser: (url) => opened.push(url) });
    await relay.until(() => relay.plans());

    relay.send(relay.request("start", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "openai_codex" }));
    const started = await relay.answer("start");
    expect(started.status).toBe(409);
    expect(started.body).toContain(`port ${taken.port}`);
    expect(opened).toEqual([]);
  });

  test("two asks at once for a pasted sign-in share one answer", async () => {
    let completions = 0;
    const { relay } = computer({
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
    await relay.until(() => relay.plans());
    relay.send(relay.request("start", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "anthropic_claude_code" }));
    await relay.answer("start");
    for (const id of ["a", "b"]) {
      relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: "sess_4", authorization_response: "code#state" }));
    }
    const [first, second] = await Promise.all([relay.answer("a"), relay.answer("b")]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(second.body).toBe(first.body);
    expect(completions).toBe(1);
  });

  test("takes a pasted response in place of the browser", async () => {
    const port = await freePort();
    const signIn = chatgptSignIn(port);
    const { relay } = computer({ manage: signIn.manage, openBrowser: () => {} });
    await relay.until(() => relay.plans());

    relay.send(relay.request("start", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "openai_codex" }));
    await relay.answer("start");
    relay.send(relay.request("paste", "POST", "/v1/subscriptions/oauth/sessions/complete", {}, {
      session_token: "sess_1",
      authorization_response: "http://127.0.0.1:1455/auth/callback?code=pasted&state=s",
    }));

    expect((await relay.answer("paste")).status).toBe(200);
    expect(signIn.completions).toHaveLength(1);
    // The browser can no longer finish it.
    await expect(fetch(`http://127.0.0.1:${port}/auth/callback?code=late`)).rejects.toThrow();
  });

  test("leaves a sign-in with no loopback callback to the user", async () => {
    const opened: string[] = [];
    const { relay } = computer({
      openBrowser: (url) => opened.push(url),
      manage: async () => Response.json({
        provider: "anthropic_claude_code",
        session_token: "sess_2",
        authorization_url: "https://claude.ai/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Fcallback",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        user_code: null,
      }, { status: 201 }),
    });
    await relay.until(() => relay.plans());

    relay.send(relay.request("start", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "anthropic_claude_code" }));
    expect((await relay.answer("start")).status).toBe(201);
    expect(opened).toEqual([]);
  });

  // A provider that shows a code: asked while the user has not approved, the
  // computer says it is still waiting, then answers with the plan, and gives
  // that same answer to whoever asks again.
  test("a code sign-in waits for approval, then answers the same to every ask", async () => {
    let asks = 0;
    const { relay } = computer({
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
    await relay.until(() => relay.plans());
    relay.send(relay.request("start", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "xai_grok" }));
    expect((await relay.answer("start")).status).toBe(201);

    const complete = async (id: string) => {
      relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: "sess_3", authorization_response: "" }));
      return await relay.answer(id);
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
    const { relay } = computer({
      openBrowser: (url) => opened.push(url),
      manage: (request) => handleSubscriptionRequest(request, { store, fetch: fakeFetch([]), baseUrls: {} }),
    });
    await relay.until(() => relay.plans());

    relay.send(relay.request("start", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "openai_codex", sign_in: "chatgpt" }));
    const started = await relay.answer("start");
    expect(started.status).toBe(201);
    const session = JSON.parse(started.body) as { session_token: string; authorization_url: string; user_code: string | null };
    expect(session.user_code).toBeNull();
    expect(new URL(session.authorization_url).searchParams.get("redirect_uri")).toStartWith("http://127.0.0.1:");
    expect(opened).toEqual([session.authorization_url]);

    const ask = (id: string, response: string) => {
      relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: session.session_token, authorization_response: response }));
      return relay.answer(id);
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
    const { relay } = computer({ subscriptions: store, manage: (request) => handleSubscriptionRequest(request, { store, fetch, baseUrls: {} }) });
    await relay.until(() => relay.plans());
    relay.send(relay.request("start", "POST", "/v1/subscriptions/oauth/sessions", {}, { provider: "anthropic_claude_code" }));
    const session = JSON.parse((await relay.answer("start")).body) as { session_token: string; authorization_url: string };
    const state = new URL(session.authorization_url).searchParams.get("state");
    const ask = async (id: string) => {
      relay.send(relay.request(id, "POST", "/v1/subscriptions/oauth/sessions/complete", {}, { session_token: session.session_token, authorization_response: `code#${state}` }));
      return await relay.answer(id);
    };
    for (const id of ["first", "again"]) {
      const answer = await ask(id);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toMatchObject({ id: mine.id, oauth_provider: "anthropic_claude_code" });
    }
    expect(store.list("anthropic_claude_code")).toHaveLength(1);
  });
});

// Separate addresses let the test delay or refuse the destination while the
// source is still serving, without relying on which handshake happened last.
function movingComputer(serve: DeviceRelayOptions["serve"]) {
  const a = fakeRelay(), b = fakeRelay(), c = fakeRelay();
  let address = a.url;
  const { device } = computer({ relay: { url: async () => address, credential: "test" }, serve }, a);
  stops.push(() => b.stop(), () => c.stop());
  const move = (from: typeof a, to: typeof a) => {
    address = to.url;
    from.send({ type: "move" });
  };
  const call = (relay: typeof a, id: string) => relay.send(relay.inference(id, "/v1/messages", { "x-dari-device-plan": "plan" }));
  return { a, b, c, device, move, call };
}

test("a moving computer serves both sockets, promotes only on pong, and remembers the next move", async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let calls = 0;
  const { a, b, c, move, call, device } = movingComputer(async () => ++calls === 1
    ? new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(Buffer.from("one")); } }))
    : new Response("new"));
  await a.until(() => a.plans());
  expect(a.handshakes[0]?.get("x-dari-gateway-accepts")).toBe("move");
  call(a, "old");
  await a.until(() => a.frames.some(f => f.type === "data"));
  move(a, b);
  await b.until(() => b.frames.some(f => f.type === "ping"));
  b.close(1012);
  await b.until(() => b.handshakes.length === 2 && b.connected());
  expect(device.status().relay).toBe("connected");
  expect(a.frames.some(f => f.type === "moved")).toBe(false);
  call(a, "tail");
  expect((await a.answer("tail")).body).toBe("new");
  call(b, "early");
  expect((await b.answer("early")).body).toBe("new");
  move(b, c);
  b.send({ type: "pong" });
  await a.until(() => a.frames.some(f => f.type === "moved"));
  await c.until(() => c.frames.some(f => f.type === "ping"));
  c.send({ type: "pong" });
  await b.until(() => b.frames.some(f => f.type === "moved"));
  call(c, "current");
  expect((await c.answer("current")).body).toBe("new");
  stream.enqueue(Buffer.from("two"));
  stream.close();
  expect((await a.answer("old")).body).toBe("onetwo");
  expect([...b.frames, ...c.frames].some(f => f.id === "old")).toBe(false);
  expect(a.frames.some(f => f.id === "early" || f.id === "current")).toBe(false);
});

for (const code of [4001, 4002]) test(`retiring socket close ${code} aborts only the intended calls`, async () => {
  const signals: AbortSignal[] = [];
  const { a, b, move, call, device } = movingComputer(async request => {
    signals.push(request.signal);
    return new Response(new ReadableStream({ start(controller) { request.signal.addEventListener("abort", () => controller.close()); } }));
  });
  await a.until(() => a.plans());
  call(a, "old");
  move(a, b);
  await b.until(() => b.frames.some(f => f.type === "ping"));
  expect(device.connecting()).toBe(true);
  b.send({ type: "pong" });
  await a.until(() => a.frames.some(f => f.type === "moved"));
  expect(device.connecting()).toBe(false);
  call(b, "new");
  await b.until(() => device.status().serving.active === 2);
  a.close(code);
  await b.until(() => signals[0]?.aborted);
  expect(signals[1]?.aborted).toBe(code === 4001);
  expect(device.status().relay).toBe(code === 4001 ? "refused" : "connected");
  await Bun.sleep(FAST.backoffMaxMs * 2);
  expect(b.handshakes).toHaveLength(1);
});

test("a candidate finishes reconnecting if the primary closes before the pong", async () => {
  const { a, b, move, call, device } = movingComputer(async () => new Response("ok"));
  await a.until(() => a.plans());
  move(a, b);
  await b.until(() => b.frames.some(frame => frame.type === "ping"));
  a.close(1012);
  await b.until(() => device.status().relay === "connecting");
  b.send({ type: "pong" });
  await b.until(() => b.plans());
  call(b, "current");
  expect((await b.answer("current")).body).toBe("ok");
  await Bun.sleep(FAST.backoffMaxMs * 2);
  expect(b.handshakes).toHaveLength(1);
});

test("a move whose new socket never opens is given up, so the computer still reconnects when the old one closes", async () => {
  const a = fakeRelay(), b = fakeRelay();
  // Accepts the connection and never answers the WebSocket handshake.
  const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {}, close() {}, error() {} } });
  stops.push(() => b.stop(), () => silent.stop(true));
  let address = a.url;
  const { device } = computer({ relay: { url: async () => address, credential: "test" }, timing: { ...FAST, deadMs: 200 } }, a);
  await a.until(() => a.plans());
  address = `ws://127.0.0.1:${silent.port}`;
  a.send({ type: "move" });
  await Bun.sleep(50);
  address = b.url;
  a.close(1012);
  await b.until(() => b.plans());
  expect(device.status().relay).toBe("connected");
});

test("a gateway another one replaces finishes its requests and does not reconnect", async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const { relay, device } = computer({
    serve: async () => new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(Buffer.from("one")); } })),
  });
  await relay.until(() => relay.plans());
  relay.send(relay.inference("old", "/v1/messages", { [DEVICE_PLAN_HEADER]: "plan" }));
  await relay.until(() => relay.frames.some((frame) => frame.type === "data"));
  device.leave();
  await relay.until(() => relay.frames.some((frame) => frame.type === "leaving"));
  expect(device.activeRequests()).toBe(1);
  stream.enqueue(Buffer.from("two"));
  stream.close();
  expect((await relay.answer("old")).body).toBe("onetwo");
  relay.close(1000);
  await Bun.sleep(FAST.backoffMaxMs * 2);
  expect(relay.handshakes).toHaveLength(1);
});
