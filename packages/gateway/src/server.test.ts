import { expect, test } from "bun:test";
import { startServer } from "@mupt-ai/dari-gateway/bun";

test("a listener delegates requests to its own gateway and preserves the response", async () => {
  const listen = (id: string) => startServer({
    port: 0,
    gateway: {
      async fetch(request) {
        return new Response(`${id}:${new URL(request.url).pathname}`, { status: 202 });
      },
    },
  });
  const a = listen("a");
  const b = listen("b");
  try {
    const results = await Promise.all([a, b].map(async server => {
      const response = await fetch(`http://127.0.0.1:${server.port}/test`);
      expect(response.status).toBe(202);
      return response.text();
    }));
    expect(results).toEqual(["a:/test", "b:/test"]);
  } finally {
    await Promise.all([a.stop(true), b.stop(true)]);
  }
});
