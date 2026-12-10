import { expect, test } from "bun:test";
import { join } from "node:path";

import { fakeFetch, jsonResponse } from "../self_host/subscriptions/test_support.js";
import type { LinkPlatform } from "../platform/platform.js";
import { decodeCredentials, encodeCredentials, type LinkCredentialMap } from "./credentials.js";
import { linkHash } from "./grants.js";
import {
  freshKeptPlanAccessToken,
  openChildTokenCredentials,
  refreshKeptCredentials,
  sealChildTokenCredentials,
  type KeptPlanTokenRecord,
  type KeptPlanTokenStore,
} from "./kept_credentials.js";

const NOW = new Date("2026-12-10T12:00:00Z");
const SESSION_SECRET = "test-session-secret-0123456789abcdef";

function makeKeptRecord(overrides: Partial<KeptPlanTokenRecord> = {}): KeptPlanTokenRecord {
  return {
    id: "lkp_plan_1",
    provider: "anthropic_claude_code",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: new Date(NOW.getTime() + 60_000),
    accountId: null,
    version: "1",
    ...overrides,
  };
}

test("freshKeptPlanAccessToken refreshes via CAS and adopts the winner on CAS conflict", async () => {
  let row = makeKeptRecord();
  const store: KeptPlanTokenStore = {
    read: () => ({ ...row }),
    compareAndSwap: (_id, expectedVersion, next) => {
      if (row.version !== expectedVersion) return false;
      row = {
        ...row,
        accessToken: next.accessToken,
        refreshToken: next.refreshToken,
        expiresAt: next.expiresAt,
        version: String(Number(row.version) + 1),
      };
      return true;
    },
  };

  // Normal CAS win.
  const firstFetch = fakeFetch([
    jsonResponse({ access_token: "fresh-1", refresh_token: "rt-2", expires_in: 3600 }),
  ]);
  expect(await freshKeptPlanAccessToken(store, row, { fetch: firstFetch, now: NOW })).toBe("fresh-1");
  expect(row.version).toBe("2");
  expect(row.refreshToken).toBe("rt-2");

  // Multi-instance CAS race: another instance updates the row before compareAndSwap lands.
  const stale = makeKeptRecord({ id: "lkp_plan_2", version: "1" });
  let raced = { ...stale };
  const racedStore: KeptPlanTokenStore = {
    read: () => ({ ...raced }),
    compareAndSwap: (_id, expectedVersion) => {
      raced = {
        ...raced,
        accessToken: "winner-access",
        refreshToken: "winner-refresh",
        expiresAt: new Date(NOW.getTime() + 3600_000),
        version: "2",
      };
      return raced.version === expectedVersion;
    },
  };
  const secondFetch = fakeFetch([
    jsonResponse({ access_token: "loser-access", refresh_token: "loser-refresh", expires_in: 3600 }),
  ]);
  expect(await freshKeptPlanAccessToken(racedStore, stale, { fetch: secondFetch, now: NOW })).toBe("winner-access");
});

test("freshKeptPlanAccessToken stores its rotated tokens when the writer that beat it left nothing fresh", async () => {
  // Another write (a reconnect restoring the same old tokens) bumps the version
  // between our read and our swap; the provider has already rotated our refresh token.
  let row = makeKeptRecord({ id: "lkp_plan_5", version: "1" });
  let bumped = false;
  const store: KeptPlanTokenStore = {
    read: () => ({ ...row }),
    compareAndSwap: (_id, expectedVersion, next) => {
      if (!bumped) {
        bumped = true;
        row = { ...row, version: "2" };
      }
      if (row.version !== expectedVersion) return false;
      row = { ...row, accessToken: next.accessToken, refreshToken: next.refreshToken, expiresAt: next.expiresAt, version: "3" };
      return true;
    },
  };
  const fetch = fakeFetch([jsonResponse({ access_token: "rotated-access", refresh_token: "rotated-rt", expires_in: 3600 })]);
  expect(await freshKeptPlanAccessToken(store, row, { fetch, now: NOW })).toBe("rotated-access");
  expect(row.refreshToken).toBe("rotated-rt");
});

