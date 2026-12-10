import { expect, test } from "bun:test";

import { HttpError } from "../http/errors.js";
import {
  LINK_CREDENTIALS_PREFIX,
  decodeCredentials,
  encodeCredentials,
  mergeCredentials,
  toRequestCredentials,
  type LinkCredentialMap,
} from "./credentials.js";

test("credentials encode and decode plan and api_key secrets minimally, and strip refresh_token for resolve", () => {
  const input: LinkCredentialMap = {
    lkp_codex: {
      kind: "openai_codex",
      access_token: "at_codex_1",
      refresh_token: "rt_codex_1",
      expires_at: "2026-12-10T12:00:00.000Z",
      account_id: "acct_123",
    },
    lkp_claude: {
      kind: "anthropic_claude_code",
      access_token: "at_claude_1",
      refresh_token: "rt_claude_1",
      expires_at: "2026-12-10T12:00:00.000Z",
    },
    key_openai: {
      kind: "api_key",
      provider: "openai",
      key: "sk-test-1",
    },
  };

  const encoded = encodeCredentials(input);
  expect(encoded.startsWith(LINK_CREDENTIALS_PREFIX)).toBe(true);
  expect(decodeCredentials(encoded)).toEqual(input);

  // Undefined account_id is omitted from wire JSON.
  const wire = JSON.parse(Buffer.from(encoded.slice(LINK_CREDENTIALS_PREFIX.length), "base64url").toString("utf8"));
  expect(wire.v).toBe(1);
  expect("account_id" in wire.plans.lkp_claude).toBe(false);

  const forResolve = toRequestCredentials(input);
  expect(forResolve).toEqual({
    lkp_codex: {
      kind: "openai_codex",
      access_token: "at_codex_1",
      expires_at: "2026-12-10T12:00:00.000Z",
      account_id: "acct_123",
    },
    lkp_claude: {
      kind: "anthropic_claude_code",
      access_token: "at_claude_1",
      expires_at: "2026-12-10T12:00:00.000Z",
    },
    key_openai: {
      kind: "api_key",
      provider: "openai",
      key: "sk-test-1",
    },
  });
  expect("refresh_token" in forResolve.lkp_codex!).toBe(false);
});

test("decodeCredentials refuses malformed bundles with 400 invalid_request and never echoes secrets", () => {
  const b64 = (obj: unknown) => `${LINK_CREDENTIALS_PREFIX}${Buffer.from(JSON.stringify(obj)).toString("base64url")}`;
  const cases = [
    "not-dcr",
    "dcr_",
    "dcr_!!!invalid!!!",
    `dcr_${Buffer.from("not json").toString("base64url")}`,
    b64({ v: 2, plans: {} }),
    b64({ v: 1, plans: [] }),
    b64({ v: 1, plans: { p1: { kind: "unknown_kind", access_token: "secret-val", refresh_token: "r", expires_at: "2026-12-10T00:00:00Z" } } }),
    b64({ v: 1, plans: { p1: { kind: "openai_codex", access_token: "secret-val", refresh_token: "r", expires_at: "not-a-date" } } }),
    b64({ v: 1, plans: { k1: { kind: "api_key", provider: "openai", key: "" } } }),
  ];

  for (const bad of cases) {
    let thrown: unknown;
    try {
      decodeCredentials(bad);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    expect((thrown as HttpError).status).toBe(400);
    expect((thrown as HttpError).code).toBe("invalid_request");
    expect((thrown as HttpError).message).not.toContain("secret-val");
  }
});

test("mergeCredentials overwrites matching plans and drops entries outside keepIds", () => {
  const base: LinkCredentialMap = {
    p1: { kind: "openai_codex", access_token: "old", refresh_token: "rt1", expires_at: "2026-12-10T00:00:00.000Z" },
    p2: { kind: "api_key", provider: "openai", key: "sk-old" },
  };
  const updates: LinkCredentialMap = {
    p1: { kind: "openai_codex", access_token: "new", refresh_token: "rt2", expires_at: "2026-12-10T01:00:00.000Z" },
    p3: { kind: "api_key", provider: "anthropic", key: "sk-ant" },
  };
  const merged = mergeCredentials(base, updates, new Set(["p1", "p3"]));
  expect(Object.keys(merged).sort()).toEqual(["p1", "p3"]);
  expect(merged.p1).toEqual(updates.p1);
  expect(merged.p3).toEqual(updates.p3);
});
