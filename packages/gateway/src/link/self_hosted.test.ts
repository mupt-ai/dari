import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { stubClaudeCode } from "../self_host/subscription_test_gateway.js";
import type { LinkPlan } from "./client.js";
import { pkceChallenge } from "./endpoints.js";
import {
  authorizeUrl,
  childToken,
  exchange,
  DariLink,
  grant as linkGrant,
  LinkError,
  linkFetch,
  type LinkBrowser,
  refresh as refreshTokens,
  revoke as revokeToken,
  usage as linkUsage,
  type LinkModel,
  type LinkTokenSet,
} from "./client.js";
import { startStubGateway, type StubGateway, type StubLinkApp } from "../self_host/stub_gateway.js";

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

const REDIRECT_URI = "http://127.0.0.1:9999/callback";
const GLM = "dari/model/openai/gpt-6.3-astra";

type Gateway = { baseUrl: string; planIds: string[]; userCookie: string };

async function registerApp(gateway: Gateway): Promise<string> {
  const response = await fetch(`${gateway.baseUrl}/v1/link/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Notes App", redirect_uris: [REDIRECT_URI] }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

// The browser flow of a user who connected the plans before: the approval
// page shows them ticked, and Allow shares the ones left ticked. Returns the
// code the app receives.
async function approve(
  gateway: Gateway,
  clientId: string,
  verifier: string,
  credentialIds: string[],
  extra: Record<string, string> = {},
): Promise<string> {
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    state: "state-1",
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256",
    ...extra,
  };
  // A new user has no account to sign in to: the page says what connecting
  // means and offers one button.
  const page = await fetch(`${gateway.baseUrl}/v1/link/authorize?${new URLSearchParams(params)}`);
  expect(page.status).toBe(200);
  const intro = await page.text();
  expect(intro).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  expect(intro).toContain('name="decision" value="select">Continue');
  expect(intro).not.toContain("credential_id");

  const cookie = gateway.userCookie;
  const choose = await fetch(`${gateway.baseUrl}/v1/link/authorize?${new URLSearchParams(params)}`, {
    headers: { cookie },
  });
  const choices = await choose.text();
  expect(choices).toContain("What Can Notes App Use?");
  const csrf = /name="csrf" value="([^"]+)"/.exec(choices)![1]!;

  const approved = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie },
    body: new URLSearchParams([
      ...Object.entries(params),
      ["csrf", csrf],
      ["decision", "approve"],
      ...credentialIds.map((id) => ["credential_id", id]),
    ]),
  });
  expect(approved.status).toBe(303);
  const location = new URL(approved.headers.get("location")!);
  expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
  expect(location.searchParams.get("state")).toBe(params.state);
  return location.searchParams.get("code")!;
}

async function token(gateway: Gateway, body: Record<string, string>) {
  const response = await fetch(`${gateway.baseUrl}/v1/link/token`, { method: "POST", body: new URLSearchParams(body) });
  return { status: response.status, body: (await response.json()) as Record<string, string> & Record<string, unknown> };
}

async function link(gateway: Gateway, credentialIds: string[], extra: Record<string, string> = {}) {
  const clientId = await registerApp(gateway);
  const verifier = randomBytes(32).toString("base64url");
  const code = await approve(gateway, clientId, verifier, credentialIds, extra);
  const exchanged = await token(gateway, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
  });
  expect(exchanged.status).toBe(200);
  return { clientId, verifier, code, tokens: exchanged.body };
}

async function chat(gateway: Pick<Gateway, "baseUrl">, accessToken: string, model = "dari/routing", extra: Record<string, unknown> = {}) {
  return await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }], ...extra }),
  });
}

type ErrorBody = { code: string; resets_at?: string; revoked_by?: string; revoked_at?: string; message: string };

async function errorOf(response: Response): Promise<ErrorBody> {
  return ((await response.json()) as { error: ErrorBody }).error;
}

// A confidential client, registered with the gateway key.
async function registerConfidentialApp(gateway: Gateway): Promise<{ clientId: string; clientSecret: string }> {
  const response = await fetch(`${gateway.baseUrl}/v1/link/apps`, {
    method: "POST",
    headers: { authorization: "Bearer k", "content-type": "application/json" },
    body: JSON.stringify({ name: "Notes App", redirect_uris: [REDIRECT_URI], confidential: true }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { client_id: string; client_secret: string; token_endpoint_auth_method: string };
  expect(body.token_endpoint_auth_method).toBe("client_secret_basic");
  expect(body.client_secret).toStartWith("dlk_cs_");
  return { clientId: body.client_id, clientSecret: body.client_secret };
}

// An API key serves any app: a plain OpenAI chat/completions client runs on
// it, sees only its provider's models, and learns its grant from the token
// response.
test("an OpenAI key serves a plain chat/completions app on its grant", async () => {
  const gateway: StubGateway = await startStubGateway();
  stop = gateway.stop;
  const [key] = gateway.keyIds;
  const { tokens } = await link(gateway, [key!]);
  expect(tokens).toMatchObject({
    token_type: "Bearer",
    scope: "route",
    grant_id: expect.stringMatching(/^lgr_/),
    app_name: "Notes App",
    routes: true,
    plans: [{
      id: key,
      kind: "api_key",
      provider: "openai",
      plan: "OpenAI API Key",
      // Never the key itself.
      label: "Key ending enai",
      account_email: null,
      unavailable_until: null,
      usage: [],
    }],
  });
  // Every catalog model the key serves, apart from any router, each by the
  // name a request uses, with the catalog's display name, whether the catalog
  // deprecates it, and its standard-price context window from the catalog.
  const named = tokens.models as unknown as LinkModel[];
  expect(named).toContainEqual({ id: GLM, name: "GPT-6.3 Astra", client: null, deprecated: false, context_window: 272_000 });
  const models = named.map((model) => model.id);
  expect(models).toContain("dari/model/openai/gpt-6.1-sol");
  expect(models.every((model) => model.startsWith("dari/model/openai/"))).toBe(true);

  const response = await chat(gateway, tokens.access_token!);
  expect(response.status).toBe(200);
  expect(((await response.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content).toBe("hi");
  // One usage shape whatever protocol the app speaks.
  expect(JSON.parse(response.headers.get("x-dari-usage")!)).toEqual({
    input_tokens: 14,
    output_tokens: 2,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  });
  expect(gateway.served).toEqual(["stub-key-openai"]);

  const listed = await fetch(`${gateway.baseUrl}/v1/models`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
  expect(((await listed.json()) as { data: Array<{ id: string }> }).data.map((model) => model.id))
    .toEqual(["dari/routing", ...models]);

  // A catalog model the router does not list is served when named.
  const unlisted = await chat(gateway, tokens.access_token!, "dari/model/openai/gpt-6.1-sol");
  expect(unlisted.status).toBe(200);
  expect(unlisted.headers.get("x-dari-selected-model")).toBe("openai/gpt-6.1-sol");
  expect(gateway.calls.at(-1)!.model).toBe("gpt-6.1-sol");

  const grant = await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
  expect(grant.status).toBe(200);
  expect(await grant.json()).toMatchObject({ grant_id: tokens.grant_id, plans: [{ id: key }] });

  // A model the grant cannot serve.
  const claude = await chat(gateway, tokens.access_token!, "dari/model/anthropic/claude-sonnet-5-5");
  expect(claude.status).toBe(424);
  expect((await errorOf(claude)).code).toBe("model_not_granted");
  // A name no catalog model has fails.
  const unknown = await chat(gateway, tokens.access_token!, "gpt-nonexistent");
  expect(unknown.status).toBe(424);
  expect((await errorOf(unknown)).code).toBe("model_not_granted");
});

// Link offers only API keys: the gateway's own Claude, ChatGPT and Vercel
// Token Pass plans are never shown, connectable, or shareable, whatever the
// app asks.
test("Link never offers a plan, and refuses one an app names", async () => {
  const gateway = await startStubGateway({ plans: ["anthropic_claude_code", "openai_codex", "vercel_token_pass"] });
  stop = gateway.stop;
  const [key] = gateway.keyIds;
  const clientId = await registerApp(gateway);
  const verifier = randomBytes(32).toString("base64url");
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256",
    // Ignored: Link has no plans that serve only one client.
    client: "claude_code",
    purpose_any_app: "Runs <your> agents",
  };
  const cookie = gateway.userCookie;
  const pageFor = async (query: Record<string, string>) =>
    await fetch(`${gateway.baseUrl}/v1/link/authorize?${new URLSearchParams(query)}`, { headers: { cookie } });
  const html = await (await pageFor(params)).text();
  expect(html).toContain(`value="${key}" checked`);
  expect(html).toContain('title="Runs &lt;your&gt; agents"');
  for (const plan of gateway.planIds) expect(html).not.toContain(plan);
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const refused = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie },
    body: new URLSearchParams({ ...params, csrf, decision: "approve", credential_id: gateway.planIds[0]! }),
  });
  expect(refused.status).toBe(200);
  expect(await refused.text()).toContain("cannot use one of the plans");
  // Nor is any plan offered to connect.
  const select = await (await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    headers: { cookie },
    body: new URLSearchParams({ ...params, decision: "select" }),
  })).text();
  expect(select).not.toContain('name="connect"');
  expect(select).toContain('name="key" value="anthropic"');
  // Nor to an app that asks for plans: this gateway connects none.
  for (const plans of ["openai_codex", "anthropic_claude_code", "opencode_go", "vercel_token_pass"]) {
    expect(await (await pageFor({ ...params, plans })).text()).not.toContain('name="connect"');
  }
});

// The grant names the OpenAI key. The user's Anthropic key, which it does not
// name, and the gateway's own Claude plan never serve it.
test("a linked app is served only by the keys it was granted", async () => {
  const gateway = await startStubGateway({ plans: ["anthropic_claude_code"], keys: ["openai", "anthropic"] });
  stop = gateway.stop;
  const [openai] = gateway.keyIds;
  const { tokens } = await link(gateway, [openai!]);

  expect((await chat(gateway, tokens.access_token!, GLM)).status).toBe(200);
  expect(gateway.served).toEqual(["stub-key-openai"]);

  const claude = await chat(gateway, tokens.access_token!, "dari/model/anthropic/claude-sonnet-5-5");
  expect(claude.status).toBe(424);
  expect((await errorOf(claude)).code).toBe("model_not_granted");
  expect(gateway.served).toHaveLength(1);

  // The gateway key reaches no user's key: the gateway's own provider key serves it.
  expect((await chat(gateway, "k", "dari/model/anthropic/claude-sonnet-5-5")).status).toBe(200);
  expect(gateway.served.at(-1)).toBe("stub-operator-key");
});

test("codes are single-use, access tokens outlive a refresh, and revoking a grant stops its tokens", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const [a] = gateway.keyIds;
  const clientId = await registerApp(gateway);
  const verifier = randomBytes(32).toString("base64url");
  const code = await approve(gateway, clientId, verifier, [a!]);
  const exchange = { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId };

  // A verifier that does not match the challenge is refused.
  const wrongVerifier = await token(gateway, { ...exchange, code_verifier: randomBytes(32).toString("base64url") });
  expect(wrongVerifier).toEqual({ status: 400, body: expect.objectContaining({ error: "invalid_grant" }) });
  const first = await token(gateway, { ...exchange, code_verifier: verifier });
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
  expect((await token(gateway, { ...exchange, code_verifier: verifier })).body.error).toBe("invalid_grant");

  const refreshed = await token(gateway, { grant_type: "refresh_token", refresh_token: first.body.refresh_token!, client_id: clientId });
  expect(refreshed.status).toBe(200);
  expect(refreshed.body.refresh_token).not.toBe(first.body.refresh_token);
  // A request in flight on the previous access token still completes: each
  // access token lives until its own expiry.
  expect((await chat(gateway, first.body.access_token!)).status).toBe(200);
  expect((await chat(gateway, refreshed.body.access_token!)).status).toBe(200);

  // A link token cannot manage grants; the gateway key lists and revokes them.
  const asLink = await fetch(`${gateway.baseUrl}/v1/link/grants`, {
    headers: { authorization: `Bearer ${refreshed.body.access_token}` },
  });
  expect(asLink.status).toBe(401);
  const listed = await fetch(`${gateway.baseUrl}/v1/link/grants`, { headers: { authorization: "Bearer k" } });
  const grants = ((await listed.json()) as { grants: Array<{ id: string; app_name: string; credential_ids: string[] }> }).grants;
  expect(grants).toEqual([expect.objectContaining({ app_name: "Notes App", credential_ids: [a] })]);

  const revoked = await fetch(`${gateway.baseUrl}/v1/link/grants/${grants[0]!.id}`, {
    method: "DELETE",
    headers: { authorization: "Bearer k" },
  });
  expect(revoked.status).toBe(200);
  for (const accessToken of [first.body.access_token!, refreshed.body.access_token!]) {
    const dead = await chat(gateway, accessToken);
    expect(dead.status).toBe(401);
    expect(((await dead.json()) as { error: ErrorBody }).error).toMatchObject({ code: "grant_revoked", revoked_by: "user" });
  }
  const afterRevoke = await token(gateway, { grant_type: "refresh_token", refresh_token: refreshed.body.refresh_token!, client_id: clientId });
  expect(afterRevoke.body.error).toBe("invalid_grant");
  const relisted = await fetch(`${gateway.baseUrl}/v1/link/grants`, { headers: { authorization: "Bearer k" } });
  expect(((await relisted.json()) as { grants: unknown[] }).grants).toEqual([]);
});

test("a refresh that loses a rotation race is refused without revoking the grant", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const { clientId, tokens: first } = await link(gateway, [gateway.keyIds[0]!]);
  // Two instances refresh the same token at once: one wins.
  const [a, b] = await Promise.all([1, 2].map(() =>
    token(gateway, { grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: clientId })));
  const [won, lost] = a!.status === 200 ? [a!, b!] : [b!, a!];
  expect(won.status).toBe(200);
  expect(lost).toEqual({ status: 400, body: expect.objectContaining({ error: "invalid_grant", error_code: "refresh_race" }) });
  // The winner's tokens work, and the grant lives on.
  expect((await chat(gateway, won.body.access_token!)).status).toBe(200);
  const next = await token(gateway, { grant_type: "refresh_token", refresh_token: won.body.refresh_token!, client_id: clientId });
  expect(next.status).toBe(200);
});

test("a confidential client proves its secret and keeps one refresh token", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const { clientId, clientSecret } = await registerConfidentialApp(gateway);
  const client = { gatewayUrl: gateway.baseUrl, clientId, clientSecret };
  const { url, codeVerifier, state } = await authorizeUrl({ ...client, redirectUri: REDIRECT_URI, plans: ["api_key"] });
  expect(new URL(url).searchParams.get("plans")).toBe("api_key");
  const code = await approve(gateway, clientId, codeVerifier, [gateway.keyIds[0]!], { state, scope: "route", plans: "api_key" });

  // Without the secret, or with a wrong one, the code is not redeemed.
  const exchangeArgs = { ...client, redirectUri: REDIRECT_URI, code, codeVerifier };
  for (const wrong of [undefined, "dlk_cs_wrong"]) {
    const refused = await exchange({ ...exchangeArgs, clientSecret: wrong }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(LinkError);
    expect(refused).toMatchObject({ code: "invalid_client", status: 401 });
  }
  const tokens = await exchange(exchangeArgs);

  // Any number of instances refresh at once: the refresh token never rotates.
  const refreshed = await Promise.all([1, 2, 3].map(() => refreshTokens({ ...client, refreshToken: tokens.refreshToken })));
  expect(refreshed.map((set) => set.refreshToken)).toEqual(Array(3).fill(tokens.refreshToken));
  expect(new Set(refreshed.map((set) => set.accessToken)).size).toBe(3);
  for (const set of [tokens, ...refreshed]) expect((await chat(gateway, set.accessToken)).status).toBe(200);
  const withoutSecret = await refreshTokens({ ...client, clientSecret: undefined, refreshToken: tokens.refreshToken })
    .catch((error: unknown) => error);
  expect(withoutSecret).toMatchObject({ code: "invalid_client", status: 401 });

  // Revoking needs the secret too, and ends every token.
  expect(await revokeToken({ ...client, clientSecret: undefined, token: tokens.refreshToken }).catch((error: unknown) => error))
    .toMatchObject({ code: "invalid_client" });
  await revokeToken({ ...client, token: tokens.refreshToken });
  const dead = await chat(gateway, refreshed[0]!.accessToken);
  expect(dead.status).toBe(401);
  expect(await errorOf(dead)).toMatchObject({ code: "grant_revoked", revoked_by: "app", revoked_at: expect.any(String) });
  const grant = await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
  expect(grant.status).toBe(401);
  expect((await errorOf(grant)).code).toBe("grant_revoked");
  expect(await refreshTokens({ ...client, refreshToken: tokens.refreshToken }).catch((error: unknown) => error))
    .toMatchObject({ code: "invalid_grant" });
});

test("a child token serves its models, each at its pinned level, and nothing else", async () => {
  const gateway = await startStubGateway({ plans: ["vercel_token_pass", "anthropic_claude_code"] });
  stop = gateway.stop;
  const { clientId, tokens } = await link(gateway, [gateway.keyIds[0]!]);
  const client = { gatewayUrl: gateway.baseUrl, clientId };
  const child = await childToken({
    ...client,
    accessToken: tokens.access_token!,
    models: [{ model: GLM, thinking: "high" }, { model: "openai/gpt-6.1-sol" }],
    expiresIn: 12 * 60 * 60,
    tags: { run: "r1", trial: "7" },
  });
  expect(child.accessToken).toStartWith("dlk_ct_");
  expect(child.models).toEqual([
    { model: GLM, thinking: "high" },
    { model: "dari/model/openai/gpt-6.1-sol", thinking: null },
  ]);
  expect(child.expiresAt - Date.now()).toBeGreaterThan(11 * 60 * 60_000);

  // Its model, at its level, whatever level the request names.
  const served = await chat(gateway, child.accessToken, GLM, { reasoning_effort: "low" });
  expect(served.status).toBe(200);
  expect(served.headers.get("x-dari-selected-model")).toBe("openai/gpt-6.3-astra");
  expect(served.headers.get("x-dari-thinking-level")).toBe("high");
  expect(gateway.calls.at(-1)).toMatchObject({ model: "gpt-6.3-astra", effort: "high" });
  // Its unpinned model is served at whatever the request asks.
  const unpinned = await chat(gateway, child.accessToken, "dari/model/openai/gpt-6.1-sol", { reasoning_effort: "high" });
  expect(unpinned.status).toBe(200);
  expect(unpinned.headers.get("x-dari-thinking-level")).toBe("high");
  expect(gateway.calls.at(-1)).toMatchObject({ model: "gpt-6.1-sol" });

  const listed = await fetch(`${gateway.baseUrl}/v1/models`, { headers: { authorization: `Bearer ${child.accessToken}` } });
  expect(((await listed.json()) as { data: Array<{ id: string }> }).data.map((model) => model.id).sort())
    .toEqual(["dari/model/openai/gpt-6.1-sol", GLM]);

  // No other model, no routing, no grant, no minting, no refreshing.
  for (const model of ["dari/model/openai/gpt-6-luna", "dari/routing"]) {
    const other = await chat(gateway, child.accessToken, model);
    expect(other.status).toBe(424);
    expect((await errorOf(other)).code).toBe("model_not_granted");
  }
  expect((await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${child.accessToken}` } })).status).toBe(403);
  expect(await childToken({ ...client, accessToken: child.accessToken, models: [{ model: "openai/gpt-6.3-astra" }] }).catch((error: unknown) => error))
    .toMatchObject({ code: "invalid_grant" });
  expect(await refreshTokens({ ...client, refreshToken: child.accessToken }).catch((error: unknown) => error))
    .toMatchObject({ code: "invalid_grant" });
  // Any model no granted plan could serve refuses the whole mint, saying why
  // as a request would, and thinking is given once or once per model.
  expect(await childToken({
    ...client,
    accessToken: tokens.access_token!,
    models: [{ model: "openai/gpt-6.3-astra" }, { model: "anthropic/claude-sonnet-5-5" }],
  }).catch((error: unknown) => error)).toMatchObject({
    code: "model_not_granted",
    status: 400,
    message: "No plan or API key on this Dari Link grant serves 'anthropic/claude-sonnet-5-5'. GET /v1/link/grant lists the models it can use.",
  });
  const mismatched = await token(gateway, {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    client_id: clientId,
    subject_token: tokens.access_token!,
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
    model: "openai/gpt-6.3-astra",
    thinking: "high",
  });
  expect(mismatched.status).toBe(200);
  const counted = await fetch(`${gateway.baseUrl}/v1/link/token`, {
    method: "POST",
    body: new URLSearchParams([
      ["grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"],
      ["client_id", clientId],
      ["subject_token", tokens.access_token!],
      ["subject_token_type", "urn:ietf:params:oauth:token-type:access_token"],
      ["model", "openai/gpt-6.3-astra"],
      ["model", "openai/gpt-6.1-sol"],
      ["thinking", "high"],
      ["thinking", "low"],
      ["thinking", "low"],
    ]),
  });
  expect(counted.status).toBe(400);

  // The child dies with its grant.
  await revokeToken({ ...client, token: tokens.refresh_token! });
  const dead = await chat(gateway, child.accessToken, GLM);
  expect(dead.status).toBe(401);
  expect((await errorOf(dead)).code).toBe("grant_revoked");
});

