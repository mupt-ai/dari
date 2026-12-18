import { afterAll, beforeAll, expect, test } from "bun:test";

import { fileURLToPath } from "node:url";

import { CustomerDisconnectedError } from "../runtime/customer_disconnect.js";
import { acquirePlanSlot } from "./plan_concurrency.js";

// Whether a slot request has settled, after everything already queued has run.
async function state(slot: Promise<unknown>): Promise<"granted" | "refused" | "waiting"> {
  return await Promise.race([
    slot.then(() => "granted" as const, () => "refused" as const),
    Bun.sleep(0).then(() => "waiting" as const),
  ]);
}

test("calls past an account's cap get its slots in the order they asked, and a caller that leaves gives up its place", async () => {
  const first = await acquirePlanSlot("unit:queue", 1, new AbortController().signal);
  const leaving = new AbortController();
  const left = acquirePlanSlot("unit:queue", 1, leaving.signal);
  const second = acquirePlanSlot("unit:queue", 1, new AbortController().signal);
  const third = acquirePlanSlot("unit:queue", 1, new AbortController().signal);

  leaving.abort();
  expect(await state(left)).toBe("refused");
  await expect(left).rejects.toBeInstanceOf(CustomerDisconnectedError);
  first();
  // Freeing a slot twice frees it once.
  first();
  expect(await state(second)).toBe("granted");
  expect(await state(third)).toBe("waiting");
  (await second)();
  expect(await state(third)).toBe("granted");
  (await third)();
});

test("a caller allowing more calls at once still waits while a stricter caller's call runs", async () => {
  const strict = await acquirePlanSlot("unit:mixed", 1, new AbortController().signal);
  const loose = acquirePlanSlot("unit:mixed", 4, new AbortController().signal);
  expect(await state(loose)).toBe("waiting");
  strict();
  expect(await state(loose)).toBe("granted");
  (await loose)();
});

// The gateway, serving plans of one kind capped at one call at once, against a
// stand-in provider that holds each streamed reply open until the test ends it.
// It runs in its own process, so no other test file's module mocks
// (strategies/routing.test.ts mocks the provider client) reach it.
const MODEL = "openai/gpt-5.5";

type Held = { label: string; token: string; finish(): void; fail(): void };
const held: Held[] = [];

const encoder = new TextEncoder();
const event = (body: Record<string, unknown>) => encoder.encode(`event: ${String(body.type)}\ndata: ${JSON.stringify(body)}\n\n`);
const message = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "hi", annotations: [] }] };
const response = { id: "resp_1", object: "response", model: "gpt-5.5", status: "in_progress", output: [] };

const provider = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = await request.json() as { input: Array<{ content: Array<{ text?: string }> | string }> };
    const content = body.input.at(-1)!.content;
    const label = typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
    const token = request.headers.get("authorization")!.replace(/^Bearer /, "");
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        // Output starts at once, so the gateway commits to the stream; the rest waits.
        controller.enqueue(event({ type: "response.created", sequence_number: 0, response }));
        controller.enqueue(event({ type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...message, status: "in_progress", content: [] } }));
        controller.enqueue(event({ type: "response.output_text.delta", sequence_number: 2, output_index: 0, item_id: "msg_1", content_index: 0, delta: "hi" }));
        held.push({
          label,
          token,
          finish() {
            controller.enqueue(event({ type: "response.output_item.done", sequence_number: 3, output_index: 0, item: message }));
            controller.enqueue(event({
              type: "response.completed",
              sequence_number: 4,
              response: { ...response, status: "completed", output: [message], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } },
            }));
            controller.close();
          },
          // The stream ends before the reply does.
          fail() {
            controller.close();
          },
        });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  },
});

const handler = fileURLToPath(new URL("../http/handler.ts", import.meta.url));
const selector = fileURLToPath(new URL("../strategies/priority_selector.ts", import.meta.url));
const platform = fileURLToPath(new URL("../test_support/platform.ts", import.meta.url));

