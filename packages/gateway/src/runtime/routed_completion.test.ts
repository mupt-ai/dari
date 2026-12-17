import { afterAll, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { anthropicReply } from "../self_host/stub_gateway.fixtures.js";

const MODEL = "anthropic/claude-sonnet-5-5";
let providerCalls = 0;
const provider = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch() { providerCalls += 1; return anthropicReply(); },
});
afterAll(() => provider.stop(true));

// A separate process keeps other test files' module mocks out of preparation.
const modules = Object.fromEntries(Object.entries({
  handler: "../http/handler.ts",
  errors: "../http/errors.ts",
  linkErrors: "../link/errors.ts",
  selector: "../strategies/priority_selector.ts",
  platform: "../test_support/platform.ts",
}).map(([name, path]) => [name, fileURLToPath(new URL(path, import.meta.url))]));

type Ask = {
  hook?: boolean | "throws" | "cancel";
  refusal?: "grant" | "model" | "other" | "always" | "none";
  path?: string;
  stream?: boolean;
};

async function ask(options: Ask = {}) {
  const path = options.path ?? "/v1/messages";
  const body = {
    model: `dari/model/${MODEL}`,
    stream: options.stream ?? false,
    ...(path === "/v1/responses" ? { input: "hi" } : { max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  };
  const child = `
    const { createRequestHandler } = await import(${JSON.stringify(modules.handler)});
    const { HttpError } = await import(${JSON.stringify(modules.errors)});
    const { devicesOffline, linkNothingServed } = await import(${JSON.stringify(modules.linkErrors)});
    const { createPrioritySelectorBackend } = await import(${JSON.stringify(modules.selector)});
    const { testPlatform } = await import(${JSON.stringify(modules.platform)});
    const options = ${JSON.stringify(options)};
    const unavailable = { anthropic: devicesOffline(["Mac"]) };
    const original = options.refusal === "other"
      ? new HttpError(418, "Other refusal.", "other_error")
      : linkNothingServed(unavailable);
    let preparations = 0, hooks = 0, sameError = false, hookKey, hookSignal = false;
    const controller = new AbortController();
    const router = {
      router_id: "default", organization_id: "org", api_key_id: null, attributed_user_id: "user",
      link_grant_id: "grant", link_models: ["${MODEL}"], enabled_models: ["${MODEL}"],
      link_key_credential_ids: { anthropic: "granted" },
      provider_keys: { anthropic: "standin" }, provider_key_sources: { anthropic: "user" },
      model_configs: { "${MODEL}": {
        provider: "anthropic", native_model_id: "claude-sonnet-5-5", api: "anthropic-messages",
        base_url: "http://127.0.0.1:${provider.port}", cost: { input: 0, output: 0 },
      } },
      primary_retries: 0, routing_strategy: "dari", custom_config: null, evals: [],
    };
    const serve = createRequestHandler({
      platform: testPlatform({
        async resolveProviderCredential() { throw new Error("Link must never use ambient credentials"); },
        async resolveRouter() {
          preparations += 1;
          if (options.refusal === "none" || (preparations > 1 && options.refusal !== "always")) return router;
          if (options.refusal === "model") return { ...router, link_models: [], link_unavailable: unavailable };
          throw original;
        },
        ...(options.hook === undefined ? {} : { async waitForLinkDevice(key, signal) {
          hooks += 1; hookKey = key; hookSignal = signal instanceof AbortSignal;
          if (options.hook === "throws") throw new Error("Database unavailable.");
          if (options.hook === "cancel") controller.abort();
          return options.hook;
        } }),
        async recordUsage() {},
        captureRequestError(error) { sameError = error === original; },
      }),
      selectorBackend: createPrioritySelectorBackend(),
    });
    const response = await serve(new Request("http://gateway${path}", {
      method: "POST", signal: controller.signal,
      headers: { authorization: "Bearer dlk_at_test", "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: ${JSON.stringify(JSON.stringify(body))},
    }));
    process.stdout.write(JSON.stringify({ status: response.status, body: await response.text(), preparations, hooks, sameError, hookKey, hookSignal }));
    process.exit(0);
  `;
  const run = Bun.spawn([process.execPath, "-e", child], { stdout: "pipe", stderr: "inherit" });
  const output = await new Response(run.stdout).text();
  expect(await run.exited).toBe(0);
  return JSON.parse(output) as {
    status: number; body: string; preparations: number; hooks: number; sameError: boolean; hookKey?: string; hookSignal: boolean;
  };
}

for (const refusal of ["grant", "model"] as const) {
  for (const path of ["/v1/chat/completions", "/v1/responses", "/v1/messages"]) {
    for (const stream of [false, true]) {
      test(`${refusal} offline refusal prepares again for ${path}, stream=${stream}`, async () => {
        const before = providerCalls;
        const result = await ask({ refusal, path, stream, hook: true });
        expect(result).toMatchObject({ status: 200, preparations: 2, hooks: 1, hookKey: "dlk_at_test", hookSignal: true });
        expect(result.body).toContain("hi");
        expect(providerCalls - before).toBe(1);
      });
    }
  }
}

for (const refusal of ["grant", "model"] as const) {
  for (const hook of [false, undefined, "throws", "cancel"] as const) {
    test(`${refusal} offline refusal is preserved when the hook is ${String(hook)}`, async () => {
      const before = providerCalls;
      const result = await ask({ refusal, hook });
      expect(result).toMatchObject({ status: 424, preparations: 1, hooks: hook === undefined ? 0 : 1 });
      if (refusal === "grant") expect(result.sameError).toBe(true);
      expect(JSON.parse(result.body)).toMatchObject({ error: { code: "link_device_offline" } });
      expect(providerCalls).toBe(before);
    });
  }
}

test("a different preparation error never asks the hook", async () => {
  expect(await ask({ refusal: "other", hook: true })).toMatchObject({ status: 418, preparations: 1, hooks: 0, sameError: true });
});

test("a second offline refusal is returned without a third preparation", async () => {
  expect(await ask({ refusal: "always", hook: true })).toMatchObject({ status: 424, preparations: 2, hooks: 1, sameError: true });
});

test("a served request never asks the hook", async () => {
  expect(await ask({ refusal: "none", hook: true })).toMatchObject({ status: 200, preparations: 1, hooks: 0 });
});
