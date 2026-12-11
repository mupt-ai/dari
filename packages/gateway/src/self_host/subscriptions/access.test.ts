import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { HttpError } from "../../http/errors.js";
import { freshAccessToken } from "./access.js";
import { SubscriptionStore } from "./store.js";
import { codexAccessToken, fakeFetch, jsonResponse, tokens } from "./test_support.js";

const now = new Date("2026-10-20T12:00:00Z");

function storeWithCredential(expiresInMinutes: number) {
  const store = new SubscriptionStore(new Database(":memory:"));
  const credential = store.connect(
    tokens({ expiresAt: new Date(now.getTime() + expiresInMinutes * 60_000) }),
    null,
    now,
  )!;
  return { store, credential };
}

test("a token outside the refresh margin is returned as stored", async () => {
  const { store, credential } = storeWithCredential(6);
  const fetch = fakeFetch([]);
  expect(await freshAccessToken(store, credential, { fetch, now })).toBe("sk-ant-oat01-access");
  expect(fetch.calls).toHaveLength(0);
  expect(store.get(credential.id)?.lastUsedAt).toEqual(now);
});

test("a token expiring within five minutes is refreshed and persisted", async () => {
  const { store, credential } = storeWithCredential(4);
  const fetch = fakeFetch([jsonResponse({ access_token: "refreshed", refresh_token: "rotated", expires_in: 3600 })]);
  expect(await freshAccessToken(store, credential, { fetch, now })).toBe("refreshed");
  expect(JSON.parse(fetch.calls[0]!.body)).toMatchObject({ grant_type: "refresh_token", refresh_token: "sk-ant-ort01-refresh" });
  expect(store.get(credential.id)).toMatchObject({
    accessToken: "refreshed",
    refreshToken: "rotated",
    expiresAt: new Date("2026-10-20T13:00:00Z"),
  });
  // The stale in-memory copy no longer triggers another refresh.
  expect(await freshAccessToken(store, credential, { fetch, now })).toBe("refreshed");
  expect(fetch.calls).toHaveLength(1);
});

test("concurrent callers share one refresh", async () => {
  const { store, credential } = storeWithCredential(-1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetch = fakeFetch([jsonResponse({ access_token: "once", expires_in: 3600 })]);
  const gated = Object.assign(async (url: string, init: RequestInit) => {
    await gate;
    return fetch(url, init);
  }, { calls: fetch.calls });
  const results = Promise.all([1, 2, 3].map(() => freshAccessToken(store, credential, { fetch: gated, now })));
  release();
  expect(await results).toEqual(["once", "once", "once"]);
  expect(fetch.calls).toHaveLength(1);
});

test("a failed refresh does not wedge later attempts", async () => {
  const { store, credential } = storeWithCredential(0);
  const fetch = fakeFetch([
    jsonResponse({ error: "server_error" }, 503),
    jsonResponse({ access_token: "second", expires_in: 3600 }),
  ]);
  await expect(freshAccessToken(store, credential, { fetch, now }))
    .rejects.toThrow("Anthropic subscription token refresh failed with provider status 503.");
  expect(store.get(credential.id)!.unavailableUntil).toBeNull();
  expect(await freshAccessToken(store, credential, { fetch, now })).toBe("second");
});

test("a refresh the provider refused holds the plan and asks to sign in again", async () => {
  for (const status of [400, 401]) {
    const { store, credential } = storeWithCredential(0);
    const fetch = fakeFetch([jsonResponse({ error: "invalid_grant" }, status)]);
    const refused = await freshAccessToken(store, credential, { fetch, now }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HttpError);
    expect(refused).toMatchObject({ status: 403, code: "subscription_sign_in_refused" });
    expect(store.get(credential.id)).toMatchObject({
      unavailableUntil: new Date(now.getTime() + 10 * 60_000),
      unavailableReason: "This Claude Pro/Max/Ultra plan's sign-in no longer works. Sign in to it again.",
    });
  }
});

test("a ChatGPT plan signed in with Codex's sign-in refreshes on the Codex client", async () => {
  const store = new SubscriptionStore(new Database(":memory:"));
  const credential = store.connect(
    tokens({ provider: "openai_codex", refreshToken: "codex-refresh", accountId: "acct-1", expiresAt: new Date(now.getTime() + 60_000) }),
    null,
    now,
  )!;
  const fetch = fakeFetch([jsonResponse({ access_token: codexAccessToken("acct-1"), refresh_token: "rotated", expires_in: 3600 })]);
  expect(await freshAccessToken(store, credential, { fetch, now })).toBe(codexAccessToken("acct-1"));
  expect(fetch.calls[0]!.url).toBe("https://auth.openai.com/oauth/token");
  expect(JSON.parse(fetch.calls[0]!.body)).toMatchObject({ grant_type: "refresh_token", refresh_token: "codex-refresh", client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
  expect(store.get(credential.id)!.refreshToken).toBe("rotated");
});

test("same-millisecond concurrent token write causes atomic token_version CAS to adopt the winner", async () => {
  const { store, credential } = storeWithCredential(4);
  const inner = fakeFetch([jsonResponse({ access_token: "loser", refresh_token: "rt-loser", expires_in: 3600 })]);
  const racingFetch = Object.assign(
    async (url: string, init: RequestInit) => {
      // Another writer updates the row at the exact same `now` millisecond while our refresh is in flight.
      await store.updateTokens(
        credential.id,
        tokens({
          accessToken: "winner-same-ms",
          refreshToken: "rt-winner",
          expiresAt: new Date(now.getTime() + 3600_000),
        }),
        now,
      );
      return inner(url, init);
    },
    { calls: inner.calls },
  );

  expect(await freshAccessToken(store, credential, { fetch: racingFetch, now })).toBe("winner-same-ms");
  expect(store.get(credential.id)).toMatchObject({
    accessToken: "winner-same-ms",
    refreshToken: "rt-winner",
    tokenVersion: 2,
  });
});
