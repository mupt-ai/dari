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
import { anthropicReply } from "./stub_gateway.js";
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

async function startDevice() {
  const state = { limited: false };
  // The messages calls only: startup also checks the operator's key.
  const providerCalls: Array<{ token: string | null; path: string }> = [];
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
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
  writeRouterSpecs(join(dir, "routers"), { default: { models: ["anthropic/claude-sonnet-5-5"] } });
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
  db.close();
  const portFile = join(dir, "port");
  const gateway = Bun.spawn([process.execPath, fileURLToPath(new URL("./main.ts", import.meta.url))], {
    env: {
      PATH: process.env.PATH ?? "",
      DARI_GATEWAY_KEYS: "gw-key",
      DARI_GATEWAY_CONFIG: configPath,
      DARI_GATEWAY_DB: dbPath,
      DARI_GATEWAY_ENCRYPTION_KEY: encryptionKey,
      DARI_GATEWAY_ID: "gw_ada",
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
  return { relay, state, plan, pat, providerCalls, dbPath, baseUrl: `http://127.0.0.1:${readFileSync(portFile, "utf8")}` };
}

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
    expect(db.query("SELECT count(*) AS n FROM link_usage").get()).toEqual({ n: 0 });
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

test("a plan at its usage limit is held and reported, and no other plan or hosted Dari takes the call", async () => {
  const { relay, state, plan, providerCalls } = await startDevice();
  state.limited = true;

  relay.send(relay.inference("limited", "/v1/messages", { ...CLAUDE_CODE, "X-Dari-Device-Plan": plan.id }, message));
  const answer = await relay.answer("limited");

  expect(answer.status).toBeGreaterThanOrEqual(400);
  expect(providerCalls.map((call) => call.token)).toEqual(["sk-ant-oat01-ada"]);
  await relay.until(() => relay.plans()?.[0]?.unavailable_until);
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
