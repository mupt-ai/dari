import { expect, test } from "bun:test";

import {
  childToken,
  createLinkToken,
  exchange,
  grant,
  LinkError,
  linkFetch,
  localChatGPTResponse,
  nativeLinkResponse,
  refreshCredentials,
  type LinkCredentialsStorage,
} from "./client.js";

const GATEWAY = "https://gateway.test";
const CLIENT = { gatewayUrl: GATEWAY, clientId: "lnk_app", clientSecret: "dlk_cs_secret" };

function grantPayload(overrides: Record<string, unknown> = {}) {
  return {
    grant_id: "lgr_1",
    scope: "route",
    budget: [],
    state: "ready",
    reason: null,
    available_at: null,
    manage_url: `${GATEWAY}/v1/link/connections#lgr_1`,
    routes: true,
    models: [{ id: "dari/model/openai/gpt-6.2-sol", name: "GPT-6.2 Sol", client: null }],
    plans: [
      {
        id: "plan_1",
        kind: "openai_codex",
        kept_by: "app",
        client: null,
        title: "ChatGPT",
        plan: "ChatGPT Plus/Pro",
        label: "ada@example.com",
        account_email: "ada@example.com",
        unavailable_until: null,
        usage: [],
        usage_observed_at: null,
        state: "ready",
        reason: null,
        available_at: null,
        spent_usd: 0,
        monthly_limit_usd: null,
        limit_resets_at: null,
        models: [{ id: "dari/model/openai/gpt-6.2-sol", name: "GPT-6.2 Sol", client: null }],
      },
    ],
    ...overrides,
  };
}

function tokenPayload(overrides: Record<string, unknown> = {}) {
  return {
    ...grantPayload(),
    access_token: "dlk_at_1",
    refresh_token: "dlk_rt_1",
    expires_in: 3600,
    ...overrides,
  };
}

function formBody(init?: RequestInit): URLSearchParams {
  if (init?.body instanceof URLSearchParams) return init.body;
  return new URLSearchParams(typeof init?.body === "string" ? init.body : "");
}

test("native ChatGPT sends only the Link access token to loopback, never follows a redirect", async () => {
  const calls: string[] = [];
  const mock = (async (input, init) => {
    calls.push(String(input));
    if (String(input).endsWith("/token")) {
      const plan = grantPayload().plans[0];
      return Response.json(tokenPayload({ plans: [{ ...plan, kept_by: "device", local_chatgpt: `siwc_${"a".repeat(64)}` }] }));
    }
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer dlk_at_1");
    expect(JSON.stringify(init)).not.toContain("dlk_rt_");
    return Response.json({ ok: true });
  }) as typeof fetch;
  const client = { gatewayUrl: "https://routing.dari.dev", clientId: "lnk_native", fetch: mock };
  const tokens = await exchange({ ...client, code: "demo", codeVerifier: "demo", redirectUri: "http://127.0.0.1/cb" });
  const args = { ...client, loadTokens: () => tokens, saveTokens: () => {} };
  expect((await localChatGPTResponse(args, { model: "dari/model/openai/gpt-5.6-sol", input: "hi" })).status).toBe(200);
  await expect(localChatGPTResponse(args, { model: "dari/routing", input: "hi" })).rejects.toThrow();
  expect(calls).toEqual(["https://routing.dari.dev/v1/link/token", "http://127.0.0.1:7340/v1/link/local/responses"]);
});

test("native apps pick local and ChatGPT models on one token without hosted fallback", async () => {
  const calls: string[] = [];
  const client = { gatewayUrl: GATEWAY, clientId: "native", fetch: (async (input, init) => {
    if (String(input).endsWith("/token")) return Response.json(tokenPayload({ plans: [
      { kind: "local", kept_by: "device" },
      { kind: "openai_codex", kept_by: "device", local_chatgpt: `siwc_${"a".repeat(64)}` },
    ] }));
    calls.push(String(input));
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer dlk_at_1");
    return new Response(null, { status: 403 });
  }) as typeof fetch };
  const tokens = await exchange({ ...client, code: "demo", codeVerifier: "demo", redirectUri: "http://127.0.0.1/cb" });
  const app = { ...client, loadTokens: () => tokens, saveTokens: () => {} };
  for (const model of ["dari/model/local/qwen", "dari/model/openai/gpt-5.6-sol"]) {
    expect((await nativeLinkResponse(app, { model, input: "hi" })).status).toBe(403);
  }
  expect(calls).toEqual(Array(2).fill("http://127.0.0.1:7340/v1/link/local/responses"));
  tokens.plans.pop();
  await expect(nativeLinkResponse(app, { model: "dari/model/openai/gpt-5.6-sol", input: "hi" })).rejects.toThrow();
  await nativeLinkResponse(app, { model: "dari/model/local/qwen", input: "hi" });
  expect(calls.slice(2)).toEqual(["https://routing.dari.dev/v1/responses"]);
});

