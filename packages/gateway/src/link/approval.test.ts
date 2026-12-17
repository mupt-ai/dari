import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { handleLinkRequest, linkUserCookie, pkceChallenge } from "./endpoints.js";
import { parseGatewayConfig } from "../self_host/config.js";
import { SqliteLinkStore } from "./sqlite_store.js";
import { createSelfHostedPlatform } from "../self_host/platform.js";
import { PrefixStore } from "../self_host/prefix_store.js";
import { SecretBox } from "../self_host/secret_box.js";
import { SessionPinStore } from "../self_host/session_pin_store.js";
import { SubscriptionStore } from "../self_host/subscriptions/index.js";
import { fakeFetch, jsonResponse } from "../self_host/subscriptions/test_support.js";
import { addTestApp, approveTestGrant } from "./test_support.js";
import type { LinkApproval, LinkApprovalPage, LinkConnect, LinkDevice, LinkEvent, LinkGrant, LinkLimit, LinkPlanAdded, LinkSignIn, LinkSubscription } from "./contracts.js";
import { HttpError } from "../http/errors.js";
import { ActivityStore } from "../self_host/activity_store.js";
import { testRouters } from "../self_host/routers_test_support.js";

const BASE = "http://gateway.test";
const REDIRECT_URI = "http://127.0.0.1:9999/callback";

// A gateway whose provider sign-ins answer from `responses`, and a browser
// that keeps the approval page's cookies; with `signIn`, a platform whose
// users sign in with an account. `request` adds to the authorize request,
// `approval` replaces what the platform's pages do, and `link` is the config's
// `link` section.
function gateway(
  responses: Array<() => Response>,
  signIn?: LinkSignIn,
  request: Record<string, string> = {},
  approval: Partial<LinkApprovalPage> = {},
  link?: Record<string, unknown>,
) {
  const db = new Database(":memory:");
  const secrets = new SecretBox([randomBytes(32)]);
  const subscriptions = new SubscriptionStore(db, secrets);
  const links = new SqliteLinkStore(db, secrets);
  const selfHosted = createSelfHostedPlatform({
    config: parseGatewayConfig(link === undefined ? {} : { link }),
    routers: testRouters({ default: { models: ["anthropic/claude-sonnet-5-5", "openai/gpt-5.5"] } }, db),
    activity: new ActivityStore(db),
    gatewayKeys: ["k"],
    subscriptions,
    links,
    prefixes: new PrefixStore(db),
    sessionPins: new SessionPinStore(db),
    providerApiKey: async () => undefined,
    autoRouting: false,
    env: {},
    fetch: fakeFetch(responses),
  });
  // The steps the pages report to analytics.
  const events: LinkEvent[] = [];
  const track = (event: LinkEvent) => { events.push(event); };
  const withSignIn = (signIn: LinkSignIn | undefined) => ({
    ...selfHosted,
    link: { ...selfHosted.link!, approval: { ...selfHosted.link!.approval, ...approval, track, ...(signIn === undefined ? {} : { signIn }) } },
  });
  let platform = withSignIn(signIn);
  const app = addTestApp(links, "Notes App", [REDIRECT_URI], false);
  const params = {
    response_type: "code",
    client_id: app.clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: pkceChallenge("v".repeat(43)),
    code_challenge_method: "S256",
    ...request,
  };
  const cookies = new Map<string, string>();
  let userAgent: string | undefined;
  const send = async (request: Request): Promise<Response> => {
    if (userAgent !== undefined) request.headers.set("user-agent", userAgent);
    request.headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    const response = await handleLinkRequest(request, platform);
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const [name, ...value] = pair!.split("=");
      if (value.join("=") === "") cookies.delete(name!);
      else cookies.set(name!, value.join("="));
    }
    return response;
  };
  const visit = async () => {
    const open = () => send(new Request(`${BASE}/v1/link/authorize?${new URLSearchParams(params)}`));
    const response = await open();
    return response.status === 303 ? await open() : response;
  };
  return {
    clientId: app.clientId,
    // The approval page as the app opens it, without following a redirect.
    open: async () => await send(new Request(`${BASE}/v1/link/authorize?${new URLSearchParams(params)}`)),
    subscriptions,
    links,
    cookies,
    events,
    // The same gateway with a sign-in added or taken away.
    setSignIn: (next: LinkSignIn | undefined) => { platform = withSignIn(next); },
    get: async (path: string) => await send(new Request(`${BASE}${path}`)),
    // The browser is this user's, as after a first plan made them one.
    signInAs: (subject: string) => {
      const [name, value] = linkUserCookie(selfHosted.link!.approval.sessionSecret(), subject).split("=");
      cookies.set(name!, value!);
    },
    // The browser says what it runs on.
    setUserAgent: (next: string) => { userAgent = next; },
    // The approval page as the browser lands on it, following its own redirect.
    visit,
    page: async () => await (await visit()).text(),
    // Pairs repeat a field, as several ticked plans do.
    submit: async (form: Record<string, string> | Array<[string, string]>, headers: Record<string, string> = {}) =>
      await send(new Request(`${BASE}/v1/link/authorize`, {
        method: "POST",
        headers,
        body: new URLSearchParams(Array.isArray(form) ? [...Object.entries(params), ...form] : { ...params, ...form }),
      })),
    connections: async () => await (await send(new Request(`${BASE}/v1/link/connections`))).text(),
    addPlan: async (form: Record<string, string>) =>
      await send(new Request(`${BASE}/v1/link/connections/add`, { method: "POST", body: new URLSearchParams(form) })),
    manage: async (form: Record<string, string>) =>
      await send(new Request(`${BASE}/v1/link/connections`, { method: "POST", body: new URLSearchParams(form) })),
    // The management API, with the gateway key.
    api: async (path: string, method: string, body: unknown) =>
      await send(new Request(`${BASE}${path}`, { method, headers: { authorization: "Bearer k", "content-type": "application/json" }, body: JSON.stringify(body) })),
  };
}

// A gateway whose config lists no plans offers only API keys:
// `plans=supported` and `plans=api_key` offer every key, and a plan kind the
// app asks for is not offered.
test("a self-hosted gateway that lists no plans offers only API keys, whatever plans the app asks for", async () => {
  for (const plans of ["supported", "api_key", "supported openai_codex"]) {
    const browser = gateway([], undefined, { plans });
    expect(await browser.page()).toContain("Add the API key you already have.");
    const select = await (await browser.submit({ decision: "select" })).text();
    expect(select).not.toContain('name="connect"');
    expect(select).toContain('name="key" value="openai"');
  }
  expect(await gateway([], undefined, { plans: "not_a_plan" }).page()).toContain("plans lists the kinds to offer");
});

// A self-hosted gateway needs no account: the user adds a key and allows the
// app; the cookie that remembers them makes the next app one click. No form
// starts a plan's sign-in: Link offers none.
test("a new user adds a key, then allows the app", async () => {
  const browser = gateway([jsonResponse({ data: [] }), jsonResponse({ data: [] })]);

  expect(await browser.page()).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  const select = await (await browser.submit({ decision: "select" })).text();
  expect(select).not.toContain('name="connect"');
  // A form naming a plan starts nothing: this gateway connects none.
  for (const kind of ["vercel_token_pass", "opencode_go"]) {
    expect(await (await browser.submit({ connect: kind })).text()).not.toContain("Sign In To");
    expect(browser.cookies.size).toBe(0);
  }
  expect((await browser.submit({ decision: "add_key", key_provider: "openrouter", api_key: "sk-or-mine" })).status).toBe(303);

  // The key is there, ticked, and another can be added too.
  const first = await browser.page();
  expect(first).toContain("What Can Notes App Use?");
  // Without accounts the cookie is who they are: there is nothing to sign out of.
  expect(first).not.toContain('value="sign_out"');
  expect(first).toMatch(/name="credential_id" value="key_[0-9a-f]+" checked/);
  expect((await browser.submit({ decision: "add_key", key_provider: "openai", api_key: "sk-openai-mine" })).status).toBe(303);

  const choose = await browser.page();
  const ids = [...choose.matchAll(/name="credential_id" value="(key_[0-9a-f]+)"/g)].map((match) => match[1]!);
  expect(ids).toHaveLength(2);
  const csrf = /name="csrf" value="([^"]+)"/.exec(choose)![1]!;
  const allowed = await browser.submit({ decision: "approve", csrf, credential_id: ids[0]! });
  expect(allowed.status).toBe(303);
  expect(new URL(allowed.headers.get("location")!).searchParams.get("code")).toStartWith("dlk_code_");
  expect(browser.links.grants(null)[0]!.credentialIds).toEqual([ids[0]!]);
  // Nothing went to the gateway's own plans.
  expect(browser.subscriptions.list()).toEqual([]);

  // The user deletes what Dari holds from the approval page itself, once
  // asked: it needs their form token, and a grant left with nothing is revoked.
  expect(choose).not.toContain("/v1/link/connections");
  expect(await (await browser.submit({ remove_id: ids[0]!, csrf })).text()).toContain("<title>Remove OpenRouter API Key</title>");
  expect((await browser.submit({ decision: "remove_confirmed", remove_id: ids[0]!, csrf: "forged" })).status).toBe(403);
  expect(browser.links.grants(null)).toHaveLength(1);
  expect((await browser.submit({ decision: "remove_confirmed", remove_id: ids[0]!, csrf })).status).toBe(303);
  expect(browser.links.keysWithIds(new Set([ids[0]!]))).toEqual([]);
  expect(browser.links.grants(null)).toEqual([]);
  // The connections page removes one too.
  await browser.manage({ decision: "remove_confirmed", remove_id: ids[1]!, csrf: "forged" });
  expect(browser.links.keysWithIds(new Set([ids[1]!]))).toHaveLength(1);
  await browser.manage({ decision: "remove_confirmed", remove_id: ids[1]!, csrf });
  expect(browser.links.keysWithIds(new Set([ids[1]!]))).toEqual([]);

  browser.cookies.clear();
  expect(await browser.page()).toContain("Uses Dari To Connect");
});

