import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";

import type { Gateway } from "./gateway.js";
import { type NodeHandlerOptions, serveNode, withoutProviderNetworkTools } from "./node.js";

async function withServer(
  options: Omit<NodeHandlerOptions, "url" | "mountPath"> | { gateway: Gateway },
  run: (base: string) => Promise<void>,
) {
  const server = createServer(async (req, res) => {
    const mount = options.gateway
      ? { ...options, mountPath: "/api" }
      : { ...options, mountPath: "/api", url: new URL(req.url!, "http://example.test") };
    if (!await serveNode(req, res, mount)) {
      res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    await run(`http://127.0.0.1:${address.port}/api`);
  } finally {
    server.close();
  }
}

test("mount strips just the path prefix and decodes before rewriting JSON", async () => {
  await withServer({
    rewriteBody: withoutProviderNetworkTools,
    handle: async (req) => Response.json({
      url: req.url,
      key: req.headers.get("x-api-key"),
      encoding: req.headers.get("content-encoding"),
      length: req.headers.get("content-length"),
      body: await req.text(),
    }, { status: 201, headers: { "x-example": "yes" } }),
  }, async (base) => {
    expect((await fetch(`${base}x`)).status).toBe(404);
    expect(await (await fetch(base)).json()).toMatchObject({ url: "http://example.test/" });
    const response = await fetch(`${base}/v1/responses?a=2`, {
      method: "POST",
      headers: { "content-encoding": "gzip, identity, gzip", "x-api-key": "key" },
      body: gzipSync(gzipSync('{"tools":[{"type":"mcp"}],"tool_choice":"required","input":"Hi"}')),
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("x-example")).toBe("yes");
    expect(await response.json()).toEqual({
      url: "http://example.test/v1/responses?a=2", key: "key", encoding: null, length: null, body: '{"input":"Hi"}',
    });
    for (const body of ['{ "input" : 4 }', "[]", "not JSON"]) {
      const answer = await fetch(base, { method: "POST", body });
      expect(await answer.json()).toMatchObject({ body });
    }
  });
});

test("bad outer and inner compression and unsupported layers never reach the handler", async () => {
  await withServer({ handle: () => new Response("unexpected") }, async (base) => {
    for (const [encoding, body, status] of [
      ["gzip, gzip", "bad", 400],
      ["gzip, gzip", gzipSync("bad"), 400],
      ["br, gzip, gzip, br", "", 415],
      ["unknown", "", 415],
    ] as const) {
      const result = await fetch(base, { method: "POST", headers: { "content-encoding": encoding }, body });
      expect(result.status).toBe(status);
      await result.text();
    }
  });
});

test("early refusal takes precedence over decoding", async () => {
  await withServer({
    beforeRequest: () => new Response("refused", { status: 403 }),
    handle: () => new Response("unexpected"),
  }, async (base) => {
    const result = await fetch(base, {
      method: "POST", headers: { "content-encoding": "unknown" }, body: "bad",
    });
    expect(result.status).toBe(403);
    expect(await result.text()).toBe("refused");
  });
});

test("disconnecting during a streamed response aborts the Fetch request", async () => {
  let aborted!: () => void;
  const disconnected = new Promise<void>((resolve) => { aborted = resolve; });
  await withServer({ handle(request) {
    request.signal.addEventListener("abort", aborted);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("first")); },
    }));
  } }, async (base) => {
    const controller = new AbortController();
    const response = await fetch(base, { signal: controller.signal });
    const first = await response.body!.getReader().read();
    expect(new TextDecoder().decode(first.value)).toBe("first");
    controller.abort();
    await disconnected;
  });
});

test("network filtering preserves client functions and unrelated plugins without mutating the input", () => {
  const local = { type: "function", name: "web_search" };
  const payload = {
    tools: [local, { type: "web_fetch_20250910", name: "fetch" }, { type: "openrouter:web_search" }, { type: "mcp_toolset" }],
    tool_choice: { type: "tool", name: "fetch" },
    plugins: [{ id: "web" }, { id: "other" }],
    mcp_servers: [], web_search_options: {},
  };
  const filtered = withoutProviderNetworkTools(payload);
  expect(filtered).toEqual({ tools: [local], plugins: [{ id: "other" }] });
  expect(payload.tools).toHaveLength(4);
  expect(withoutProviderNetworkTools(filtered)).toBe(filtered);
});

test("the Node mount forwards each cookie separately", async () => {
  const cookies = ["session=ok; HttpOnly", "state=; Max-Age=0"];
  await withServer({ handle() {
    const headers = new Headers();
    for (const cookie of cookies) headers.append("set-cookie", cookie);
    return new Response(null, { headers });
  } }, async base => {
    expect((await fetch(base)).headers.getSetCookie()).toEqual(cookies);
  });
});

test("gateway shorthand derives the path and query from the incoming request", async () => {
  const gateway: Gateway = {
    async fetch(request) {
      expect(this).toBe(gateway);
      const url = new URL(request.url);
      return new Response(url.pathname + url.search);
    },
  };
  await withServer({ gateway }, async (base) => {
    expect((await fetch(`${base}-other`)).status).toBe(404);
    expect(await (await fetch(`${base}/v1/models?detail=1`)).text()).toBe("/v1/models?detail=1");
  });
});