test("createLinkToken forwards keep (string, list, per-kind map) and surfaces keep_unavailable", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const fetchMock: typeof fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    if (body.keep === "device") {
      return Response.json(
        { error: "keep_unavailable", error_description: "No offered kind has an allowed keep mode." },
        { status: 400 },
      );
    }
    return Response.json({ link_token: "link-1", expiration: "2026-12-10T20:00:00.000Z" });
  }) as typeof fetch;

  await createLinkToken({ ...CLIENT, keep: "app", fetch: fetchMock });
  await createLinkToken({ ...CLIENT, keep: ["app", "device"], fetch: fetchMock });
  await createLinkToken({ ...CLIENT, keep: { openai_codex: ["dari", "device"], default: ["device"] }, fetch: fetchMock });
  expect(sent.map((entry) => entry.keep)).toEqual([
    "app",
    ["app", "device"],
    { openai_codex: ["dari", "device"], default: ["device"] },
  ]);

  await expect(createLinkToken({ ...CLIENT, keep: "device", fetch: fetchMock })).rejects.toMatchObject({
    code: "keep_unavailable",
    status: 400,
  });
});

test("exchange sends existing credentials, saves the merged bundle, and returns kept_by on plans", async () => {
  let stored = null as string | null;
  const saved: string[] = [];
  const storage: LinkCredentialsStorage = {
    load: async () => stored,
    save: async (value) => {
      stored = value;
      saved.push(value);
    },
  };
  const receivedCredentials: Array<string | null> = [];
  const fetchMock: typeof fetch = (async (_input, init) => {
    const form = formBody(init);
    receivedCredentials.push(form.get("credentials"));
    const next = form.get("credentials") ? "dcr_merged_bundle" : "dcr_first_bundle";
    return Response.json(tokenPayload({ credentials: next }));
  }) as typeof fetch;

  // First connect: nothing stored yet, so credentials is omitted; returned bundle is saved.
  const first = await exchange({ ...CLIENT, code: "dlk_code_1", credentials: storage, fetch: fetchMock });
  expect(receivedCredentials).toEqual([null]);
  expect(stored).toBe("dcr_first_bundle");
  expect(first.credentials).toBe("dcr_first_bundle");
  expect(first.plans[0]?.kept_by).toBe("app");

  // Update connect: existing bundle is sent, merged bundle is saved.
  const second = await exchange({ ...CLIENT, code: "dlk_code_2", credentials: storage, fetch: fetchMock });
  expect(receivedCredentials).toEqual([null, "dcr_first_bundle"]);
  expect(stored).toBe("dcr_merged_bundle");
  expect(saved).toEqual(["dcr_first_bundle", "dcr_merged_bundle"]);
  expect(second.credentials).toBe("dcr_merged_bundle");
});