// Analytics count one opening of Link as one funnel, however many steps and
// redirects it takes.
test("the page reports each step of one approval under one session", async () => {
  const browser = gateway([jsonResponse({ data: [] })]);
  await browser.page();
  await browser.submit({ key: "openai" });
  await browser.submit({ decision: "add_key", key_provider: "openai", api_key: "sk-openai-mine" });
  const choose = await browser.page();
  const id = /name="credential_id" value="([^"]+)"/.exec(choose)![1]!;
  await browser.submit({ decision: "approve", csrf: /name="csrf" value="([^"]+)"/.exec(choose)![1]!, credential_id: id });

  expect(browser.events.map((event) => [event.name, event.properties.page ?? event.properties.plan ?? null])).toEqual([
    ["link.page_viewed", "intro"],
    ["link.plan_connect_started", "api_key"],
    ["link.plan_connected", "api_key"],
    ["link.page_viewed", "choose"],
    ["link.approved", null],
  ]);
  expect(new Set(browser.events.map((event) => event.session)).size).toBe(1);
  expect(browser.events[0]!.session).not.toBeNull();
  // A user exists once their first key makes them.
  expect(browser.events[0]!.subject).toBeNull();
  expect(browser.events.at(-1)).toMatchObject({
    subject: expect.stringMatching(/^lu_/),
    properties: { app_name: "Notes App", key_providers: ["openai"], plan_count: 1, update: false },
  });
  // Another opening, with its own PKCE challenge, is another session.
  const other = gateway([], undefined, { code_challenge: pkceChallenge("w".repeat(43)) });
  await other.page();
  expect(other.events[0]!.session).not.toBe(browser.events[0]!.session);
});

// Another site's form arrives without the user's cookie; it must not replace
// their identity, or plant a key of its own in a new one.
test("the page takes no submission another site sends", async () => {
  const browser = gateway([]);
  await browser.page();
  const before = new Map(browser.cookies);
  const forged = await browser.submit({ decision: "add_key", key_provider: "openai", api_key: "sk-attacker" }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" });
  expect(forged.status).toBe(403);
  expect(browser.cookies).toEqual(before);
  expect((await browser.submit({ decision: "select" }, { origin: "https://evil.example" })).status).toBe(403);
});

// A gateway whose operator lists plans (`link.plans`) connects them on the
// page: the provider's sign-in runs there, the gateway keeps what it returns,
// and the plan is the user's alone. A kind the operator did not list is not
// offered and cannot be started.
test("a gateway that lists plans signs users in on the page and keeps their plans", async () => {
  const browser = gateway([
    // Anthropic exchanges the pasted code.
    jsonResponse({ access_token: "sk-ant-oat01-ada", refresh_token: "sk-ant-ort01-ada", expires_in: 3600, account: { email_address: "ada@example.com" } }),
    // xAI gives a code to enter, waits on the user once, then approves.
    jsonResponse({ device_code: "dev-1", user_code: "GROK-1234", verification_uri: "https://accounts.x.ai/device" }),
    jsonResponse({ error: "authorization_pending" }, 400),
    jsonResponse({ access_token: "xai-access-ada", refresh_token: "xai-refresh-ada", expires_in: 3600 }),
  ], undefined, {}, {}, { plans: ["anthropic_claude_code", "xai_grok"] });

  expect(await browser.page()).toContain("Use what you already pay for: Claude, Grok or an API key.");
  const select = await (await browser.submit({ decision: "select" })).text();
  expect(select).toContain('name="connect" value="anthropic_claude_code"');
  expect(select).toContain('name="connect" value="xai_grok"');
  expect(select).not.toContain('name="connect" value="openai_codex"');
  expect(await (await browser.submit({ connect: "openai_codex" })).text()).not.toContain("Sign In To");

  // Claude shows a code to paste back. The page says who keeps the sign-in.
  expect((await browser.submit({ connect: "anthropic_claude_code" })).status).toBe(303);
  const claude = await browser.page();
  expect(claude).toContain("Paste the code Claude shows you.");
  expect(claude).toContain("Dari keeps your sign-in and uses it only for the apps you allow.");
  expect((await browser.submit({ decision: "complete", authorization_response: "code-1" })).status).toBe(303);
  const [plan] = browser.subscriptions.linkPlans();
  expect(plan).toMatchObject({ provider: "anthropic_claude_code", accountEmail: "ada@example.com", accessToken: "sk-ant-oat01-ada" });
  expect(plan!.owner).toStartWith("lu_");
  // Never one of the gateway owner's own plans.
  expect(browser.subscriptions.list()).toEqual([]);

  // Grok shows a code to enter, and the page waits until xAI says it was approved.
  expect((await browser.submit({ connect: "xai_grok" })).status).toBe(303);
  const waiting = await browser.page();
  expect(waiting).toContain("GROK-1234");
  expect(waiting).toContain("Waiting for your approval.");
  expect(browser.subscriptions.linkPlans()).toHaveLength(1);
  const choose = await browser.page();
  expect(browser.subscriptions.owned(plan!.owner!).map((credential) => credential.provider).sort()).toEqual(["anthropic_claude_code", "xai_grok"]);

  // Both are the user's to share, and the app is allowed on them.
  const ids = [...choose.matchAll(/name="credential_id" value="(cred_[0-9a-f]+)"/g)].map((match) => match[1]!);
  expect(ids).toHaveLength(2);
  const csrf = /name="csrf" value="([^"]+)"/.exec(choose)![1]!;
  const allowed = await browser.submit([["decision", "approve"], ["csrf", csrf], ...ids.map((id): [string, string] => ["credential_id", id])]);
  expect(new URL(allowed.headers.get("location")!).searchParams.get("code")).toStartWith("dlk_code_");
  expect(browser.links.grants(null)[0]!.credentialIds).toEqual([...ids].sort());

  // Removing a plan on the connections page deletes its tokens here.
  await browser.manage({ decision: "remove_confirmed", remove_id: plan!.id, csrf });
  expect(browser.subscriptions.get(plan!.id)).toBeNull();
  expect(browser.links.grants(null)[0]!.credentialIds).toEqual(ids.filter((id) => id !== plan!.id));
});

test("connecting a plan the user already has says so on the page", async () => {
  const claude = () => jsonResponse({ access_token: "sk-ant-oat01-ada", refresh_token: "sk-ant-ort01-ada", expires_in: 3600, account: { email_address: "ada@example.com" } });
  const browser = gateway([claude(), claude()], undefined, {}, {}, { plans: ["anthropic_claude_code"] });
  await browser.submit({ connect: "anthropic_claude_code" });
  await browser.submit({ decision: "complete", authorization_response: "code-1" });
  await browser.submit({ connect: "anthropic_claude_code" });
  const again = await browser.submit({ decision: "complete", authorization_response: "code-2" });
  expect(again.status).toBe(200);
  expect(await again.text()).toContain("already connected");
  expect(browser.subscriptions.linkPlans()).toHaveLength(1);
});

// An app that offers one kind of plan skips the choice: Continue is its
// sign-in, and Back from there goes to the start, not to a list of one.
test("an app that offers one kind of plan goes straight to its sign-in", async () => {
  const browser = gateway([], undefined, { plans: "anthropic_claude_code" }, {}, { plans: ["anthropic_claude_code", "openai_codex"] });
  const started = await browser.submit({ decision: "select" });
  expect(started.status).toBe(303);
  const signIn = await browser.page();
  expect(signIn).toContain("<title>Sign In To Claude</title>");
  expect(signIn).toContain('name="decision" value="home"');
  expect(signIn).not.toContain('name="decision" value="select" formnovalidate aria-label="Back"');
  expect((await browser.submit({ decision: "home" })).status).toBe(303);
  expect(await browser.page()).toContain("Uses Dari To Connect");
});

// A gateway that would store other people's tokens unencrypted takes none.
test("without an encryption key the page connects nothing and says why", async () => {
  const db = new Database(":memory:");
  const subscriptions = new SubscriptionStore(db);
  const links = new SqliteLinkStore(db);
  const platform = createSelfHostedPlatform({
    config: parseGatewayConfig({}),
    routers: testRouters({ default: { models: ["openai/gpt-5.5"] } }, db),
    activity: new ActivityStore(db),
    gatewayKeys: ["k"],
    subscriptions,
    links,
    prefixes: new PrefixStore(db),
    sessionPins: new SessionPinStore(db),
    providerApiKey: async () => undefined,
    autoRouting: false,
    env: {},
    fetch: fakeFetch([]),
  });
  const app = addTestApp(links, "Notes App", [REDIRECT_URI], false);
  const submit = async (form: Record<string, string>) =>
    await (await handleLinkRequest(new Request(`${BASE}/v1/link/authorize`, {
      method: "POST",
      body: new URLSearchParams({
        response_type: "code",
        client_id: app.clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: pkceChallenge("v".repeat(43)),
        code_challenge_method: "S256",
        ...form,
      }),
    }), platform)).text();
  expect(await submit({ decision: "add_key", key_provider: "openai", api_key: "sk-test" })).toContain("DARI_GATEWAY_ENCRYPTION_KEY");
  expect(subscriptions.owned("lu_any")).toEqual([]);
  expect(db.query("SELECT COUNT(*) AS n FROM link_api_keys").get()).toEqual({ n: 0 });
});