test("freshKeptPlanAccessToken keeps a different sign-in that was stored while it refreshed", async () => {
  // A reconnect stores new tokens between our read and our swap: they stay.
  let row = makeKeptRecord({ id: "lkp_plan_6", version: "1" });
  const store: KeptPlanTokenStore = {
    read: () => ({ ...row }),
    compareAndSwap: (_id, expectedVersion, next) => {
      if (row.version === "1") row = { ...row, refreshToken: "reconnected-rt", accessToken: "reconnected-access", expiresAt: new Date(NOW.getTime() + 3600_000), version: "2" };
      if (row.version !== expectedVersion) return false;
      row = { ...row, refreshToken: next.refreshToken, version: "3" };
      return true;
    },
  };
  const fetch = fakeFetch([jsonResponse({ access_token: "ours-access", refresh_token: "ours-rt", expires_in: 3600 })]);
  expect(await freshKeptPlanAccessToken(store, row, { fetch, now: NOW })).toBe("reconnected-access");
  expect(row.refreshToken).toBe("reconnected-rt");
});

test("freshKeptPlanAccessToken adopts the winner when another instance rotated a single-use refresh token", async () => {
  let row = makeKeptRecord({ id: "lkp_plan_3", version: "1" });
  const store: KeptPlanTokenStore = {
    read: () => ({ ...row }),
    compareAndSwap: () => false,
  };
  const fetch = fakeFetch([jsonResponse({ error: "invalid_grant" }, 400)]);
  const racedFetch: typeof fetch = Object.assign(
    async (url: string, init: RequestInit) => {
      row = {
        ...row,
        accessToken: "winner-single-use",
        refreshToken: "winner-rt",
        expiresAt: new Date(NOW.getTime() + 3600_000),
        version: "2",
      };
      return fetch(url, init);
    },
    { calls: fetch.calls },
  );
  expect(await freshKeptPlanAccessToken(store, row, { fetch: racedFetch, now: NOW })).toBe("winner-single-use");

  // Without a concurrent version change, a real provider refusal propagates.
  const unmoved = makeKeptRecord({ id: "lkp_plan_4", version: "1" });
  const failingStore: KeptPlanTokenStore = {
    read: () => ({ ...unmoved }),
    compareAndSwap: () => false,
  };
  const failingFetch = fakeFetch([jsonResponse({ error: "invalid_grant" }, 400)]);
  await expect(freshKeptPlanAccessToken(failingStore, unmoved, { fetch: failingFetch, now: NOW }))
    .rejects.toThrow("provider status 400");
  expect(failingFetch.calls).toHaveLength(1);
});

test("freshKeptPlanAccessToken retries once with updated stored tokens after a provider refusal", async () => {
  let row = makeKeptRecord({ id: "lkp_plan_retry", version: "1", refreshToken: "rt-stale" });
  const casExpected: string[] = [];
  const store: KeptPlanTokenStore = {
    read: () => ({ ...row }),
    compareAndSwap: (_id, expectedVersion, next) => {
      casExpected.push(expectedVersion);
      if (row.version !== expectedVersion) return false;
      row = {
        ...row,
        accessToken: next.accessToken,
        refreshToken: next.refreshToken,
        expiresAt: next.expiresAt,
        version: String(Number(row.version) + 1),
      };
      return true;
    },
  };
  const innerFetch = fakeFetch([
    jsonResponse({ error: "invalid_grant" }, 400),
    jsonResponse({ access_token: "retried-access", refresh_token: "rt-final", expires_in: 3600 }),
  ]);
  const rotatedMidFlight: typeof innerFetch = Object.assign(
    async (url: string, init: RequestInit) => {
      if (innerFetch.calls.length === 0) {
        // Third writer rotated the refresh token after our read, still within the 5m refresh window.
        row = {
          ...row,
          accessToken: "third-writer-expiring",
          refreshToken: "rt-third-writer",
          expiresAt: new Date(NOW.getTime() + 60_000),
          version: "2",
        };
      }
      return innerFetch(url, init);
    },
    { calls: innerFetch.calls },
  );

  expect(await freshKeptPlanAccessToken(store, row, { fetch: rotatedMidFlight, now: NOW })).toBe("retried-access");
  expect(innerFetch.calls).toHaveLength(2);
  expect(JSON.parse(innerFetch.calls[1]!.body)).toMatchObject({ refresh_token: "rt-third-writer" });
  expect(casExpected).toEqual(["2"]);
  expect(row).toMatchObject({ accessToken: "retried-access", refreshToken: "rt-final", version: "3" });
});