test("linkFetch attaches Dari-Credentials, refreshes once on 401 credentials_expired, and does not loop", async () => {
  let stored: string | null = "dcr_stale";
  let refreshCalls = 0;
  let modelCalls = 0;
  const fetchMock: typeof fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/link/token") {
      return Response.json(tokenPayload({ access_token: "dlk_at_fresh", refresh_token: "dlk_rt_loop" }));
    }
    if (url.pathname === "/v1/link/credentials/refresh") {
      refreshCalls += 1;
      const form = formBody(init);
      expect(form.get("refresh_token")).toBe("dlk_rt_loop");
      expect(form.get("credentials")).toBe("dcr_stale");
      expect(new Headers(init?.headers).get("authorization")).toStartWith("Basic ");
      return Response.json({ credentials: "dcr_fresh", dropped: [] });
    }
    if (url.pathname === "/v1/chat/completions") {
      modelCalls += 1;
      const creds = new Headers(init?.headers).get("dari-credentials");
      if (creds === "dcr_stale") {
        return Response.json(
          { error: { code: "credentials_expired", message: "Provider token expired.", plans: ["plan_1"] } },
          { status: 401 },
        );
      }
      if (creds === "dcr_fresh") return Response.json({ id: "ok" });
      return Response.json(
        { error: { code: "credentials_expired", message: "Still expired.", plans: ["plan_1"] } },
        { status: 401 },
      );
    }
    throw new Error(`Unexpected path: ${url.pathname}`);
  }) as typeof fetch;

  const storage: LinkCredentialsStorage = {
    load: () => stored,
    save: (value) => {
      stored = value;
    },
  };
  const fetcher = linkFetch({ ...CLIENT, refreshToken: "dlk_rt_loop", credentials: storage, fetch: fetchMock });

  const reply = await fetcher("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "dari/routing", messages: [{ role: "user", content: "hi" }] }),
  });
  expect(reply.status).toBe(200);
  expect(stored).toBe("dcr_fresh");
  expect(refreshCalls).toBe(1);
  expect(modelCalls).toBe(2);

  // If the refreshed bundle is still rejected with credentials_expired, linkFetch does not loop forever.
  stored = "dcr_always_expired";
  let alwaysExpiredRefreshes = 0;
  const alwaysExpiredFetch: typeof fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/link/token") {
      return Response.json(tokenPayload({ access_token: "dlk_at_loop2", refresh_token: "dlk_rt_loop2" }));
    }
    if (url.pathname === "/v1/link/credentials/refresh") {
      alwaysExpiredRefreshes += 1;
      return Response.json({ credentials: "dcr_still_bad", dropped: [] });
    }
    return Response.json({ error: { code: "credentials_expired", message: "Expired" } }, { status: 401 });
  }) as typeof fetch;
  const loopFetcher = linkFetch({
    ...CLIENT,
    refreshToken: "dlk_rt_loop2",
    credentials: storage,
    fetch: alwaysExpiredFetch,
  });
  const stillExpired = await loopFetcher("/v1/chat/completions", { method: "POST", body: "{}" });
  expect(stillExpired.status).toBe(401);
  expect(alwaysExpiredRefreshes).toBe(1);
});

test("linkFetch deduplicates concurrent credentials refreshes per process per user across instances", async () => {
  let stored = "dcr_old";
  let refreshCalls = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });

  const fetchMock: typeof fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/link/token") {
      return Response.json(tokenPayload({ access_token: "dlk_at_sf", refresh_token: "dlk_rt_singleflight" }));
    }
    if (url.pathname === "/v1/link/credentials/refresh") {
      refreshCalls += 1;
      await refreshGate;
      return Response.json({ credentials: "dcr_rotated", dropped: [] });
    }
    const creds = new Headers(init?.headers).get("dari-credentials");
    if (creds === "dcr_old") {
      return Response.json({ error: { code: "credentials_expired", message: "Expired" } }, { status: 401 });
    }
    return Response.json({ ok: true, creds });
  }) as typeof fetch;

  const storage: LinkCredentialsStorage = {
    load: () => stored,
    save: (value) => {
      stored = value;
    },
  };
  // Two separate linkFetch instances for the same user (typical per-request server pattern).
  const fetchA = linkFetch({ ...CLIENT, refreshToken: "dlk_rt_singleflight", credentials: storage, fetch: fetchMock });
  const fetchB = linkFetch({ ...CLIENT, refreshToken: "dlk_rt_singleflight", credentials: storage, fetch: fetchMock });

  const reqA = fetchA("/v1/chat/completions", { method: "POST", body: '{"a":1}' });
  const reqB = fetchB("/v1/chat/completions", { method: "POST", body: '{"b":2}' });
  // Give both requests a tick to hit 401 and enter refresh.
  await Bun.sleep(20);
  releaseRefresh();

  const [resA, resB] = await Promise.all([reqA, reqB]);
  expect(resA.status).toBe(200);
  expect(resB.status).toBe(200);
  expect(await resA.json()).toEqual({ ok: true, creds: "dcr_rotated" });
  expect(await resB.json()).toEqual({ ok: true, creds: "dcr_rotated" });
  expect(refreshCalls).toBe(1);
});

