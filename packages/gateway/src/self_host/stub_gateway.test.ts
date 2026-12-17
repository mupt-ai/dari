import { expect, test } from "bun:test";

import {
  authorizeUrl,
  childToken,
  createLinkToken,
  exchange,
  grant,
  linkFetch,
  refreshCredentials,
  revoke,
  type LinkCredentialsStorage,
} from "../link/client.js";
import { startStubGateway } from "./stub_gateway.js";

const STUB_MAIN = new URL("./stub_main.ts", import.meta.url).pathname;

// The stub as a process: its JSON line, read off stdout.
async function runStub(args: string[]) {
  const stub = Bun.spawn([process.execPath, STUB_MAIN, ...args], { stdout: "pipe", stderr: "pipe" });
  const reader = (stub.stdout as ReadableStream<Uint8Array>).getReader();
  let line = "";
  while (!line.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    line += new TextDecoder().decode(value);
  }
  return { stub, started: JSON.parse(line) as { baseUrl: string; controlUrl: string; app: { redirectUri: string } } };
}

test("models takes canonical ids, served on a child token, and refuses others with a clear error", async () => {
  await expect(startStubGateway({ models: ["gpt-6.1-sol"] })).rejects.toThrow(/canonical "provider\/model" ids.*gpt-6\.1-sol/);
  const gateway = await startStubGateway({ models: ["openai/gpt-6.3-astra"] });
  try {
    const { code, codeVerifier } = await gateway.connect();
    const { refreshToken } = await exchange({ ...gateway.app, code, codeVerifier });
    const child = await childToken({ ...gateway.app, refreshToken, models: [{ model: "openai/gpt-6.3-astra" }] });
    expect(child.accessToken).toBeString();
  } finally {
    await gateway.stop();
  }
});

test("the stub process takes --port 0 and a loopback http redirect, and offers Link only its user's API keys, never its own plans", async () => {
  const { stub, started } = await runStub([
    "--plans", "anthropic_claude_code,vercel_token_pass", "--port", "0", "--redirect-uri", "http://127.0.0.1:3000/callback",
  ]);
  try {
    expect(new URL(started.baseUrl).port).not.toBe("0");
    expect(started.app.redirectUri).toBe("http://127.0.0.1:3000/callback");
    // Link offers no plan, the gateway's Claude plan included: an app asking
    // only for a key the user has not added has nothing to approve, and the
    // stub says so briefly.
    const hidden = await fetch(`${started.controlUrl}/connect`, { method: "POST", body: JSON.stringify({ key_providers: ["anthropic"] }) });
    expect(hidden.status).toBe(400);
    const { error } = (await hidden.json()) as { error: string };
    expect(error).not.toContain("<");
    expect(error.length).toBeLessThan(400);
    const shown = await fetch(`${started.controlUrl}/connect`, { method: "POST" });
    expect(shown.status).toBe(200);
    expect(await shown.json()).toMatchObject({ code: expect.any(String), code_verifier: expect.any(String) });
    // Neither stand-in provider draws a startup warning.
    stub.kill();
    await stub.exited;
    const stderr = await new Response(stub.stderr as ReadableStream<Uint8Array>).text();
    expect(stderr).not.toContain("without credentials");
    expect(stderr).not.toContain("could not check");
  } finally {
    stub.kill();
    await stub.exited;
  }
});

test("the stub accepts Link plans and a custom OAuth token lifetime", async () => {
  const { stub, started } = await runStub(["--link-plans", "openai_codex", "--oauth-token-ttl", "30"]);
  try {
    const response = await fetch(`${started.controlUrl}/connect`, {
      method: "POST",
      body: JSON.stringify({ plans: ["openai_codex"] }),
    });
    expect(response.status).toBe(200);
  } finally {
    stub.kill();
    await stub.exited;
  }
});

test("the stub process refuses a flag it does not know", async () => {
  const stub = Bun.spawn([process.execPath, STUB_MAIN, "--plans", "openai_codex", "--bogus"], { stdout: "pipe", stderr: "pipe" });
  expect(await stub.exited).toBe(2);
  expect(await new Response(stub.stderr as ReadableStream<Uint8Array>).text()).toContain("Unknown flag --bogus");
  expect(await new Response(stub.stdout as ReadableStream<Uint8Array>).text()).toBe("");
});

