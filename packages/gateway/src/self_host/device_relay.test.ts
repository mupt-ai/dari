import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { deviceKeys } from "./device_plan.js";
import { DeviceRelay, type DeviceRelayOptions } from "./device_relay.js";
import { fakeRelay } from "./device_relay_test_support.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { tokens } from "./subscriptions/test_support.js";

const FAST = { pingMs: 20, deadMs: 5_000, plansMs: 20, backoffMinMs: 10, backoffMaxMs: 40 };

const stops: Array<() => unknown> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

// A computer on a fake relay, with its owner's plan and a plan another user
// connected, of which only the first is the computer's to offer.
function computer(overrides: Partial<DeviceRelayOptions> = {}) {
  const relay = fakeRelay();
  const subscriptions = new SubscriptionStore(new Database(":memory:"));
  const plan = subscriptions.connect(tokens({ accountEmail: "ada@example.com" }), null)!;
  subscriptions.connect(tokens({ provider: "anthropic_claude_code", accessToken: "other", accountEmail: "pat@example.com" }), null, new Date(), "lu_pat");
  const keys = deviceKeys();
  const served: Array<{ method: string; url: string; headers: Headers; body: string; signal: AbortSignal; plan: string | null }> = [];
  const device = new DeviceRelay({
    relay: { url: relay.url, credential: "ldv_secret" },
    gateway: { id: "gw_ada", name: "Ada’s MacBook", version: "1.2.3" },
    subscriptions,
    keys,
    serve: async (request) => {
      const key = (request.headers.get("authorization") ?? "").slice("Bearer ".length);
      served.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: await request.text(),
        signal: request.signal,
        plan: keys.planOf(key),
      });
      return new Response("served");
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
      unavailable_until: null,
      usage: [],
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

  test("reconnects with the same credential after the relay drops it, and stops when it is revoked", async () => {
    const { relay, device } = computer();
    await relay.until(() => relay.plans());

    relay.close(1012);
    await relay.until(() => relay.handshakes.length === 2 && relay.connected());
    expect(relay.handshakes[1]?.get("authorization")).toBe("Bearer ldv_secret");
    expect(device.status().relay).toBe("connected");

    relay.close(4001);
    await relay.until(() => device.status().relay === "off");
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
      plans: [{ id: plan.id, provider: "anthropic_claude_code", name: plan.name, label: null, account_email: "ada@example.com" }],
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
  test("is served in process on its plan, and its answer streams back", async () => {
    const { relay, served, plan } = computer();
    await relay.until(() => relay.plans());

    relay.send(relay.request("r1", "POST", "/v1/responses", {
      "X-Dari-Device-Plan": plan.id,
      "Content-Type": "application/json",
      Authorization: "Bearer relay-secret",
      "X-Dari-Client": "codex",
    }, { model: "dari/model/openai/gpt-5.5" }));
    const answer = await relay.answer("r1");

    expect(answer).toMatchObject({ status: 200, body: "served" });
    expect(served).toHaveLength(1);
    expect(served[0]!.method).toBe("POST");
    expect(new URL(served[0]!.url).pathname).toBe("/v1/responses");
    expect(JSON.parse(served[0]!.body)).toEqual({ model: "dari/model/openai/gpt-5.5" });
    expect(served[0]!.headers.get("x-dari-client")).toBe("codex");
    // The relay's own credential never reaches the gateway; the request is the plan's.
    expect(served[0]!.plan).toBe(plan.id);
    expect(served[0]!.headers.get("authorization")).not.toContain("relay-secret");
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

    relay.send(relay.request("slow", "POST", "/v1/messages", { "X-Dari-Device-Plan": plan.id }, {}));
    await relay.until(() => device.status().serving.active === 1);
    relay.send({ type: "cancel", id: "slow" });

    await relay.until(() => signal?.aborted === true);
    await relay.until(() => device.status().serving.active === 0);
    expect(device.status().serving.last_at).toBeString();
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

    relay.send(relay.request("broken", "POST", "/v1/messages", { "X-Dari-Device-Plan": plan.id }, {}));
    expect(await relay.answer("broken")).toMatchObject({ status: 200, body: "part", error: "upstream reset" });
  });

  test("removes a plan on this computer, and reports what is left", async () => {
    const { relay, subscriptions, plan } = computer({
      manage: async (request) => {
        // The subscription API removes a plan by its name, as the CLI does.
        const { pathname, search } = new URL(request.url);
        return Response.json({ called: `${request.method} ${pathname}${search}` });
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
    expect(JSON.parse((await complete("done")).body)).toMatchObject({ id: "cred_1" });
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
});
