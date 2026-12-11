import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { HttpError } from "./http/errors.js";
import { bedrockAuth, checkKey, KEY_PROVIDERS, SecretBoxError, secretBox, verifyKey } from "./keys.js";

const ANTHROPIC_KEY = "sk-ant-api03-abcdefghijklmnop-wxyz";

// A provider that answers with `status`, recording what it was asked.
function provider(status: number, body = "{}") {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    return new Response(body, { status });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

test("the providers are the gateway's key providers, by the ids it routes with", () => {
  expect(KEY_PROVIDERS.map((p) => p.id)).toEqual(expect.arrayContaining(["openai", "anthropic", "openrouter", "vercel-ai-gateway"]));
  expect(KEY_PROVIDERS.find((p) => p.id === "anthropic")).toEqual({ id: "anthropic", name: "Anthropic", placeholder: "sk-ant-…" });
});

test("a key is refused by its shape before anyone is asked", () => {
  expect(checkKey("anthropic", ANTHROPIC_KEY)).toBeNull();
  expect(checkKey("openai", "sk-proj-abcdefghijklmnop")).toBeNull();
  expect(checkKey("moonshotai", "sk-abcdefghijklmnopqrst")).toBeNull();
  expect(checkKey("anthropic", "sk-ant-oat01-abcdefghijklmnop")?.code).toBe("subscription_token");
  expect(checkKey("openai", "eyJhbGciOiJSUzI1NiJ9.payload.sig")?.code).toBe("subscription_token");
  expect(checkKey("anthropic", "sk-ant-ort01-abcdefghijklmnop")?.code).toBe("subscription_token");
  expect(checkKey("openai", ANTHROPIC_KEY)).toEqual({ code: "wrong_provider", message: "That key is for Anthropic, not OpenAI." });
  expect(checkKey("anthropic", "sk-proj-abcdefghijklmnop")).toEqual({ code: "malformed", message: "Anthropic keys start with sk-ant-." });
  expect(checkKey("anthropic", `${ANTHROPIC_KEY} `)?.code).toBe("malformed");
  expect(checkKey("anthropic", "sk-ant-")?.code).toBe("malformed");
  expect(checkKey("bedrock", ANTHROPIC_KEY)?.code).toBe("unknown_provider");
  // No refusal repeats the key.
  for (const [p, k] of [["openai", ANTHROPIC_KEY], ["anthropic", `${ANTHROPIC_KEY} `], ["anthropic", "sk-ant-oat01-abcdefghijklmnop"]] as const) {
    expect(checkKey(p, k)!.message).not.toContain(k.trim());
  }
});

test("a key is checked with its own provider, never with Dari", async () => {
  const accepted = provider(200);
  expect(await verifyKey("anthropic", ANTHROPIC_KEY, { fetch: accepted.fetch })).toEqual({
    ok: true,
    checked: true,
    last4: "wxyz",
    fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/),
  });
  expect(accepted.calls).toEqual([{ url: "https://api.anthropic.com/v1/models", headers: expect.objectContaining({ "x-api-key": ANTHROPIC_KEY }) }]);

  const refused = provider(401);
  expect(await verifyKey("anthropic", ANTHROPIC_KEY, { fetch: refused.fetch }))
    .toEqual({ ok: false, code: "unauthorized", message: "Anthropic did not accept that key." });

  // An outage does not refuse a key; it is only not checked.
  expect(await verifyKey("anthropic", ANTHROPIC_KEY, { fetch: provider(503).fetch })).toMatchObject({ ok: true, checked: false });

  // A key refused by its shape is never sent anywhere.
  const unasked = provider(200);
  expect(await verifyKey("anthropic", "sk-ant-oat01-abcdefghijklmnop", { fetch: unasked.fetch })).toMatchObject({ ok: false, code: "subscription_token" });
  expect(unasked.calls).toEqual([]);
});