test("linkFetch reloads storage on 409 refresh_race and retries with the winning process's credentials", async () => {
  let stored = "dcr_raced_old";
  let refreshCalls = 0;
  const fetchMock: typeof fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/link/token") {
      return Response.json(tokenPayload({ access_token: "dlk_at_race", refresh_token: "dlk_rt_race" }));
    }
    if (url.pathname === "/v1/link/credentials/refresh") {
      refreshCalls += 1;
      // Simulate the winning process finishing its write to shared storage right as we hit 409.
      stored = "dcr_winner";
      return Response.json(
        { error: "refresh_race", error_description: "Another process already refreshed these credentials." },
        { status: 409 },
      );
    }
    const creds = new Headers(init?.headers).get("dari-credentials");
    if (creds === "dcr_raced_old") {
      return Response.json({ error: { code: "credentials_expired", message: "Expired" } }, { status: 401 });
    }
    return Response.json({ ok: true, creds });
  }) as typeof fetch;

  const storage: LinkCredentialsStorage = {
    load: () => stored,
    save: (value) => {
      stored = value;
    },
  };
  const fetcher = linkFetch({ ...CLIENT, refreshToken: "dlk_rt_race", credentials: storage, fetch: fetchMock });
  const reply = await fetcher("/v1/chat/completions", { method: "POST", body: "{}" });
  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual({ ok: true, creds: "dcr_winner" });
  expect(refreshCalls).toBe(1);
});

test("linkFetch waits for a racing process's in-flight refresh to save after 409 refresh_race", async () => {
  let stored = "dcr_slow_race_old";
  let refreshCalls = 0;
  const fetchMock: typeof fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/link/token") {
      return Response.json(tokenPayload({ access_token: "dlk_at_slow_race", refresh_token: "dlk_rt_slow_race" }));
    }
    if (url.pathname === "/v1/link/credentials/refresh") {
      refreshCalls += 1;
      // Winner claimed the refresh on the server first and writes to shared storage 120ms later.
      setTimeout(() => { stored = "dcr_slow_winner"; }, 120);
      return Response.json(
        { error: "refresh_race", error_description: "Another process is refreshing these credentials." },
        { status: 409 },
      );
    }
    const creds = new Headers(init?.headers).get("dari-credentials");
    if (creds === "dcr_slow_race_old") {
      return Response.json({ error: { code: "credentials_expired", message: "Expired" } }, { status: 401 });
    }
    return Response.json({ ok: true, creds });
  }) as typeof fetch;

  const storage: LinkCredentialsStorage = {
    load: () => stored,
    save: (value) => { stored = value; },
  };
  const fetcher = linkFetch({ ...CLIENT, refreshToken: "dlk_rt_slow_race", credentials: storage, fetch: fetchMock });
  const reply = await fetcher("/v1/chat/completions", { method: "POST", body: "{}" });
  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual({ ok: true, creds: "dcr_slow_winner" });
  expect(refreshCalls).toBe(1);
});

test("linkFetch without credentials returns 401 credentials_expired directly without rotating the access token", async () => {
  let tokenCalls = 0;
  const fetchMock: typeof fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/link/token") {
      tokenCalls += 1;
      return Response.json(tokenPayload({ access_token: "dlk_at_nocreds", refresh_token: "dlk_rt_nocreds" }));
    }
    return Response.json({ error: { code: "credentials_expired", message: "Expired" } }, { status: 401 });
  }) as typeof fetch;

  const fetcher = linkFetch({ ...CLIENT, refreshToken: "dlk_rt_nocreds", fetch: fetchMock });
  const reply = await fetcher("/v1/chat/completions", { method: "POST", body: "{}" });
  expect(reply.status).toBe(401);
  // Only the initial access-token mint; no second rotation on credentials_expired.
  expect(tokenCalls).toBe(1);
});

test("linkFetch rotates expired access token and then refreshes expired credentials on the same request", async () => {
  let stored = "dcr_both_stale";
  let tokenMints = 0;
  const fetchMock: typeof fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/link/token") {
      tokenMints += 1;
      return Response.json(tokenPayload({
        access_token: tokenMints === 1 ? "dlk_at_both_1" : "dlk_at_both_2",
        refresh_token: "dlk_rt_both",
      }));
    }
    if (url.pathname === "/v1/link/credentials/refresh") {
      return Response.json({ credentials: "dcr_both_fresh", dropped: [] });
    }
    const headers = new Headers(init?.headers);
    if (headers.get("authorization") === "Bearer dlk_at_both_1") {
      return Response.json({ error: { code: "link_token_expired", message: "Expired access token" } }, { status: 401 });
    }
    if (headers.get("dari-credentials") === "dcr_both_stale") {
      return Response.json({ error: { code: "credentials_expired", message: "Expired provider token" } }, { status: 401 });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;

  const fetcher = linkFetch({
    ...CLIENT,
    refreshToken: "dlk_rt_both",
    credentials: { load: () => stored, save: (v) => { stored = v; } },
    fetch: fetchMock,
  });
  const reply = await fetcher("/v1/chat/completions", { method: "POST", body: "{}" });
  expect(reply.status).toBe(200);
  expect(stored).toBe("dcr_both_fresh");
  expect(tokenMints).toBe(2);
});