// The gateway key names the plan that serves it: plans `a` and `b` are one
// ChatGPT account, `c` another plan whose account the gateway does not know.
const child = `
  const { createRequestHandler } = await import(${JSON.stringify(handler)});
  const { createPrioritySelectorBackend } = await import(${JSON.stringify(selector)});
  const { testPlatform } = await import(${JSON.stringify(platform)});
  const plans = {
    a: { apiKey: "tok-a", subscription: "openai_codex", credentialId: "plan-a", accountId: "acct-1" },
    b: { apiKey: "tok-b", subscription: "openai_codex", credentialId: "plan-b", accountId: "acct-1" },
    c: { apiKey: "tok-c", subscription: "openai_codex", credentialId: "plan-c" },
  };
  const router = (apiKey) => ({
    router_id: "default", organization_id: "org", api_key_id: "key", attributed_user_id: "user",
    enabled_models: ["${MODEL}"],
    provider_keys: {},
    provider_credentials: { "${MODEL}": plans[apiKey] },
    model_configs: { "${MODEL}": {
      provider: "openai", native_model_id: "gpt-5.5", api: "openai-responses",
      base_url: "http://127.0.0.1:${provider.port}/v1", cost: { input: 0, output: 0 },
    } },
    primary_retries: 0, routing_strategy: "dari", custom_config: null, evals: [],
  });
  const serve = createRequestHandler({
    platform: testPlatform({ resolveRouter: async ({ apiKey }) => router(apiKey), planConcurrency: { openai_codex: 1 } }),
    selectorBackend: createPrioritySelectorBackend(),
  });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: serve });
  process.stdout.write(String(server.port) + "\\n");
`;
const gateway = Bun.spawn([process.execPath, "-e", child], { stdout: "pipe", stderr: "ignore" });
let gatewayUrl = "";

beforeAll(async () => {
  const reader = gateway.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  gatewayUrl = `http://127.0.0.1:${new TextDecoder().decode(value).trim()}`;
});

afterAll(async () => {
  gateway.kill();
  await provider.stop(true);
});

function ask(plan: string, label: string, options: { stream?: boolean; signal?: AbortSignal } = {}): Promise<Response> {
  return fetch(`${gatewayUrl}/v1/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${plan}`, "content-type": "application/json" },
    body: JSON.stringify({ model: `dari/model/${MODEL}`, input: label, stream: options.stream ?? true }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

async function reaches(label: string): Promise<Held> {
  for (let tries = 0; tries < 500; tries += 1) {
    const call = held.find((entry) => entry.label === label);
    if (call !== undefined) return call;
    await Bun.sleep(10);
  }
  throw new Error(`${label} never reached the provider; it saw ${JSON.stringify(held.map((entry) => entry.label))}`);
}

// Long enough for a call that is not held back to reach the provider.
async function heldBack(label: string): Promise<void> {
  await Bun.sleep(300);
  expect(held.map((entry) => entry.label)).not.toContain(label);
}

test("a plan's call waits while another holds its slot, which frees when that stream ends, fails, or its client leaves", async () => {
  held.length = 0;
  const first = await ask("a", "first");
  const firstCall = await reaches("first");

  // A completion, not only a stream, waits its turn.
  const second = ask("a", "second", { stream: false });
  await heldBack("second");
  firstCall.finish();
  expect(await first.text()).toContain("response.completed");

  const secondCall = await reaches("second");
  const leaving = new AbortController();
  const third = ask("a", "third", { signal: leaving.signal });
  await heldBack("third");
  secondCall.fail();
  expect((await second).ok).toBe(false);

  await reaches("third");
  const fourth = ask("a", "fourth");
  await heldBack("fourth");
  // The third's client leaves mid-stream.
  await third;
  leaving.abort();
  (await reaches("fourth")).finish();
  expect(await (await fourth).text()).toContain("response.completed");
});

test("plans of one account share its cap, and another plan has its own", async () => {
  held.length = 0;
  const first = await ask("a", "on a");
  const firstCall = await reaches("on a");

  const sameAccount = ask("b", "on b");
  const otherPlan = await ask("c", "on c");
  (await reaches("on c")).finish();
  expect(await otherPlan.text()).toContain("response.completed");
  await heldBack("on b");

  firstCall.finish();
  await first.text();
  const sameAccountCall = await reaches("on b");
  expect(sameAccountCall.token).toBe("tok-b");
  sameAccountCall.finish();
  expect(await (await sameAccount).text()).toContain("response.completed");
});
