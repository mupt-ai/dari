import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { localChatGPTBinding, localChatGPTRequest } from "./local_chatgpt.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { tokens } from "./subscriptions/test_support.js";

test("a native request rechecks consent on every use, without relaying prompts or credentials", async () => {
  const store = new SubscriptionStore(new Database(":memory:"));
  const account = store.connect(tokens({ provider: "openai_codex", accountId: "workspace" }), null)!;
  const binding = localChatGPTBinding(store, account);
  expect(binding).toMatch(/^siwc_[a-f0-9]{64}$/);
  expect(localChatGPTBinding(store, { ...account, refreshToken: "codex" })).toBeNull();
  expect(localChatGPTBinding(store, { ...account, owner: "other" })).toBeNull();
  const model = "dari/model/openai/gpt-5.6-sol";
  const plan = { local_chatgpt: binding, kind: "openai_codex", kept_by: "device", state: "ready",
    device: { id: "gw_mac", online: true }, models: [{ id: model }] };
  let checks = 0, served = 0;
  const local = { kind: "local", state: "ready", device: plan.device, kept_by: "device", models: [{ id: "dari/model/local/qwen" }] };
  const run = (plans: unknown[], status = 200, requested = model) => localChatGPTRequest(new Request("http://127.0.0.1/v1/link/local/responses", {
    method: "POST", headers: { authorization: "Bearer dlk_at_fixture", "x-api-key": "ignore" },
    body: JSON.stringify({ model: requested, input: "private" }),
  }), store, "gw_mac", async (request, id, name, pin) => {
    served++;
    if (requested === model) {
      expect(id).toBe(account.id);
      expect(name).toBe("openai/gpt-5.6-sol");
      expect(pin).toBe(binding!);
    } else {
      expect(id).toBe("local/qwen");
      expect(name).toBe(id);
      expect(pin).toBeUndefined();
    }
    expect(request.headers.has("x-api-key")).toBe(false);
    expect(request.headers.has("authorization")).toBe(false);
    expect(await request.json()).toEqual({ model: requested, input: "private" });
    return Response.json({ ok: true });
  }, async (url, init) => {
    checks++;
    expect(url).toBe("https://routing.dari.dev/v1/link/grant");
    expect(init.redirect).toBe("error");
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ authorization: "Bearer dlk_at_fixture" });
    return Response.json({ scope: "route", state: "ready", plans }, { status });
  });
  expect((await run([plan])).status).toBe(200);
  expect((await run([plan], 401)).status).toBe(403);
  expect((await run([plan, plan])).status).toBe(403);
  expect((await run([plan], 200, "dari/routing")).status).toBe(403);
  expect((await run([plan], 200, "dari/model/openai/other")).status).toBe(403);
  expect((await run([{ ...plan, device: { id: "other", online: true } }])).status).toBe(403);
  expect((await run([{ ...plan, local_chatgpt: localChatGPTBinding(store, { ...account, accountId: "other" }) }])).status).toBe(403);
  expect(checks).toBe(6);
  expect(served).toBe(1);
  expect((await run([local, plan])).status).toBe(200);
  expect((await run([local, plan], 200, "dari/model/local/qwen")).status).toBe(200);
  expect((await run([local, plan], 200, "dari/model/local/other")).status).toBe(403);
  expect((await run([local], 200, "dari/model/local/qwen")).status).toBe(403);
  expect((await run([{ ...local, state: "unavailable" }, plan], 200, "dari/model/local/qwen")).status).toBe(403);
  expect((await run([local, { ...plan, state: "unavailable" }])).status).toBe(403);
  expect((await run([plan, { ...local, kind: "api_key" }])).status).toBe(403);
  expect((await run([plan, { ...local, device: { id: "other", online: true } }])).status).toBe(403);
  expect(served).toBe(3);
});