// The user manages what they connected on the connections page, known by the
// same cookie: each app's spend limits, Disconnect, and their keys.
test("the connections page sets a grant's spend limits, disconnects it, and removes keys", async () => {
  const browser = gateway([jsonResponse({ data: [] })]);
  expect(await browser.connections()).toContain("No apps are connected in this browser");

  await browser.submit({ decision: "add_key", key_provider: "openai", api_key: "sk-openai-mine" });
  const choose = await browser.page();
  const id = /name="credential_id" value="([^"]+)"/.exec(choose)![1]!;
  const csrf = /name="csrf" value="([^"]+)"/.exec(choose)![1]!;
  // The user may limit the app while allowing it.
  expect(choose).toContain(`name="usd_${id}"`);
  expect(await (await browser.submit({ decision: "approve", csrf, credential_id: id, [`usd_${id}`]: "lots" })).text()).toContain("dollar amount");
  expect(browser.links.grants(null)).toEqual([]);
  await browser.submit({ decision: "approve", csrf, credential_id: id, [`usd_${id}`]: "25" });
  const [grant] = browser.links.grants(null);
  expect(grant!.limits).toEqual([{ credentialId: id, monthlyUsd: 25 }]);

  const page = await browser.connections();
  expect(page).toContain("Notes App");
  // Each app is a link to its own pane, which the address opens.
  expect(page).toContain(`href="#${grant!.id}"`);
  expect(page).toContain(`id="${grant!.id}"`);
  // Enter in a limit field presses the card's first submit button: Save, not Disconnect.
  expect(/<button[^>]*type="submit"[^>]*>/.exec(page.slice(page.indexOf(`id="${grant!.id}"`)))![0]).toContain('value="limits"');

  // A key's limit is a monthly dollar amount; a forged form changes nothing.
  expect(page).toContain(`name="usd_${id}"`);
  expect(await (await browser.manage({ csrf, grant_id: grant!.id, decision: "limits", [`usd_${id}`]: "lots" })).text())
    .toContain("dollar amount");
  await browser.manage({ csrf: "forged", grant_id: grant!.id, decision: "limits", [`usd_${id}`]: "10" });
  expect(browser.links.grant(grant!.id)!.limits).toEqual([{ credentialId: id, monthlyUsd: 25 }]);
  const saved = await browser.manage({ csrf, grant_id: grant!.id, decision: "limits", [`usd_${id}`]: "10" });
  expect(saved.headers.get("location")).toBe(`/v1/link/connections#${grant!.id}`);
  expect(browser.links.grant(grant!.id)!.limits).toEqual([{ credentialId: id, monthlyUsd: 10 }]);
  expect(await browser.connections()).toContain('value="10"');

  await browser.manage({ csrf, grant_id: grant!.id, decision: "disconnect" });
  expect(browser.links.grants(null)).toEqual([]);
  expect(await browser.connections()).toContain("No apps are connected.");

  // Removing a key asks once.
  expect(await (await browser.manage({ csrf, remove_id: id, decision: "remove" })).text()).toContain("Remove OpenAI");
  await browser.manage({ csrf, remove_id: id, decision: "remove_confirmed" });
  expect(browser.links.keysWithIds(new Set([id]))).toEqual([]);
});

// An app the user connected takes more from its pane on the connections page:
// a key they have, with a click, or a new one they add for it.
test("the connections page shares more with an app the user connected", async () => {
  const browser = gateway([jsonResponse({ data: [] }), jsonResponse({ data: [] }), jsonResponse({ data: [] })]);
  await browser.page();
  expect((await browser.submit({ decision: "add_key", key_provider: "openrouter", api_key: "sk-or-mine" })).status).toBe(303);
  expect((await browser.submit({ decision: "add_key", key_provider: "openai", api_key: "sk-openai-mine" })).status).toBe(303);
  const choose = await browser.page();
  const csrf = /name="csrf" value="([^"]+)"/.exec(choose)![1]!;
  const [keyId, openaiId] = [...choose.matchAll(/name="credential_id" value="(key_[0-9a-f]+)"/g)].map((match) => match[1]!);
  await browser.submit({ decision: "approve", csrf, credential_id: openaiId!, [`usd_${openaiId}`]: "25" });
  const [grant] = browser.links.grants(null);
  expect(grant!.credentialIds).toEqual([openaiId!]);

  const adding = `/v1/link/connections?grant=${grant!.id}`;
  expect(await browser.connections()).toContain(`href="${adding}"`);
  const add = await (await browser.get(adding)).text();
  expect(add).toContain(`Add To Notes App`);
  // The key it does not share is a click away; a plan never is.
  expect(add).toContain(`name="share" value="${keyId}"`);
  expect(add).not.toContain('name="connect"');
  expect(add).toContain('name="decision" value="keys"');

  // A forged form shares nothing; the user's own adds the key and keeps the limit.
  await browser.manage({ csrf: "forged", grant_id: grant!.id, share: keyId! });
  expect(browser.links.grant(grant!.id)!.credentialIds).toEqual([openaiId!]);
  const shared = await browser.manage({ csrf, grant_id: grant!.id, share: keyId! });
  expect(shared.headers.get("location")).toBe(`/v1/link/connections#${grant!.id}`);
  expect(browser.links.grant(grant!.id)!.credentialIds.sort()).toEqual([keyId!, openaiId!].sort());
  expect(browser.links.grant(grant!.id)!.limits).toEqual([{ credentialId: openaiId!, monthlyUsd: 25 }]);

  // Close returns to the app's pane.
  expect((await browser.manage({ csrf, grant_id: grant!.id, decision: "deny" })).headers.get("location"))
    .toBe(`/v1/link/connections#${grant!.id}`);

  // The API changes an app's keys too, but not its name.
  const put = await browser.api(`/v1/link/grants/${grant!.id}`, "PUT", { credential_ids: [keyId] });
  expect(put.status).toBe(200);
  expect(browser.links.grant(grant!.id)!).toMatchObject({ credentialIds: [keyId], limits: [] });
  expect((await browser.api(`/v1/link/grants/${grant!.id}`, "PUT", { name: "Mine" })).status).toBe(400);

  // A key added from the app's pane joins it.
  const added = await browser.manage({ csrf, grant_id: grant!.id, decision: "add_key", key_provider: "anthropic", api_key: "sk-ant-mine" });
  expect(added.headers.get("location")).toBe(`/v1/link/connections#${grant!.id}`);
  expect(browser.links.grant(grant!.id)!.credentialIds).toHaveLength(2);
});

// A platform with accounts, as hosted Dari: its sign-in (link.dari.dev) hands
// back a ticket for the state it was sent with, for whoever is signed in there.
function accountSignIn() {
  const tickets = new Map<string, { subject: string; state: string; issuedAt: number }>();
  const signIn: LinkSignIn = {
    url: () => "https://link.dari.test/link/sign-in",
    signOutUrl: () => "https://link.dari.test/link/sign-out",
    redeem: async (ticket) => tickets.get(ticket) ?? null,
  };
  // The platform's sign-in page, for a browser signed in there as `subject`
  // (already, or once they sign in): back to the Link pages with a ticket.
  const signedInThere = (sentTo: Response, subject: string, issuedAt = Date.now()): string => {
    const at = new URL(sentTo.headers.get("location")!);
    expect(`${at.origin}${at.pathname}`).toBe("https://link.dari.test/link/sign-in");
    const ticket = `tkt_${tickets.size}`;
    tickets.set(ticket, { subject, state: at.searchParams.get("state")!, issuedAt });
    return `/v1/link/session?${new URLSearchParams({ ticket, next: at.searchParams.get("next")! })}`;
  };
  return { signIn, tickets, signedInThere };
}

// A browser signed in at the platform is never asked to sign in here: the
// page sends it to the platform's sign-in, which sends it straight back.
test("a browser already signed in at the platform comes back signed in, with no form to fill", async () => {
  const { signIn, signedInThere } = accountSignIn();
  const browser = gateway([], signIn);
  browser.links.addKey("usr_me", "openrouter", "sk-or-mine");

  const opened = await browser.open();
  expect(opened.status).toBe(303);
  expect(await opened.text()).toBe("");
  const at = new URL(opened.headers.get("location")!);
  const next = at.searchParams.get("next")!;
  expect(next).toStartWith("/v1/link/authorize?");
  expect(new URLSearchParams(next.split("?")[1]).get("client_id")).toBe(browser.clientId);
  expect(browser.cookies.has("dari_link_sign_in")).toBe(true);
  expect(browser.events.map((event) => [event.name, event.properties.method])).toEqual([["link.sign_in_started", "dari"]]);

  const back = await browser.get(signedInThere(opened, "usr_me"));
  expect(back.status).toBe(303);
  // Back where it started, marked as come back from the sign-in.
  expect(back.headers.get("location")).toBe(`${next}&signed_in=1`);
  // Signed in for a month; the platform's sign-in is a click away after that.
  expect(back.headers.getSetCookie().find((cookie) => cookie.startsWith("dari_link_user="))).toContain(`Max-Age=${30 * 24 * 60 * 60};`);
  expect(browser.cookies.has("dari_link_sign_in")).toBe(false);
  const choose = await (await browser.get(back.headers.get("location")!)).text();
  expect(choose).toContain("What Can Notes App Use?");
  expect(choose).toContain("<small>••••mine</small>");
  expect(browser.events.find((event) => event.name === "link.signed_in")).toMatchObject({ subject: "usr_me", clientId: browser.clientId });

  // The next app that asks finds them signed in, without going anywhere.
  expect(await browser.page()).toContain("What Can Notes App Use?");
});

test("a browser signed out at the platform signs in there, and only a fresh ticket for its own state signs it in here", async () => {
  const { signIn, tickets } = accountSignIn();
  const browser = gateway([], signIn);
  browser.links.addKey("usr_me", "openrouter", "sk-or-mine");

  // Every step goes to the platform's sign-in first, including a number
  // posted from an older page's phone form: nothing is texted here.
  const opened = await browser.open();
  for (const decision of ["select", "send_code", "approve"]) {
    const sent = await browser.submit({ decision, country: "+1", number: "4155550100" });
    expect(sent.status).toBe(303);
    expect(new URL(sent.headers.get("location")!).pathname).toBe("/link/sign-in");
  }
  const at = new URL((await browser.open()).headers.get("location")!);
  const next = at.searchParams.get("next")!;
  const state = at.searchParams.get("state")!;
  // Each trip there has a state of its own; the earlier one no longer holds.
  expect(new URL(opened.headers.get("location")!).searchParams.get("state")).not.toBe(state);

  // Signing in there can take a while (signing up, a texted code); the ticket
  // is fresh when they finish.
  const session = (ticket: string, to = next) => browser.get(`/v1/link/session?${new URLSearchParams({ ticket, next: to })}`);
  tickets.set("earlier", { subject: "usr_me", state: new URL(opened.headers.get("location")!).searchParams.get("state")!, issuedAt: Date.now() });
  tickets.set("other", { subject: "usr_me", state: "someone-elses", issuedAt: Date.now() });
  tickets.set("stale", { subject: "usr_me", state, issuedAt: Date.now() - 10 * 60 * 1000 });
  tickets.set("good", { subject: "usr_me", state, issuedAt: Date.now() });
  // A ticket for another trip's or another browser's state, a stale one, none,
  // or a `next` off the Link pages signs no one in and sends the browser nowhere.
  for (const refused of [
    await session("earlier"),
    await session("other"),
    await session("stale"),
    await session("unknown"),
    await session(""),
    await session("good", "https://evil.test/v1/link/authorize"),
    await session("good", "//evil.test/v1/link/authorize"),
    await session("good", "/v1/linkevil"),
    await session("good", ""),
  ]) {
    expect(refused.status).toBe(400);
    expect(refused.headers.get("location")).toBeNull();
    expect(await refused.text()).toContain("Sign-In Expired");
  }
  expect(browser.cookies.has("dari_link_user")).toBe(false);

  const signedIn = await session("good");
  expect(signedIn.status).toBe(303);
  expect(signedIn.headers.get("location")).toBe(`${next}&signed_in=1`);
  expect(await (await browser.get(signedIn.headers.get("location")!)).text()).toContain("What Can Notes App Use?");
  // The ticket is good once: its state left with it.
  browser.cookies.delete("dari_link_user");
  expect((await session("good")).status).toBe(400);
});

