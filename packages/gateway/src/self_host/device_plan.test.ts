import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import { serveDevicePlan, type DevicePlanDeps } from "./device_plan.js";
import { anthropicReply, chatReply } from "./stub_gateway.fixtures.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { tokens } from "./subscriptions/test_support.js";

const FUTURE = new Date(Date.now() + 24 * 60 * 60_000);
const SONNET = "anthropic/claude-sonnet-5-5";
const CLAUDE_CODE = {
  "anthropic-version": "2023-06-01",
  "content-type": "application/json",
  "user-agent": "claude-cli/2.1.300 (external, cli)",
  "x-app": "cli",
  "x-claude-code-session-id": "11111111-1111-4111-8111-111111111111",
};

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
// Every provider call the gateway makes, by URL and credential.
function provider(reply: () => Response) {
  const calls: Array<{ url: string; token: string | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, token: request.headers.get("authorization") ?? request.headers.get("x-api-key") });
    return reply();
  }) as typeof fetch;
  return calls;
}

function deps(overrides: Partial<DevicePlanDeps> = {}): DevicePlanDeps {
  return {
    subscriptions: new SubscriptionStore(new Database(":memory:")),
    fetch: async () => { throw new Error("unexpected OAuth request"); },
    providers: {},
    ...overrides,
  };
}

const messages = (stream: boolean) => new Request("http://device.local/v1/messages", {
  method: "POST", headers: CLAUDE_CODE,
  body: JSON.stringify({ model: `dari/model/${SONNET}`, max_tokens: 16, stream, messages: [{ role: "user", content: "hi" }] }),
});

// Hosted Dari bills a relayed call from the usage the computer reports.
// Per-request token counts are distinct from the quota windows kept locally.
test("a relayed call is served on its plan's token and reports its usage to hosted Dari", async () => {
  const device = deps();
  const plan = device.subscriptions.connect(tokens({ accessToken: "sk-ant-oat01-ada", expiresAt: FUTURE }), null)!;
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const calls = provider(() => anthropicReply({
    "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-5h-reset": reset,
    "anthropic-ratelimit-unified-7d-utilization": "0.5", "anthropic-ratelimit-unified-7d-reset": reset,
  }));

  const response = await serveDevicePlan(device, messages(false), plan.id, SONNET);

  expect(response.status, await response.clone().text()).toBe(200);
  expect(JSON.parse(response.headers.get("x-dari-usage")!)).toMatchObject({ input_tokens: 10, output_tokens: 2 });
  expect(calls.map((call) => call.token)).toEqual(["Bearer sk-ant-oat01-ada"]);
  expect(device.subscriptions.get(plan.id)!.usage!.windows.map((window) => [window.minutes, window.utilization]))
    .toEqual([[300, 0.25], [10080, 0.5]]);
});

test("a held plan is refused without disclosing when it is back, without calling the provider", async () => {
  const device = deps();
  const plan = device.subscriptions.connect(tokens({ expiresAt: FUTURE }), null)!;
  device.subscriptions.markUnavailable(plan.id, FUTURE, "usage_limit");
  const calls = provider(() => anthropicReply());

  const response = await serveDevicePlan(device, new Request("http://device.local/v1/chat/completions", {
    method: "POST", headers: CLAUDE_CODE,
    body: JSON.stringify({ model: `dari/model/${SONNET}`, messages: [{ role: "user", content: "hi" }] }),
  }), plan.id, SONNET);

  expect(response.status).toBe(424);
  expect(response.headers.has("retry-after")).toBe(false);
  const body = await response.text();
  expect(JSON.parse(body)).toMatchObject({ error: { code: "subscription_exhausted" } });
  expect(body).not.toContain(FUTURE.toISOString());
  expect(calls).toEqual([]);
});

// A 403 may only be a permission error, and a refresh that fails for now says
// nothing about the sign-in: the plan still serves its next call.
test("a plan the provider answers 403 is refreshed for its next call, and not held", async () => {
  const refreshes: string[] = [];
  const device = deps({
    fetch: async (url) => {
      refreshes.push(url);
      return Response.json({ error: "server_error" }, { status: 503 });
    },
  });
  const plan = device.subscriptions.connect(tokens({ expiresAt: FUTURE }), null)!;
  provider(() => Response.json({ type: "error", error: { type: "permission_error", message: "no" } }, { status: 403 }));

  expect((await serveDevicePlan(device, messages(false), plan.id, SONNET)).status).toBeGreaterThanOrEqual(400);

  expect(device.subscriptions.get(plan.id)!.unavailableUntil).toBeNull();
  expect(refreshes).toHaveLength(1);
});

// A plan whose refresh token the provider refused cannot serve until its
// owner signs in again. A relayed call says so with a 403, not a 500, and the
// plan is held, so the computer reports it held and hosted Dari stops sending
// it calls.
test("a plan whose refresh the provider refused is held and answers a 403 to sign in again", async () => {
  const refreshes: string[] = [];
  const device = deps({
    fetch: async (url) => {
      refreshes.push(url);
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    },
  });
  const dead = device.subscriptions.connect(tokens({ expiresAt: new Date(Date.now() + 60_000) }), null)!;

  const response = await serveDevicePlan(device, messages(true), dead.id, SONNET);

  expect(response.status).toBe(403);
  const message = "This Claude Pro/Max/Ultra plan's sign-in no longer works. Sign in to it again.";
  expect(await response.text()).toContain(message);
  expect(device.subscriptions.get(dead.id)).toMatchObject({ unavailableReason: message });
  expect(device.subscriptions.get(dead.id)!.unavailableUntil!.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
  expect(refreshes).toHaveLength(1);
});

test("only a shared local engine serves a relayed call, and only its own model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "device-local-"));
  const entry = (share: boolean) => JSON.stringify({
    pid: process.pid, id: "local/qwen", baseUrl: "http://127.0.0.1:8123/v1",
    contextWindow: 32768, maxOutputTokens: 8192, input: ["text"], share,
  });
  const device = deps({ localModels: dir });
  const calls = provider(() => chatReply("qwen"));
  const chat = () => new Request("http://device.local/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "dari/model/local/qwen", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });

  writeFileSync(join(dir, "a.json"), entry(false));
  expect((await serveDevicePlan(device, chat(), "local/qwen", "local/qwen")).status).toBe(404);
  writeFileSync(join(dir, "a.json"), entry(true));
  expect((await serveDevicePlan(device, chat(), "local/qwen", "local/other")).status).toBe(404);
  expect(calls).toEqual([]);

  const served = await serveDevicePlan(device, chat(), "local/qwen", "local/qwen");
  expect(served.status).toBe(200);
  await served.text();
  expect(calls.map((call) => call.url)).toEqual(["http://127.0.0.1:8123/v1/chat/completions"]);
});
