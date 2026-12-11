/**
 * Your users' own provider API keys, kept by your app: which providers take
 * one, whether a key works, and encryption for storing it. Nothing here calls
 * Dari: a key is checked against its provider only. Covers the catalog's
 * providers, any OpenAI-compatible endpoint (such as a LiteLLM proxy), and
 * Amazon Bedrock. Server-only (Node or Bun).
 *
 * ```ts
 * import { secretBox, verifyKey } from "@mupt-ai/dari-gateway/keys";
 *
 * const box = secretBox(process.env.KEYS_ENCRYPTION_KEY, "KEYS_ENCRYPTION_KEY");
 * const checked = await verifyKey("anthropic", key);
 * if (!checked.ok) return Response.json({ error: checked.message }, { status: 400 });
 * await db.insert({ id, provider: "anthropic", last4: checked.last4, sealed: box.seal(key, `keys/${id}`) });
 * // Later, to call the model: box.open(row.sealed, `keys/${row.id}`)
 * ```
 */
import { createHash } from "node:crypto";

import { Sha256 } from "@aws-crypto/sha256-js";
import { SignatureV4 } from "@smithy/signature-v4";

import { HttpError } from "./http/errors.js";
import { LINK_KEY_PROVIDERS } from "./link/key_providers.js";
import { stsAssumeRole, type AssumeRoleFn } from "./providers/aws_assume_role.js";
import { checkProviderKey } from "./providers/key_check.js";
import { SecretBox, secretBoxFromEnv } from "./self_host/secret_box.js";
import type { AwsProviderAuth, ProviderCredential } from "./types.js";

export { SecretBox, SecretBoxError } from "./self_host/secret_box.js";

/** A provider that takes an API key: its gateway id, name, and what its keys look like. */
export type KeyProvider = { id: string; name: string; placeholder: string };

// The start every key of a provider has, where it is distinctive.
const PREFIXES: Record<string, string> = {
  anthropic: "sk-ant-",
  google: "AIza",
  openai: "sk-",
  openrouter: "sk-or-",
  xai: "xai-",
};

const BEDROCK = "amazon-bedrock";

/**
 * Every provider the gateway calls with an API key, by the id it routes with.
 * Amazon Bedrock takes a `BedrockKey`, not a string.
 */
export const KEY_PROVIDERS: readonly KeyProvider[] = [
  ...LINK_KEY_PROVIDERS.map((provider) => ({
    ...provider,
    placeholder: PREFIXES[provider.id] === undefined ? "" : `${PREFIXES[provider.id]}…`,
  })),
  { id: BEDROCK, name: "Amazon Bedrock", placeholder: "ABSK…" },
];

/**
 * An endpoint outside the catalog that takes a key, such as a LiteLLM proxy:
 * its base URL (`https://litellm.example.com/v1`) and wire API, by default
 * `openai-completions` (or `openai-responses`, `anthropic-messages`). The
 * gateway serves it as a custom provider endpoint.
 */
export type KeyEndpoint = { baseUrl: string; api?: string };

/**
 * Amazon Bedrock in one AWS region, by one of: a Bedrock API key (`ABSK…`);
 * an IAM access key pair; or a role in the user's account that your app
 * assumes with the external ID you give them (your gateway's own AWS
 * credentials, `DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID` and
 * `DARI_AWS_ASSUME_ROLE_SECRET_ACCESS_KEY`, or its own AWS identity when
 * `DARI_GATEWAY_AWS_AMBIENT_AUTH=true`, assume it). Seal it as JSON.
 */
export type BedrockKey = { region: string } & (
  | { apiKey: string }
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { roleArn: string; externalId: string }
);

/** Why a key was refused. `message` is for the person who pasted it, and never contains the key. */
export type KeyRefusal = {
  code: "unknown_provider" | "malformed" | "subscription_token" | "wrong_provider" | "unauthorized";
  message: string;
};

/**
 * Whether `key` can be an API key for `provider`, by its shape alone: null when
 * it can. Refuses plan sign-in tokens (a Claude plan's `sk-ant-oat…` or
 * `sk-ant-ort…`, a ChatGPT sign-in), which connect through Dari Link, not as
 * keys. With `endpoint`, `provider` is your name for that endpoint, and any
 * key without spaces passes. For `amazon-bedrock`, `key` is a `BedrockKey`.
 */