test("a sealed key opens only where it was sealed, and under a key the box holds", () => {
  const [old, next] = [randomBytes(32), randomBytes(32)];
  const box = secretBox(old.toString("hex"), "KEYS_KEY");
  const sealed = box.seal(ANTHROPIC_KEY, "orgs/1/keys/7");
  expect(sealed).not.toContain(ANTHROPIC_KEY);
  expect(box.open(sealed, "orgs/1/keys/7")).toBe(ANTHROPIC_KEY);
  expect(() => box.open(sealed, "orgs/2/keys/7")).toThrow(SecretBoxError);
  expect(() => box.open(`${sealed.slice(0, -2)}AA`, "orgs/1/keys/7")).toThrow(SecretBoxError);

  // Rotation: the new key first seals; the old one still opens until every value is sealed again.
  const rotated = secretBox(`${next.toString("base64")},${old.toString("base64")}`, "KEYS_KEY");
  expect(rotated.current(sealed)).toBe(false);
  const resealed = rotated.seal(rotated.open(sealed, "orgs/1/keys/7"), "orgs/1/keys/7");
  expect(rotated.current(resealed)).toBe(true);
  expect(() => secretBox(next.toString("base64"), "KEYS_KEY").open(sealed, "orgs/1/keys/7"))
    .toThrow(new SecretBoxError(`A stored secret needs an encryption key (${sealed.split(":")[2]}) that KEYS_KEY does not list.`));

  expect(() => secretBox(undefined, "KEYS_KEY")).toThrow("Set KEYS_KEY");
  expect(() => secretBox("short", "KEYS_KEY")).toThrow("KEYS_KEY must be 32-byte keys");
});

test("a key for an OpenAI-compatible endpoint, such as a LiteLLM proxy, is checked against that endpoint", async () => {
  const endpoint = { baseUrl: "https://litellm.example.com/v1" };
  expect(checkKey("litellm", "sk-1234", { endpoint })).toBeNull();
  expect(checkKey("litellm", "sk-1234", { endpoint: { baseUrl: "litellm.example.com" } })?.code).toBe("malformed");
  expect(checkKey("litellm", "sk-ant-oat01-abcdefghijklmnop", { endpoint })?.code).toBe("subscription_token");

  const accepted = provider(200);
  expect(await verifyKey("litellm", "sk-1234", { endpoint, fetch: accepted.fetch })).toMatchObject({ ok: true, checked: true, last4: "1234" });
  expect(accepted.calls).toEqual([{ url: "https://litellm.example.com/v1/models", headers: { authorization: "Bearer sk-1234" } }]);
  expect(await verifyKey("litellm", "sk-1234", { endpoint, fetch: provider(401).fetch }))
    .toEqual({ ok: false, code: "unauthorized", message: "litellm.example.com did not accept that key." });
});

const ACCESS_KEYS = { region: "us-west-2", accessKeyId: "AKIAABCDEFGHIJKLMNOP", secretAccessKey: "a".repeat(40) };