// A named model is served with the client's own thinking settings: no level
// is chosen for it, a named level is served exactly, and one the model does
// not offer is refused, never replaced.
test("a link token's named model is served exactly as the client asked", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const { tokens } = await link(gateway, gateway.keyIds);
  const access = tokens.access_token!;

  const unnamed = await chat(gateway, access, GLM);
  expect(unnamed.status).toBe(200);
  expect(unnamed.headers.get("x-dari-thinking-level")).toBe("default");
  expect(gateway.calls.at(-1)).toMatchObject({ model: "gpt-6.3-astra", effort: null });

  const named = await chat(gateway, access, GLM, { reasoning_effort: "high" });
  expect(named.headers.get("x-dari-thinking-level")).toBe("high");
  expect(gateway.calls.at(-1)).toMatchObject({ model: "gpt-6.3-astra", effort: "high" });

  // GPT-6.3 Astra offers no off level: refused, not served at another.
  const missing = await chat(gateway, access, GLM, { reasoning_effort: "none" });
  expect(missing.status).toBe(400);
  expect(gateway.calls.at(-1)).toMatchObject({ model: "gpt-6.3-astra" });
});

// An app reads back what its grant's requests used, in one shape whatever
// protocol served them, streamed or not, and narrows it by tag and time.
test("an app reads back its grant's usage by tag, in one shape for every protocol", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const { clientId, tokens } = await link(gateway, gateway.keyIds);
  const access = tokens.access_token!;
  const send = async (path: string, body: Record<string, unknown>, tags: string) => {
    const response = await fetch(`${gateway.baseUrl}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json", "x-dari-tags": tags },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    await response.text();
  };
  const messages = [{ role: "user", content: "hello" }];
  await send("/v1/chat/completions", { model: GLM, messages }, "run=r1,trial=1");
  await send("/v1/chat/completions", { model: GLM, messages, stream: true }, "run=r1,trial=2");
  await send("/v1/responses", { model: GLM, input: "hello", reasoning: { effort: "high" } }, "run=r1,trial=3");
  await send("/v1/responses", { model: GLM, input: "hello", stream: true }, "run=r1,trial=4");
  await send("/v1/messages", { model: GLM, max_tokens: 100, messages }, "run=r1,trial=5");
  await send("/v1/messages", { model: GLM, max_tokens: 100, messages, stream: true }, "run=r1,trial=6");
  // A child token's own tags label its requests.
  const child = await childToken({
    gatewayUrl: gateway.baseUrl,
    clientId,
    accessToken: access,
    models: [{ model: GLM }],
    tags: { run: "r2", trial: "9" },
  });
  expect((await chat(gateway, child.accessToken, GLM)).status).toBe(200);

  const read = async (query = "", bearer = access) =>
    await fetch(`${gateway.baseUrl}/v1/link/usage${query}`, { headers: { authorization: `Bearer ${bearer}` } });
  // Requests are recorded once they finish, a moment after the response.
  let all: WireUsage | undefined;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    all = (await (await read()).json()) as WireUsage;
    if (all.requests === 7) break;
    await Bun.sleep(20);
  }
  // The same counts whatever protocol the app spoke: the stand-in reports 14
  // input and 2 output tokens on each reply.
  expect(all).toEqual({
    requests: 7,
    errors: 0,
    input_tokens: 98,
    output_tokens: 14,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    complete_through: expect.any(String),
    by_model: [
      { model: "openai/gpt-6.3-astra", thinking: "default", requests: 6, errors: 0, input_tokens: 84, output_tokens: 12, cache_read_tokens: 0, cache_write_tokens: 0 },
      { model: "openai/gpt-6.3-astra", thinking: "high", requests: 1, errors: 0, input_tokens: 14, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 },
    ],
  });
  // With nothing in flight, every request until moments ago is counted.
  expect(Date.parse(all!.complete_through!)).toBeGreaterThan(Date.now() - 60_000);
  // Totals per value of one tag; requests without it come first, as null.
  expect(((await (await read("?group_by=tag%3Arun")).json()) as WireUsage).by_tag).toEqual([
    { value: "r1", requests: 6, errors: 0, input_tokens: 84, output_tokens: 12, cache_read_tokens: 0, cache_write_tokens: 0 },
    { value: "r2", requests: 1, errors: 0, input_tokens: 14, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 },
  ]);
  expect((await read("?group_by=run")).status).toBe(400);

  const filtered = async (query: string) => (await (await read(query)).json()) as WireUsage;
  expect((await filtered("?tag=run%3Dr1")).requests).toBe(6);
  expect(await filtered("?tag=run%3Dr1&tag=trial%3D6")).toMatchObject({
    requests: 1,
    by_model: [{ model: "openai/gpt-6.3-astra", requests: 1 }],
  });
  expect(await filtered("?tag=run%3Dr2")).toMatchObject({ requests: 1, by_model: [{ model: "openai/gpt-6.3-astra" }] });
  expect((await filtered(`?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)).requests).toBe(0);
  expect((await filtered(`?until=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)).requests).toBe(7);

  const badTag = await read("?tag=nope");
  expect(badTag.status).toBe(400);
  // A child token reads neither its grant nor its usage.
  const fromChild = await read("", child.accessToken);
  expect(fromChild.status).toBe(403);
  expect((await errorOf(fromChild)).code).toBe("permission_denied");

  // The link client reads it from token storage.
  let stored: LinkTokenSet = {
    accessToken: access,
    refreshToken: tokens.refresh_token!,
    expiresAt: Date.now() + 3_600_000,
    grantId: tokens.grant_id as string,
    scope: "route",
    budget: [],
    state: "ready",
    reason: null,
    availableAt: null,
    plans: [],
    models: [],
    routes: true,
    routingContextWindow: 128_000,
    routers: [],
    manageUrl: "",
  };
  const storage = { gatewayUrl: gateway.baseUrl, clientId, loadTokens: () => stored, saveTokens: (next: LinkTokenSet) => { stored = next; } };
  const viaClient = await linkUsage({ ...storage, tags: { run: "r1", trial: "3" } });
  expect(viaClient).toMatchObject({ requests: 1, inputTokens: 14, byModel: [{ model: "openai/gpt-6.3-astra", thinking: "high", cacheReadTokens: 0 }] });
  expect(viaClient.completeThrough).toEqual(expect.any(String));
  // Or through the app's own linkFetch, sharing its refresh.
  const viaFetcher = await linkUsage({ fetcher: linkFetch(storage), groupByTag: "trial", tags: { run: "r2" } });
  expect(viaFetcher.byTag).toMatchObject([{ value: "9", requests: 1 }]);
});

// A budget caps the tokens the app may use per window, counted from the
// grant's own recorded requests.
test("a grant stops at the token budget the user set until the user lifts it", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const { tokens } = await link(gateway, gateway.keyIds);
  const access = tokens.access_token!;
  // A connection starts without a budget; the gateway's owner sets one with a key.
  expect(tokens.budget as unknown).toEqual([]);
  const put = (grantId: string, budget: unknown, key = "k") => fetch(`${gateway.baseUrl}/v1/link/grants/${grantId}/budget`, {
    method: "PUT",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ budget }),
  });
  expect((await put(tokens.grant_id!, [{ window_minutes: 10080, max_tokens: 40 }])).status).toBe(200);

  type Grant = {
    state: string;
    reason: string | null;
    available_at: string | null;
    budget: Array<{ window_minutes: number; max_tokens: number; used_tokens: number; resets_at: string | null }>;
  };
  const grant = async (): Promise<Grant> =>
    (await (await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${access}` } })).json()) as Grant;
  // Usage is recorded just after each response.
  const settle = async (used: number) => {
    for (let attempt = 0; attempt < 50 && (await grant()).budget[0]!.used_tokens !== used; attempt += 1) await Bun.sleep(20);
    return await grant();
  };
  // Each reply uses 16 tokens (14 input, 2 output).
  const before = Date.now();
  for (const used of [16, 32]) {
    expect((await chat(gateway, access)).status).toBe(200);
    expect(await settle(used)).toMatchObject({ state: "ready", reason: null, budget: [{ used_tokens: used, resets_at: null }] });
  }
  // A request in flight may go over; the next one is refused.
  expect((await chat(gateway, access)).status).toBe(200);
  const capped = await settle(48);
  expect(capped).toMatchObject({ state: "unavailable", reason: "grant_budget_exhausted", budget: [{ max_tokens: 40, used_tokens: 48 }] });
  // Back once the first request rolls off the week: 32 is under the cap.
  const back = Date.parse(capped.budget[0]!.resets_at!);
  expect(back).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
  expect(back).toBeLessThan(Date.now() + 7 * 86_400_000);
  expect(capped.available_at).toBe(capped.budget[0]!.resets_at);

  const refused = await chat(gateway, access);
  expect(refused.status).toBe(424);
  const error = await errorOf(refused);
  expect(error.code).toBe("grant_budget_exhausted");
  expect(error.resets_at).toBe(capped.budget[0]!.resets_at!);

  // The gateway's owner sees and changes the budget with a key.
  const grants = await (await fetch(`${gateway.baseUrl}/v1/link/grants`, { headers: { authorization: "Bearer k" } })).json() as {
    grants: Array<{ id: string; budget: unknown }>;
  };
  expect(grants.grants[0]!.budget).toEqual([{ window_minutes: 10080, max_tokens: 40 }]);
  expect((await put(grants.grants[0]!.id, [{ window_minutes: 10080, max_tokens: 0 }])).status).toBe(400);
  expect((await put(grants.grants[0]!.id, [{ window_minutes: 60, max_tokens: 100 }])).status).toBe(400);
  expect((await put("lgr_nope", [])).status).toBe(404);
  expect((await put(grants.grants[0]!.id, [], access)).status).toBe(401);
  expect((await put(grants.grants[0]!.id, [])).status).toBe(200);
  expect((await chat(gateway, access)).status).toBe(200);
});

