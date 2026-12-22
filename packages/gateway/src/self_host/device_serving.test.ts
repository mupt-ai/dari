import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "bun:test";

import { fakeRelay } from "./device_relay_test_support.js";
import { secretBoxFromEnv } from "./secret_box.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { tokens } from "./subscriptions/test_support.js";
import { anthropicReply, chatReply } from "./stub_gateway.fixtures.js";
import { writeRouterSpecs } from "./routers_test_support.js";

// End to end through the gateway as its own process, so no other test file's
// module mocks reach it: a Link request the relay forwards
// is served on the one plan it names, with that plan's own token, and
// nothing else on this computer can be reached through it.
const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const CLAUDE_CODE = {
  "anthropic-version": "2023-06-01",
  "content-type": "application/json",
  "user-agent": "claude-cli/2.1.300 (external, cli)",
  "x-app": "cli",
  "x-claude-code-session-id": "11111111-1111-4111-8111-111111111111",
};

async function startDevice(chatGPT = false) {
  const state = { limited: false };
  // The messages calls only: startup also checks the operator's key.
  const providerCalls: Array<{ token: string | null; path: string }> = [];
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/chat/completions") {
        providerCalls.push({ token: request.headers.get("authorization"), path: pathname });
        return chatReply("qwen");
      }
      if (!pathname.endsWith("/messages")) return Response.json({ data: [] });
      providerCalls.push({
        token: request.headers.get("authorization")?.replace("Bearer ", "") ?? request.headers.get("x-api-key"),
        path: pathname,
      });
      if (state.limited) {
        return Response.json({ type: "error", error: { type: "rate_limit_error", message: "usage limit" } }, {
          status: 429,
          headers: {
            "anthropic-ratelimit-unified-status": "rejected",
            "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600),
            "anthropic-ratelimit-unified-representative-claim": "five_hour",
          },
        });
      }
      return anthropicReply();
    },
  });
  const relay = fakeRelay();
  const dir = mkdtempSync(join(tmpdir(), "dari-device-"));
  const configPath = join(dir, "dari-gateway.yaml");
  writeRouterSpecs(join(dir, "routers"), { default: { main: [{ models: ["anthropic/claude-sonnet-5-5"] }] } });
  writeFileSync(configPath, `
providers:
  anthropic:
    baseUrl: http://127.0.0.1:${provider.port}
    api: anthropic-messages
    apiKeyEnv: OPERATOR_ANTHROPIC_KEY
`);
  const encryptionKey = randomBytes(32).toString("base64");
  const dbPath = join(dir, "gateway.db");
  const db = new Database(dbPath, { create: true });
  const subscriptions = new SubscriptionStore(db, secretBoxFromEnv(encryptionKey));
  const expiresAt = new Date(Date.now() + 3_600_000);
  const plan = subscriptions.connect({ ...tokens({ accessToken: "sk-ant-oat01-ada", accountEmail: "ada@example.com" }), expiresAt }, null)!;
  const pat = subscriptions.connect({ ...tokens({ accessToken: "sk-ant-oat01-pat", accountEmail: "pat@example.com" }), expiresAt }, null, new Date(), "lu_pat")!;
  const preload = join(dir, "offline.ts");
  const log = join(dir, "calls");
  if (chatGPT) {
    writeFileSync(join(dir, "model.json"), JSON.stringify({
      pid: process.pid, id: "local/qwen", baseUrl: `http://127.0.0.1:${provider.port}/v1`,
      contextWindow: 32768, maxOutputTokens: 8192, input: ["text"], share: true,
    }));
    subscriptions.connect(tokens({ provider: "openai_codex", accountId: "workspace", accessToken: "local-test", expiresAt }), null);
    // Intercept both fixed HTTPS destinations in the test process. No
    // configurable issuer or provider override on the real local endpoint.
    writeFileSync(preload, `
      import { appendFileSync, readFileSync } from "node:fs";
      import { codexReply } from ${JSON.stringify(fileURLToPath(new URL("./stub_gateway.fixtures.ts", import.meta.url)))};
      const original = fetch;
      globalThis.fetch = Object.assign(async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).hostname === "127.0.0.1") return original(input, init);
        if (req.url === "https://routing.dari.dev/v1/link/grant") {
          if (req.headers.get("authorization") !== "Bearer dlk_at_test" || req.body) return new Response(null, {status:401});
          return new Response(readFileSync(${JSON.stringify(join(dir, "grant"))}, "utf8"));
        }
        if (req.url !== "https://api.openai.com/v1/responses") throw Error("unexpected destination");
        appendFileSync(${JSON.stringify(log)}, req.headers.get("authorization") + "\\n");
        return codexReply("gpt-5.6-sol");
      }, original);
    `);
  }
  db.close();
  const portFile = join(dir, "port");
  const gateway = Bun.spawn([process.execPath, ...(chatGPT ? ["--preload", preload] : []), fileURLToPath(new URL("./cli.ts", import.meta.url))], {
    env: {
      PATH: process.env.PATH ?? "",
      DARI_GATEWAY_KEYS: "gw-key",
      DARI_GATEWAY_CONFIG: configPath,
      DARI_GATEWAY_DB: dbPath,
      DARI_GATEWAY_ENCRYPTION_KEY: encryptionKey,
      DARI_GATEWAY_ID: "gw_ada",
      ...(chatGPT && { DARI_GATEWAY_LOCAL_MODELS: dir }),
      DARI_GATEWAY_NAME: "Ada's MacBook",
      DARI_LINK_RELAY_URL: relay.url,
      DARI_LINK_DEVICE_TOKEN: "ldv_secret",
      OPERATOR_ANTHROPIC_KEY: "operator-key",
      DARI_SESSION_PORT_FILE: portFile,
      PORT: "0",
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  stops.push(() => provider.stop(true), () => relay.stop(), async () => {
    gateway.kill();
    await gateway.exited;
  });
  for (let attempt = 0; attempt < 500 && !existsSync(portFile); attempt += 1) await Bun.sleep(10);
  await relay.until(() => relay.plans());
  return { relay, state, plan, pat, dir, log, providerCalls, dbPath, baseUrl: `http://127.0.0.1:${readFileSync(portFile, "utf8")}` };
}

test("a native app selects either model with one token and loses both on revocation", async () => {
  const { relay, dir, log, baseUrl, providerCalls } = await startDevice(true);
  const binding = relay.plans()!.find(p => p.provider === "openai_codex")!.id;
  expect(binding).toMatch(/^siwc_[0-9a-f]{64}$/);
  const model = "dari/model/openai/gpt-5.6-sol";
  const grant = join(dir, "grant");
  const local = "dari/model/local/qwen";
  const call = (token: string, selected = model) => fetch(`${baseUrl}/v1/link/local/responses`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: selected, input: "hello", stream: true }),
  });
  writeFileSync(grant, JSON.stringify({ scope: "route", state: "ready", plans: [{
    device: { id: "gw_ada", online: true }, kind: "local", kept_by: "device", state: "ready", models: [{ id: local }],
  }, {
    device: { id: "gw_ada", online: true }, kind: "openai_codex", kept_by: "device", local_chatgpt: binding,
    state: "ready", models: [{ id: model }],
  }] }));
  const response = await call("dlk_at_test");
  const reply = await response.text();
  expect(response.status, reply).toBe(200);
  expect(reply).toContain("hi");
  const engine = await call("dlk_at_test", local);
  const output = await engine.text();
  expect(engine.status, output).toBe(200);
  expect(output).toContain("hi");
  expect((await call("dlk_at_test", "dari/model/local/other")).status).toBe(403);
  expect((await call("dlk_at_revoked")).status).toBe(403);
  expect((await call("dlk_at_revoked", local)).status).toBe(403);
  expect(providerCalls).toEqual([{ token: "Bearer no-key", path: "/v1/chat/completions" }]);
  expect(readFileSync(log, "utf8")).toBe("Bearer local-test\n");
});