// Back from the platform's sign-in still signed out, the browser did not keep
// the cookie: the page says so instead of sending it round again.
test("a browser that does not keep the sign-in stops after one trip to the platform", async () => {
  const { signIn, signedInThere } = accountSignIn();
  const browser = gateway([], signIn);
  browser.links.addKey("usr_me", "openrouter", "sk-or-mine");

  // Cookies blocked outright: the ticket has no state to match, and the page
  // that says so sends nowhere.
  const opened = await browser.open();
  const back = signedInThere(opened, "usr_me");
  browser.cookies.clear();
  const blocked = await browser.get(back);
  expect(blocked.status).toBe(400);
  expect(blocked.headers.get("location")).toBeNull();

  // The sign-in cookie kept, but not who the user is (or it no longer holds):
  // the marked page stops there.
  const kept = await browser.get(signedInThere(await browser.open(), "usr_me"));
  const marked = kept.headers.get("location")!;
  browser.cookies.delete("dari_link_user");
  const stuck = await browser.get(marked);
  expect(stuck.status).toBe(200);
  expect(stuck.headers.get("location")).toBeNull();
  expect(stuck.headers.getSetCookie()).toEqual([]);
  const html = await stuck.text();
  expect(html).toContain("Sign-In Didn't Finish");
  expect(html).toContain("Allow cookies for this site");
  // Trying again is the user's click, from the page as it was before the trip.
  const retry = /<a class="btn primary" href="([^"]+)">Try Again<\/a>/.exec(html)![1]!.replaceAll("&amp;", "&");
  expect(retry).toStartWith("/v1/link/authorize?");
  expect(retry).not.toContain("signed_in");
  expect((await browser.get(retry)).status).toBe(303);
  // A cookie that does not hold is no one, marked or not.
  browser.cookies.set("dari_link_user", "forged.value");
  expect((await browser.get(marked)).status).toBe(200);
  expect((await browser.open()).status).toBe(303);

  // So do the other pages that send a browser to sign in by themselves.
  browser.cookies.clear();
  expect((await browser.get("/v1/link/connections/add")).status).toBe(303);
  expect(await (await browser.get("/v1/link/connections/add?signed_in=1")).text()).toContain("Sign-In Didn't Finish");
});

// An account with no computers and no plans may not be the one the user set
// Dari up with: the page says whose it is, before it asks them to install
// Dari, and offers another.
test("a sign-in that lands in an empty account says so and offers another account", async () => {
  const { signIn, signedInThere } = accountSignIn();
  const computers: LinkDevice[] = [];
  const names: Record<string, string | null> = { usr_new: "+14155550100", usr_mine: "ada@example.com", usr_unnamed: null, usr_odd: "<b>odd</b>" };
  const browser = gateway([], signIn, {}, {
    devices: async () => computers,
    accountName: async (subject: string) => names[subject] ?? null,
  });
  browser.links.addKey("usr_mine", "openrouter", "sk-or-mine");
  const signInAt = async (subject: string) => {
    const back = await browser.get(signedInThere(await browser.open(), subject));
    return await (await browser.get(back.headers.get("location")!)).text();
  };

  const intro = await signInAt("usr_new");
  expect(intro).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  expect(intro).toContain("You're signed in as <strong>+14155550100</strong>, an account with no computers or plans yet.");
  expect(intro).toContain('<button class="link-alt" type="submit" name="decision" value="sign_out" formnovalidate>Use Another Account</button>');

  // Another account: signed out here and at the platform, then back to this
  // page, which sends the browser to the platform's sign-in again.
  const out = await browser.submit({ decision: "sign_out" });
  const signOut = new URL(out.headers.get("location")!);
  expect(`${signOut.origin}${signOut.pathname}`).toBe("https://link.dari.test/link/sign-out");
  expect(signOut.searchParams.get("next")).toStartWith("/v1/link/authorize?");
  expect(browser.cookies.has("dari_link_user")).toBe(false);
  const again = await browser.get(signOut.searchParams.get("next")!);
  expect(new URL(again.headers.get("location")!).pathname).toBe("/link/sign-in");
  const theirs = await browser.get(signedInThere(again, "usr_mine"));
  const choose = await (await browser.get(theirs.headers.get("location")!)).text();
  expect(choose).toContain("What Can Notes App Use?");
  expect(choose).not.toContain("no computers or plans");

  // Without a name the account is still called empty; a name is escaped.
  await browser.submit({ decision: "sign_out" });
  expect(await signInAt("usr_unnamed")).toContain("You're signed in to a Dari account with no computers or plans yet.");
  await browser.submit({ decision: "sign_out" });
  expect(await signInAt("usr_odd")).toContain("<strong>&lt;b&gt;odd&lt;/b&gt;</strong>");

  // An account with a computer has something on it.
  computers.push({ id: "gw_mac", name: "Ada's MacBook", online: true });
  await browser.submit({ decision: "sign_out" });
  const withComputer = await signInAt("usr_new");
  expect(withComputer).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  expect(withComputer).not.toContain("no computers or plans");
  expect(withComputer).not.toContain("Use Another Account");
});

test("signing out ends the platform's sign-in too, from the approval page or the connections page", async () => {
  const { signIn, signedInThere } = accountSignIn();
  const browser = gateway([], signIn);
  browser.links.addKey("usr_me", "openrouter", "sk-or-mine");
  await browser.get(signedInThere(await browser.open(), "usr_me"));

  const signedOut = await browser.submit({ decision: "sign_out" });
  expect(signedOut.status).toBe(303);
  const out = new URL(signedOut.headers.get("location")!);
  expect(`${out.origin}${out.pathname}`).toBe("https://link.dari.test/link/sign-out");
  expect(out.searchParams.get("next")).toStartWith("/v1/link/authorize?");
  expect(browser.cookies.has("dari_link_user")).toBe(false);

  await browser.get(signedInThere(await browser.open(), "usr_me"));
  const connections = await browser.connections();
  expect(connections).toContain('value="sign_out"');
  const csrf = /name="csrf" value="([^"]+)"/.exec(connections)![1]!;
  const managedOut = await browser.manage({ decision: "sign_out", csrf });
  expect(managedOut.headers.get("location")).toBe(`https://link.dari.test/link/sign-out?${new URLSearchParams({ next: "/v1/link/connections" })}`);
  expect(browser.cookies.has("dari_link_user")).toBe(false);

  // The connections page asks a browser with no one signed in to sign in.
  expect(await browser.connections()).toContain('value="sign_in"');
  const fromConnections = await browser.manage({ decision: "sign_in" });
  expect(new URL(fromConnections.headers.get("location")!).searchParams.get("next")).toBe("/v1/link/connections");
});

test("a browser Link remembered before it had accounts signs in", async () => {
  const { signIn } = accountSignIn();
  const browser = gateway([jsonResponse({ data: [] })]);
  await browser.page();
  expect((await browser.submit({ decision: "add_key", key_provider: "openrouter", api_key: "sk-or-before" })).status).toBe(303);
  expect(await browser.connections()).toContain("••••fore");

  // That user does not carry over.
  browser.setSignIn(signIn);
  expect(new URL((await browser.open()).headers.get("location")!).pathname).toBe("/link/sign-in");
  expect(new URL((await browser.submit({ decision: "select" })).headers.get("location")!).pathname).toBe("/link/sign-in");
  expect(await browser.connections()).toContain('value="sign_in"');
});

// A platform that keeps some plans on its users' computers, as hosted Dari
// does: `computers` are the user's, and a sign-in for a plan that lives on
// one starts only with one online. `connected` is what the sign-in under way
// came to; null while the provider still waits on the user.
function computerPlatform(options: Partial<LinkApprovalPage> = {}, params: Record<string, string> = {}) {
  const macbook: LinkDevice = { id: "gw_mac", name: "Ada's MacBook", online: true };
  const state = {
    computers: [] as LinkDevice[],
    plans: [] as LinkSubscription[],
    connected: null as LinkPlanAdded | null,
    // The code the provider shows for the sign-in; null when it shows none.
    userCode: null as string | null,
    // A relay that cannot be reached fails every start.
    down: false,
    pairings: 0,
    completions: [] as string[],
    removed: [] as string[],
    // The app each sign-in was started for.
    startedFor: [] as (string | null)[],
  };
  const approval = {
    keeps: { openai_codex: ["device"], anthropic_claude_code: ["device"], api_key: ["dari"] } as const,
    subscriptions: async () => state.plans,
    devices: async () => state.computers,
    pairDevice: async () => {
      state.pairings += 1;
      const code = `K7Q-4X${state.pairings}`;
      return {
        code,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        appUrl: `dari://pair?code=${code}&url=https%3A%2F%2Frouting.test`,
        downloadUrl: "https://dari.test/download/mac",
        windowsDownloadUrl: "https://dari.test/download/windows",
        command: `curl -fsSL https://dari.test/install.sh | bash -s -- --pair ${code}`,
      };
    },
    startConnect: async (kind: string, _subject: string | null, clientId: string | null): Promise<LinkConnect> => {
      state.startedFor.push(clientId);
      if (state.down) throw new HttpError(503, "The relay is down.", "link_relay_unavailable");
      const device = state.computers.find((computer) => computer.online);
      if (device === undefined) {
        throw state.computers.length === 0
          ? new HttpError(409, "Pair a computer first.", "link_device_required")
          : new HttpError(409, "Your computer is offline.", "link_device_offline");
      }
      return { session: `session-${kind}`, authorizationUrl: `https://provider.test/sign-in/${kind}`, userCode: state.userCode, onDevice: { device } };
    },
    completeConnect: async (_subject: string | null, _session: string, response: string) => {
      state.completions.push(response);
      return state.connected;
    },
    removeDevice: async (_subject: string, deviceId: string) => {
      state.removed.push(deviceId);
      state.computers = state.computers.filter((computer) => computer.id !== deviceId);
      return true;
    },
  };
  const browser = gateway([], undefined, params, { ...approval, ...options });
  browser.signInAs("usr_ada");
  return { browser, state, macbook };
}

