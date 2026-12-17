import { expect, test } from "bun:test";
import { handle, inference, type FallbackEvent } from "@mupt-ai/dari-gateway/sdk";

const endpoint = "chat/completions";
const body = { model: "local/first", messages: [{ role: "user", content: "hello" }] };
const sse = { "content-type": "text/event-stream" };

function chunk(content: string, finish = false) {
  const choice = { index: 0, delta: { role: "assistant", content }, finish_reason: finish ? "stop" : null };
  return `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
}

function provider(script: (request: Request) => Response) {
  const calls: { path: string; model: string; stream: boolean }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { model, stream } = await request.json() as { model: string; stream: boolean };
      calls.push({ path: new URL(request.url).pathname, model, stream });
      return script(request);
    },
  });
  function local(id: string) {
    return { provider: "local", id, baseUrl: `${server.url}${id}/v1` } as const;
  }
  return {
    calls,
    routes: [{ credentials: local("a") }, { credentials: local("b"), model: "local/second" }],
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}

async function readUntil(reader: ReadableStreamDefaultReader<string>, marker: string) {
  let text = "";
  while (!text.includes(marker)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`Stream ended before ${marker}: ${text}`);
    text += value;
  }
  return text;
}

test("handle delivers the first SSE delta while the provider is still generating", async () => {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  await using engine = provider(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
      controller.enqueue(encoder.encode(chunk("early")));
    },
  }), { headers: sse }));
  const request = new Request(`http://app.invalid/v1/${endpoint}`, {
    method: "POST", body: JSON.stringify({ ...body, stream: true }),
  });
  const response = await handle(request, { routes: engine.routes });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  await readUntil(reader, "early");
  output.enqueue(encoder.encode(chunk("late", true) + "data: [DONE]\n\n"));
  output.close();
  expect(await readUntil(reader, "[DONE]")).toContain("late");
  expect(engine.calls).toEqual([{ path: "/a/v1/chat/completions", model: "first", stream: true }]);
});

for (const [status, fallbackOnTransient, reason] of [
  [429, false, "exhausted"], [503, false, null], [503, true, "transient"], [403, true, null],
] as const) {
  test(`inference handles HTTP ${status} with transient fallback ${fallbackOnTransient}`, async () => {
    await using engine = provider(request => new URL(request.url).pathname.startsWith("/a/")
      ? Response.json({ error: { message: "unavailable" } }, { status })
      : new Response(chunk("backup", true) + "data: [DONE]\n\n", { headers: sse }));
    const events: FallbackEvent[] = [];
    const response = await inference({ endpoint, body, routes: engine.routes, fallbackOnTransient,
      onFallback: event => events.push(event) });
    const result = await response.json();
    const first = { path: "/a/v1/chat/completions", model: "first", stream: true };
    if (!reason) {
      expect(response.status).toBe(status);
      expect(engine.calls).toEqual([first]);
      expect(events).toEqual([]);
      return;
    }
    expect(response.status).toBe(200);
    expect(result).toMatchObject({ choices: [{ message: { content: "backup" } }] });
    expect(engine.calls).toEqual([first, { path: "/b/v1/chat/completions", model: "second", stream: true }]);
    expect(events).toEqual([{ from: { id: "a", model: "local/first" }, to: { id: "b", model: "local/second" }, reason }]);
  });
}

test("aborting a live inference disconnects the provider without trying the backup", async () => {
  const disconnected = Promise.withResolvers<void>();
  await using engine = provider(request => {
    request.signal.addEventListener("abort", () => disconnected.resolve());
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(chunk("started"))); },
    }), { headers: sse });
  });
  const controller = new AbortController();
  const response = await inference({ endpoint, body: { ...body, stream: true }, routes: engine.routes,
    signal: controller.signal, fallbackOnTransient: true });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  await readUntil(reader, "started");
  controller.abort();
  await disconnected.promise;
  expect(engine.calls).toHaveLength(1);
});

test("inference does not retry a provider failure after delivering stream output", async () => {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  await using engine = provider(request => {
    if (new URL(request.url).pathname.startsWith("/b/")) {
      return new Response(chunk("backup", true) + "data: [DONE]\n\n", { headers: sse });
    }
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
        controller.enqueue(encoder.encode(chunk("partial")));
      },
    }), { headers: sse });
  });
  const events: FallbackEvent[] = [];
  const response = await inference({
    endpoint, body: { ...body, stream: true }, routes: engine.routes,
    fallbackOnTransient: true, onFallback: event => events.push(event),
  });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  await readUntil(reader, "partial");
  output.enqueue(encoder.encode('data: {"error":{"message":"unavailable","code":503}}\n\n'));
  output.close();
  expect(await readUntil(reader, "[DONE]")).toContain('"finish_reason":"error"');
  expect(engine.calls).toEqual([{ path: "/a/v1/chat/completions", model: "first", stream: true }]);
  expect(events).toEqual([]);
});