test("Bedrock takes an API key, access keys, or a role, each in a region", () => {
  expect(KEY_PROVIDERS.find((p) => p.id === "amazon-bedrock")).toEqual({ id: "amazon-bedrock", name: "Amazon Bedrock", placeholder: "ABSK…" });
  expect(checkKey("amazon-bedrock", { region: "us-east-1", apiKey: "ABSKQmVkcm9jaw==" })).toBeNull();
  expect(checkKey("amazon-bedrock", ACCESS_KEYS)).toBeNull();
  expect(checkKey("amazon-bedrock", { region: "eu-west-1", roleArn: "arn:aws:iam::123456789012:role/Dari", externalId: "org_1" })).toBeNull();
  expect(checkKey("amazon-bedrock", "ABSKQmVkcm9jaw==")?.code).toBe("malformed");
  expect(checkKey("amazon-bedrock", { ...ACCESS_KEYS, region: "west" })?.code).toBe("malformed");
  expect(checkKey("amazon-bedrock", { ...ACCESS_KEYS, accessKeyId: "ASIAABCDEFGHIJKLMNOP" })?.message).toBe("Temporary AWS keys (ASIA…) need their session token.");
  expect(checkKey("amazon-bedrock", { region: "us-east-1", roleArn: "arn:aws:iam::123456789012:role/Dari", externalId: " " })?.code).toBe("malformed");

  expect(bedrockAuth({ region: "us-east-1", apiKey: "ABSKQmVkcm9jaw==" })).toEqual({ apiKey: "ABSKQmVkcm9jaw==", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" });
  expect(bedrockAuth(ACCESS_KEYS)).toEqual({ type: "aws_sigv4", access_key_id: ACCESS_KEYS.accessKeyId, secret_access_key: ACCESS_KEYS.secretAccessKey, region: "us-west-2" });
  // A blank session token is no session token: provider_auth refuses an empty one.
  expect(bedrockAuth({ ...ACCESS_KEYS, sessionToken: "" })).toEqual(bedrockAuth(ACCESS_KEYS));
  expect(bedrockAuth({ region: "eu-west-1", roleArn: "arn:aws:iam::123456789012:role/Dari", externalId: "org_1" }))
    .toEqual({ type: "aws_assume_role", role_arn: "arn:aws:iam::123456789012:role/Dari", external_id: "org_1", region: "eu-west-1" });
});

test("a Bedrock key is checked with AWS", async () => {
  // Access keys ask STS who they are, signed with the keys, so no Bedrock permission is needed.
  const sts = provider(200);
  expect(await verifyKey("amazon-bedrock", ACCESS_KEYS, { fetch: sts.fetch })).toMatchObject({ ok: true, checked: true, last4: "MNOP" });
  expect(sts.calls[0]!.url).toBe("https://sts.amazonaws.com/");
  expect(sts.calls[0]!.headers.authorization).toStartWith(`AWS4-HMAC-SHA256 Credential=${ACCESS_KEYS.accessKeyId}/`);
  expect(await verifyKey("amazon-bedrock", ACCESS_KEYS, { fetch: provider(403).fetch })).toMatchObject({ ok: false, code: "unauthorized" });

  // An API key lists the region's models; a 403 refuses it only when its sign-in failed.
  const apiKey = { region: "us-east-1", apiKey: "ABSKQmVkcm9jaw==" };
  const failed = provider(403, '{"Message":"Authentication failed: Please make sure your API Key is valid."}');
  expect(await verifyKey("amazon-bedrock", apiKey, { fetch: failed.fetch })).toMatchObject({ ok: false, code: "unauthorized" });
  expect(failed.calls[0]!.url).toBe("https://bedrock.us-east-1.amazonaws.com/foundation-models");
  expect(await verifyKey("amazon-bedrock", apiKey, { fetch: provider(403, '{"message":"not authorized to perform: bedrock:ListFoundationModels"}').fetch }))
    .toMatchObject({ ok: true, checked: false });

  // A role is assumed; one AWS refuses is refused, and a gateway without AWS credentials of its own throws.
  const role = { region: "eu-west-1", roleArn: "arn:aws:iam::123456789012:role/Dari", externalId: "org_1" };
  const assumed: unknown[] = [];
  const assumeRole = async (auth: unknown) => { assumed.push(auth); return {} as never; };
  expect(await verifyKey("amazon-bedrock", role, { assumeRole })).toMatchObject({ ok: true, checked: true });
  expect(assumed).toEqual([{ type: "aws_assume_role", role_arn: role.roleArn, external_id: "org_1", region: "eu-west-1" }]);
  const failing = (name: string) => async () => {
    throw new Error(`AWS AssumeRole for x failed: ${name}`, { cause: Object.assign(new Error(name), { name }) });
  };
  expect(await verifyKey("amazon-bedrock", role, { assumeRole: failing("AccessDenied") }))
    .toMatchObject({ ok: false, code: "unauthorized" });
  // Throttling, an outage, or the gateway's own credentials being refused say nothing about the role.
  expect(await verifyKey("amazon-bedrock", role, { assumeRole: failing("Throttling") })).toMatchObject({ ok: true, checked: false });
  expect(await verifyKey("amazon-bedrock", role, { assumeRole: failing("InvalidClientTokenId") })).toMatchObject({ ok: true, checked: false });
  expect(await verifyKey("amazon-bedrock", role, { assumeRole: async () => { throw new Error("fetch failed"); } })).toMatchObject({ ok: true, checked: false });
  await expect(verifyKey("amazon-bedrock", role, { assumeRole: async () => { throw new HttpError(500, "not configured", "configuration_error"); } }))
    .rejects.toThrow("not configured");
});