test("an app discovers the endpoints, registers itself, and revokes its own grant", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const metadata = await fetch(`${gateway.baseUrl}/.well-known/oauth-authorization-server`);
  expect(metadata.headers.get("access-control-allow-origin")).toBe("*");
  expect(await metadata.json()).toMatchObject({
    issuer: gateway.baseUrl,
    authorization_endpoint: `${gateway.baseUrl}/v1/link/authorize`,
    token_endpoint: `${gateway.baseUrl}/v1/link/token`,
    registration_endpoint: `${gateway.baseUrl}/v1/link/register`,
    revocation_endpoint: `${gateway.baseUrl}/v1/link/revoke`,
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:token-exchange"],
  });

  const insecure = await fetch(`${gateway.baseUrl}/v1/link/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Insecure", redirect_uris: ["http://example.com/callback"] }),
  });
  expect(insecure.status).toBe(400);
  expect(((await insecure.json()) as { error: string }).error).toBe("invalid_redirect_uri");
  const secret = await fetch(`${gateway.baseUrl}/v1/link/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Secret", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "client_secret_basic" }),
  });
  // A server registers itself as a confidential client and gets its secret once.
  expect(secret.status).toBe(201);
  const confidential = (await secret.json()) as { client_id: string; client_secret: string; token_endpoint_auth_method: string };
  expect(confidential.token_endpoint_auth_method).toBe("client_secret_basic");
  expect(confidential.client_secret).toStartWith("dlk_cs_");
  const unsupported = await fetch(`${gateway.baseUrl}/v1/link/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Jwt", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "private_key_jwt" }),
  });
  expect(((await unsupported.json()) as { error: string }).error).toBe("invalid_client_metadata");
  // Its secret is required at the token endpoint.
  const noSecret = await token(gateway, { grant_type: "refresh_token", refresh_token: "dlk_rt_x", client_id: confidential.client_id });
  expect(noSecret.status).toBe(401);
  expect(noSecret.body.error).toBe("invalid_client");

  const { clientId, tokens } = await link(gateway, [gateway.keyIds[0]!]);
  // Another client's revoke does nothing; the owner's ends the grant.
  await revokeToken({ gatewayUrl: gateway.baseUrl, clientId: await registerApp(gateway), token: tokens.refresh_token! });
  expect((await chat(gateway, tokens.access_token!)).status).toBe(200);
  const revoked = await fetch(`${gateway.baseUrl}/v1/link/revoke`, {
    method: "POST",
    headers: { origin: "https://app.example" },
    body: new URLSearchParams({ client_id: clientId, token: tokens.refresh_token! }),
  });
  expect(revoked.status).toBe(200);
  expect(revoked.headers.get("access-control-allow-origin")).toBe("*");
  expect((await chat(gateway, tokens.access_token!)).status).toBe(401);
  expect((await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${tokens.access_token}` } })).status).toBe(401);
});