const message = { model: "dari/model/anthropic/claude-sonnet-5-5", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] };

test("a relayed call is served on its plan's own token, and never on the operator's key or another plan", async () => {
  const { relay, plan, providerCalls } = await startDevice();
  expect(relay.plans()!.map((reported) => reported.id)).toEqual([plan.id]);

  relay.send(relay.inference("r1", "/v1/messages", { ...CLAUDE_CODE, "X-Dari-Device-Plan": plan.id }, message));
  const answer = await relay.answer("r1");

  expect(answer.status).toBe(200);
  expect(answer.body).toContain("hi");
  expect(providerCalls.map((call) => call.token)).toEqual(["sk-ant-oat01-ada"]);
});

test("the owner alone records a delegated request, and replay cannot spend the plan twice", async () => {
  const { relay, plan, providerCalls, dbPath } = await startDevice();
  const frame = relay.inference("first", "/v1/messages", { ...CLAUDE_CODE, "X-Dari-Device-Plan": plan.id }, message);
  relay.send(frame);
  expect((await relay.answer("first")).status).toBe(200);
  relay.send({ ...frame, id: "replay" });
  expect((await relay.answer("replay")).status).toBe(403);
  expect(providerCalls).toHaveLength(1);
  const db = new Database(dbPath, { readonly: true });
  try {
    expect(db.query("SELECT count(*) AS n FROM routing_requests").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

test("a relayed call for a plan this computer lacks, or another user's, is refused without calling a provider", async () => {
  const { relay, pat, providerCalls } = await startDevice();

  for (const [id, plan] of [["gone", "cred_gone"], ["pat", pat.id]] as const) {
    relay.send(relay.inference(id, "/v1/messages", { ...CLAUDE_CODE, "X-Dari-Device-Plan": plan }, message));
    const answer = await relay.answer(id);
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(answer.status).toBeLessThan(500);
  }
  expect(providerCalls).toEqual([]);
});

test("a plan at its usage limit is held privately, and no other plan or hosted Dari takes the call", async () => {
  const { relay, state, plan, providerCalls, baseUrl } = await startDevice();
  state.limited = true;

  relay.send(relay.inference("limited", "/v1/messages", { ...CLAUDE_CODE, "X-Dari-Device-Plan": plan.id }, message));
  const answer = await relay.answer("limited");

  expect(answer.status).toBeGreaterThanOrEqual(400);
  expect(providerCalls.map((call) => call.token)).toEqual(["sk-ant-oat01-ada"]);
  const status = await fetch(`${baseUrl}/v1/device/status`, { headers: { authorization: "Bearer gw-key" } });
  const { plans } = await status.json() as { plans: { unavailable_until: string }[] };
  expect(plans[0]!.unavailable_until).toEqual(expect.any(String));
  expect(relay.plans()?.[0]?.unavailable_until).toBeNull();
  expect(answer.body).not.toContain(plans[0]!.unavailable_until);
  expect(answer.body).not.toContain("resets_at");
  expect(answer.headers).not.toHaveProperty("retry-after");
});

test("the plan header means nothing on the gateway's own port", async () => {
  const { plan, baseUrl, providerCalls } = await startDevice();

  // A gateway key, with a header naming a plan: the gateway's own router serves it on the operator's key.
  const own = await fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { ...CLAUDE_CODE, "x-api-key": "gw-key", "x-dari-device-plan": plan.id },
    body: JSON.stringify(message),
  });
  expect(own.status).toBe(200);
  await own.text();
  expect(providerCalls.map((call) => call.token)).toEqual(["sk-ant-oat01-ada"]);

  // Nothing else is a key: not the plan's id, not a made-up relay key, not the header alone.
  for (const key of [plan.id, "dvc_guess.".concat(plan.id), ""]) {
    const refused = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { ...CLAUDE_CODE, ...(key === "" ? {} : { "x-api-key": key }), "x-dari-device-plan": plan.id },
      body: JSON.stringify(message),
    });
    expect(refused.status).toBe(401);
  }
  expect(providerCalls).toHaveLength(1);
});

test("the menu bar app reads the relay's state with a gateway key", async () => {
  const { plan, baseUrl } = await startDevice();

  expect((await fetch(`${baseUrl}/v1/device/status`)).status).toBe(401);
  const status = await (await fetch(`${baseUrl}/v1/device/status`, { headers: { authorization: "Bearer gw-key" } })).json();
  expect(status).toMatchObject({
    relay: "connected",
    device: { id: "gw_ada", name: "Ada's MacBook" },
    plans: [{ id: plan.id, provider: "anthropic_claude_code" }],
    serving: { active: 0 },
  });
});