export function checkKey(provider: string, key: string | BedrockKey, options: { endpoint?: KeyEndpoint } = {}): KeyRefusal | null {
  if (provider === BEDROCK) return typeof key === "string" ? malformed("Amazon Bedrock needs a region with its key.") : checkBedrockKey(key);
  if (typeof key !== "string") return malformed("That is not an API key.");
  if (options.endpoint !== undefined) {
    if (!/^https?:\/\/./.test(options.endpoint.baseUrl) || !URL.canParse(options.endpoint.baseUrl)) {
      return malformed("The endpoint must be an http or https URL.");
    }
    return checkSecret(key, 1, "key");
  }
  const known = KEY_PROVIDERS.find((candidate) => candidate.id === provider);
  if (known === undefined) return { code: "unknown_provider", message: `API keys for ${provider} are not supported.` };
  const shape = checkSecret(key, 16, `${known.name} key`);
  if (shape !== null) return shape;
  // OpenAI's `sk-` is shared with other providers' keys, so it names no owner.
  const owner = Object.keys(PREFIXES).find((id) => id !== "openai" && id !== provider && key.startsWith(PREFIXES[id]!));
  if (owner !== undefined) {
    const name = KEY_PROVIDERS.find((candidate) => candidate.id === owner)!.name;
    return { code: "wrong_provider", message: `That key is for ${name}, not ${known.name}.` };
  }
  const prefix = PREFIXES[provider];
  if (prefix !== undefined && !key.startsWith(prefix)) {
    return { code: "malformed", message: `${known.name} keys start with ${prefix}.` };
  }
  return null;
}

/**
 * `checkKey`, then one free request to the provider itself (such as listing its
 * models; for Bedrock access keys, STS GetCallerIdentity; for a role, assuming
 * it) to see whether it takes the key. `checked` is false when the provider
 * gave no answer either way (an outage, or no known check): an outage never
 * refuses a key. `last4` and `fingerprint` (16 hex characters of its SHA-256)
 * name the key in your UI and audit log without storing it.
 */
export async function verifyKey(
  provider: string,
  key: string | BedrockKey,
  options: { endpoint?: KeyEndpoint; fetch?: typeof fetch; assumeRole?: AssumeRoleFn } = {},
): Promise<{ ok: true; checked: boolean; last4: string; fingerprint: string } | ({ ok: false } & KeyRefusal)> {
  const refusal = checkKey(provider, key, options);
  if (refusal !== null) return { ok: false, ...refusal };
  const doFetch = options.fetch ?? fetch;
  let result: "valid" | "rejected" | "unchecked";
  let name: string;
  if (typeof key !== "string") {
    name = "AWS";
    result = await askAws(key, doFetch, options.assumeRole ?? stsAssumeRole);
  } else {
    const endpoint = options.endpoint === undefined
      ? undefined
      : { api: options.endpoint.api ?? "openai-completions", baseUrl: options.endpoint.baseUrl };
    name = endpoint === undefined ? KEY_PROVIDERS.find((candidate) => candidate.id === provider)!.name : new URL(endpoint.baseUrl).host;
    result = (await checkProviderKey({ provider, key, fetch: doFetch, ...(endpoint === undefined ? {} : { endpoint }) })).result;
  }
  if (result === "rejected") return { ok: false, code: "unauthorized", message: `${name} did not accept that key.` };
  const secret = typeof key === "string" ? key : "apiKey" in key ? key.apiKey : "accessKeyId" in key ? key.accessKeyId : key.roleArn;
  return {
    ok: true,
    checked: result === "valid",
    last4: secret.slice(-4),
    fingerprint: createHash("sha256").update(typeof key === "string" ? key : JSON.stringify(key)).digest("hex").slice(0, 16),
  };
}

/**
 * What serves requests on a Bedrock key: for an API key, the credential to
 * return from `resolveProviderCredential`; for access keys or a role, the
 * resolved router's `provider_auth["amazon-bedrock"]`.
 */
export function bedrockAuth(key: BedrockKey): ProviderCredential | AwsProviderAuth {
  if ("apiKey" in key) return { apiKey: key.apiKey, baseUrl: `https://bedrock-runtime.${key.region}.amazonaws.com` };
  if ("accessKeyId" in key) {
    return {
      type: "aws_sigv4",
      access_key_id: key.accessKeyId,
      secret_access_key: key.secretAccessKey,
      ...(key.sessionToken ? { session_token: key.sessionToken } : {}),
      region: key.region,
    };
  }
  return { type: "aws_assume_role", role_arn: key.roleArn, external_id: key.externalId, region: key.region };
}

function malformed(message: string): KeyRefusal {
  return { code: "malformed", message };
}

// A pasted secret: printable, no spaces, and not a plan's sign-in.
function checkSecret(key: string, minLength: number, what: string): KeyRefusal | null {
  if (key.length < minLength || key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) {
    return malformed(`That is not a${/^[AEIOU]/.test(what) ? "n" : ""} ${what}. Paste the whole key, without spaces.`);
  }
  if (/^sk-ant-o[ar]t/.test(key) || key.startsWith("eyJ")) {
    return { code: "subscription_token", message: "That is a plan's sign-in, not an API key. Connect the plan with Dari instead." };
  }
  return null;
}

