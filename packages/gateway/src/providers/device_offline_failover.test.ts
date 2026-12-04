import { afterAll, expect, test } from "bun:test";

import { fileURLToPath } from "node:url";

import { codexReply } from "../self_host/stub_gateway.js";

// Hosted Dari reaches a plan on a user's computer as the `dari` provider,
// through the relay. A computer that is offline answers 503
// `link_device_offline`: the request moves to the model's next candidate at
// once, and the offline one is not tried again.
const MODEL = "openai/gpt-5.5";
const calls: string[] = [];
const relay = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    calls.push(pathname);
    if (pathname.startsWith("/internal/devices/gw_offline/")) {
      return Response.json({ error: { message: "That computer is offline.", code: "link_device_offline" } }, { status: 503 });
    }
    if (pathname.startsWith("/internal/devices/gw_busy/")) {
      return Response.json({ error: { message: "Try again.", code: "overloaded" } }, { status: 503 });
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

async function ask(first: string, next: string): Promise<{ status: number; body: string }> {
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
      cost: { input: 0, output: 0 },
    });
    const router = {
      router_id: "default", organization_id: "org", api_key_id: "key", attributed_user_id: "user",
      enabled_models: ["${MODEL}"],
      provider_keys: { [HOSTED_DARI_PROVIDER]: "relay-secret" },
      provider_key_sources: { [HOSTED_DARI_PROVIDER]: "user" },
      model_configs: { "${MODEL}": device(${JSON.stringify(first)}) },
      model_fallbacks: { "${MODEL}": [{ config: device(${JSON.stringify(next)}) }] },
      primary_retries: 2, routing_strategy: "dari", custom_config: null, evals: [],
    };
    const serve = createRequestHandler({
      platform: testPlatform({ resolveRouter: async () => router }),
      selectorBackend: createPrioritySelectorBackend(),
    });
    const response = await serve(new Request("http://gateway/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      body: JSON.stringify({ model: "dari/model/${MODEL}", input: "hi", stream: true }),
    }));
    process.stdout.write(JSON.stringify({ status: response.status, body: await response.text() }));
    process.exit(0);
  `;
  const run = Bun.spawn([process.execPath, "-e", child], { stdout: "pipe", stderr: "ignore" });
  const output = await new Response(run.stdout).text();
  await run.exited;
  return JSON.parse(output) as { status: number; body: string };
}

test("an offline computer hands the request to the next candidate without a retry", async () => {
  calls.length = 0;
  const response = await ask("gw_offline", "gw_online");

  expect(response.status).toBe(200);
  expect(response.body).toContain("response.completed");
  expect(calls).toEqual(["/internal/devices/gw_offline/v1/responses", "/internal/devices/gw_online/v1/responses"]);
});

test("any other 503 from hosted Dari is retried on the same candidate first", async () => {
  calls.length = 0;
  await ask("gw_busy", "gw_online");

  expect(calls.filter((path) => path.includes("gw_busy")).length).toBeGreaterThan(1);
});