const claudeOnMacbook = (device: LinkDevice): LinkSubscription => ({
  id: "ldp_claude",
  provider: "anthropic_claude_code",
  name: "Claude",
  label: null,
  accountEmail: "ada@example.com",
  keptBy: "device",
  unavailableUntil: null,
  usage: [],
  usageObservedAt: null,
  lastUsedAt: null,
  device,
});

// A ChatGPT plan lives on the user's computer. With none paired, the page
// shows how to get Dari there and the code that pairs it, and asks again by
// itself; once the computer is online the sign-in runs there, and the plan it
// connects is the user's to share.
test("a plan on the user's computer waits for Dari there, then signs in on it", async () => {
  const { browser, state, macbook } = computerPlatform();
  expect((await browser.submit({ connect: "openai_codex" })).status).toBe(303);
  const pairing = await browser.visit();
  const pair = await pairing.text();
  expect(pair).toContain("Get Dari For Mac");
  expect(pair).toContain('<p class="code">K7Q-4X1</p>');
  // Open Dari sits under the download, as wide as it.
  expect(pair).toContain('<a class="btn outline full" href="dari://pair?code=K7Q-4X1&amp;url=https%3A%2F%2Frouting.test">Open Dari</a>');
  expect(pair).toContain('href="https://dari.test/download/mac"');
  expect(pair).toContain('data-copy="curl -fsSL https://dari.test/install.sh | bash -s -- --pair K7Q-4X1"');
  // The page asks for itself again, and may: nothing else on it can call out.
  const mark = pairing.headers.get("x-dari-link-page")!;
  expect(pair).toContain(`!== "${mark}"`);
  expect(pairing.headers.get("content-security-policy")).toContain("connect-src 'self'");

  // Asked again with nothing changed, it is the same page with the same code,
  // also through a failure that may pass, and while the computer it paired
  // has yet to come online.
  expect((await browser.visit()).headers.get("x-dari-link-page")).toBe(mark);
  state.down = true;
  const logged = console.error;
  console.error = () => {};
  try {
    expect((await browser.visit()).status).toBe(503);
  } finally {
    console.error = logged;
  }
  state.down = false;
  state.computers = [{ ...macbook, online: false }];
  expect((await browser.visit()).headers.get("x-dari-link-page")).toBe(mark);
  expect(state.pairings).toBe(1);

  // Online: the sign-in starts there, and the page waits on it without a box to paste into.
  state.computers = [macbook];
  const waiting = await browser.visit();
  const wait = await waiting.text();
  expect(wait).toContain("Finish Signing In On Ada&#39;s MacBook");
  expect(wait).toContain('href="https://provider.test/sign-in/openai_codex"');
  expect(wait).not.toContain("authorization_response");
  // Every sign-in is started for the app asking, whose choices it follows.
  expect(new Set(state.startedFor)).toEqual(new Set([browser.clientId]));
  expect(waiting.headers.get("x-dari-link-page")).not.toBe(mark);
  expect(waiting.headers.get("x-dari-link-page")).not.toBeNull();

  // Each ask is whether the computer finished; once it has, the plan is there to share.
  state.plans = [{ ...claudeOnMacbook(macbook), id: "ldp_chatgpt", provider: "openai_codex", name: "ChatGPT" }];
  state.connected = { subject: "usr_ada", credentialId: "ldp_chatgpt" };
  const choose = await browser.page();
  expect(state.completions).toEqual(["", ""]);
  expect(choose).toContain("What Can Notes App Use?");
  expect(choose).toContain('name="credential_id" value="ldp_chatgpt" checked');
  expect(choose).toContain("<small>ada@example.com</small>");
  expect(choose).toContain('<span class="wi on"><i aria-hidden="true"></i>Ada&#39;s MacBook</span>');
  expect(browser.events.filter((event) => event.name.startsWith("link.plan_connect")).map((event) => event.name))
    .toEqual(["link.plan_connect_started", "link.plan_connected"]);
});

// A plan whose sign-in on the computer shows a code is finished wherever the
// user is: the page shows the code, never "finish on your computer".
test("a sign-in on the computer that shows a code shows the code", async () => {
  const { browser, state, macbook } = computerPlatform();
  state.computers = [macbook];
  state.userCode = "ABCD-1234";
  expect((await browser.submit({ connect: "openai_codex" })).status).toBe(303);
  const page = await browser.page();
  expect(page).toContain("ABCD-1234");
  expect(page).not.toContain("Finish Signing In On");
});

// A browser on Windows is offered Dari for Windows: its download, the zip to
// extract, no shell command, and no talk of a Mac, there or once a paired
// computer is off.
test("a browser on Windows is offered Dari for Windows", async () => {
  const { browser, macbook } = computerPlatform();
  browser.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36");
  await browser.submit({ connect: "openai_codex" });
  const pair = await (await browser.visit()).text();
  expect(pair).toContain("Get Dari For Windows");
  expect(pair).toContain('href="https://dari.test/download/windows"');
  expect(pair).toContain("extract the zip");
  expect(pair).toContain('<p class="code">K7Q-4X1</p>');
  expect(pair).not.toContain("install.sh");
  expect(pair).not.toContain("Mac");

  const paired = computerPlatform();
  paired.browser.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36");
  paired.state.computers = [{ ...macbook, name: "DESKTOP-ADA", online: false }];
  await paired.browser.submit({ connect: "openai_codex" });
  const offline = await (await paired.browser.visit()).text();
  expect(offline).toContain("Your Computer Is Offline");
  expect(offline).toContain("Open Dari on <strong>DESKTOP-ADA</strong>");
  expect(offline).not.toContain("Mac");
});

// A paired computer that is off: the page names it and waits, and the user
// can pair another instead.
test("a plan whose computer is offline waits for it, or for another the user pairs", async () => {
  const { browser, state, macbook } = computerPlatform();
  state.computers = [{ ...macbook, online: false }];
  await browser.submit({ connect: "anthropic_claude_code" });
  const offline = await browser.visit();
  const text = await offline.text();
  expect(text).toContain("Your Mac Is Offline");
  expect(text).toContain("Open Dari on <strong>Ada&#39;s MacBook</strong> to connect Claude.");
  expect(offline.headers.get("x-dari-link-page")).not.toBeNull();
  expect(state.pairings).toBe(0);

  expect((await browser.submit({ decision: "pair" })).status).toBe(303);
  expect(await browser.page()).toContain('<p class="code">K7Q-4X1</p>');

  // Claude's sign-in gives a code to paste back, wherever the plan is kept:
  // the page takes it, and asks nothing of the provider until it has one.
  state.computers = [macbook];
  const signIn = await browser.visit();
  const paste = await signIn.text();
  expect(paste).toContain("Sign In To Claude");
  expect(paste).toContain("Your plan stays on Ada&#39;s MacBook.");
  expect(paste).toContain('name="authorization_response"');
  expect(signIn.headers.get("x-dari-link-page")).toBeNull();
  expect(state.completions).toEqual([]);
  state.connected = { subject: "usr_ada", credentialId: "ldp_claude" };
  expect((await browser.submit({ decision: "complete", authorization_response: "code#state" })).status).toBe(303);
  expect(state.completions).toEqual(["code#state"]);
});

// The user sees which computer each plan is on, and that one is offline; an
// offline plan can still be shared. Their computers are theirs to remove.
test("the pages name each plan's computer, mark an offline one, and remove a computer", async () => {
  const { browser, state, macbook } = computerPlatform();
  const off = { ...macbook, online: false };
  state.computers = [off];
  state.plans = [claudeOnMacbook(off)];
  const choose = await browser.page();
  expect(choose).toContain('<span class="wi"><i aria-hidden="true"></i>Ada&#39;s MacBook &middot; Offline</span>');
  expect(choose).toContain('name="credential_id" value="ldp_claude" checked');

  const connections = await browser.connections();
  expect(connections).toContain("Your Computers");
  expect(connections).toContain('<strong>Ada&#39;s MacBook</strong><small>1 plan</small></span><span class="badge">Offline</span>');
  state.computers = [macbook];
  state.plans = [claudeOnMacbook(macbook)];
  const online = await browser.connections();
  expect(online).toContain('<span class="badge ok">Online</span>');
  expect(online).not.toContain('<span class="badge">Offline</span>');

  // Removing asks first, and needs the user's form token.
  const csrf = /name="csrf" value="([^"]+)"/.exec(online)![1]!;
  const confirm = await (await browser.manage({ decision: "remove_device", device_id: "gw_mac", csrf })).text();
  expect(confirm).toContain("Remove This Computer");
  expect(confirm).toContain("Ada&#39;s MacBook");
  // It says what happens to the plans on it, which depends on whether it is on.
  expect(confirm).toContain("Its plans are signed out on it");
  state.computers = [{ ...macbook, online: false }];
  expect(await (await browser.manage({ decision: "remove_device", device_id: "gw_mac", csrf })).text()).toContain("its plans stay signed in on it");
  state.computers = [macbook];
  await browser.manage({ decision: "remove_device_confirmed", device_id: "gw_mac", csrf: "forged" });
  expect(state.removed).toEqual([]);
  const removed = await browser.manage({ decision: "remove_device_confirmed", device_id: "gw_mac", csrf });
  expect(removed.headers.get("location")).toBe("/v1/link/connections#plans-and-keys");
  expect(state.removed).toEqual(["gw_mac"]);
});

