import { expect, test } from "bun:test";
import { createLink, type LinkConnectionSecret } from "../link.js";
import { decodeCredentials, encodeCredentials } from "./credentials.js";
import { linkModels, linkRequestName, linkedModel, resolveLinkModel } from "./models.js";

const app = { clientId: "client", clientSecret: "secret", gatewayUrl: "https://gateway.test/" };
const entry = (key: string) => ({ kind: "api_key" as const, key, provider: "openai" });
const bundle = (names: Record<string, string>) =>
  encodeCredentials(Object.fromEntries(Object.entries(names).map(([id, key]) => [id, entry(key)])));
const secret = (id: string, credentials?: string): LinkConnectionSecret => ({
  refreshToken: `dlk_rt_${id}`, credentials,
  grant: { grantId: id, plans: [], models: [{ id: "dari/model/openai/test", name: "Test", client: null, deprecated: false, context_window: 100 }] },
});
function mock(handler: (path: string, init: RequestInit) => Response) {
  return { ...app, fetch: ((url, init) => {
    expect(init?.redirect).toBe("error");
    return Promise.resolve(handler(new URL(String(url)).pathname, init!));
  }) as typeof fetch };
}
const tokens = (id: string) => ({ grant_id: id, access_token: `access_${id}`, refresh_token: `dlk_rt_${id}`, expires_in: 3600 });

test("the server SDK binds the confidential app for approval and revocation", async () => {
  expect(() => createLink({ ...app, clientSecret: "" })).toThrow();
  const link = createLink(mock((path, init) => {
    if (path === "/v1/link/link_token/create") {
      expect(JSON.parse(String(init.body))).toEqual({ client_id: app.clientId, secret: app.clientSecret, keep: "app" });
      return Response.json({ link_token: "popup", expiration: "later" });
    }
    expect(path).toBe("/v1/link/revoke");
    expect((init.body as URLSearchParams).get("token")).toBe("dlk_rt_a");
    return new Response(null, { status: 204 });
  }));
  expect(await link.createToken({ keep: "app" })).toEqual({ linkToken: "popup", expiration: "later" });
  await link.revoke(secret("a"));
});

test("approval merges the locked record, prunes removed and moved plans and never sends the stored bundle", async () => {
  const client = mock((path, init) => {
    expect(path).toBe("/v1/link/token");
    expect((init.body as URLSearchParams).has("credentials")).toBe(false);
    return Response.json({ ...tokens("a"), plans: [{ id: "a" }, { id: "b" }, { id: "c", kept_by: "device" }], credentials: bundle({ b: "added" }) });
  });
  const previous = secret("a", bundle({ a: "old" }));
  await createLink(client).connect({ code: "code" }, previous, async (_, apply) => {
    const saved = apply(secret("a", bundle({ a: "newer", c: "moved", d: "removed" })));
    expect(decodeCredentials(saved.credentials!)).toEqual({ a: entry("newer"), b: entry("added") });
    expect(saved).not.toHaveProperty("accessToken");
  });
});

test("replacement cleans up only the losing grant; failed updates don't revoke the existing grant", async () => {
  const previous = secret("old", bundle({ a: "private" }));
  const ended: string[] = [];
  const client = mock((path, init) => {
    const form = init.body as URLSearchParams;
    if (path === "/v1/link/revoke") {
      ended.push(form.get("token")!);
      return new Response(null, { status: 204 });
    }
    return Response.json({ ...tokens(form.get("code")!), plans: [{ id: "a" }] });
  });
  await expect(createLink(client).connect({ code: "old" }, previous, async () => { throw Error("rollback"); })).rejects.toThrow("rollback");
  await expect(createLink(client).connect({ code: "new" }, previous, async (_, apply) => {
    apply(secret("winner"));
  })).rejects.toMatchObject({ status: 409 });
  await createLink(client).connect({ code: "next" }, previous, async (draft) => {
    expect(draft.credentials).toBeUndefined();
    expect(ended).toEqual(["dlk_rt_new"]);
  });
  expect(ended).toEqual(["dlk_rt_new", "dlk_rt_old"]);
});

