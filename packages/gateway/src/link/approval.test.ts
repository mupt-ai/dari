import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { handleLinkRequest, pkceChallenge } from "./endpoints.js";
import { parseGatewayConfig } from "../self_host/config.js";
import { SqliteLinkStore } from "./sqlite_store.js";
import { createSelfHostedPlatform } from "../self_host/platform.js";
import { PrefixStore } from "../self_host/prefix_store.js";
import { RouterModelStore } from "../self_host/router_models.js";
import { RouterSpecStore } from "../self_host/router_specs.js";
import { SecretBox } from "../self_host/secret_box.js";
import { SessionPinStore } from "../self_host/session_pin_store.js";
import { SubscriptionStore } from "../self_host/subscriptions/index.js";
import { fakeFetch, jsonResponse } from "../self_host/subscriptions/test_support.js";
import { addTestApp, approveTestGrant } from "./test_support.js";
import type { LinkEvent, LinkSignIn } from "../platform/platform.js";
import { HttpError } from "../http/errors.js";
import { ActivityStore } from "../self_host/activity_store.js";

const BASE = "http://gateway.test";
const REDIRECT_URI = "http://127.0.0.1:9999/callback";

// A gateway whose provider sign-ins answer from `responses`, and a browser
// that keeps the approval page's cookies; with `signIn`, a platform whose
// users sign in with an account. `request` adds to the authorize request.
function gateway(
  responses: Array<() => Response>,
  signIn?: LinkSignIn,
  request: Record<string, string> = {},
) {
  const db = new Database(":memory:");
  const secrets = new SecretBox([randomBytes(32)]);
  const subscriptions = new SubscriptionStore(db, secrets);
  const links = new SqliteLinkStore(db, secrets);
  const selfHosted = createSelfHostedPlatform({
    config: parseGatewayConfig({ routers: { default: { models: ["anthropic/claude-sonnet-5-5", "openai/gpt-5.5"] } } }),
    activity: new ActivityStore(db),
    routerModels: new RouterModelStore(db),
    routerSpecs: new RouterSpecStore(db),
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
    link: { ...selfHosted.link!, approval: { ...selfHosted.link!.approval, track, ...(signIn === undefined ? {} : { signIn }) } },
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
  const send = async (request: Request): Promise<Response> => {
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
  return {
    subscriptions,
    links,
    cookies,
    events,
    // The same gateway with a sign-in added or taken away.
    setSignIn: (next: LinkSignIn | undefined) => { platform = withSignIn(next); },
    get: async (path: string) => await send(new Request(`${BASE}${path}`)),
    // The approval page as the browser lands on it, following its own redirect.
    page: async () => {
      const open = () => send(new Request(`${BASE}/v1/link/authorize?${new URLSearchParams(params)}`));
      const response = await open();
      return await (response.status === 303 ? await open() : response).text();
    },
    // Pairs repeat a field, as several ticked plans do.
    submit: async (form: Record<string, string> | Array<[string, string]>, headers: Record<string, string> = {}) =>
      await send(new Request(`${BASE}/v1/link/authorize`, {
        method: "POST",
        headers,
        body: new URLSearchParams(Array.isArray(form) ? [...Object.entries(params), ...form] : { ...params, ...form }),
      })),
    connections: async () => await (await send(new Request(`${BASE}/v1/link/connections`))).text(),
    manage: async (form: Record<string, string>) =>
      await send(new Request(`${BASE}/v1/link/connections`, { method: "POST", body: new URLSearchParams(form) })),
    // The management API, with the gateway key.
    api: async (path: string, method: string, body: unknown) =>
      await send(new Request(`${BASE}${path}`, { method, headers: { authorization: "Bearer k", "content-type": "application/json" }, body: JSON.stringify(body) })),
  };
}

// Link offers only API keys: `plans=supported` and `plans=api_key` offer
// every key, and any plan kind is refused, naming what Link offers.
test("an app may ask for supported plans or API keys, and no plan kind", async () => {
  for (const plans of ["supported", "api_key"]) {
    const browser = gateway([], undefined, { plans });
    expect(await browser.page()).toContain("Add the API key you already have.");
    const select = await (await browser.submit({ decision: "select" })).text();
    expect(select).not.toContain('name="connect"');
    expect(select).toContain('name="key" value="openai"');
  }
  for (const plans of ["vercel_token_pass", "opencode_go", "anthropic_claude_code", "supported openai_codex"]) {
    const refused = await gateway([], undefined, { plans }).page();
    expect(refused).toContain("Dari Link offers only API keys.");
  }
});

// A self-hosted gateway needs no account: the user adds a key and allows the
// app; the cookie that remembers them makes the next app one click. No form
// starts a plan's sign-in: Link offers none.
test("a new user adds a key, then allows the app", async () => {
  const browser = gateway([jsonResponse({ data: [] }), jsonResponse({ data: [] })]);

  expect(await browser.page()).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  const select = await (await browser.submit({ decision: "select" })).text();
  expect(select).not.toContain('name="connect"');
  // A form naming a plan only goes back to where the user stands.
  for (const kind of ["vercel_token_pass", "opencode_go"]) {
    const back = await browser.submit({ connect: kind });
    expect(back.headers.get("location")).toStartWith("/v1/link/authorize?");
    expect(browser.cookies.size).toBe(0);
  }
  expect((await browser.submit({ decision: "add_key", key_provider: "openrouter", api_key: "sk-or-mine" })).status).toBe(303);

  // The key is there, ticked, and another can be added too.
  const first = await browser.page();
  expect(first).toContain("Share With Notes App");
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

  // The user deletes what Dari holds on the connections page, which the
  // approval page links to: it needs their form token, and a grant left with
  // nothing is revoked.
  expect(choose).toContain('href="/v1/link/connections"');
  await browser.manage({ decision: "remove_confirmed", remove_id: ids[0]!, csrf: "forged" });
  expect(browser.links.grants(null)).toHaveLength(1);
  await browser.manage({ decision: "remove_confirmed", remove_id: ids[0]!, csrf });
  expect(browser.links.keysWithIds(new Set([ids[0]!]))).toEqual([]);
  expect(browser.links.grants(null)).toEqual([]);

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

// A gateway that would store other people's tokens unencrypted takes none.
test("without an encryption key the page connects nothing and says why", async () => {
  const db = new Database(":memory:");
  const subscriptions = new SubscriptionStore(db);
  const links = new SqliteLinkStore(db);
  const platform = createSelfHostedPlatform({
    config: parseGatewayConfig({ routers: { default: { models: ["openai/gpt-5.5"] } } }),
    activity: new ActivityStore(db),
    routerModels: new RouterModelStore(db),
    routerSpecs: new RouterSpecStore(db),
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

test("a user who signs in with their account finds the plans it has", async () => {
  const tickets = new Map<string, { subject: string; state: string; issuedAt: number }>();
  const browser = gateway([], {
    url: () => "https://app.test/link/sign-in",
    signOutUrl: () => "https://app.test/link/sign-out",
    redeem: async (ticket) => tickets.get(ticket) ?? null,
  });
  browser.links.addKey("usr_me", "openrouter", "sk-or-mine");

  // Nothing happens before they sign in: every step goes to the sign-in.
  expect(await browser.page()).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  const sent = await browser.submit({ decision: "select" });
  expect(sent.status).toBe(303);
  const at = new URL(sent.headers.get("location")!);
  expect(`${at.origin}${at.pathname}`).toBe("https://app.test/link/sign-in");
  const state = at.searchParams.get("state")!;
  const next = at.searchParams.get("next")!;
  expect(next).toStartWith("/v1/link/authorize?");
  expect(browser.cookies.has("dari_link_sign_in")).toBe(true);

  // A ticket for another browser's state, a stale one, or a `next` off the
  // Link pages signs no one in.
  const session = (ticket: string, to = next) => browser.get(`/v1/link/session?${new URLSearchParams({ ticket, next: to })}`);
  tickets.set("other", { subject: "usr_me", state: "someone-elses", issuedAt: Date.now() });
  tickets.set("stale", { subject: "usr_me", state, issuedAt: Date.now() - 10 * 60 * 1000 });
  tickets.set("good", { subject: "usr_me", state, issuedAt: Date.now() });
  for (const refused of [await session("other"), await session("stale"), await session("good", "https://evil.test/")]) {
    expect(refused.status).toBe(400);
  }
  expect(browser.cookies.has("dari_link_user")).toBe(false);

  const signedIn = await session("good");
  expect(signedIn.status).toBe(303);
  expect(signedIn.headers.get("location")).toBe(next);
  // Signed in for a month; the platform's sign-in is a click away after that.
  expect(signedIn.headers.getSetCookie().find((cookie) => cookie.startsWith("dari_link_user="))).toContain(`Max-Age=${30 * 24 * 60 * 60};`);
  expect(browser.cookies.has("dari_link_sign_in")).toBe(false);
  const choose = await browser.page();
  expect(choose).toContain("Share With Notes App");
  expect(choose).toContain("\u2022\u2022\u2022\u2022mine &middot; $0.00 used");

  // They can sign out, from the approval page or the connections page. The
  // platform ends its own sign-in too, then returns them to the page, so they
  // can sign in as another account.
  const signedOut = await browser.submit({ decision: "sign_out" });
  expect(signedOut.status).toBe(303);
  const out = new URL(signedOut.headers.get("location")!);
  expect(`${out.origin}${out.pathname}`).toBe("https://app.test/link/sign-out");
  expect(out.searchParams.get("next")).toStartWith("/v1/link/authorize?");
  expect(browser.cookies.has("dari_link_user")).toBe(false);
  expect(await browser.page()).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  // The ticket that signed them in does not sign them back in.
  expect((await session("good")).status).toBe(400);
  const again = new URL((await browser.submit({ decision: "select" })).headers.get("location")!).searchParams.get("state")!;
  tickets.set("again", { subject: "usr_me", state: again, issuedAt: Date.now() });
  expect((await session("again")).status).toBe(303);
  const connections = await browser.connections();
  expect(connections).toContain('value="sign_out"');
  const csrf = /name="csrf" value="([^"]+)"/.exec(connections)![1]!;
  const managedOut = await browser.manage({ decision: "sign_out", csrf });
  expect(managedOut.status).toBe(303);
  expect(managedOut.headers.get("location")).toBe(`https://app.test/link/sign-out?${new URLSearchParams({ next: "/v1/link/connections" })}`);
  expect(browser.cookies.has("dari_link_user")).toBe(false);

  // The connections page asks a browser with no one signed in to sign in.
  browser.cookies.clear();
  expect(await (await browser.get("/v1/link/connections")).text()).toContain('value="sign_in"');
  const fromConnections = await browser.manage({ decision: "sign_in" });
  expect(new URL(fromConnections.headers.get("location")!).searchParams.get("next")).toBe("/v1/link/connections");
});

// With phone sign-in the intro card takes a number, then the texted code,
// and the user is signed in without leaving the page.
test("a user signs in with a code texted to their phone, on the same card", async () => {
  const sent: Array<[string, string | undefined]> = [];
  const browser = gateway([], {
    url: () => "https://app.test/link/sign-in",
    signOutUrl: () => "https://app.test/link/sign-out",
    redeem: async () => null,
    phone: {
      captchaSiteKey: () => "site-key-1",
      callerAddress: () => null,
      sendCode: async (phone, captchaToken) => {
        if (phone === "+15550000000") throw new HttpError(429, "Too many texts to this number.");
        sent.push([phone, captchaToken]);
      },
      verifyCode: async (phone, code) => {
        if (code !== "123456") throw new HttpError(400, "That code is wrong or expired.");
        return `usr_${phone.slice(1)}`;
      },
    },
  });
  browser.links.addKey("usr_14155550100", "openrouter", "sk-or-phone");

  const intro = await browser.page();
  expect(intro).toContain('name="number"');
  expect(intro).toContain('data-sitekey="site-key-1"');
  expect(intro).toContain('value="sign_in"');

  // A number without enough digits, or one the platform refuses, stays on the card.
  expect(await (await browser.submit({ decision: "send_code", country: "+1", number: "12" })).text()).toContain("Enter your phone number with its country code.");
  expect(await (await browser.submit({ decision: "send_code", country: "+1", number: "555 000 0000" })).text()).toContain("Too many texts to this number.");

  const code = await browser.submit({ decision: "send_code", country: "+1", number: "(415) 555-0100", "cf-turnstile-response": "tok" });
  expect(code.status).toBe(200);
  const codePage = await code.text();
  expect(codePage).toContain("Enter Your Code");
  expect(codePage).toContain('name="phone" value="+14155550100"');
  expect(sent).toEqual([["+14155550100", "tok"]]);
  expect(code.headers.get("content-security-policy")).toContain("https://challenges.cloudflare.com");

  // Asking again within a minute is throttled, without texting.
  expect(await (await browser.submit({ decision: "resend", phone: "+14155550100" })).text()).toContain("Wait a minute");
  expect(sent).toHaveLength(1);

  expect(await (await browser.submit({ decision: "verify_code", phone: "+14155550100", code: "000000" })).text()).toContain("That code is wrong or expired.");
  expect(browser.cookies.has("dari_link_user")).toBe(false);
  const signedIn = await browser.submit({ decision: "verify_code", phone: "+14155550100", code: "123 456" });
  expect(signedIn.status).toBe(303);
  expect(browser.cookies.has("dari_link_user")).toBe(true);
  const choose = await browser.page();
  expect(choose).toContain("Share With Notes App");
  expect(choose).toContain("\u2022\u2022\u2022\u2022hone");

  // "Use Another Way" is the platform's own sign-in.
  browser.cookies.clear();
  const other = await browser.submit({ decision: "sign_in" });
  expect(new URL(other.headers.get("location")!).pathname).toBe("/link/sign-in");
});

test("a browser Link remembered before it had accounts signs in", async () => {
  const signIn: LinkSignIn = { url: () => "https://app.test/link/sign-in", signOutUrl: () => "https://app.test/link/sign-out", redeem: async () => null };
  const browser = gateway([jsonResponse({ data: [] })]);
  await browser.page();
  expect((await browser.submit({ decision: "add_key", key_provider: "openrouter", api_key: "sk-or-before" })).status).toBe(303);
  expect(await browser.connections()).toContain("\u2022\u2022\u2022\u2022fore");

  // That user does not carry over.
  browser.setSignIn(signIn);
  expect(await browser.page()).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  expect(new URL((await browser.submit({ decision: "select" })).headers.get("location")!).pathname).toBe("/link/sign-in");
  expect(await browser.connections()).toContain('value="sign_in"');
});
