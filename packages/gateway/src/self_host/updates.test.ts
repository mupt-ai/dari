import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claimUpdate, takeOver, updateEnvironment } from "./updates.js";

test("a gateway claims its own pending update once, and one without `now` only when idle", () => {
  const dir = mkdtempSync(join(tmpdir(), "dari-update-"));
  try {
    const request = join(dir, "update");
    const future = Date.now() + 30_000;
    for (const stale of ["", `${process.pid} 0 now`, `${process.pid + 1} ${future} now`]) {
      writeFileSync(request, stale);
      expect(claimUpdate(request, () => true)).toBe(false);
    }
    writeFileSync(request, `${process.pid} ${future}`);
    expect(claimUpdate(request, () => false)).toBe(false);
    expect(existsSync(request)).toBe(true);
    expect(claimUpdate(request, () => true)).toBe(true);
    expect(claimUpdate(request, () => true)).toBe(false);
    writeFileSync(request, `${process.pid} ${future} now`);
    expect(claimUpdate(request, () => false)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a gateway takes the port once the one serving claims its request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dari-update-"));
  const request = join(dir, "update");
  const old = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("old") });
  const checks = setInterval(() => {
    if (claimUpdate(request, () => false)) void old.stop(false);
  }, 10);
  try {
    const next = await takeOver(request, String(process.pid), () =>
      Bun.serve({ hostname: "127.0.0.1", port: old.port!, fetch: () => new Response("new") }));
    expect(await (await fetch(next.url)).text()).toBe("new");
    expect(existsSync(request)).toBe(false);
    await next.stop(true);
  } finally {
    clearInterval(checks);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a streaming response keeps the Bun gateway busy until the stream ends", async () => {
  let finish!: () => void;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
        finish = () => controller.close();
      },
    }), { headers: { "Content-Type": "text/event-stream" } }),
  });
  try {
    const response = await fetch(server.url);
    expect(server.pendingRequests).toBeGreaterThan(0);
    finish();
    expect(await response.text()).toBe("data: hello\n\n");
    expect(server.pendingRequests).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test("the updater inherits proxy and CA settings without gateway credentials", () => {
  const network = {
    https_proxy: "https://example.test",
    HTTP_PROXY: "http://example.test",
    no_proxy: "localhost",
    ALL_PROXY: "socks5://example.test",
    SSL_CERT_FILE: "/cert.pem",
    SSL_CERT_DIR: "/certs",
    NODE_EXTRA_CA_CERTS: "/extra.pem",
  };
  const env = updateEnvironment({
    ...network, PORT: "7340", DARI_GATEWAY_KEYS: "test", DARI_HOSTED_API_KEY: "test", DARI_LINK_DEVICE_TOKEN: "test",
  });
  expect(env).toMatchObject({ ...network, DARI_GATEWAY_PORT: "7340" });
  expect(env.DARI_GATEWAY_KEYS).toBeUndefined();
  expect(env.DARI_HOSTED_API_KEY).toBeUndefined();
  expect(env.DARI_LINK_DEVICE_TOKEN).toBeUndefined();
});