test("the link client authorizes, exchanges, and refreshes for an app", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const clientId = await registerApp(gateway);
  const { url, codeVerifier, state } = await authorizeUrl({ gatewayUrl: gateway.baseUrl, clientId, redirectUri: REDIRECT_URI });
  const params = Object.fromEntries(new URL(url).searchParams);
  expect(params).toMatchObject({ state, scope: "route", code_challenge: pkceChallenge(codeVerifier) });
  const code = await approve(gateway, clientId, codeVerifier, [gateway.keyIds[0]!], { state, scope: "route" });
  const tokens = await exchange({ gatewayUrl: gateway.baseUrl, clientId, redirectUri: REDIRECT_URI, code, codeVerifier });
  expect(tokens.models.map((model) => model.id)).toContain(GLM);

  // Storage is the source of truth: an expired set is refreshed before the
  // call, and the new set saved.
  let stored: LinkTokenSet = { ...tokens, expiresAt: 0 };
  const saved: string[] = [];
  const gatewayFetch = linkFetch({
    gatewayUrl: gateway.baseUrl,
    clientId,
    loadTokens: () => stored,
    saveTokens: (next) => {
      saved.push(next.refreshToken);
      stored = next;
    },
  });
  const call = () => gatewayFetch("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "dari/routing", messages: [{ role: "user", content: "hi" }] }),
  });
  const responses = await Promise.all([call(), call()]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  // Both calls shared one refresh.
  expect(saved).toHaveLength(1);
  expect(saved[0]).not.toBe(tokens.refreshToken);

  // Tokens another process saved are used as they are.
  const elsewhere = await refreshTokens({ gatewayUrl: gateway.baseUrl, clientId, refreshToken: stored.refreshToken });
  stored = elsewhere;
  expect((await call()).status).toBe(200);
  expect(saved).toHaveLength(1);

  // A revoked grant's 401 comes back as it is, with no refresh attempted.
  await revokeToken({ gatewayUrl: gateway.baseUrl, clientId, token: stored.accessToken });
  const dead = await call();
  expect(dead.status).toBe(401);
  expect((await errorOf(dead)).code).toBe("grant_revoked");
  expect(saved).toHaveLength(1);

  // With no tokens stored, nothing reaches the gateway.
  let reached = false;
  const unlinked = linkFetch({
    gatewayUrl: gateway.baseUrl,
    clientId,
    fetch: (async () => {
      reached = true;
      return new Response(null);
    }) as unknown as typeof fetch,
    loadTokens: () => null,
    saveTokens: () => undefined,
  });
  expect(await unlinked("/v1/models").catch((error: unknown) => error)).toMatchObject({ code: "not_linked" });
  expect(reached).toBe(false);
});

