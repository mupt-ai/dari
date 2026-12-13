import { afterAll, expect, test } from "bun:test";
import { playground } from "./app";
import { chat, usage } from "./client.js";

const app = await playground();
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
const base = server.url.origin;
afterAll(async () => {
  await server.stop(true);
  await app.stop();
});

test("overlapping grants isolate credentials and completed usage on one gateway", async () => {
  const coral = [], pine = [], reef = [];
  await Promise.all([
    chat(base, "coral", "shared", true, text => coral.push(text)),
    chat(base, "pine", "shared", false, text => pine.push(text)),
    chat(base, "coral", "reef", true, text => reef.push(text)),
  ]);
  expect(coral.length).toBeGreaterThan(1);
  expect(coral.join("")).toBe("Hello from coral on shared.");
  expect(pine).toEqual(["Hello from pine on shared."]);
  expect(reef.join("")).toBe("Hello from coral on reef.");
  expect(await usage(base, "coral")).toBe("coral · 2 completed · 10 input tokens · 6 output tokens");
  expect(await usage(base, "pine")).toBe("pine · 1 completed · 5 input tokens · 3 output tokens");
});

test("invalid callers, ungranted models, automatic routing and bad JSON never reach the provider", async () => {
  const calls = app.calls;
  const before = await usage(base, "pine");
  await expect(chat(base, "unknown", "shared", false)).rejects.toThrow("401");
  await expect(usage(base, "unknown")).rejects.toThrow("401");
  await expect(chat(base, "pine", "reef", true)).rejects.toThrow("not enabled");
  for (const body of ["{", JSON.stringify({ model: "dari/routing", messages: [{ role: "user", content: "Hi" }] })]) {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { authorization: "Bearer pine", "content-type": "application/json" }, body,
    });
    expect(response.status).toBe(400);
  }
  expect(await usage(base, "pine")).toBe(before);
  expect(app.calls).toBe(calls);
});