// ChatGPT on two computers, as one user has it: their personal account on
// both, a work account with the same email on one, and a plan from an older
// computer that names no account id. `grant` puts the page in update mode.
function accountsPlatform(grant?: { credentialIds: string[]; limits?: LinkLimit[] }) {
  const mini: LinkDevice = { id: "gw_mini", name: "Ada's Mac mini", online: true };
  const macbook: LinkDevice = { id: "gw_mac", name: "Ada's MacBook Pro", online: false };
  const chatgpt = (id: string, device: LinkDevice, accountId?: string): LinkSubscription => ({
    id, provider: "openai_codex", name: "ChatGPT", label: null, accountEmail: "ada@example.com",
    ...(accountId === undefined ? {} : { accountId }),
    keptBy: "device",
    unavailableUntil: null, usage: [], usageObservedAt: null, lastUsedAt: null, device,
  });
  const state = {
    approved: [] as LinkApproval[],
    plans: [
      chatgpt("ldp_mini_personal", mini, "acct_personal"),
      chatgpt("ldp_mac_personal", macbook, "acct_personal"),
      chatgpt("ldp_mac_work", macbook, "acct_work"),
      chatgpt("ldp_old", mini),
    ],
  };
  const browser = gateway([], undefined, grant === undefined ? {} : { grant_id: "lgr_1" }, {
    keeps: { openai_codex: ["device"] },
    subscriptions: async () => state.plans,
    devices: async () => [mini, macbook],
    grant: async (_subject: string, id: string) =>
      ({ id, clientId: browser.clientId, credentialIds: grant!.credentialIds, budget: [], limits: grant!.limits ?? [] }) as unknown as LinkGrant,
    approve: async (request: LinkApproval) => {
      state.approved.push(request);
      return { code: "dlk_code_test" };
    },
  });
  browser.signInAs("usr_ada");
  const csrf = (page: string) => /name="csrf" value="([^"]+)"/.exec(page)![1]!;
  const ticked = (page: string) => [...page.matchAll(/name="credential_id" value="([^"]+)" checked/g)].map((match) => match[1]);
  return { browser, state, csrf, ticked };
}

// One row per account, however many computers it is on. Plans join one
// account only by the provider's own account id: one email with two ids is two
// accounts, and a plan without one is its own. Sharing an account shares it
// from every computer it is on, under one limit.
test("one account on two computers is one row, shared from both under one limit", async () => {
  const { browser, state, csrf, ticked } = accountsPlatform();
  const page = await browser.page();
  expect(page.match(/name="credential_id"/g)).toHaveLength(3);
  // Three accounts, told apart by number since they share an email.
  expect(page).toContain("<small>ada@example.com (1)</small>");
  expect(page).toContain("<small>ada@example.com (2)</small>");
  expect(page).toContain("<small>ada@example.com (3)</small>");
  expect(page).toContain('<span class="wi on"><i aria-hidden="true"></i>1 of 2 Computers On</span>');
  // Without pooling, a new connection shares the first account.
  expect(ticked(page)).toEqual(["ldp_mini_personal"]);

  const form = (ids: string[], extra: Array<[string, string]> = []): Array<[string, string]> =>
    [["decision", "approve"], ["csrf", csrf(page)], ...ids.map((id): [string, string] => ["credential_id", id]), ...extra];
  const allowed = await browser.submit(form(["ldp_mini_personal"], [["pct_ldp_mini_personal", ""], ["pct_ldp_mini_personal", "50"]]));
  expect(allowed.status).toBe(303);
  expect(state.approved[0]!.credentialIds).toEqual(["ldp_mini_personal", "ldp_mac_personal"]);
  expect(state.approved[0]!.limits).toEqual([
    { credentialId: "ldp_mini_personal", maxPercent: 50 },
    { credentialId: "ldp_mac_personal", maxPercent: 50 },
  ]);

  // Another account is more quota: refused, whether it shares the email or names no id.
  for (const other of ["ldp_mac_work", "ldp_old"]) {
    const refused = await (await browser.submit(form(["ldp_mini_personal", other]))).text();
    expect(refused).toContain("Notes App uses one account per provider: choose one ChatGPT account.");
  }
  expect(state.approved).toHaveLength(1);
});

// A refused limit reopens on the limits step with the accounts and limits
// just posted, so allowing after the fix shares what the user chose.
test("a refused limit reopens on the limits step with what was posted", async () => {
  const { browser, state, csrf, ticked } = accountsPlatform();
  const page = await browser.page();
  const refused = await (await browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mac_work"], ["pct_ldp_mac_work", "150"]])).text();
  expect(refused).toContain("Each plan limit is a percent");
  expect(refused).toContain('<div data-steps data-start="1">');
  expect(ticked(refused)).toEqual(["ldp_mac_work"]);
  expect(refused).toContain('name="pct_ldp_mac_work" value="150"');
  // Restored as typed, never read as another amount or as none.
  for (const typed of ["5.", "lots"]) {
    const again = await (await browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mac_work"], ["pct_ldp_mac_work", typed]])).text();
    expect(again).toContain(`name="pct_ldp_mac_work" value="${typed}"`);
    expect(again).toContain(`<small data-limit-of="pct_ldp_mac_work">Up To ${typed}%</small>`);
  }
  expect(state.approved).toEqual([]);
});

// Managing an app shares its account from a computer the account is new on,
// under the account's limit.
test("managing an app shares its account from a computer it is new on", async () => {
  const { browser, state, csrf, ticked } = accountsPlatform({ credentialIds: ["ldp_mini_personal"], limits: [{ credentialId: "ldp_mini_personal", maxPercent: 75 }] });
  const page = await browser.page();
  expect(page).toContain("Manage Notes App");
  expect(ticked(page)).toEqual(["ldp_mini_personal"]);
  expect(page).toContain('<input type="radio" name="pct_ldp_mini_personal" value="75" checked>');
  expect(page).toContain('<small data-limit-of="pct_ldp_mini_personal">Up To 75%</small>');

  expect((await browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mini_personal"], ["pct_ldp_mini_personal", "75"]])).status).toBe(303);
  expect(state.approved[0]).toMatchObject({
    grantId: "lgr_1",
    credentialIds: ["ldp_mini_personal", "ldp_mac_personal"],
    limits: [{ credentialId: "ldp_mini_personal", maxPercent: 75 }, { credentialId: "ldp_mac_personal", maxPercent: 75 }],
  });
});

// Saving an account's one limit never loosens a computer's: the page shows
// the tightest share among them. A plan still limited in dollars keeps its
// dollars unless its account is given a share.
test("an account's limit is its computers' tightest share, and a dollar limit is kept", async () => {
  {
    const { browser, state, csrf } = accountsPlatform({
      credentialIds: ["ldp_mini_personal", "ldp_mac_personal"],
      limits: [{ credentialId: "ldp_mini_personal", maxPercent: 75 }, { credentialId: "ldp_mac_personal", maxPercent: 50 }],
    });
    const page = await browser.page();
    expect(page).toContain('<input type="radio" name="pct_ldp_mini_personal" value="50" checked>');
    await browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mini_personal"], ["credential_id", "ldp_mac_personal"], ["pct_ldp_mini_personal", "50"]]);
    expect(state.approved[0]!.limits).toEqual([
      { credentialId: "ldp_mini_personal", maxPercent: 50 },
      { credentialId: "ldp_mac_personal", maxPercent: 50 },
    ]);
  }
  const { browser, state, csrf } = accountsPlatform({ credentialIds: ["ldp_mini_personal"], limits: [{ credentialId: "ldp_mini_personal", monthlyUsd: 20 }] });
  const page = await browser.page();
  // Never shown as a share.
  expect(page).not.toContain('value="20" checked');
  const save = (share: string) => browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mini_personal"], ["pct_ldp_mini_personal", share]]);
  await save("");
  // The account's other computer takes the same dollars.
  expect(state.approved[0]!.limits).toEqual([{ credentialId: "ldp_mini_personal", monthlyUsd: 20 }, { credentialId: "ldp_mac_personal", monthlyUsd: 20 }]);
  await save("60");
  expect(state.approved[1]!.limits).toEqual([{ credentialId: "ldp_mini_personal", maxPercent: 60 }, { credentialId: "ldp_mac_personal", maxPercent: 60 }]);
});

// Dari on the user's computer opens this page to add a plan there, for no app
// yet: the same steps, ending on the connections page with the plan listed.
test("a signed-in user adds a plan of their own from the connections page", async () => {
  const { browser, state, macbook } = computerPlatform();
  state.computers = [macbook];
  const add = "/v1/link/connections/add";
  const select = await (await browser.get(add)).text();
  expect(select).toContain("Add A Plan");
  expect(select).toContain('name="connect" value="openai_codex"');
  const csrf = /name="csrf" value="([^"]+)"/.exec(select)![1]!;
  const post = (form: Record<string, string>) => browser.addPlan(form);

  // A forged form starts nothing.
  await post({ connect: "openai_codex", csrf: "forged" });
  expect(browser.cookies.has("dari_link_connect")).toBe(false);
  const started = await post({ connect: "openai_codex", csrf });
  expect(started.headers.get("location")).toBe(add);
  // The sign-in is this page's: an app that asks does not pick it up.
  expect(await browser.page()).not.toContain("Finish Signing In");
  expect(await (await browser.get(add)).text()).toContain("Finish Signing In On Ada&#39;s MacBook");

  state.plans = [{ ...claudeOnMacbook(macbook), id: "ldp_chatgpt", provider: "openai_codex", name: "ChatGPT" }];
  state.connected = { subject: "usr_ada", credentialId: "ldp_chatgpt" };
  const done = await browser.get(add);
  expect(done.headers.get("location")).toBe("/v1/link/connections#plans-and-keys");
  const connections = await browser.connections();
  expect(connections).toContain("ada@example.com &middot; Kept On Ada&#39;s MacBook");
  expect(connections).toContain(`href="${add}"`);

  // A user with no plans, computers or apps still finds the way to add one.
  state.plans = [];
  state.computers = [];
  expect(await browser.connections()).toContain(`href="${add}"`);

  // No one signed in: nothing is offered.
  browser.cookies.clear();
  expect((await browser.get(add)).headers.get("location")).toBe("/v1/link/connections");
});

// Dari for Mac's Sign In: the signed-in user's browser hands the Mac a pairing
// code with the state the app sent, so the app pairs by itself. A state the
// app could not have sent pairs nothing.
test("the Mac app's sign-in hands the Mac a pairing code with its state", async () => {
  const { browser, state } = computerPlatform();
  const opened = await browser.get("/v1/link/devices/connect?state=s_mac_0123456789abcdef");
  expect(opened.status).toBe(200);
  const html = await opened.text();
  expect(html).toContain("dari://pair?code=K7Q-4X1&amp;url=https%3A%2F%2Frouting.test&amp;state=s_mac_0123456789abcdef");
  expect(state.pairings).toBe(1);

  for (const bad of ["", "short", "has spaces in it, so not the app's"]) {
    expect((await browser.get(`/v1/link/devices/connect?${new URLSearchParams({ state: bad })}`)).status).toBe(400);
  }
  expect(state.pairings).toBe(1);
});

test("link_token/create normalizes keep against platform allowance and fails keep_unavailable when nothing is left", async () => {
  const browser = gateway([], undefined, {}, {}, { plans: ["anthropic_claude_code", "openai_codex"] });
  const app = addTestApp(browser.links, "MyApp", [REDIRECT_URI], true);
  const createToken = async (body: Record<string, unknown>) => {
    const response = await handleLinkRequest(
      new Request(`${BASE}/v1/link/link_token/create`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: app.clientId, secret: app.clientSecret, ...body }),
      }),
      { link: createSelfHostedPlatform({
        config: parseGatewayConfig({ link: { plans: ["anthropic_claude_code", "openai_codex"] } }),
        routers: testRouters({ default: { models: ["anthropic/claude-sonnet-5-5", "openai/gpt-5.5"] } }, new Database(":memory:")),
        activity: new ActivityStore(new Database(":memory:")),
        gatewayKeys: ["k"],
        subscriptions: browser.subscriptions,
        links: browser.links,
        prefixes: new PrefixStore(new Database(":memory:")),
        sessionPins: new SessionPinStore(new Database(":memory:")),
        providerApiKey: async () => undefined,
        autoRouting: false,
        env: {},
        fetch: fakeFetch([]),
      }).link! } as unknown as Parameters<typeof handleLinkRequest>[1],
    );
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  // Self-hosted never allows `device`: requesting only `device` fails 400 keep_unavailable.
  const deviceOnly = await createToken({ keep: "device" });
  expect(deviceOnly.status).toBe(400);
  expect(deviceOnly.body.error).toBe("keep_unavailable");

  // Falling through `["device", "app"]` succeeds on self-hosted (uses `app`).
  const fallthrough = await createToken({ keep: ["device", "app"], plans: ["anthropic_claude_code"] });
  expect(fallthrough.status).toBe(200);
  expect(typeof fallthrough.body.link_token).toBe("string");

  // Per-kind map where the requested plan has no allowed mode fails keep_unavailable.
  const emptyForPlan = await createToken({ plans: ["openai_codex"], keep: { openai_codex: ["device"], default: ["app"] } });
  expect(emptyForPlan.status).toBe(400);
  expect(emptyForPlan.body.error).toBe("keep_unavailable");

  // Malformed keep fails 400 invalid_request.
  const invalid = await createToken({ keep: "cloud" });
  expect(invalid.status).toBe(400);
  expect(invalid.body.error).toBe("invalid_request");
  const badKind = await createToken({ keep: { bogus_kind: ["app"] } });
  expect(badKind.status).toBe(400);
  expect(badKind.body.error).toBe("invalid_request");
});