// A server stores one string per user: every call takes the refresh token and
// makes its own access tokens.
test("a server app runs on the refresh token alone", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  let refreshes = 0;
  const counting = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.body instanceof URLSearchParams && init.body.get("grant_type") === "refresh_token") refreshes += 1;
    return await fetch(input, init);
  }) as typeof fetch;
  const { gatewayUrl, clientId, clientSecret, redirectUri } = gateway.app;
  const client = { gatewayUrl, clientId, clientSecret, fetch: counting };
  // The stub's user denies, then approves, as Connect with Dari would report each.
  expect(await gateway.connect({ deny: true }).catch((error: unknown) => error)).toMatchObject({ code: "access_denied" });
  const { refreshToken, grantId } = await exchange({ ...client, redirectUri, ...(await gateway.connect()) });

  // Calls at once, and every later call in the process, share one refresh.
  const call = () => linkFetch({ ...client, refreshToken })("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "openai/gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
  });
  expect((await Promise.all([call(), call()])).map((response) => response.status)).toEqual([200, 200]);
  const held = await linkGrant({ ...client, refreshToken });
  expect(held).toMatchObject({ grantId, state: "ready", plans: [{ id: gateway.keyIds[0], kind: "api_key", state: "ready" }] });
  expect(held.manageUrl).toEndWith(`#${grantId}`);
  const child = await childToken({ ...client, refreshToken, models: [{ model: "openai/gpt-6.3-astra" }], tags: { trial: "1" } });
  expect((await chat(gateway, child.accessToken, "openai/gpt-6.3-astra")).status).toBe(200);
  expect(refreshes).toBe(1);
  // An access token near its expiry is replaced.
  await linkGrant({ ...client, refreshToken, now: () => Date.now() + 2 * 3_600_000 });
  expect(refreshes).toBe(2);

  // A public client's refresh token rotates, so it cannot be the one string stored.
  expect(() => linkFetch({ gatewayUrl, clientId, refreshToken })).toThrow(expect.objectContaining({ code: "invalid_request" }));

  // Once the grant is revoked, every call says the user is unlinked.
  await revokeToken({ ...client, token: refreshToken });
  const gone = await linkGrant({ ...client, refreshToken }).catch((error: unknown) => error);
  expect(gone).toMatchObject({ code: "grant_revoked", unlinked: true });
  expect(await childToken({ ...client, refreshToken: `${refreshToken}x`, models: [{ model: "openai/gpt-6.3-astra" }] }).catch((error: unknown) => error))
    .toMatchObject({ code: "invalid_grant", unlinked: true });
});

test("a child token is minted from token storage, by the names a request uses", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const { clientId, tokens } = await link(gateway, gateway.keyIds);
  const client = { gatewayUrl: gateway.baseUrl, clientId };
  // An expired set is refreshed and saved before minting.
  let stored: LinkTokenSet | null = {
    accessToken: tokens.access_token!,
    refreshToken: tokens.refresh_token!,
    expiresAt: 0,
  } as LinkTokenSet;
  const storage = { loadTokens: () => stored, saveTokens: (next: LinkTokenSet) => { stored = next; } };
  const child = await childToken({ ...client, ...storage, models: [{ model: "openai/gpt-6.3-astra" }] });
  expect(child.models).toEqual([{ model: GLM, thinking: null }]);
  expect(stored!.accessToken).not.toBe(tokens.access_token);
  const listed = await fetch(`${gateway.baseUrl}/v1/models`, { headers: { authorization: `Bearer ${child.accessToken}` } });
  expect(((await listed.json()) as { data: Array<{ id: string }> }).data.map((model) => model.id)).toEqual([GLM]);

  // A model no granted plan serves, a name no catalog model has, or a level
  // the model lacks, is refused at mint.
  expect(await childToken({ ...client, ...storage, models: [{ model: "claude-haiku-4-5-20251001" }] }).catch((error: unknown) => error))
    .toMatchObject({ code: "model_not_granted" });
  expect(await childToken({ ...client, ...storage, models: [{ model: "gpt-nonexistent" }] }).catch((error: unknown) => error))
    .toMatchObject({ code: "model_not_granted", message: expect.stringContaining("No catalog model is named 'gpt-nonexistent'.") });
  expect(await childToken({ ...client, ...storage, models: [{ model: "openai/gpt-6.3-astra", thinking: "off" }] })
    .catch((error: unknown) => error)).toMatchObject({ code: "invalid_target" });

  stored = null;
  expect(await childToken({ ...client, ...storage, models: [{ model: "openai/gpt-6.3-astra" }] }).catch((error: unknown) => error))
    .toMatchObject({ code: "not_linked" });
});

test("the approval page approves only for the plans' user, with their form token", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const clientId = await registerApp(gateway);
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")),
    code_challenge_method: "S256",
  };

  const unregistered = await fetch(`${gateway.baseUrl}/v1/link/authorize?${new URLSearchParams({
    ...params,
    redirect_uri: "https://attacker.example/callback",
  })}`, { redirect: "manual" });
  expect(unregistered.status).toBe(400);

  const denied = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ ...params, decision: "deny" }),
  });
  expect(denied.status).toBe(303);
  expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");

  // Approving as nobody, as a cookie this gateway did not sign, or without
  // the user's form token is refused: the first two start over as a new user.
  const [a] = gateway.keyIds;
  for (const headers of [{}, { cookie: `${gateway.userCookie.slice(0, -4)}AAAA` }] as Array<Record<string, string>>) {
    const stranger = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ ...params, decision: "approve", credential_id: a! }),
    });
    expect(stranger.status).toBe(303);
    expect(new URL(stranger.headers.get("location")!, gateway.baseUrl).pathname).toBe("/v1/link/authorize");
  }
  const cookie = gateway.userCookie;
  const forged = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie },
    body: new URLSearchParams({ ...params, csrf: "forged", decision: "approve", credential_id: a! }),
  });
  expect(forged.status).toBe(403);

  const insecure = await fetch(`${gateway.baseUrl}/v1/link/apps`, {
    method: "POST",
    headers: { authorization: "Bearer k", "content-type": "application/json" },
    body: JSON.stringify({ name: "Insecure", redirect_uris: ["http://example.com/callback"] }),
  });
  expect(insecure.status).toBe(400);
});