test("the gateway exits with the process that started it, even one killed outright", async () => {
  const { stub, started } = await runStub(["--plans", "vercel_token_pass"]);
  expect((await fetch(`${started.baseUrl}/v1/link/grant`)).status).toBe(401);
  stub.kill("SIGKILL");
  await stub.exited;
  let up = true;
  for (let attempt = 0; attempt < 100 && up; attempt += 1) {
    up = await fetch(`${started.baseUrl}/v1/link/grant`).then(() => true, () => false);
    if (up) await Bun.sleep(50);
  }
  expect(up).toBe(false);
});

test("stub supports keep: app on API keys end to end (exchange, Dari-Credentials, credentials_missing, childToken)", async () => {
  const gateway = await startStubGateway({ models: ["openai/gpt-6.3-astra"] });
  try {
    let saved = null as string | null;
    const credentials: LinkCredentialsStorage = {
      load: () => saved,
      save: (value) => { saved = value; },
    };

    const { linkToken } = await createLinkToken({ ...gateway.app, keep: "app" });
    const { message } = await gateway.approve(
      `${gateway.baseUrl}/v1/link/authorize?link_token=${encodeURIComponent(linkToken)}&response_mode=web_message`,
    );
    const tokens = await exchange({ ...gateway.app, code: message.code!, credentials });
    expect(tokens.plans).toHaveLength(1);
    expect(tokens.plans[0]?.kept_by).toBe("app");
    expect(saved).toMatch(/^dcr_/);

    // With Dari-Credentials, requests succeed.
    const withCreds = linkFetch({ ...gateway.app, refreshToken: tokens.refreshToken, credentials });
    const ok = await withCreds("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/openai/gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(ok.status).toBe(200);
    expect(gateway.calls.at(-1)?.token).toBe("stub-key-openai");

    // Without Dari-Credentials, the gateway refuses with 424 credentials_missing.
    const withoutCreds = linkFetch({ ...gateway.app, refreshToken: tokens.refreshToken });
    const missing = await withoutCreds("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/openai/gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(missing.status).toBe(424);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("credentials_missing");

    // Child token carries the sealed credential and serves without Dari-Credentials.
    const child = await childToken({
      ...gateway.app,
      refreshToken: tokens.refreshToken,
      credentials,
      models: [{ model: "dari/model/openai/gpt-6.3-astra" }],
    });
    const viaChild = await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${child.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/openai/gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(viaChild.status).toBe(200);
  } finally {
    await gateway.stop();
  }
});

test("stub supports keep: app OAuth plans end to end (401 credentials_expired, refresh, 409 refresh_race)", async () => {
  const gateway = await startStubGateway({
    linkPlans: ["openai_codex"],
    models: ["openai/gpt-6.3-astra"],
    oauthTokenTtlSeconds: 30,
  });
  try {
    let saved = null as string | null;
    const credentials: LinkCredentialsStorage = {
      load: () => saved,
      save: (value) => { saved = value; },
    };

    const { linkToken } = await createLinkToken({ ...gateway.app, keep: "app", plans: ["openai_codex"] });
    const { message } = await gateway.approve(
      `${gateway.baseUrl}/v1/link/authorize?link_token=${encodeURIComponent(linkToken)}&response_mode=web_message`,
    );
    const tokens = await exchange({ ...gateway.app, code: message.code!, credentials });
    expect(tokens.plans).toHaveLength(1);
    expect(tokens.plans[0]?.kind).toBe("openai_codex");
    expect(tokens.plans[0]?.kept_by).toBe("app");
    expect(saved).toMatch(/^dcr_/);
    const staleBundle = saved!;

    // 30s TTL is within the 60s expiry margin: first attempt hits 401 credentials_expired,
    // linkFetch refreshes via POST /v1/link/credentials/refresh, saves, and retries to 200.
    const fetchDari = linkFetch({ ...gateway.app, refreshToken: tokens.refreshToken, credentials });
    const reply = await fetchDari("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/openai/gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(reply.status).toBe(200);
    expect(saved).not.toBe(staleBundle);
    expect(gateway.calls.at(-1)?.kind).toBe("openai_codex");

    // Re-presenting the pre-rotation bundle fails with 409 refresh_race.
    await expect(
      refreshCredentials({ ...gateway.app, refreshToken: tokens.refreshToken, credentials: staleBundle }),
    ).rejects.toMatchObject({ code: "refresh_race", status: 409 });
  } finally {
    await gateway.stop();
  }
});

test("stub supports keep: device (with deviceOffline) and keep: dari modes on linkPlans", async () => {
  const gateway = await startStubGateway({
    linkPlans: ["openai_codex"],
    models: ["openai/gpt-6.3-astra"],
  });
  try {
    // Mode (c): kept by Dari.
    const dariConn = await gateway.connect({ keep: "dari", plans: ["openai_codex"] });
    const dariTokens = await exchange({ ...gateway.app, code: dariConn.code });
    expect(dariTokens.plans[0]?.kept_by).toBe("dari");
    const dariFetch = linkFetch({ ...gateway.app, refreshToken: dariTokens.refreshToken });
    const dariReply = await dariFetch("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/openai/gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(dariReply.status).toBe(200);

    // Mode (a): kept on the user's computer (virtual device).
    const devConn = await gateway.connect({ keep: "device", plans: ["openai_codex"] });
    const devTokens = await exchange({ ...gateway.app, code: devConn.code });
    expect(devTokens.plans[0]?.kept_by).toBe("device");
    expect(devTokens.plans[0]?.device).toEqual({ id: "gw_stub_device", name: "Stub MacBook", online: true });

    const devFetch = linkFetch({ ...gateway.app, refreshToken: devTokens.refreshToken });
    const onlineReply = await devFetch("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/openai/gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(onlineReply.status).toBe(200);

    // Turning the device offline surfaces link_device_offline on grant() and model requests.
    gateway.setState({ deviceOffline: true });
    const offlineGrant = await grant({ ...gateway.app, refreshToken: devTokens.refreshToken });
    expect(offlineGrant.plans[0]?.device?.online).toBe(false);
    expect(offlineGrant.plans[0]?.reason).toBe("link_device_offline");
    const offlineReply = await devFetch("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/openai/gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(offlineReply.status).toBe(424);
    expect(((await offlineReply.json()) as { error: { code: string } }).error.code).toBe("link_device_offline");

    gateway.setState({ deviceOffline: false });
    const backOnline = await devFetch("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/openai/gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(backOnline.status).toBe(200);
  } finally {
    await gateway.stop();
  }
});

test("restricted bootstrap: exact callback, authenticated repeatable check and no registration", async () => {
  const options = { restrictedLink: true, redirectUri: "https://bench.test/api/dari-link/callback", linkPlans: ["openai_codex", "anthropic_claude_code"] } as const;
  const setup = (redirectUri = String(options.redirectUri)) => startStubGateway({ ...options, redirectUri, linkPlans: [...options.linkPlans] });
  for (const invalid of ["http://bench.test/callback", "https://u:p@bench.test/callback", "https://*.test/callback", options.redirectUri + "?next=1"]) {
    await expect(setup(invalid)).rejects.toThrow("HTTPS");
  }
  const g = await setup();
  try {
    const { clientId, clientSecret, redirectUri, gatewayUrl: issuer } = g.app;
    const check = async (extra = {}, secret = clientSecret) => {
      const response = await fetch(`${issuer}/v1/link/check`, { method: "POST", headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`, "content-type": "application/json",
      }, body: JSON.stringify({ issuer, redirect_uri: redirectUri, ...extra }) });
      const text = await response.text();
      for (const value of [clientSecret]) expect(text).not.toContain(value);
      return { status: response.status, body: JSON.parse(text) };
    };
    const first = await check();
    expect(first).toEqual({ status: 200, body: { issuer, client_id: clientId, redirect_uri: redirectUri, inference: "cloud", keep_modes: ["dari"], registration: "restricted", synthetic: true, plan_pins: options.linkPlans } });
    expect(await check()).toEqual(first);
    expect((await check({}, "invalid")).status).toBe(401);
    expect((await check({ issuer: "https://other.test" })).status).toBe(400);
    expect((await check({ redirect_uri: redirectUri + "/" })).status).toBe(400);
    for (const path of ["apps", "register"]) {
      const response = await fetch(`${issuer}/v1/link/${path}`, { method: "POST", headers: { authorization: `Bearer ${g.gatewayKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Other", client_name: "Other", redirect_uris: [redirectUri] }) });
      expect(response.status).toBe(403);
    }
    expect(g.gatewayKey).toBe("");
    expect(g.encryptionKey).toBe("");
    expect(g.calls).toHaveLength(0);
    const code = await g.connect({ keep: "dari", plans: ["openai_codex"] });
    const { refreshToken } = await exchange({ ...g.app, code: code.code });
    const model = "openai/gpt-6.3-astra";
    const mint = (planId: string) => childToken({ ...g.app, refreshToken, models: [{ model }], planId, planKind: "openai_codex" });
    await expect(mint(g.secondLinkPlanIds[0]!)).rejects.toThrow();
    const child = await mint(g.linkPlanIds[0]!);
    await g.restart();
    expect(await check()).toEqual(first);
    const dispatch = () => fetch(`${issuer}/v1/chat/completions`, { method: "POST", headers: {
      authorization: `Bearer ${child.accessToken}`, "content-type": "application/json",
    }, body: JSON.stringify({ model: `dari/model/${model}`, messages: [{ role: "user", content: "hi" }] }) });
    expect((await dispatch()).status).toBe(200);
    expect(g.calls).toHaveLength(1);
    await revoke({ ...g.app, token: refreshToken });
    expect((await dispatch()).status).toBe(401);
    expect(g.calls).toHaveLength(1);
  } finally { await g.stop(); }
  expect(await Bun.file(g.dbPath).exists()).toBe(false);
});

test("restricted runtime: PKCE selects one account per user and only a matching child can dispatch", async () => {
  const g = await startStubGateway({
    restrictedLink: true, extraAccounts: true, linkPlans: ["openai_codex", "anthropic_claude_code"],
    keys: ["openai", "anthropic"], redirectUri: "https://app.test/api/dari-link/callback",
  });
  try {
    const planKind = "openai_codex";
    const model = "openai/gpt-6.3-astra";
    const models = [{ model }];
    const authorize = () => authorizeUrl({ ...g.app, keep: "dari", plans: [planKind] });
    const send = async (token: string) => {
      const response = await fetch(`${g.baseUrl}/v1/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: `dari/model/${model}`, messages: [{ role: "user", content: "hi" }] }),
      });
      await response.text();
      return response.status;
    };
    expect(g.secondUserCookie).toBeDefined();
    for (const user of [1, 2] as const) {
      const { url, codeVerifier, state } = await authorize();
      expect(new URL(url).searchParams.get("keep")).toBe("dari");
      const ids = user === 1 ? g.linkPlanIds : g.secondLinkPlanIds;
      const foreign = user === 1 ? g.secondLinkPlanIds : g.linkPlanIds;
      const page = await (await fetch(url, { headers: { cookie: user === 1 ? g.userCookie : g.secondUserCookie! } })).text();
      for (const id of [ids[0]!, ids[2]!]) expect(page.includes(id)).toBe(true);
      for (const id of foreign) expect(page.includes(id)).toBe(false);
      const planId = ids[2]!;
      const { message } = await g.approve(url, { user, credentialIds: [planId] });
      expect(message.state).toBe(state);
      const args = { ...g.app, code: message.code!, codeVerifier };
      const { accessToken, refreshToken, plans } = await exchange(args);
      expect(plans.map(({ id }) => id)).toEqual([planId]);
      await expect(exchange(args)).rejects.toThrow();
      expect(await send(accessToken)).toBe(403);
      await expect(childToken({ ...g.app, refreshToken, models })).rejects.toThrow();
      for (const wrong of [ids[0]!, foreign[2]!, g.keyIds[0]!]) {
        await expect(childToken({ ...g.app, refreshToken, models, planId: wrong, planKind })).rejects.toThrow();
      }
      const child = await childToken({ ...g.app, refreshToken, models, planId, planKind });
      expect(await send(child.accessToken)).toBe(200);
      await revoke({ ...g.app, token: child.accessToken });
      expect(await send(child.accessToken)).toBe(401);
      await revoke({ ...g.app, token: refreshToken });
    }
    expect(g.calls.map(({ kind }) => kind)).toEqual(["openai_codex", "openai_codex"]);
    expect(new Set(g.served).size).toBe(2);
  } finally { await g.stop(); }
});