function checkBedrockKey(key: BedrockKey): KeyRefusal | null {
  if (typeof key.region !== "string" || !/^[a-z]{2}(-[a-z]+)+-\d+$/.test(key.region)) {
    return malformed("Choose the AWS region, such as us-east-1.");
  }
  if ("apiKey" in key) {
    return /^(ABSK|bedrock-api-key-)[A-Za-z0-9+/=_.%-]+$/.test(key.apiKey) ? null : malformed("Bedrock API keys start with ABSK.");
  }
  if ("accessKeyId" in key) {
    if (!/^(AKIA|ASIA)[A-Z0-9]{16}$/.test(key.accessKeyId)) return malformed("AWS access key IDs start with AKIA or ASIA.");
    if (!/^[A-Za-z0-9/+]{40}$/.test(key.secretAccessKey)) return malformed("That is not an AWS secret access key.");
    if (key.accessKeyId.startsWith("ASIA") && !key.sessionToken) return malformed("Temporary AWS keys (ASIA…) need their session token.");
    return null;
  }
  if (!/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/.test(key.roleArn)) {
    return malformed("That is not an IAM role ARN, such as arn:aws:iam::123456789012:role/Name.");
  }
  return key.externalId?.trim() ? null : malformed("A role needs its external ID.");
}

// AWS's answer for a Bedrock key: a Bedrock API key lists the region's models;
// access keys ask STS who they are (which needs no permission); a role is
// assumed, with your gateway's own AWS credentials.
async function askAws(key: BedrockKey, doFetch: typeof fetch, assumeRole: AssumeRoleFn): Promise<"valid" | "rejected" | "unchecked"> {
  if ("roleArn" in key) {
    try {
      await assumeRole({ type: "aws_assume_role", role_arn: key.roleArn, external_id: key.externalId, region: key.region });
      return "valid";
    } catch (error) {
      // Your gateway without AWS credentials of its own is your setup to fix, not the user's role.
      if (error instanceof HttpError) throw error;
      // AWS refuses a role it will not let you assume (a wrong ARN, trust policy, or external ID)
      // with AccessDenied. Anything else, such as throttling, an outage, or your gateway's own
      // credentials being refused, says nothing about the user's role.
      const cause = error instanceof Error ? error.cause as { name?: unknown } | undefined : undefined;
      return cause?.name === "AccessDenied" ? "rejected" : "unchecked";
    }
  }
  try {
    const response = "apiKey" in key
      ? await doFetch(`https://bedrock.${key.region}.amazonaws.com/foundation-models`, {
        headers: { authorization: `Bearer ${key.apiKey}` },
        signal: AbortSignal.timeout(10_000),
      })
      : await callerIdentity(key, doFetch);
    const text = await response.text();
    if (response.ok) return "valid";
    if (response.status === 401) return "rejected";
    // A Bedrock API key without permission to list models is also a 403: only a failed sign-in refuses it.
    if (response.status === 403) return "apiKey" in key && !/authentication failed/i.test(text) ? "unchecked" : "rejected";
    return "unchecked";
  } catch {
    return "unchecked";
  }
}

// STS GetCallerIdentity, signed with the access keys.
async function callerIdentity(
  key: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
  doFetch: typeof fetch,
): Promise<Response> {
  const body = "Action=GetCallerIdentity&Version=2011-06-15";
  const signer = new SignatureV4({
    service: "sts",
    region: "us-east-1",
    sha256: Sha256,
    credentials: {
      accessKeyId: key.accessKeyId,
      secretAccessKey: key.secretAccessKey,
      ...(key.sessionToken ? { sessionToken: key.sessionToken } : {}),
    },
  });
  const signed = await signer.sign({
    method: "POST",
    protocol: "https:",
    hostname: "sts.amazonaws.com",
    path: "/",
    headers: { host: "sts.amazonaws.com", "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  return await doFetch("https://sts.amazonaws.com/", { method: "POST", headers: signed.headers, body, signal: AbortSignal.timeout(10_000) });
}

/**
 * Encryption for stored keys: AES-256-GCM, each value bound to the place you
 * name (`box.seal(key, where)`, `box.open(sealed, where)`), so a value copied
 * into another row does not open. `keys` is one or more 32-byte keys, base64 or
 * hex, comma-separated, as `openssl rand -base64 32` prints: the first seals,
 * any of them opens. To rotate, put the new key first and seal again every value
 * where `box.current(sealed)` is false. `name` is what errors call the setting.
 */
export function secretBox(keys: string | undefined, name = "the encryption key"): SecretBox {
  const box = secretBoxFromEnv(keys, name);
  if (box === null) throw new Error(`Set ${name}: one or more 32-byte keys, such as \`openssl rand -base64 32\` prints.`);
  return box;
}