function makeRefreshLink(options: {
  plans: Array<{ id: string; provider: "anthropic_claude_code" | "openai_codex" }>;
  hashes: Map<string, string | null>;
  oauthFetch: typeof fetch;
}): LinkPlatform {
  return {
    oauthFetch: options.oauthFetch,
    grantForRefreshToken: async () => ({
      id: "grant_1",
      clientId: "app_1",
      subject: "lu_1",
      createdAt: NOW,
      lastUsedAt: null,
      revokedAt: null,
      credentialIds: options.plans.map((p) => p.id),
      subscriptions: options.plans.map((p) => ({
        id: p.id,
        provider: p.provider,
        name: p.id,
        label: null,
        accountEmail: null,
        keptBy: "app" as const,
        appClientId: "app_1",
        status: "available" as const,
        unavailableUntil: null,
        unavailableReason: null,
        usage: null,
        lastUsedAt: null,
      })),
    }),
    deliveredRefreshHash: async (id: string) => options.hashes.get(id) ?? null,
    compareAndSwapRefreshHash: async (id: string, expectedHash: string | null, nextHash: string) => {
      const current = options.hashes.get(id) ?? null;
      if (current !== expectedHash) return false;
      options.hashes.set(id, nextHash);
      return true;
    },
  } as unknown as LinkPlatform;
}

test("refreshKeptCredentials records its rotation after a stale takeover of the same token was released", async () => {
  const hashes = new Map<string, string | null>([["p1", linkHash("rt_1")]]);
  // While the provider rotates rt_1, a caller presenting rt_1 takes our claim
  // over as stale, fails at the provider, and releases it back to rt_1's hash.
  const oauthFetch = fakeFetch([jsonResponse({ access_token: "fresh", refresh_token: "rt_2", expires_in: 3600 })]);
  const link = makeRefreshLink({ plans: [{ id: "p1", provider: "anthropic_claude_code" }], hashes, oauthFetch: oauthFetch as unknown as typeof fetch });
  const swap = link.compareAndSwapRefreshHash;
  let tookOver = false;
  link.compareAndSwapRefreshHash = async (id, expectedHash, nextHash) => {
    if (!tookOver && nextHash === linkHash("rt_2")) {
      tookOver = true;
      hashes.set(id, linkHash("rt_1"));
    }
    return await swap(id, expectedHash, nextHash);
  };
  const expiring = encodeCredentials({
    p1: { kind: "anthropic_claude_code", access_token: "old", refresh_token: "rt_1", expires_at: new Date(NOW.getTime() + 60_000).toISOString() },
  });
  const result = await refreshKeptCredentials(link, { clientId: "app_1", refreshToken: "dlk_rt_1", credentials: expiring }, { now: NOW });
  expect(decodeCredentials(result.credentials).p1).toMatchObject({ refresh_token: "rt_2" });
  expect(hashes.get("p1")).toBe(linkHash("rt_2"));
});

test("refreshKeptCredentials keeps entries unchanged on 408/429 and releases the claim for retry", async () => {
  const hashes = new Map<string, string | null>([["p1", linkHash("rt_1")]]);
  const oauthFetch = fakeFetch([
    jsonResponse({ error: "timeout" }, 408),
    jsonResponse({ error: "rate_limited" }, 429),
    jsonResponse({ access_token: "fresh-after-retry", refresh_token: "rt_2", expires_in: 3600 }),
  ]);
  const link = makeRefreshLink({
    plans: [{ id: "p1", provider: "anthropic_claude_code" }],
    hashes,
    oauthFetch: oauthFetch as unknown as typeof fetch,
  });
  const expiring = encodeCredentials({
    p1: {
      kind: "anthropic_claude_code",
      access_token: "old",
      refresh_token: "rt_1",
      expires_at: new Date(NOW.getTime() + 60_000).toISOString(),
    },
  });

  // 408: kept unchanged, not dropped, hash restored.
  const r408 = await refreshKeptCredentials(link, { clientId: "app_1", refreshToken: "dlk_rt_1", credentials: expiring }, { now: NOW });
  expect(r408.dropped).toEqual([]);
  expect(decodeCredentials(r408.credentials).p1).toMatchObject({ access_token: "old", refresh_token: "rt_1" });
  expect(hashes.get("p1")).toBe(linkHash("rt_1"));

  // 429: kept unchanged, not dropped, hash restored.
  const r429 = await refreshKeptCredentials(link, { clientId: "app_1", refreshToken: "dlk_rt_1", credentials: expiring }, { now: NOW });
  expect(r429.dropped).toEqual([]);
  expect(decodeCredentials(r429.credentials).p1).toMatchObject({ access_token: "old", refresh_token: "rt_1" });
  expect(hashes.get("p1")).toBe(linkHash("rt_1"));

  // Subsequent retry succeeds cleanly.
  const rOk = await refreshKeptCredentials(link, { clientId: "app_1", refreshToken: "dlk_rt_1", credentials: expiring }, { now: NOW });
  expect(rOk.dropped).toEqual([]);
  expect(decodeCredentials(rOk.credentials).p1).toMatchObject({ access_token: "fresh-after-retry", refresh_token: "rt_2" });
  expect(hashes.get("p1")).toBe(linkHash("rt_2"));
});

