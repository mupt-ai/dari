import { ATTEMPT_HEADER, DeviceAttempts } from "../link/device_attempt.js";
import { afterAll, expect, test } from "bun:test";

import { fileURLToPath } from "node:url";

import { DEVICE_OFFLINE_COMMENT, RELAY_UNDELIVERED_HEADER } from "../platform/routing_contract.js";
import { codexReply } from "../self_host/stub_gateway.fixtures.js";

// Hosted Dari reaches a plan on a user's computer as the `dari` provider,
// through the relay. A computer that is offline answers 503
// `link_device_offline`: the request moves to the model's next candidate at
// once, and the offline one is not tried again.
//
// A relay revision that has been replaced marks the calls it refused without
// handing them to a computer (`x-dari-relay-replaced`). Those are asked once
// more, because the revision that took over has the computer.
const MODEL = "openai/gpt-5.5";
const calls: string[] = [];
const bodies: string[] = [];
const attempts: Array<string | null> = [];
const replaced = () => Response.json(
  { error: { message: "That computer is not connected to Dari right now.", type: "server_error", code: "link_device_offline" } },
  { status: 503, headers: { "x-dari-relay-replaced": "1" } },
);
const relay = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    calls.push(pathname);
    attempts.push(request.headers.get(ATTEMPT_HEADER));
    bodies.push(await request.text());
    // The first ask reaches the replaced revision; the second, the one that took over.
    if (pathname.startsWith("/internal/devices/gw_moved/") && calls.filter((path) => path === pathname).length === 1) return replaced();
    // Both asks reach the replaced revision.
    if (pathname.startsWith("/internal/devices/gw_left/")) return replaced();
    if (pathname.startsWith("/internal/devices/gw_offline/")) {
      return Response.json({ error: { message: "That computer is offline.", code: "link_device_offline" } }, { status: 503 });
    }
    // No computer was handed the call.
    if (pathname.startsWith("/internal/devices/gw_undelivered/")) {
      return Response.json(
        { error: { message: "That computer is not connected to Dari right now.", code: "link_device_offline" } },
        { status: 503, headers: { [RELAY_UNDELIVERED_HEADER]: "1" } },
      );
    }
    // The computer took the call and dropped before its first token.
    if (pathname.startsWith("/internal/devices/gw_dropped/")) {
      return new Response(`${DEVICE_OFFLINE_COMMENT}"Ada's MacBook"\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    if (pathname.startsWith("/internal/devices/gw_refused/")) {
      return Response.json({ error: { message: "Your sign-in was refused.", code: "invalid_token" } }, { status: 401 });
    }
    if (pathname.startsWith("/internal/devices/gw_busy/")) {
      return Response.json({ error: { message: "Try again.", code: "overloaded" } }, { status: 503 });
    }
    if (pathname.startsWith("/internal/devices/gw_cancel/")) {
      const events = await codexReply("gpt-5.5").text();
      const partial = events.slice(0, events.indexOf("event: response.completed"));
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(partial)); } }), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return codexReply("gpt-5.5");
  },
});
afterAll(() => relay.stop(true));

// The gateway runs in its own process, so no other test file's module mocks
// (strategies/routing.test.ts mocks the provider client) reach it.
const modules = Object.fromEntries(Object.entries({
  handler: "../http/handler.ts",
  contract: "../platform/routing_contract.ts",
  selector: "../strategies/priority_selector.ts",
  platform: "../test_support/platform.ts",
}).map(([name, path]) => [name, fileURLToPath(new URL(path, import.meta.url))]));

// `sameAccount`: the next candidate is the same plan's account on another of
// the user's computers, with its own credential, and the first is served on
// that plan too.
async function ask(first: string, next: string, sameAccount = false, priced = false): Promise<{ status: number; body: string; costs: Array<number | null> }> {
  const plan = (credentialId: string) => ({ apiKey: "relay-secret", subscription: "openai_codex", credentialId });
  const child = `
    const { createRequestHandler } = await import(${JSON.stringify(modules.handler)});
    const { HOSTED_DARI_PROVIDER } = await import(${JSON.stringify(modules.contract)});
    const { createPrioritySelectorBackend } = await import(${JSON.stringify(modules.selector)});
    const { testPlatform } = await import(${JSON.stringify(modules.platform)});
    const device = (gatewayId) => ({
      provider: HOSTED_DARI_PROVIDER,
      native_model_id: "dari/model/${MODEL}",
      api: "openai-responses",
      base_url: "http://127.0.0.1:${relay.port}/internal/devices/" + gatewayId + "/v1",
      headers: { "X-Dari-Device-Plan": "local" },
      cost: { input: 0, output: 0 },
    });
    const router = {
      router_id: "default", organization_id: "org", api_key_id: "key", attributed_user_id: "user",
      model_prices: ${priced ? `{"${MODEL}": {input: 0, output: 0}}` : "{}"},
      enabled_models: ["${MODEL}"],
      provider_keys: { [HOSTED_DARI_PROVIDER]: "relay-secret" },
      provider_key_sources: { [HOSTED_DARI_PROVIDER]: "user" },
      model_configs: { "${MODEL}": device(${JSON.stringify(first)}) },
      model_fallbacks: { "${MODEL}": [{ config: device(${JSON.stringify(next)})${sameAccount ? `, subscription: "openai_codex", device: ${JSON.stringify(plan("ldp_next"))}` : ""} }] },
      ${sameAccount ? `provider_credentials: { "${MODEL}": ${JSON.stringify(plan("ldp_first"))} },` : ""}
      primary_retries: 2, routing_strategy: "dari", custom_config: null, evals: [],
    };
    const costs = [];
    const serve = createRequestHandler({
      platform: testPlatform({ resolveRouter: async () => router, recordRequest: record => costs.push(record.summary.total_cost_usd) }),
      selectorBackend: createPrioritySelectorBackend(),
    });
    const controller = new AbortController();
    const response = await serve(new Request("http://gateway/v1/responses", {
      method: "POST", signal: controller.signal,
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/${MODEL}", input: "hi", stream: true }),
    }));
    let body = "";
    if (${first === "gw_cancel"}) {
      const reader = response.body.getReader();
      await reader.read();
      controller.abort();
      await reader.cancel().catch(() => {});
      for (let n = 0; n < 100 && !costs.length; n++) await Bun.sleep(5);
    } else body = await response.text();
    process.stdout.write(JSON.stringify({ status: response.status, body, costs }));
    process.exit(0);
  `;
  const run = Bun.spawn([process.execPath, "-e", child], { stdout: "pipe", stderr: "ignore" });
  const output = await new Response(run.stdout).text();
  await run.exited;
  return JSON.parse(output);
}

test("an offline computer hands the request to the next candidate without a retry", async () => {
  calls.length = 0;
  const response = await ask("gw_offline", "gw_online");

  expect(response.status).toBe(200);
  expect(response.body).toContain("response.completed");
  expect(response.costs).toEqual([null]);
  expect(calls).toEqual(["/internal/devices/gw_offline/v1/responses", "/internal/devices/gw_online/v1/responses"]);
});

test("any other 503 from hosted Dari is retried on the same candidate first", async () => {
  calls.length = 0;
  await ask("gw_busy", "gw_online");

  expect(calls.filter((path) => path.includes("gw_busy")).length).toBeGreaterThan(1);
});

test("a call a replaced relay refused is asked once more, with the same body, and served by the same candidate", async () => {
  calls.length = 0;
  bodies.length = attempts.length = 0;
  const response = await ask("gw_moved", "gw_online", false, true);

  expect(response.status).toBe(200);
  expect(response.body).toContain("response.completed");
  expect(calls).toEqual(["/internal/devices/gw_moved/v1/responses", "/internal/devices/gw_moved/v1/responses"]);
  expect(bodies[0]).toContain("\"input\"");
  expect(bodies[1]).toBe(bodies[0]!);
  expect(response.costs).toEqual([0]);
  expect(attempts[0]).toBeString();
  expect(attempts[1]).toBe(attempts[0]!);
  const device = new DeviceAttempts();
  const accept = () => device.accept(attempts[0]!, "gw_moved", "local", "/v1/responses", Buffer.from(bodies[0]!));
  expect(accept()).toBe(MODEL);
  expect(accept()).toBeNull();
});

test("refused that way twice, the request moves to the next candidate", async () => {
  calls.length = 0;
  const response = await ask("gw_left", "gw_online");

  expect(response.status).toBe(200);
  expect(calls).toEqual([
    "/internal/devices/gw_left/v1/responses",
    "/internal/devices/gw_left/v1/responses",
    "/internal/devices/gw_online/v1/responses",
  ]);
});

// The same account on another computer stands in only for a call the relay
// never handed to the first computer. A computer that took the call and then
// dropped, even before its first token, may have sent it on to the provider,
// so the call is not served again; nor after any other failure, where the
// other computer has the same quota and the same sign-in.
test("the same account's other computer serves a call no computer was handed, and only then", async () => {
  calls.length = 0;
  const served = await ask("gw_undelivered", "gw_online", true);
  expect(served.status).toBe(200);
  expect(served.body).toContain("response.completed");
  expect(calls).toEqual(["/internal/devices/gw_undelivered/v1/responses", "/internal/devices/gw_online/v1/responses"]);

  for (const first of ["gw_offline", "gw_dropped", "gw_refused"]) {
    calls.length = 0;
    const response = await ask(first, "gw_online", true);
    expect(response.body).not.toContain("response.completed");
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((path) => path.startsWith(`/internal/devices/${first}/`))).toBe(true);
  }
});

test("the owner settles once when the client cancels a delegated stream", async () => {
  calls.length = 0;
  const result = await ask("gw_cancel", "gw_online");
  expect(result.status).toBe(200);
  expect(result.costs).toEqual([null]);
  expect(calls).toEqual(["/internal/devices/gw_cancel/v1/responses"]);
});