test("child retry uses the committed refresh, preserving concurrent rotations, additions and removals", async () => {
  let record = secret("child_connection", bundle({ a: "old", b: "old", c: "drop", d: "remove" }));
  let attempts = 0;
  const client = mock((path, init) => {
    const form = init.body as URLSearchParams;
    if (path.endsWith("/credentials/refresh")) {
      record = secret("child_connection", bundle({ a: "old", b: "rotated", c: "drop", e: "added" }));
      return Response.json({ credentials: bundle({ a: "fresh", b: "old", d: "remove" }), dropped: ["c"] });
    }
    if (form.get("grant_type") === "refresh_token") return Response.json(tokens("child_connection"));
    expect(form.get("model")).toBe("dari/model/openai/test");
    expect(form.get("thinking")).toBe("high");
    expect(form.get("tags")).toBe("run=1");
    if (!attempts++) return Response.json({ error: "credentials_expired" }, { status: 401 });
    expect(form.get("credentials")).toBe(record.credentials!);
    expect(decodeCredentials(record.credentials!)).toEqual({ a: entry("fresh"), b: entry("rotated"), e: entry("added") });
    return Response.json({ access_token: "child", expires_in: 60, models: [] });
  });
  const connection = await createLink(client).connection({
    load: async () => record, update: async (apply) => { record = apply(record); },
  });
  const child = await connection.child({ models: [{ model: "openai/test", thinking: "high" }], tags: { run: "1" } });
  expect(child).toMatchObject({ accessToken: "child", openAiBase: "https://gateway.test/v1", host: "gateway.test" });
  expect(child).not.toHaveProperty("refreshToken");
  expect(attempts).toBe(2);
});

test("forward accepts only inference routes, rewrites names, and isolates headers and grants", async () => {
  let current = secret("forward_connection");
  let calls = 0;
  const client = mock((path, init) => {
    if (path.endsWith("/token")) return Response.json(tokens("forward_connection"));
    calls++;
    expect(path).toBe("/v1/messages");
    expect(JSON.parse(String(init.body)).model).toBe("dari/model/openai/test");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer access_forward_connection");
    expect(headers.get("x-dari-tags")).toBe("run=1");
    for (const name of ["x-api-key", "cookie", "dari-credentials"]) expect(headers.has(name)).toBe(false);
    return new Response("stream", { headers: { "set-cookie": "private", "content-encoding": "gzip" } });
  });
  const connection = await createLink(client).connection({ load: async () => current, update: async () => {} });
  const request = {
    body: JSON.stringify({ model: "test" }), tags: { run: "1" },
    headers: { authorization: "secret", "x-api-key": "secret", cookie: "secret", "dari-credentials": "fake", "x-dari-tags": "fake" },
  };
  for (const path of ["/v1/link/token", "https://other.test/v1/messages", "/v1/messages/../link/grant"]) {
    await expect(connection.forward(path, request)).rejects.toMatchObject({ status: 400 });
  }
  const answer = await connection.forward("/v1/messages?beta=true", request);
  expect(await answer.text()).toBe("stream");
  expect(answer.headers.has("set-cookie")).toBe(false);
  expect(answer.headers.has("content-encoding")).toBe(false);
  current = secret("replacement", bundle({ a: "other" }));
  await expect(connection.grant()).rejects.toMatchObject({ code: "not_linked" });
  expect(calls).toBe(1);
});

test("picker understands client restrictions, unrestricted alternatives, gateway keys and routing", () => {
  const models = linkModels({ models: [], plans: [
    { serves: "claude_code_only", models: [{ id: "dari/model/vendor/x" }, { id: "vendor/y" }] },
    { models: [{ id: "other/x" }, { id: "vendor/y" }] },
    { model_prefix: "gateway/", models: [] },
  ] } as unknown as LinkConnectionSecret["grant"]);
  expect(linkedModel(models, "vendor/x")?.client).toBe("claude_code");
  expect(linkedModel(models, "vendor/y")?.client).toBeNull();
  expect(linkedModel(models, "gateway/")).toBeUndefined();
  expect(resolveLinkModel(models, "x")).toBe("other/x");
  expect(resolveLinkModel(models, "vendor/z")).toBe("gateway/vendor/z");
  expect(resolveLinkModel(models, "dari/model/vendor/z")).toBe("vendor/z");
  expect(resolveLinkModel(models, "dari/routing")).toBe("dari/routing");
});