test("refreshKeptCredentials gates provider calls via pre-call CAS so concurrent callers get 409 without double-rotating", async () => {
  const hashes = new Map<string, string | null>([["p1", linkHash("rt_1")]]);
  let releaseProvider!: () => void;
  let providerCalls = 0;
  let gatedFetch!: ReturnType<typeof fakeFetch>;
  const providerStarted = new Promise<void>((resolve) => {
    const gate = new Promise<void>((done) => { releaseProvider = done; });
    const inner = fakeFetch([
      jsonResponse({ access_token: "winner-access", refresh_token: "rt_winner", expires_in: 3600 }),
    ]);
    gatedFetch = Object.assign(
      async (url: string, init: RequestInit) => {
        providerCalls += 1;
        resolve();
        await gate;
        return inner(url, init);
      },
      { calls: inner.calls },
    );
  });
  const link = makeRefreshLink({
    plans: [{ id: "p1", provider: "anthropic_claude_code" }],
    hashes,
    oauthFetch: gatedFetch as unknown as typeof fetch,
  });
  const expiring = encodeCredentials({
    p1: {
      kind: "anthropic_claude_code",
      access_token: "old",
      refresh_token: "rt_1",
      expires_at: new Date(NOW.getTime() + 60_000).toISOString(),
    },
  });

  const first = refreshKeptCredentials(link, { clientId: "app_1", refreshToken: "dlk_rt_1", credentials: expiring }, { now: NOW });
  await providerStarted;

  // Concurrent second caller sees the live pending claim and fails 409 without calling the provider.
  await expect(
    refreshKeptCredentials(link, { clientId: "app_1", refreshToken: "dlk_rt_1", credentials: expiring }, { now: NOW }),
  ).rejects.toMatchObject({ status: 409, code: "refresh_race" });
  expect(providerCalls).toBe(1);

  releaseProvider();
  const won = await first;
  expect(gatedFetch.calls).toHaveLength(1);
  expect(decodeCredentials(won.credentials).p1).toMatchObject({
    access_token: "winner-access",
    refresh_token: "rt_winner",
  });
  expect(hashes.get("p1")).toBe(linkHash("rt_winner"));

  // A stale pending claim (>60s old, matching refresh token) can be reclaimed after a crash.
  hashes.set("p1", `pending:${NOW.getTime() - 61_000}:${linkHash("rt_winner")}:dead-process`);
  const reclaimFetch = fakeFetch([
    jsonResponse({ access_token: "reclaimed-access", refresh_token: "rt_reclaimed", expires_in: 3600 }),
  ]);
  const reclaimLink = makeRefreshLink({
    plans: [{ id: "p1", provider: "anthropic_claude_code" }],
    hashes,
    oauthFetch: reclaimFetch as unknown as typeof fetch,
  });
  const expiringWinner = encodeCredentials({
    p1: {
      kind: "anthropic_claude_code",
      access_token: "winner-access",
      refresh_token: "rt_winner",
      expires_at: new Date(NOW.getTime() + 60_000).toISOString(),
    },
  });
  const reclaimed = await refreshKeptCredentials(
    reclaimLink,
    { clientId: "app_1", refreshToken: "dlk_rt_1", credentials: expiringWinner },
    { now: NOW },
  );
  expect(decodeCredentials(reclaimed.credentials).p1).toMatchObject({
    access_token: "reclaimed-access",
    refresh_token: "rt_reclaimed",
  });
  expect(hashes.get("p1")).toBe(linkHash("rt_reclaimed"));
});

