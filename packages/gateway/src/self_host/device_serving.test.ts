import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "bun:test";

import type { DevicePlan } from "./device_plans.js";
import { secretBoxFromEnv } from "./secret_box.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { tokens } from "./subscriptions/test_support.js";
import { anthropicReply, chatReply } from "./stub_gateway.fixtures.js";
import { writeRouterSpecs } from "./routers_test_support.js";

// End to end through the gateway as its own process, so no other test file's
// module mocks reach it: a call another program makes on one plan of this
// computer is served on that plan's own token, and on nothing else.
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
    // Intercept OpenAI in the test process: a ChatGPT sign-in goes nowhere else.
    writeFileSync(preload, `
      import { appendFileSync } from "node:fs";
      import { codexReply } from ${JSON.stringify(fileURLToPath(new URL("./stub_gateway.fixtures.ts", import.meta.url)))};
      const original = fetch;
      globalThis.fetch = Object.assign(async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).hostname === "127.0.0.1") return original(input, init);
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
      OPERATOR_ANTHROPIC_KEY: "operator-key",
      DARI_SESSION_PORT_FILE: portFile,
      PORT: "0",
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  stops.push(() => provider.stop(true), async () => {
    gateway.kill();
    await gateway.exited;
  });
  for (let attempt = 0; attempt < 500 && !existsSync(portFile); attempt += 1) await Bun.sleep(10);
  const baseUrl = `http://127.0.0.1:${readFileSync(portFile, "utf8")}`;
  const key = { authorization: "Bearer gw-key" };
  const plans = async () => (await (await fetch(`${baseUrl}/v1/device/plans`, { headers: key })).json() as { plans: DevicePlan[] }).plans;
  const call = (id: string, body: object = message, headers: Record<string, string> = key, path = "/v1/messages") =>
    fetch(`${baseUrl}/v1/device/plans/${encodeURIComponent(id)}${path}`, {
      method: "POST", headers: { ...CLAUDE_CODE, ...headers }, body: JSON.stringify(body),
    });
  return { state, plan, pat, log, providerCalls, dbPath, baseUrl, key, plans, call };
}

const message = { model: "dari/model/anthropic/claude-sonnet-5-5", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] };

test("a call is served on its plan's own token, and never on the operator's key or another plan", async () => {
  const { plan, pat, providerCalls, dbPath, baseUrl, plans, call } = await startDevice();
  expect((await plans()).map((reported) => reported.id)).toEqual([plan.id]);

  const served = await call(plan.id);
  expect(served.status).toBe(200);
  expect(await served.text()).toContain("hi");
  expect(providerCalls.map((provider) => provider.token)).toEqual(["sk-ant-oat01-ada"]);

  expect((await call(plan.id, message, {})).status).toBe(401);
  expect((await fetch(`${baseUrl}/v1/device/plans`)).status).toBe(401);
  for (const id of ["cred_gone", pat.id]) expect((await call(id)).status).toBe(404);
  expect((await call(plan.id, { ...message, model: "dari/routing" })).status).toBe(400);
  expect((await call(plan.id, message, undefined, "/v1/models")).status).toBe(404);
  expect(providerCalls).toHaveLength(1);

  // Whoever sent the call records it; the gateway's own Activity does not.
  const db = new Database(dbPath, { readonly: true });
  try {
    expect(db.query("SELECT count(*) AS n FROM routing_requests").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

test("a plan at its usage limit is held privately, and nothing else takes the call", async () => {
  const { state, plan, providerCalls, baseUrl, key, plans, call } = await startDevice();
  state.limited = true;

  const answer = await call(plan.id);
  expect(answer.status).toBeGreaterThanOrEqual(400);
  const body = await answer.text();
  expect(providerCalls.map((provider) => provider.token)).toEqual(["sk-ant-oat01-ada"]);
  const status = await (await fetch(`${baseUrl}/v1/device/status`, { headers: key })).json() as { plans: { unavailable_until: string }[] };
  expect(status.plans[0]!.unavailable_until).toEqual(expect.any(String));
  expect((await plans())[0]!.unavailable_until).toBeNull();
  expect(body).not.toContain(status.plans[0]!.unavailable_until);
  expect(body).not.toContain("resets_at");
});

test("a ChatGPT sign-in and a shared local model are each served by the id they are reported by", async () => {
  const { log, providerCalls, plans, call } = await startDevice(true);
  const reported = await plans();
  const binding = reported.find((plan) => plan.provider === "openai_codex")!.id;
  expect(binding).toMatch(/^siwc_[0-9a-f]{64}$/);
  const ask = (id: string, model: string) => call(id, { model: `dari/model/${model}`, input: "hello", stream: true }, undefined, "/v1/responses");

  const gpt = await ask(binding, "openai/gpt-5.6-sol");
  const reply = await gpt.text();
  expect(gpt.status, reply).toBe(200);
  expect(reply).toContain("hi");
  expect(readFileSync(log, "utf8")).toBe("Bearer local-test\n");

  const engine = await ask("local/qwen", "local/qwen");
  expect(engine.status).toBe(200);
  expect(await engine.text()).toContain("hi");
  expect((await ask("local/other", "local/other")).status).toBe(404);
  expect(providerCalls).toEqual([{ token: "Bearer no-key", path: "/v1/chat/completions" }]);
});

test("signing out of a plan takes it off the computer", async () => {
  const { plan, pat, baseUrl, key, plans } = await startDevice();
  const remove = (id: string) => fetch(`${baseUrl}/v1/device/plans/${id}`, { method: "DELETE", headers: key });
  expect((await remove(pat.id)).status).toBe(404);
  expect((await remove(plan.id)).status).toBe(200);
  expect(await plans()).toEqual([]);
});

test("the desktop apps read this computer's plans with a gateway key", async () => {
  const { plan, baseUrl, key } = await startDevice();
  expect((await fetch(`${baseUrl}/v1/device/status`)).status).toBe(401);
  expect(await (await fetch(`${baseUrl}/v1/device/status`, { headers: key })).json()).toMatchObject({
    device: { id: "gw_ada", name: "Ada's MacBook" },
    plans: [{ id: plan.id, provider: "anthropic_claude_code" }],
  });
});