test("self-hosted keep=app runs in-popup, isolates plans to their app, and hands pending secrets once", async () => {
  const browser = gateway(
    [
      jsonResponse({
        access_token: "claude-at-1",
        refresh_token: "claude-rt-1",
        expires_in: 3600,
        account: { email_address: "ada@example.com" },
      }),
      // API key check for OpenAI
      () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    ],
    undefined,
    { keep: "app" },
    {},
    { plans: ["anthropic_claude_code"] },
  );

  // Start connecting Claude in-popup under keep: "app".
  expect((await browser.submit({ connect: "anthropic_claude_code" })).status).toBe(303);
  const signInPage = await browser.page();
  expect(signInPage).toContain("Kept By Notes App");
  expect(signInPage).not.toContain("never sees it");

  // Complete Claude OAuth in-popup.
  const state = /state=([A-Za-z0-9_-]+)/.exec(signInPage)![1]!;
  expect((await browser.submit({ decision: "complete", authorization_response: `auth-code#${state}` })).status).toBe(303);

  // Choose page shows the newly connected app-kept plan as kept by this app.
  const choose = await browser.page();
  expect(choose).toContain("Kept By This App");
  const planId = /name="credential_id" value="([^"]+)"/.exec(choose)![1]!;
  // Plan secret is NOT stored in SubscriptionStore.
  expect(browser.subscriptions.list("anthropic_claude_code")).toEqual([]);

  // Also add an app-kept OpenAI API key.
  expect((await browser.submit({ decision: "add_key", key_provider: "openai", api_key: "sk-app-key-9999" })).status).toBe(303);
  const chooseWithKey = await browser.page();
  expect(chooseWithKey.match(/Kept By This App/g)).toHaveLength(2);
  expect(browser.links.allKeys()).toEqual([]);

  const allAppCreds = browser.links.appCredentialsWithIds(new Set([planId]));
  expect(allAppCreds).toHaveLength(1);
  expect(allAppCreds[0]!.appClientId).toBe(browser.clientId);
  const keyCred = browser.links.appCredentials(allAppCreds[0]!.subject).find((cred) => cred.kind === "api_key")!;

  // Pending secrets are NOT delivered to another app.
  expect(browser.links.takePendingCredentials("lnk_other_app", [planId, keyCred.id])).toEqual({});

  // Pending secrets are delivered ONCE to the owning app, then deleted.
  const taken = browser.links.takePendingCredentials(browser.clientId, [planId, keyCred.id]);
  expect(taken[planId]).toMatchObject({
    kind: "anthropic_claude_code",
    access_token: "claude-at-1",
    refresh_token: "claude-rt-1",
  });
  expect(taken[keyCred.id]).toEqual({ kind: "api_key", provider: "openai", key: "sk-app-key-9999" });
  expect(browser.links.takePendingCredentials(browser.clientId, [planId, keyCred.id])).toEqual({});

  // Delivered refresh token hash is recorded and CAS detects concurrent rotation.
  const initialHash = browser.links.deliveredRefreshHash(planId);
  expect(initialHash).not.toBeNull();
  expect(browser.links.compareAndSwapRefreshHash(planId, "wrong-hash", "next-hash")).toBe(false);
  expect(browser.links.compareAndSwapRefreshHash(planId, initialHash, "next-hash")).toBe(true);
  expect(browser.links.compareAndSwapRefreshHash(planId, initialHash, "other-hash")).toBe(false);
  expect(browser.links.deliveredRefreshHash(planId)).toBe("next-hash");

  // Pending secrets expire after 1 hour.
  const expiring = browser.links.addAppCredential({
    subject: allAppCreds[0]!.subject,
    appClientId: browser.clientId,
    kind: "api_key",
    apiKeyProvider: "openai",
    name: "OpenAI",
    label: "Key ending 1111",
    accountEmail: null,
    accountId: null,
    secret: { kind: "api_key", provider: "openai", key: "sk-expire" },
  }, new Date("2026-12-10T10:00:00Z"));
  expect(browser.links.takePendingCredentials(browser.clientId, [expiring.id], new Date("2026-12-10T11:01:00Z"))).toEqual({});

  // A decrypt/parse failure must not clear any pending secret: decrypt and
  // parse happen before DELETE/UPDATE in one transaction.
  const db = new Database(":memory:");
  const rightBox = new SecretBox([randomBytes(32)]);
  const wrongBox = new SecretBox([randomBytes(32)]);
  const rightStore = new SqliteLinkStore(db, rightBox);
  const wrongStore = new SqliteLinkStore(db, wrongBox);
  const first = rightStore.addAppCredential({
    subject: "lu_1",
    appClientId: browser.clientId,
    kind: "api_key",
    apiKeyProvider: "openai",
    name: "OpenAI",
    label: "Key ending 2222",
    accountEmail: null,
    accountId: null,
    secret: { kind: "api_key", provider: "openai", key: "sk-keep-intact" },
  });
  const second = wrongStore.addAppCredential({
    subject: "lu_1",
    appClientId: browser.clientId,
    kind: "api_key",
    apiKeyProvider: "anthropic",
    name: "Anthropic",
    label: "Key ending 3333",
    accountEmail: null,
    accountId: null,
    secret: { kind: "api_key", provider: "anthropic", key: "sk-other-key" },
  });
  // Taking [first, second] with rightStore fails decrypting second and rolls
  // back without clearing first or second.
  expect(() => rightStore.takePendingCredentials(browser.clientId, [first.id, second.id])).toThrow();
  expect(rightStore.takePendingCredentials(browser.clientId, [first.id])[first.id]).toEqual({
    kind: "api_key",
    provider: "openai",
    key: "sk-keep-intact",
  });
  expect(wrongStore.takePendingCredentials(browser.clientId, [second.id])[second.id]).toEqual({
    kind: "api_key",
    provider: "anthropic",
    key: "sk-other-key",
  });
});

test("choose page hides another app's app-kept plans and update mode prompts reconnect for moved plans", async () => {
  const otherAppPlan: LinkSubscription = {
    id: "lkp_other",
    provider: "openai_codex",
    name: "ChatGPT",
    label: null,
    accountEmail: "other@example.com",
    keptBy: "app",
    appClientId: "lnk_different_app",
    unavailableUntil: null,
    usage: [],
    usageObservedAt: null,
    lastUsedAt: null,
  };
  const movedDariPlan: LinkSubscription = {
    id: "lkp_moved",
    provider: "openai_codex",
    name: "ChatGPT",
    label: null,
    accountEmail: "moved@example.com",
    keptBy: "dari",
    unavailableUntil: null,
    usage: [],
    usageObservedAt: null,
    lastUsedAt: null,
  };

  // Platform switched `dari` off for openai_codex, leaving only `app`.
  const browser = gateway([], undefined, { grant_id: "lgr_moved", keep: "app" }, {
    keeps: { openai_codex: ["app"] },
    subscriptions: async () => [otherAppPlan, movedDariPlan],
    grant: async (_subject: string, id: string) =>
      ({ id, clientId: browser.clientId, credentialIds: [movedDariPlan.id], budget: [], limits: [] }) as unknown as LinkGrant,
  });
  browser.signInAs("usr_ada");

  const html = await browser.page();
  expect(html).not.toContain("other@example.com");
  expect(html).not.toContain('value="lkp_moved"');
  expect(html).toContain("can no longer be kept");
  expect(html).toContain("Reconnect");
});