// A browser window for `DariLink.open`: it records the popup and delivers
// messages to the opener's listeners.
function fakeBrowser() {
  const listeners = new Set<(event: { source: unknown; origin: string; data: unknown }) => void>();
  const popup = { closed: false, close() { popup.closed = true; }, location: { href: "" } };
  const browser: LinkBrowser = {
    open: () => popup,
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
  };
  const post = (event: { source: unknown; origin: string; data: unknown }) => {
    for (const listener of [...listeners]) listener(event);
  };
  return { browser, popup, post, listeners };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

test("a Connect button opens a popup and gets the code posted back", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const clientId = await registerApp(gateway);
  const client = { gatewayUrl: gateway.baseUrl, clientId, redirectUri: REDIRECT_URI };
  const gatewayOrigin = new URL(gateway.baseUrl).origin;
  const metadata = (await (await fetch(`${gateway.baseUrl}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
  expect(metadata.response_modes_supported).toEqual(["query", "web_message"]);
  expect(metadata.web_message_origin).toBe(gatewayOrigin);

  const { browser, popup, post, listeners } = fakeBrowser();
  const opened = DariLink.open({ ...client, window: browser });
  await until(() => popup.location.href !== "");
  const params = Object.fromEntries(new URL(popup.location.href).searchParams);
  expect(params.response_mode).toBe("web_message");

  // The user signs in and approves in the popup; the page that answers posts
  // the code to the opener, addressed to the app's own origin.
  const cookie = gateway.userCookie;
  const choices = await (await fetch(popup.location.href, { headers: { cookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(choices)![1]!;
  const approved = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie },
    body: new URLSearchParams({ ...params, csrf, decision: "approve", credential_id: gateway.keyIds[0]! }),
  });
  expect(approved.status).toBe(200);
  const nonce = /script-src 'nonce-([^']+)'/.exec(approved.headers.get("content-security-policy")!)![1]!;
  const html = await approved.text();
  expect(html).toContain(`<script nonce="${nonce}">`);
  const [message, targetOrigin, fallback] = JSON.parse(/const \[message, origin, fallback\] = (.+);\n/.exec(html)![1]!) as [
    Record<string, string>,
    string,
    string,
  ];
  expect(targetOrigin).toBe(new URL(REDIRECT_URI).origin);
  // Without an opener the page sends the result to the redirect URI instead.
  expect(html).toContain("window.location.replace(fallback)");
  expect(Object.fromEntries(new URL(fallback).searchParams)).toEqual({ code: message.code, state: params.state });
  expect(message).toMatchObject({ type: "dari-link", state: params.state });

  // Another window, another origin, or another state is not the answer.
  post({ source: {}, origin: gatewayOrigin, data: message });
  post({ source: popup, origin: "https://evil.example", data: message });
  post({ source: popup, origin: gatewayOrigin, data: { ...message, state: "other" } });
  expect(listeners.size).toBe(1);
  post({ source: popup, origin: gatewayOrigin, data: message });
  const result = await opened;
  expect(result.state).toBe(params.state!);
  expect(popup.closed).toBe(true);
  expect(listeners.size).toBe(0);
  const tokens = await exchange({ ...client, code: result.code, codeVerifier: result.codeVerifier! });
  expect((await chat(gateway, tokens.accessToken)).status).toBe(200);

  // Denying, closing the popup, and a blocked popup each say so.
  const denying = fakeBrowser();
  const denied = DariLink.open({ ...client, window: denying.browser }).catch((error: unknown) => error);
  await until(() => denying.popup.location.href !== "");
  const denyParams = Object.fromEntries(new URL(denying.popup.location.href).searchParams);
  const denial = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ ...denyParams, decision: "deny" }),
  });
  const [denyMessage] = JSON.parse(/const \[message, origin, fallback\] = (.+);\n/.exec(await denial.text())![1]!) as [Record<string, string>];
  denying.post({ source: denying.popup, origin: gatewayOrigin, data: denyMessage });
  expect(await denied).toMatchObject({ code: "access_denied" });

  const closing = fakeBrowser();
  const closed = DariLink.open({ ...client, window: closing.browser }).catch((error: unknown) => error);
  await until(() => closing.popup.location.href !== "");
  closing.popup.close();
  expect(await closed).toMatchObject({ code: "popup_closed" });
  const blocked = await DariLink.open({ ...client, window: { ...closing.browser, open: () => null } }).catch((error: unknown) => error);
  expect(blocked).toMatchObject({ code: "popup_blocked" });

  // A popup that lost its opener lands on the app's redirect URI with the
  // code; that page hands it over on a channel only the app's origin shares.
  const lost = fakeBrowser();
  const Channel = BroadcastChannel as unknown as LinkBrowser["BroadcastChannel"];
  const viaRedirect = DariLink.open({ ...client, window: { ...lost.browser, BroadcastChannel: Channel } });
  await until(() => lost.popup.location.href !== "");
  const lostState = new URL(lost.popup.location.href).searchParams.get("state")!;
  let closedRedirectPage = false;
  const redirectPage = (search: string): LinkBrowser => ({
    ...lost.browser,
    BroadcastChannel: Channel,
    location: { search },
    close: () => void (closedRedirectPage = true),
  });
  expect(DariLink.callback({ window: redirectPage("?unrelated=1") })).toBe(false);
  expect(DariLink.callback({ window: redirectPage("?code=dlk_code_other&state=not-this-one") })).toBe(true);
  expect(DariLink.callback({ window: redirectPage(`?code=dlk_code_x&state=${lostState}`) })).toBe(true);
  expect(closedRedirectPage).toBe(true);
  expect(await viaRedirect).toMatchObject({ code: "dlk_code_x", state: lostState });
});

// A user adds an API key on the page: it serves its provider's models to any
// app.
test("an API key the user adds on the page serves a plain app on its grant", async () => {
  const gateway = await startStubGateway({ plans: [] });
  stop = gateway.stop;
  const clientId = await registerApp(gateway);
  const verifier = randomBytes(32).toString("base64url");
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256",
  };
  const submit = async (form: Record<string, string>, cookie?: string) =>
    await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
      method: "POST",
      redirect: "manual",
      ...(cookie ? { headers: { cookie } } : {}),
      body: new URLSearchParams({ ...params, ...form }),
    });

  // A user with no key goes straight to the providers to add one.
  expect(await (await submit({ decision: "select" })).text()).toContain('name="key" value="openai"');
  const select = await (await submit({ decision: "keys" })).text();
  for (const provider of ["anthropic", "openai", "openrouter", "vercel-ai-gateway"]) {
    expect(select).toContain(`name="key" value="${provider}"`);
  }
  // An app that can use only some providers' keys is offered only those.
  const some = await (await submit({ decision: "keys", key_providers: "anthropic openrouter" })).text();
  expect(some).toContain('name="key" value="openrouter"');
  expect(some).not.toContain('name="key" value="openai"');
  // An app that asks for a plan kind is offered no plan: this gateway connects none.
  expect(await (await submit({ decision: "select", plans: "vercel_token_pass" })).text()).not.toContain('name="connect"');
  expect(await (await submit({ key: "anthropic" })).text()).toContain("Add Your Anthropic API Key");

  const added = await submit({ decision: "add_key", key_provider: "anthropic", api_key: "sk-ant-api03-test-1234" });
  expect(added.status).toBe(303);
  const cookie = added.headers.getSetCookie().map((value) => value.split(";")[0]!).find((value) => value.startsWith("dari_link_user="))!;
  const choose = await (await fetch(`${gateway.baseUrl}/v1/link/authorize?${new URLSearchParams(params)}`, { headers: { cookie } })).text();
  // The page names the key by its ending, never the key.
  expect(choose).toContain("\u2022\u2022\u2022\u20221234");
  expect(choose).not.toContain("sk-ant-api03");
  const keyId = /name="credential_id" value="(key_[0-9a-f]+)" checked/.exec(choose)![1]!;
  const csrf = /name="csrf" value="([^"]+)"/.exec(choose)![1]!;
  const approved = await submit({ decision: "approve", csrf, credential_id: keyId }, cookie);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const { body: tokens } = await token(gateway, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
  });
  expect(tokens.plans as unknown).toEqual([expect.objectContaining({ id: keyId, kind: "api_key", provider: "anthropic", label: "Key ending 1234" })]);
  expect(JSON.stringify(tokens)).not.toContain("sk-ant-api03");

  const response = await chat(gateway, tokens.access_token!, "dari/model/anthropic/claude-sonnet-5-5");
  expect(response.status).toBe(200);
  expect(gateway.calls.at(-1)).toMatchObject({ kind: "api_key", token: "sk-ant-api03-test-1234", model: "claude-sonnet-5-5" });
  // It serves only its own provider's models.
  expect((await errorOf(await chat(gateway, tokens.access_token!, "dari/model/openai/gpt-6.1-sol"))).code).toBe("model_not_granted");
});

// A gateway key serves whatever model of its gateway the app names, and an
// OpenAI key its catalog models; the stub stands in for both.
test("the stub gives its user API keys, and a gateway key serves any model of its gateway", async () => {
  const gateway = await startStubGateway({ plans: [], keys: ["openai", "openrouter"] });
  stop = gateway.stop;
  const { tokens, clientId } = await link(gateway, gateway.keyIds);
  expect((tokens.plans as unknown as Array<{ kind: string; provider: string }>).map((plan) => [plan.kind, plan.provider]))
    .toEqual([["api_key", "openai"], ["api_key", "openrouter"]]);

  const viaGateway = await chat(gateway, tokens.access_token!, "dari/model/openrouter/anthropic/claude-sonnet-4.5");
  expect(viaGateway.status).toBe(200);
  expect(gateway.calls.at(-1)).toMatchObject({ kind: "api_key", provider: "openrouter", token: "stub-key-openrouter", path: "/openrouter/chat/completions", model: "anthropic/claude-sonnet-4.5" });
  expect(tokens.plans as unknown).toEqual([
    expect.objectContaining({ title: "OpenAI", provider: "openai" }),
    expect.objectContaining({ title: "OpenRouter", provider: "openrouter", model_prefix: "openrouter/", models: [] }),
  ]);
  const direct = await chat(gateway, tokens.access_token!, "gpt-6.1-sol");
  expect(direct.status).toBe(200);
  expect(gateway.calls.at(-1)).toMatchObject({ kind: "api_key", token: "stub-key-openai", path: "/openai/chat/completions", model: "gpt-6.1-sol" });
  // No key for Vercel's gateway on this grant.
  expect((await errorOf(await chat(gateway, tokens.access_token!, "dari/model/vercel-ai-gateway/openai/gpt-5"))).code).toBe("model_not_granted");

  // A child token pins a gateway model too, and serves that model alone.
  const mint = async (model: string) => await token(gateway, {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    client_id: clientId,
    subject_token: tokens.access_token!,
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
    model,
  });
  const child = await mint("openrouter/openai/gpt-4o-mini");
  expect(child.status).toBe(200);
  expect((await chat(gateway, child.body.access_token!, "dari/model/openrouter/openai/gpt-4o-mini")).status).toBe(200);
  expect(gateway.calls.at(-1)).toMatchObject({ token: "stub-key-openrouter", model: "openai/gpt-4o-mini" });
  expect((await chat(gateway, child.body.access_token!, "dari/model/openrouter/anthropic/claude-sonnet-4.5")).status).not.toBe(200);
  expect((await mint("vercel-ai-gateway/openai/gpt-5")).body.error).toBe("invalid_target");
  expect((await mint("openrouter/")).body.error).toBe("invalid_target");
});

// The stub gateway as a process, for test runners that are not Bun: one JSON
// line to find it by, and the provider calls it made at /served.
test("the stub gateway runs as a process and reports the calls it served", async () => {
  const stub = Bun.spawn([process.execPath, new URL("../self_host/stub_main.ts", import.meta.url).pathname, "--keys", "openai"], {
    stdout: "pipe",
    stderr: "inherit",
  });
  stop = async () => {
    stub.kill();
    await stub.exited;
  };
  const reader = (stub.stdout as ReadableStream<Uint8Array>).getReader();
  let line = "";
  while (!line.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    line += new TextDecoder().decode(value);
  }
  const started = JSON.parse(line) as { planIds: string[]; keyIds: string[]; controlUrl: string; app: StubLinkApp };
  expect(started.planIds).toEqual([]);
  expect(started.keyIds).toHaveLength(1);
  // The stub's own app, approved by its user: what Connect with Dari hands a page.
  const connected = (await (await fetch(`${started.controlUrl}/connect`, { method: "POST" })).json()) as { code: string; code_verifier: string };
  const tokens = await exchange({ ...started.app, code: connected.code, codeVerifier: connected.code_verifier });
  const response = await chat({ baseUrl: started.app.gatewayUrl }, tokens.accessToken, GLM);
  expect(response.status).toBe(200);
  const served = (await (await fetch(`${started.controlUrl}/served`)).json()) as { calls: Array<Record<string, unknown>> };
  expect(served.calls).toEqual([expect.objectContaining({ kind: "api_key", provider: "openai", model: "gpt-6.3-astra", path: "/openai/chat/completions" })]);
});

test("a browser app calls the model endpoints from its own origin", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const { tokens } = await link(gateway, [gateway.keyIds[0]!]);
  const origin = "https://app.example";

  // The preflight a browser sends first, for each endpoint and the headers each client sends.
  for (const [path, method, asked] of [
    ["/v1/chat/completions", "POST", "authorization,content-type,x-stainless-os"],
    ["/v1/responses", "POST", "authorization,content-type,x-dari-tags"],
    ["/v1/messages", "POST", "x-api-key,anthropic-version,content-type"],
    ["/v1/models", "GET", "authorization"],
  ] as const) {
    const preflight = await fetch(`${gateway.baseUrl}${path}`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": method, "access-control-request-headers": asked },
    });
    expect([path, preflight.status]).toEqual([path, 204]);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")).toContain(method);
    expect(preflight.headers.get("access-control-allow-headers")).toBe(asked);
  }

  // The request itself: the page can read the reply, and its headers.
  const chat = (accessToken: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = { origin }) =>
    fetch(`${gateway.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", ...headers },
      body: JSON.stringify({ model: "dari/routing", messages: [{ role: "user", content: "hello" }], ...extra }),
    });
  const reply = await chat(tokens.access_token!);
  expect(reply.status).toBe(200);
  expect(reply.headers.get("access-control-allow-origin")).toBe("*");
  expect(reply.headers.get("access-control-expose-headers")).toBe("*");
  expect(reply.headers.get("x-request-id")).toBeTruthy();
  expect(((await reply.json()) as { choices: unknown[] }).choices).toHaveLength(1);

  // A stream, and a refusal the page must read to show Reconnect.
  const stream = await chat(tokens.access_token!, { stream: true });
  expect(stream.headers.get("access-control-allow-origin")).toBe("*");
  expect(await stream.text()).toContain("[DONE]");
  const refused = await chat("dlk_at_unknown");
  expect(refused.status).toBe(401);
  expect(refused.headers.get("access-control-allow-origin")).toBe("*");
  const models = await fetch(`${gateway.baseUrl}/v1/models`, { headers: { authorization: `Bearer ${tokens.access_token!}`, origin } });
  expect(models.headers.get("access-control-allow-origin")).toBe("*");

  // A request with no Origin (a server, a coding agent) is served as before.
  const server = await chat(tokens.access_token!, {}, {});
  expect(server.status).toBe(200);
  expect(server.headers.get("access-control-allow-origin")).toBeNull();
  expect(server.headers.get("access-control-expose-headers")).toBeNull();
  expect((await fetch(`${gateway.baseUrl}/v1/chat/completions`, { method: "OPTIONS" })).status).toBe(404);
});

test("every protocol reports the request's cost in usage, streamed or not", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const { tokens } = await link(gateway, [gateway.keyIds[0]!]);
  const post = (path: string, body: Record<string, unknown>) => fetch(`${gateway.baseUrl}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token!}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "dari/routing", ...body }),
  });
  // The `data:` payloads of a stream, parsed.
  const events = async (response: Response) => (await response.text()).split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as Record<string, any>);
  const messages = [{ role: "user", content: "hello" }];

  const chat = (await (await post("/v1/chat/completions", { messages })).json()) as Record<string, any>;
  const chatStream = (await events(await post("/v1/chat/completions", { messages, stream: true }))).filter((event) => event.usage).at(-1);
  const responses = (await (await post("/v1/responses", { input: "hello" })).json()) as Record<string, any>;
  const responsesStream = (await events(await post("/v1/responses", { input: "hello", stream: true }))).find((event) => event.type === "response.completed");
  const message = (await (await post("/v1/messages", { messages, max_tokens: 64 })).json()) as Record<string, any>;
  const messageStream = (await events(await post("/v1/messages", { messages, max_tokens: 64, stream: true }))).find((event) => event.type === "message_delta");

  const costs = {
    chat: chat.usage.cost,
    chatStream: chatStream?.usage.cost,
    responses: responses.usage.cost,
    responsesStream: responsesStream?.response.usage.cost,
    messages: message.usage.cost,
    messagesStream: messageStream?.usage.cost,
  };
  for (const [name, cost] of Object.entries(costs)) expect([name, typeof cost, cost > 0]).toEqual([name, "number", true]);
  // The protocols' own usage fields are still there beside it.
  expect(responses.usage).toEqual(expect.objectContaining({ input_tokens: expect.any(Number), output_tokens: expect.any(Number) }));
  expect(message.usage).toEqual(expect.objectContaining({ input_tokens: expect.any(Number), output_tokens: expect.any(Number) }));
});

test("a key at the limit the user set for the app is unavailable until it resets", async () => {
  const gateway = await startStubGateway({ keys: ["openai", "anthropic"] });
  stop = gateway.stop;
  const [openaiId, anthropicId] = [gateway.keyIds[0]!, gateway.keyIds[1]!];
  const { tokens } = await link(gateway, [openaiId, anthropicId]);
  const ask = () => chat(gateway, tokens.access_token!, GLM);
  const states = async () => {
    const response = await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${tokens.access_token!}` } });
    const { plans } = (await response.json()) as { plans: Array<{ id: string; state: string; reason: string | null; available_at: string | null }> };
    return Object.fromEntries(plans.map((plan) => [plan.id, [plan.state, plan.reason, plan.available_at]]));
  };
  const dollarLimits = async () => {
    const response = await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${tokens.access_token!}` } });
    const { plans } = (await response.json()) as { plans: Array<Pick<LinkPlan, "id" | "spent_usd" | "monthly_limit_usd" | "limit_resets_at">> };
    return Object.fromEntries(plans.map((plan) => [plan.id, [plan.spent_usd, plan.monthly_limit_usd, plan.limit_resets_at]]));
  };
  const limit = (limits: unknown[]) => fetch(`${gateway.baseUrl}/v1/link/grants/${tokens.grant_id}/limits`, {
    method: "PUT",
    headers: { authorization: `Bearer ${gateway.gatewayKey}`, "content-type": "application/json" },
    body: JSON.stringify({ limits }),
  });

  expect((await ask()).status).toBe(200);
  expect(await states()).toEqual({ [openaiId]: ["ready", null, null], [anthropicId]: ["ready", null, null] });

  // $0 on the OpenAI key: it no longer serves the app; the other key does.
  expect((await limit([{ credential_id: openaiId, monthly_usd: 0 }])).status).toBe(200);
  const capped = await states();
  expect(capped[openaiId]).toEqual(["unavailable", "grant_budget_exhausted", expect.any(String)]);
  expect(capped[anthropicId]).toEqual(["ready", null, null]);
  // The grant reports the limit, the key's spend, and the next month's start,
  // when the key serves again.
  const dollars = await dollarLimits();
  expect(dollars[openaiId]).toEqual([expect.any(Number), 0, capped[openaiId]![2]]);
  expect(dollars[anthropicId]).toEqual([0, null, null]);
  const now = new Date();
  expect(capped[openaiId]![2]).toBe(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString());
  const refused = await ask();
  expect(refused.status).toBe(424);
  const error = await errorOf(refused);
  expect(error.code).toBe("grant_budget_exhausted");
  expect(error.resets_at).toBe(capped[openaiId]![2] as string);

  // Raised above what is spent, it serves again.
  expect((await limit([{ credential_id: openaiId, monthly_usd: 5 }])).status).toBe(200);
  expect(await states()).toEqual({ [openaiId]: ["ready", null, null], [anthropicId]: ["ready", null, null] });
  expect((await ask()).status).toBe(200);
});

// A model the grant cannot serve now says why, the same at mint as on a
// request: never only that the grant has no such model.
test("a model a grant cannot serve says why, at mint and on a request", async () => {
  const gateway = await startStubGateway({ keys: ["openai", "anthropic", "openrouter"] });
  stop = gateway.stop;
  const [openaiId, keyId, openRouterId] = gateway.keyIds as [string, string, string];
  const { clientId, tokens } = await link(gateway, [openaiId, keyId, openRouterId]);
  const client = { gatewayUrl: gateway.baseUrl, clientId, accessToken: tokens.access_token! };
  const mint = (model: string) => childToken({ ...client, models: [{ model }] }).catch((error: unknown) => error as LinkError);
  const claude = "anthropic/claude-sonnet-5-5";

  // Keys at the limit the user set: their models say so, the OpenAI key's still serve.
  await fetch(`${gateway.baseUrl}/v1/link/grants/${tokens.grant_id}/limits`, {
    method: "PUT",
    headers: { authorization: `Bearer ${gateway.gatewayKey}`, "content-type": "application/json" },
    body: JSON.stringify({ limits: [{ credential_id: keyId, monthly_usd: 0 }, { credential_id: openRouterId, monthly_usd: 0 }] }),
  });
  const now = new Date();
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  const atLimit = `This Dari Link grant's Anthropic API key is at the $0 monthly limit the user set for this app. It is back at ${nextMonth}.`;
  const refused = await chat(gateway, tokens.access_token!, `dari/model/${claude}`);
  expect(refused.status).toBe(424);
  expect(await errorOf(refused)).toMatchObject({ code: "grant_budget_exhausted", message: atLimit, resets_at: nextMonth });
  expect(await mint(claude)).toMatchObject({ code: "grant_budget_exhausted", status: 400, message: atLimit, detail: { resets_at: nextMonth } });
  // A gateway's model, which no catalog lists, says so too.
  const viaGateway = "openrouter/openai/gpt-4o-mini";
  const gatewayAtLimit = expect.stringContaining("OpenRouter API key is at the $0 monthly limit");
  expect(await errorOf(await chat(gateway, tokens.access_token!, `dari/model/${viaGateway}`)))
    .toMatchObject({ code: "grant_budget_exhausted", message: gatewayAtLimit });
  expect(await mint(viaGateway)).toMatchObject({ code: "grant_budget_exhausted", message: gatewayAtLimit });
  // A gateway's name alone names no model.
  expect(await mint("openrouter")).toMatchObject({ code: "model_not_granted", status: 400 });
  expect((await chat(gateway, tokens.access_token!, GLM)).status).toBe(200);

  // A revoked grant says who ended it.
  await revokeToken({ gatewayUrl: gateway.baseUrl, clientId, token: tokens.refresh_token! });
  const revoked = await mint("openai/gpt-6.3-astra");
  expect(revoked).toMatchObject({ code: "grant_revoked", message: "The app revoked this Dari Link grant. The user must link again." });
  expect((revoked as LinkError).unlinked).toBe(true);
});