test("refreshKeptCredentials never discards an already-rotated plan when a second plan hits a 5xx outage", async () => {
  const hashes = new Map<string, string | null>([
    ["p1", linkHash("rt_p1")],
    ["p2", linkHash("rt_p2")],
  ]);
  const oauthFetch = fakeFetch([
    jsonResponse({ access_token: "p1-new", refresh_token: "rt_p1_new", expires_in: 3600 }),
    jsonResponse({ error: "unavailable" }, 503),
  ]);
  const link = makeRefreshLink({
    plans: [
      { id: "p1", provider: "anthropic_claude_code" },
      { id: "p2", provider: "anthropic_claude_code" },
    ],
    hashes,
    oauthFetch: oauthFetch as unknown as typeof fetch,
  });
  const bundle = encodeCredentials({
    p1: {
      kind: "anthropic_claude_code",
      access_token: "p1-old",
      refresh_token: "rt_p1",
      expires_at: new Date(NOW.getTime() + 60_000).toISOString(),
    },
    p2: {
      kind: "anthropic_claude_code",
      access_token: "p2-old",
      refresh_token: "rt_p2",
      expires_at: new Date(NOW.getTime() + 60_000).toISOString(),
    },
  });

  const result = await refreshKeptCredentials(
    link,
    { clientId: "app_1", refreshToken: "dlk_rt_1", credentials: bundle },
    { now: NOW },
  );
  expect(result.dropped).toEqual([]);
  const decoded = decodeCredentials(result.credentials);
  expect(decoded.p1).toMatchObject({ access_token: "p1-new", refresh_token: "rt_p1_new" });
  expect(decoded.p2).toMatchObject({ access_token: "p2-old", refresh_token: "rt_p2" });
  expect(hashes.get("p1")).toBe(linkHash("rt_p1_new"));
  expect(hashes.get("p2")).toBe(linkHash("rt_p2"));
});

test("child-token sealing round-trips access tokens only and rejects tampering or wrong key", () => {
  const bundle: LinkCredentialMap = {
    lkp_1: {
      kind: "openai_codex",
      access_token: "provider-access-secret",
      refresh_token: "provider-refresh-secret-must-not-be-carried",
      expires_at: "2026-12-10T15:00:00.000Z",
      account_id: "acct_1",
    },
    key_1: { kind: "api_key", provider: "openai", key: "sk-app-key-secret" },
  };
  const suffix = sealChildTokenCredentials(SESSION_SECRET, bundle);
  expect(suffix).not.toContain(".");
  const token = `dlk_ct_randomPrefix123.${suffix}`;
  const opened = openChildTokenCredentials(SESSION_SECRET, token);
  expect(opened).toEqual({
    lkp_1: {
      kind: "openai_codex",
      access_token: "provider-access-secret",
      expires_at: "2026-12-10T15:00:00.000Z",
      account_id: "acct_1",
    },
    key_1: { kind: "api_key", provider: "openai", key: "sk-app-key-secret" },
  });
  expect("refresh_token" in opened!.lkp_1!).toBe(false);
  expect(openChildTokenCredentials(SESSION_SECRET, "dlk_ct_plainNoSuffix")).toBeNull();
  expect(() => openChildTokenCredentials("different-secret", token)).toThrow();
  expect(() => openChildTokenCredentials(SESSION_SECRET, `${token.slice(0, -2)}AA`)).toThrow();
});

// End-to-end HTTP cases drive the real Pi transport, which routing.test.ts replaces
// with a process-wide mock.module, so run them in an isolated process like http/embedding.test.ts.
test("kept_credentials.cases.ts pass in an isolated process", async () => {
  const run = Bun.spawn(["bun", "test", `./${join("src", "link", "kept_credentials.cases.ts")}`], {
    cwd: join(import.meta.dir, "..", ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
  expect({ exitCode, failures: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, failures: "" });
}, 30_000);