test("router names keep routing and catalog ids match without regard to case", () => {
  for (const name of ["dari/routing", "opus", "sonnet", "haiku", "fable", "mythos", "claude-dari-routing"]) {
    expect(linkRequestName(resolveLinkModel(linkModels({ models: [], plans: [] }), name))).toBe(name);
  }
  expect(linkRequestName("openai/gpt-5.5")).toBe("dari/model/openai/gpt-5.5");
  const models = linkModels({ models: [{ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017" }], plans: [
    { model_prefix: "gateway/", models: [] },
  ] } as unknown as LinkConnectionSecret["grant"]);
  expect(linkedModel(models, "deepseek-ai/deepseek-v4.1-flash-1017")?.id).toBe("deepseek-ai/DeepSeek-V4.1-Flash-1017");
  expect(resolveLinkModel(models, "deepseek-ai/deepseek-v4.1-flash-1017")).toBe("deepseek-ai/DeepSeek-V4.1-Flash-1017");
  expect(resolveLinkModel(models, "deepseek-v4.1-flash-1017")).toBe("deepseek-ai/DeepSeek-V4.1-Flash-1017");
});

test("grant and usage share an access token but read the current sign-ins every time", async () => {
  let current = secret("reusable", bundle({ a: "first" }));
  let refreshes = 0;
  const client = mock((path, init) => {
    if (path.endsWith("/token")) {
      refreshes++;
      return Response.json(tokens("reusable"));
    }
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer access_reusable");
    expect(headers.get("dari-credentials")).toBe(current.credentials!);
    if (path.endsWith("/grant")) return Response.json({ grant_id: "reusable" });
    return Response.json({ requests: 5, by_model: [] });
  });
  const connection = await createLink(client).connection({ load: async () => current, update: async () => {} });
  expect((await connection.grant()).grantId).toBe("reusable");
  current = secret("reusable", bundle({ a: "second" }));
  expect((await connection.usage()).requests).toBe(5);
  expect(refreshes).toBe(1);
});

test("a replacement during provider refresh prevents both saving and retrying", async () => {
  let current = secret("inflight", bundle({ a: "first" }));
  const replacement = secret("new", bundle({ a: "private" }));
  let requests = 0;
  const client = mock((path) => {
    if (path.endsWith("/token")) return Response.json(tokens("inflight"));
    if (path.endsWith("/credentials/refresh")) {
      current = replacement;
      return Response.json({ credentials: bundle({ a: "refreshed" }) });
    }
    requests++;
    return Response.json({ error: { code: "credentials_expired" } }, { status: 401 });
  });
  const connection = await createLink(client).connection({
    load: async () => current, update: async (apply) => { current = apply(current); },
  });
  await expect(connection.grant()).rejects.toMatchObject({ code: "not_linked" });
  expect(current).toBe(replacement);
  expect(requests).toBe(1);
});

test("a plan-bound worker requires the issuer to echo the exact plan, kind and model", async () => {
  const request = { planId: "p1", planKind: "openai_codex", models: [{ model: "openai/test" }] };
  const models = [{ model: "dari/model/openai/test", thinking: null }];
  const confirmed = { plan_id: request.planId, plan_kind: request.planKind, models };
  let response: object = {};
  const link = createLink(mock((_, init) => {
    const form = init.body as URLSearchParams;
    if (form.get("grant_type") === "refresh_token") return Response.json(tokens("a"));
    expect(form.get("plan_id")).toBe(request.planId);
    expect(form.get("plan_kind")).toBe(request.planKind);
    return Response.json({ access_token: "child", expires_in: 120, ...response });
  }));
  const connection = await link.connection({ load: async () => secret("a"), update: async () => {} });
  for (response of [{ ...confirmed, access_token: null }, { ...confirmed, expires_in: 0 }, { models }, { ...confirmed, plan_id: "p2" }, { ...confirmed, plan_kind: "api_key" },
    { ...confirmed, models: [] }, { ...confirmed, models: [...models, ...models] },
    { ...confirmed, models: [{ model: "dari/model/openai/other", thinking: null }] }]) {
    await expect(connection.child(request)).rejects.toMatchObject({ code: "plan_pin_unconfirmed" });
  }
  response = confirmed;
  await expect(connection.child({ ...request, planKind: undefined })).rejects.toMatchObject({ code: "invalid_target" });
  const withThinking = (thinking: string) => connection.child({ ...request, models: [{ model: "openai/test", thinking }] });
  expect((await withThinking("default")).models).toEqual(models);
  await expect(withThinking("high")).rejects.toMatchObject({ code: "plan_pin_unconfirmed" });
  expect(await connection.child(request)).toMatchObject({ planId: "p1", planKind: "openai_codex", models });
});