test("hosted update mode keeps grant_id across sign-in and single dari-kept plan does not repeat Kept By Dari", async () => {
  const dariPlan: LinkSubscription = {
    id: "lkp_dari",
    provider: "openai_codex",
    name: "ChatGPT",
    label: null,
    accountEmail: "ada@example.com",
    keptBy: "dari",
    unavailableUntil: null,
    usage: [],
    usageObservedAt: null,
    lastUsedAt: null,
  };
  const tickets = new Map<string, { subject: string; state: string; issuedAt: number }>();
  const browser = gateway([], {
    url: () => "https://link.dari.test/link/sign-in",
    signOutUrl: () => "https://link.dari.test/link/sign-out",
    redeem: async (ticket) => tickets.get(ticket) ?? null,
  }, { grant_id: "lgr_existing", keep: "dari" }, {
    deviceOnboarding: { chatgpt: false },
    keeps: { openai_codex: ["dari"] },
    subscriptions: async () => [dariPlan, { ...dariPlan, id: "lkp_unshared", accountEmail: "other@example.test" }],
    grant: async (_subject: string, id: string) =>
      ({ id, clientId: browser.clientId, credentialIds: [dariPlan.id], budget: [], limits: [] }) as unknown as LinkGrant,
  });

  // Before sign-in, grant_id goes through the sign-in's `next` URL.
  const started = await browser.open();
  const toSignIn = new URL(started.headers.get("location")!);
  expect(toSignIn.searchParams.get("next")).toContain("grant_id=lgr_existing");

  // Completing sign-in returns to Manage mode, and the single dari-kept plan says "Kept by Dari" once.
  tickets.set("tkt_1", { subject: "usr_ada", state: toSignIn.searchParams.get("state")!, issuedAt: Date.now() });
  const returned = await browser.get(`/v1/link/session?${new URLSearchParams({ ticket: "tkt_1", next: toSignIn.searchParams.get("next")! })}`);
  const choose = await (await browser.get(returned.headers.get("location")!)).text();
  expect(choose).toContain("<title>Manage ");
  expect(choose.match(/Kept By Dari/g)).toHaveLength(1);
  expect(choose).toContain("Disconnect Notes App");
  expect(choose).not.toContain("Connect Another");
  expect(choose).not.toContain("lkp_unshared");
  const csrf = /name="csrf" value="([^"]+)"/.exec(choose)![1]!;
  const refused = await browser.submit({ decision: "approve", csrf, credential_id: "lkp_unshared" });
  expect(await refused.text()).toContain("cannot use one of the plans you chose");
});

// A local model on the user's computer, as hosted Dari lists one.
const localModelOn = (device: LinkDevice): LinkSubscription => ({
  id: "ldp_local",
  provider: "local",
  name: "local/inkling-2-mini",
  label: null,
  accountEmail: null,
  keptBy: "device",
  unavailableUntil: null,
  usage: [],
  usageObservedAt: null,
  lastUsedAt: null,
  device,
});

// What an app takes (`inference`) bounds what the page offers: an app that
// takes only local models is never offered a plan or key, a request asks for
// at most what the app takes, and asking for local models alone offers no
// plan as a fallback, whatever else the app takes.
test("an app is offered only the local models or plans and keys it takes", async () => {
  const { browser, state, macbook } = computerPlatform();
  state.computers = [macbook];
  state.plans = [claudeOnMacbook(macbook), localModelOn(macbook)];
  const page = async (clientId: string, extra: Record<string, string> = {}) => {
    const response = await browser.get(`/v1/link/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: pkceChallenge("v".repeat(43)),
      code_challenge_method: "S256",
      ...extra,
    })}`);
    return { status: response.status, text: await response.text() };
  };
  const offers = (text: string) => [...text.matchAll(/name="credential_id" value="([^"]+)"/g)].map((match) => match[1]);

  const localOnly = addTestApp(browser.links, "Notes", [REDIRECT_URI], false, ["device", "dari"], "local");
  expect(offers((await page(localOnly.clientId)).text)).toEqual(["ldp_local"]);
  // Naming plans or key providers for it is refused, not quietly answered with local models.
  expect((await page(localOnly.clientId, { plans: "openai_codex" })).status).toBe(400);
  expect((await page(localOnly.clientId, { key_providers: "openai" })).status).toBe(400);
  for (const inference of ["cloud", "both"]) {
    const refused = await page(localOnly.clientId, { inference });
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("Notes can&#39;t connect this way yet.");
  }

  const both = addTestApp(browser.links, "Both", [REDIRECT_URI], false, ["device", "dari"], "both");
  expect(offers((await page(both.clientId)).text).sort()).toEqual(["ldp_claude", "ldp_local"]);
  expect(offers((await page(both.clientId, { inference: "local" })).text)).toEqual(["ldp_local"]);
  expect(offers((await page(both.clientId, { inference: "cloud" })).text)).toEqual(["ldp_claude"]);

  const cloudOnly = addTestApp(browser.links, "Cloud", [REDIRECT_URI], false, ["device", "dari"], "cloud");
  expect(offers((await page(cloudOnly.clientId)).text)).toEqual(["ldp_claude"]);
  expect((await page(cloudOnly.clientId, { inference: "local" })).status).toBe(400);

  // An app from before apps chose: cloud unless it asks, and anything it asks.
  const legacy = addTestApp(browser.links, "Legacy", [REDIRECT_URI], false);
  expect(offers((await page(legacy.clientId)).text)).toEqual(["ldp_claude"]);
  expect(offers((await page(legacy.clientId, { inference: "both" })).text).sort()).toEqual(["ldp_claude", "ldp_local"]);
});

function onboarding(chatgpt: boolean, params: Record<string, string> = {}) {
  const approved: LinkApproval[] = [];
  const { browser, state, macbook } = computerPlatform({
    deviceOnboarding: { chatgpt },
    approve: async (approval) => { approved.push(approval); return { code: "demo-code" }; },
  }, { scope: "route", state: "demo-state", inference: "both", ...params });
  state.computers = [macbook];
  state.plans = [localModelOn(macbook), { ...claudeOnMacbook(macbook), id: "gpt", provider: "openai_codex" }];
  const submit = async (fields: Record<string, string>) => {
    const csrf = /name="csrf" value="([^"]+)"/.exec(await browser.connections())![1]!;
    return browser.submit({ csrf, ...fields });
  };
  return { browser, state, macbook, approved, submit };
}

test("device onboarding needs explicit local consent, rechecks availability and returns state on cancellation", async () => {
  const { browser, state, macbook, approved, submit } = onboarding(false, { inference: "local" });
  const page = await browser.page();
  expect(page).toContain("Sign in with ChatGPT");
  expect(page).toContain('value="chatgpt" disabled');
  expect(page).not.toContain("API Key");
  expect(await (await submit({ decision: "local" })).text()).toContain("local/inkling-2-mini");
  expect(await (await submit({ model: "ldp_local" })).text()).toContain("Allow Notes App?");
  expect(approved).toHaveLength(0);
  const deny = await submit({ decision: "deny" });
  expect(deny.headers.get("location")).toContain("error=access_denied&state=demo-state");
  const allow = () => submit({ decision: "approve", credential_id: "ldp_local" });
  macbook.online = false;
  expect(await (await allow()).text()).toContain("Check your Mac");
  state.plans = [];
  expect(await (await submit({ decision: "local" })).text()).toContain("Dari for Mac");
  expect(approved).toHaveLength(0);
  macbook.online = true;
  state.plans = [localModelOn(macbook)];
  expect((await allow()).headers.get("location")).toContain("code=demo-code&state=demo-state");
  expect(approved[0]?.credentialIds).toEqual(["ldp_local"]);
});

test("a cloud-only client cannot fall back to local, a stored plan, or a managed login", async () => {
  const { browser, state, approved, submit } = onboarding(false, { inference: "cloud", keep: "dari" });
  expect(await browser.page()).toContain("ask its developer");
  await submit({ connect: "openai_codex", grant_id: "missing" });
  await submit({ decision: "chatgpt" });
  for (const credential_id of ["ldp_local", "gpt"]) await submit({ decision: "approve", credential_id });
  expect(approved).toHaveLength(0);
  expect(state.startedFor).toEqual([]);
});

test("only a verified device ChatGPT sign-in can reach separate consent, never a Codex or stale device plan", async () => {
  const { browser, state, approved, submit } = onboarding(true, { inference: "cloud", plans: "openai_codex", keep: "device" });
  expect(await browser.page()).toContain("OpenAI runs the model");
  const allow = () => submit({ decision: "approve", credential_id: "gpt" });
  await allow();
  for (const chatgptSignIn of [undefined, "codex", "chatgpt"] as const) {
    state.connected = null;
    expect((await submit({ decision: "chatgpt" })).status).toBe(303);
    expect(await browser.page()).toContain("Finish Signing In");
    state.connected = { subject: "usr_ada", credentialId: "gpt", chatgptSignIn };
    const page = await browser.page();
    if (chatgptSignIn !== "chatgpt") {
      expect(page).toContain("Could not verify");
      await allow();
    } else expect(page).toContain("Allow Notes App?");
  }
  expect(approved).toHaveLength(0);
  expect((await allow()).headers.get("location")).toContain("code=demo-code");
  expect(approved[0]?.credentialIds).toEqual(["gpt"]);
});

test("device onboarding never offers a Codex code or a hosted sign-in when a device login fails", async () => {
  const { state, submit, approved } = onboarding(true);
  state.userCode = "DEMO-CODE";
  const declined = await (await submit({ decision: "chatgpt" })).text();
  expect(declined).not.toContain("DEMO-CODE");
  expect(declined).toContain("up-to-date Dari");
  state.down = true;
  const offline = await (await submit({ decision: "chatgpt" })).text();
  expect(offline).toContain("Try again");
  expect(offline).toContain("Local Inference");
  expect(approved).toHaveLength(0);
});
