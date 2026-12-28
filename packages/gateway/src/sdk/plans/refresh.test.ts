import { expect, test } from "bun:test";

import { fakeFetch, jsonResponse } from "../../self_host/subscriptions/test_support.js";
import { freshPlanAccessToken, type PlanTokenRecord, type PlanTokenStore } from "./refresh.js";

const NOW = new Date("2026-12-10T12:00:00Z");

function makeRecord(overrides: Partial<PlanTokenRecord> = {}): PlanTokenRecord {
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

test("freshPlanAccessToken refreshes via CAS and adopts the winner on CAS conflict", async () => {
  let row = makeRecord();
  const store: PlanTokenStore = {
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
  expect(await freshPlanAccessToken(store, row, { fetch: firstFetch, now: NOW })).toBe("fresh-1");
  expect(row.version).toBe("2");
  expect(row.refreshToken).toBe("rt-2");

  // Multi-instance CAS race: another instance updates the row before compareAndSwap lands.
  const stale = makeRecord({ id: "lkp_plan_2", version: "1" });
  let raced = { ...stale };
  const racedStore: PlanTokenStore = {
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
  expect(await freshPlanAccessToken(racedStore, stale, { fetch: secondFetch, now: NOW })).toBe("winner-access");
});

test("freshPlanAccessToken stores its rotated tokens when the writer that beat it left nothing fresh", async () => {
  // Another write (a reconnect restoring the same old tokens) bumps the version
  // between our read and our swap; the provider has already rotated our refresh token.
  let row = makeRecord({ id: "lkp_plan_5", version: "1" });
  let bumped = false;
  const store: PlanTokenStore = {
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
  expect(await freshPlanAccessToken(store, row, { fetch, now: NOW })).toBe("rotated-access");
  expect(row.refreshToken).toBe("rotated-rt");
});

test("freshPlanAccessToken keeps a different sign-in that was stored while it refreshed", async () => {
  // A reconnect stores new tokens between our read and our swap: they stay.
  let row = makeRecord({ id: "lkp_plan_6", version: "1" });
  const store: PlanTokenStore = {
    read: () => ({ ...row }),
    compareAndSwap: (_id, expectedVersion, next) => {
      if (row.version === "1") row = { ...row, refreshToken: "reconnected-rt", accessToken: "reconnected-access", expiresAt: new Date(NOW.getTime() + 3600_000), version: "2" };
      if (row.version !== expectedVersion) return false;
      row = { ...row, refreshToken: next.refreshToken, version: "3" };
      return true;
    },
  };
  const fetch = fakeFetch([jsonResponse({ access_token: "ours-access", refresh_token: "ours-rt", expires_in: 3600 })]);
  expect(await freshPlanAccessToken(store, row, { fetch, now: NOW })).toBe("reconnected-access");
  expect(row.refreshToken).toBe("reconnected-rt");
});

test("freshPlanAccessToken adopts the winner when another instance rotated a single-use refresh token", async () => {
  let row = makeRecord({ id: "lkp_plan_3", version: "1" });
  const store: PlanTokenStore = {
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
  expect(await freshPlanAccessToken(store, row, { fetch: racedFetch, now: NOW })).toBe("winner-single-use");

  // Without a concurrent version change, a real provider refusal propagates.
  const unmoved = makeRecord({ id: "lkp_plan_4", version: "1" });
  const failingStore: PlanTokenStore = {
    read: () => ({ ...unmoved }),
    compareAndSwap: () => false,
  };
  const failingFetch = fakeFetch([jsonResponse({ error: "invalid_grant" }, 400)]);
  await expect(freshPlanAccessToken(failingStore, unmoved, { fetch: failingFetch, now: NOW }))
    .rejects.toThrow("provider status 400");
  expect(failingFetch.calls).toHaveLength(1);
});

test("freshPlanAccessToken retries once with updated stored tokens after a provider refusal", async () => {
  let row = makeRecord({ id: "lkp_plan_retry", version: "1", refreshToken: "rt-stale" });
  const casExpected: string[] = [];
  const store: PlanTokenStore = {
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

  expect(await freshPlanAccessToken(store, row, { fetch: rotatedMidFlight, now: NOW })).toBe("retried-access");
  expect(innerFetch.calls).toHaveLength(2);
  expect(JSON.parse(innerFetch.calls[1]!.body)).toMatchObject({ refresh_token: "rt-third-writer" });
  expect(casExpected).toEqual(["2"]);
  expect(row).toMatchObject({ accessToken: "retried-access", refreshToken: "rt-final", version: "3" });
});