test("refreshCredentials returns updated credentials and dropped plan ids, and throws LinkError on 409", async () => {
  const fetchMock: typeof fetch = (async (input, init) => {
    expect(String(input)).toBe(`${GATEWAY}/v1/link/credentials/refresh`);
    const form = formBody(init);
    expect(form.get("refresh_token")).toBe("dlk_rt_direct");
    if (form.get("credentials") === "dcr_raced") {
      return Response.json({ error: "refresh_race", error_description: "Lost race." }, { status: 409 });
    }
    return Response.json({ credentials: "dcr_next", dropped: ["plan_removed"] });
  }) as typeof fetch;

  const result = await refreshCredentials({
    ...CLIENT,
    refreshToken: "dlk_rt_direct",
    credentials: "dcr_before",
    fetch: fetchMock,
  });
  expect(result).toEqual({ credentials: "dcr_next", dropped: ["plan_removed"] });

  await expect(refreshCredentials({
    ...CLIENT,
    refreshToken: "dlk_rt_direct",
    credentials: "dcr_raced",
    fetch: fetchMock,
  })).rejects.toMatchObject({ code: "refresh_race", status: 409 });
});

test("childToken sends credentials and refreshes once if token-exchange reports credentials_expired", async () => {
  let stored = "dcr_child_stale";
  const sentCreds: Array<string | null> = [];
  const fetchMock: typeof fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/link/credentials/refresh") {
      return Response.json({ credentials: "dcr_child_fresh", dropped: [] });
    }
    const form = formBody(init);
    if (form.get("grant_type") === "refresh_token") {
      return Response.json(tokenPayload({ access_token: "dlk_at_child", refresh_token: "dlk_rt_child" }));
    }
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
    const creds = form.get("credentials");
    sentCreds.push(creds);
    if (creds === "dcr_child_stale") {
      return Response.json(
        { error: "invalid_target", error_code: "credentials_expired", error_description: "Provider token expired." },
        { status: 400 },
      );
    }
    return Response.json({
      access_token: "dlk_ct_abc.sealed",
      expires_in: 1800,
      models: [{ model: "dari/model/anthropic/claude-opus-5-5", thinking: null }],
    });
  }) as typeof fetch;

  const token = await childToken({
    ...CLIENT,
    refreshToken: "dlk_rt_child",
    credentials: { load: () => stored, save: (v) => { stored = v; } },
    models: [{ model: "dari/model/anthropic/claude-opus-5-5" }],
    fetch: fetchMock,
  });
  expect(token.accessToken).toBe("dlk_ct_abc.sealed");
  expect(sentCreds).toEqual(["dcr_child_stale", "dcr_child_fresh"]);
  expect(stored).toBe("dcr_child_fresh");
});

test("grant forwards Dari-Credentials when given credentials storage", async () => {
  let seenHeader = null as string | null;
  const fetchMock: typeof fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/link/token") {
      return Response.json(tokenPayload({ access_token: "dlk_at_grant", refresh_token: "dlk_rt_grant" }));
    }
    seenHeader = new Headers(init?.headers).get("dari-credentials");
    return Response.json(grantPayload());
  }) as typeof fetch;

  const result = await grant({
    ...CLIENT,
    refreshToken: "dlk_rt_grant",
    credentials: { load: () => "dcr_for_grant", save: () => {} },
    fetch: fetchMock,
  });
  expect(seenHeader).toBe("dcr_for_grant");
  expect(result.plans[0]?.kept_by).toBe("app");
});

test("LinkError.unlinked stays false for credentials_expired and refresh_race", () => {
  expect(new LinkError("credentials_expired", "Expired", 401).unlinked).toBe(false);
  expect(new LinkError("refresh_race", "Raced", 409).unlinked).toBe(false);
  expect(new LinkError("grant_revoked", "Revoked", 401).unlinked).toBe(true);
});