test("a tab that loses a refresh race waits for the winner's tokens before it calls", async () => {
  const gateway = await startStubGateway({ keys: ["openai"] });
  stop = gateway.stop;
  const { clientId, tokens } = await link(gateway, [gateway.keyIds[0]!]);
  // Both tabs read the same expired set before the winning tab finishes saving.
  let stored: LinkTokenSet = { ...(await refreshTokens({ gatewayUrl: gateway.baseUrl, clientId, refreshToken: tokens.refresh_token! })), expiresAt: 0 };
  const stale = stored.accessToken;
  const saves: string[] = [];
  const sent: string[] = [];
  const tab = () => linkFetch({
    gatewayUrl: gateway.baseUrl,
    clientId,
    loadTokens: () => stored,
    saveTokens: async (next) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      saves.push(next.accessToken);
      stored = next;
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === "/v1/chat/completions") sent.push(request.headers.get("authorization") ?? "");
      return await fetch(request);
    }) as typeof fetch,
  });
  const call = (gatewayFetch: ReturnType<typeof linkFetch>) => gatewayFetch("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "dari/routing", messages: [{ role: "user", content: "hi" }] }),
  });
  const responses = await Promise.all([call(tab()), call(tab())]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  // One tab won the rotation; both calls went out on its tokens, neither on the replaced one.
  expect(saves).toHaveLength(1);
  expect(sent).toEqual([`Bearer ${saves[0]}`, `Bearer ${saves[0]}`]);
  expect(sent).not.toContain(`Bearer ${stale}`);
});

// /v1/link/usage as the wire carries it.
type WireUsage = Record<string, unknown> & { requests: number; complete_through: string | null; by_tag?: unknown[] };

for (const [planKind, model, key] of [
  ["openai_codex", "dari/model/openai/gpt-6.1-sol", "openai"],
  ["anthropic_claude_code", "dari/model/anthropic/claude-sonnet-5-5", "anthropic"],
] as const) {
  test(`${planKind}: a plan-bound child cannot switch to a key after a grant edit`, async () => {
    const gateway = await startStubGateway({ linkPlans: [planKind], plans: [planKind], keys: [key], keepModes: ["dari"] });
    stop = gateway.stop;
    const { app } = gateway;
    const request = { keep: "dari" as const, plans: [planKind] };
    await expect(gateway.connect({ ...request, deny: true })).rejects.toMatchObject({ code: "access_denied" });
    const approved = await gateway.connect(request);
    const tokens = await exchange({ ...app, code: approved.code });
    const planId = gateway.linkPlanIds[0]!;
    expect(tokens.credentials).toBeUndefined();
    expect(tokens.plans).toMatchObject([{ id: planId, kind: planKind, kept_by: "dari", state: "ready" }]);
    await expect(refreshTokens({ ...app, clientSecret: "wrong", refreshToken: tokens.refreshToken })).rejects.toThrow();
    const args = { ...app, refreshToken: tokens.refreshToken, models: [{ model }], expiresIn: 120 };
    const pin = { ...args, planId, planKind };
    await expect(childToken({ ...pin, planId: gateway.planIds[0] })).rejects.toThrow();
    await expect(childToken({ ...pin, planKind: key === "openai" ? "anthropic_claude_code" : "openai_codex" })).rejects.toThrow();
    const child = await childToken(pin);
    expect(child).toMatchObject({ planId, planKind, models: [{ model, thinking: null }] });
    const send = async (accessToken: string) => {
      const response = key === "anthropic"
        ? await stubClaudeCode(gateway.baseUrl, crypto.randomUUID(), "hello", model, accessToken)
        : await chat(gateway, accessToken, model);
      await response.text();
      return response.status;
    };
    expect((await chat(gateway, child.accessToken)).ok).toBe(false);
    if (key === "anthropic") expect((await chat(gateway, child.accessToken, model)).ok).toBe(false);
    expect(gateway.calls).toHaveLength(0);
    expect(await send(child.accessToken)).toBe(200);
    expect(gateway.calls.map((call) => call.kind)).toEqual([planKind]);
    const ordinary = await childToken(args);
    await gateway.connect({ grantId: tokens.grantId, keep: "dari", plans: ["api_key"], credentialIds: gateway.keyIds });
    await expect(childToken(pin)).rejects.toThrow();
    expect(await send(child.accessToken)).toBe(401);
    expect(gateway.calls).toHaveLength(1);
    // Existing model-only children still follow explicit grant edits.
    expect(await send(ordinary.accessToken)).toBe(200);
    expect(gateway.calls.at(-1)?.kind).toBe("api_key");
    await revokeToken({ ...app, token: tokens.refreshToken });
    expect(await send(ordinary.accessToken)).toBe(401);
    expect(await send(child.accessToken)).toBe(401);
  });
}
