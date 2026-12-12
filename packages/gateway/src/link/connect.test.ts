import { afterEach, expect, test } from "bun:test";

import {
  authorizeUrl,
  createAuthorization,
  createLinkToken,
  DariLink,
  exchange,
  type LinkBrowser,
  type LinkExit,
  type LinkStep,
} from "./client.js";
import { startStubGateway, type StubGateway } from "../self_host/stub_gateway.js";

// Connect with Dari as an app builds it: update mode, plan states, the stub's
// approval driver and error states, and the popup's step events.

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

const REDIRECT_URI = "http://127.0.0.1:9999/callback";

async function start(keys: Array<"openai" | "anthropic" | "openrouter"> = ["openai"]): Promise<StubGateway & { clientId: string }> {
  const gateway = await startStubGateway({ keys });
  stop = gateway.stop;
  const response = await fetch(`${gateway.baseUrl}/v1/link/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Bench", redirect_uris: [REDIRECT_URI] }),
  });
  const { client_id: clientId } = (await response.json()) as { client_id: string };
  return Object.assign(gateway, { clientId });
}

async function connect(gateway: StubGateway & { clientId: string }, options: { credentialIds?: string[]; grantId?: string } = {}) {
  const client = { gatewayUrl: gateway.baseUrl, clientId: gateway.clientId, redirectUri: REDIRECT_URI };
  const request = await authorizeUrl({ ...client, ...(options.grantId ? { grantId: options.grantId } : {}) });
  const { message, targetOrigin } = await gateway.approve(request.url, options);
  expect(targetOrigin).toBe(new URL(REDIRECT_URI).origin);
  expect(message.state).toBe(request.state);
  return await exchange({ ...client, code: message.code!, codeVerifier: request.codeVerifier });
}

async function grantOf(gateway: StubGateway, accessToken: string) {
  const response = await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${accessToken}` } });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    grant_id: string;
    user: unknown;
    manage_url: string | null;
    state: string;
    available_at: string | null;
    plans: Array<{ id: string; state: string; available_at: string | null; usage: Array<{ utilization: number }> }>;
  };
}

async function chat(gateway: StubGateway, accessToken: string) {
  return await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "dari/routing", messages: [{ role: "user", content: "hello" }] }),
  });
}

test("a link token opens Link, and its code redeems with the client secret alone", async () => {
  const gateway = await startStubGateway();
  stop = gateway.stop;
  const registered = await fetch(`${gateway.baseUrl}/v1/link/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Bench", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "client_secret_basic" }),
  });
  const { client_id: clientId, client_secret: clientSecret } = (await registered.json()) as { client_id: string; client_secret: string };
  const server = { gatewayUrl: gateway.baseUrl, clientId, clientSecret };

  // Only the app's server, with its secret, makes one.
  await expect(createLinkToken({ ...server, clientSecret: "wrong" })).rejects.toMatchObject({ code: "invalid_client" });
  await expect(createLinkToken({ ...server, plans: ["nope"] })).rejects.toMatchObject({ code: "invalid_request" });
  const { linkToken, expiration } = await createLinkToken(server);
  expect(Date.parse(expiration)).toBeGreaterThan(Date.now());

  const url = `${gateway.baseUrl}/v1/link/authorize?link_token=${encodeURIComponent(linkToken)}&response_mode=web_message`;
  const { message, targetOrigin } = await gateway.approve(url);
  expect(targetOrigin).toBe(new URL(REDIRECT_URI).origin);
  expect(message.state).toBe(linkToken);

  // No verifier, no redirect URI: the secret proves the code, once.
  await expect(exchange({ ...server, clientSecret: "wrong", code: message.code! })).rejects.toMatchObject({ code: "invalid_client" });
  const tokens = await exchange({ ...server, code: message.code! });
  expect(tokens.grantId).toStartWith("lgr_");
  expect((await chat(gateway, tokens.accessToken)).status).toBe(200);
  await expect(exchange({ ...server, code: message.code! })).rejects.toMatchObject({ code: "invalid_grant" });

  // A tampered token is refused on the page.
  const tampered = await fetch(url.replace("link_token=link-", "link_token=link-x"));
  expect(tampered.status).toBe(400);
  expect(await tampered.text()).toContain("Link Not Valid");
});

test("update mode changes a grant's plans in place, and its tokens keep working", async () => {
  const gateway = await start(["openai", "anthropic"]);
  const [a, b] = gateway.keyIds as [string, string];
  const first = await connect(gateway, { credentialIds: [a] });
  expect(first.grantId).toStartWith("lgr_");
  // The user manages the grant on the gateway's connections page.
  expect(first.manageUrl).toBe(`${gateway.baseUrl}/v1/link/connections#${first.grantId}`);

  // The page opens on the grant as it stands, its key ticked: the app's one
  // screen, with no link away to manage it elsewhere.
  const request = await authorizeUrl({ gatewayUrl: gateway.baseUrl, clientId: gateway.clientId, redirectUri: REDIRECT_URI, grantId: first.grantId! });
  const cookie = gateway.userCookie;
  const page = await (await fetch(request.url, { headers: { cookie } })).text();
  expect(page).toContain("<title>Manage Bench</title>");
  expect(page).toContain(`value="${a}" checked`);
  expect(page).not.toContain(`value="${b}" checked`);
  expect(page).not.toContain("/v1/link/connections");
  // Enter in a limit field presses the form's first submit button: Save.
  expect(/<button[^>]*type="submit"[^>]*>/.exec(page)![0]).toContain('value="approve"');

  const updated = await connect(gateway, { credentialIds: [b], grantId: first.grantId! });
  expect(updated.grantId).toBe(first.grantId);
  // The first tokens still work, now on the new key only.
  expect((await chat(gateway, first.accessToken)).status).toBe(200);
  expect((await grantOf(gateway, first.accessToken)).plans.map((plan) => plan.id)).toEqual([b]);

  // A grant that is not this app's, or this app's grant opened by anyone but
  // the user who approved it, starts a new connection and changes nothing.
  const unknown = await authorizeUrl({ gatewayUrl: gateway.baseUrl, clientId: gateway.clientId, redirectUri: REDIRECT_URI, grantId: "lgr_nope" });
  for (const [url, headers] of [[unknown.url, { cookie }], [request.url, {}]] as Array<[string, Record<string, string>]>) {
    const page = await fetch(url, { headers, redirect: "manual" });
    expect(page.headers.get("location") ?? "").not.toContain("error=");
    expect(await page.text()).not.toContain('name="grant_id"');
  }
  expect((await grantOf(gateway, first.accessToken)).plans.map((plan) => plan.id)).toEqual([b]);
});

// The hidden fields of the page's form, as a browser would post them.
function formOf(html: string): Array<[string, string]> {
  const unescape = (value: string) =>
    value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [match[1]!, unescape(match[2]!)]);
}

test("the app's one Link screen removes a key from Dari, adds one ticked, and disconnects the app", async () => {
  const gateway = await start(["openai", "anthropic"]);
  const [a, b] = gateway.keyIds as [string, string];
  const first = await connect(gateway, { credentialIds: [a] });
  const request = await authorizeUrl({ gatewayUrl: gateway.baseUrl, clientId: gateway.clientId, redirectUri: REDIRECT_URI, grantId: first.grantId! });
  const cookie = gateway.userCookie;
  const open = async (url = request.url) => await (await fetch(url, { headers: { cookie } })).text();
  const post = async (html: string, fields: Record<string, string>) =>
    await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie },
      body: new URLSearchParams([...formOf(html), ...Object.entries(fields)]),
    });

  // A key the app does not share can be removed from Dari, once confirmed.
  const screen = await open();
  expect(screen).toContain(`name="remove_id" value="${b}"`);
  // Clicking a row ticks it and never asks to remove it: a label clicks the
  // first button or field inside it, so no label holds a button, and each
  // row's label names its box.
  for (const [, inside] of screen.matchAll(/<label[^>]*>([\s\S]*?)<\/label>/g)) expect(inside).not.toContain("<button");
  expect(screen).toContain(`<label for="share_${b}">`);
  expect(screen).toContain(`id="share_${b}" class="box" type="checkbox"`);
  const asked = await (await post(screen, { remove_id: b })).text();
  expect(asked).toContain("<title>Remove Anthropic API Key</title>");
  const removed = await post(asked, { decision: "remove_confirmed" });
  expect(removed.status).toBe(303);
  expect(await open(new URL(removed.headers.get("location")!, gateway.baseUrl).toString())).not.toContain(b);

  // A key added from the screen comes back ticked, ready to save.
  const added = await post(screen, { decision: "add_key", key_provider: "anthropic", api_key: "sk-ant-new" });
  expect(added.status).toBe(303);
  const back = await open(new URL(added.headers.get("location")!, gateway.baseUrl).toString());
  const fresh = [...back.matchAll(/name="credential_id" value="([^"]+)" checked>/g)].map((match) => match[1]);
  expect(fresh).toHaveLength(2);
  expect(fresh).toContain(a);
  const newKey = fresh.find((id) => id !== a)!;

  // Disconnect ends the grant and tells the app so.
  const { message } = await gateway.approve(request.url, { disconnect: true });
  expect(message).toMatchObject({ error: "grant_revoked", state: request.state });
  const ended = await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${first.accessToken}` } });
  expect(ended.status).toBe(401);

  // Removing the only key a grant uses ends it, and the app hears so.
  const lone = await connect(gateway, { credentialIds: [newKey] });
  const loneRequest = await authorizeUrl({ gatewayUrl: gateway.baseUrl, clientId: gateway.clientId, redirectUri: REDIRECT_URI, grantId: lone.grantId! });
  const loneScreen = await open(loneRequest.url);
  const confirm = await (await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    headers: { cookie },
    body: new URLSearchParams([...formOf(loneScreen), ["remove_id", newKey]]),
  })).text();
  expect(confirm).toContain("Every app you shared it with stops using it.");
  const gone = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie },
    body: new URLSearchParams([...formOf(confirm), ["decision", "remove_confirmed"]]),
  });
  expect(new URL(gone.headers.get("location")!).searchParams.get("error")).toBe("grant_revoked");
  expect((await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${lone.accessToken}` } })).status).toBe(401);
});

test("each key says whether it serves the app now, and a request's usage reads back by its id", async () => {
  const gateway = await start();
  const tokens = await connect(gateway);
  expect(gateway.messages).toHaveLength(1);
  const listed = (await (await fetch(`${gateway.controlUrl}/messages`)).json()) as { messages: unknown[] };
  expect(listed.messages).toHaveLength(1);
  expect((await grantOf(gateway, tokens.accessToken)).plans[0]).toMatchObject({ state: "ready", reason: null, available_at: null });

  // The request's own usage is readable by its X-Request-Id once recorded.
  const served = await chat(gateway, tokens.accessToken);
  expect(served.status).toBe(200);
  const requestId = served.headers.get("x-request-id")!;
  const one = async (id: string) =>
    await fetch(`${gateway.baseUrl}/v1/link/usage/requests/${id}`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
  let recorded = await one(requestId);
  for (let attempt = 0; attempt < 50 && recorded.status === 404; attempt += 1) {
    await Bun.sleep(20);
    recorded = await one(requestId);
  }
  expect(recorded.status).toBe(200);
  expect(await recorded.json()).toMatchObject({ requests: 1, input_tokens: 14, by_model: [{ requests: 1 }] });
  expect((await one("not-a-request")).status).toBe(404);

  // Past the user's token budget: the grant is unavailable until it rolls on,
  // with the code a request gets; its plan itself still serves.
  const put = await fetch(`${gateway.baseUrl}/v1/link/grants/${tokens.grantId}/budget`, {
    method: "PUT",
    headers: { authorization: "Bearer k", "content-type": "application/json" },
    body: JSON.stringify({ budget: [{ window_minutes: 300, max_tokens: 10 }] }),
  });
  expect(put.status).toBe(200);
  const limited = await grantOf(gateway, tokens.accessToken);
  expect(limited).toMatchObject({ state: "unavailable", reason: "grant_budget_exhausted", plans: [{ state: "ready", reason: null }] });
  expect(Date.parse(limited.available_at!)).toBeGreaterThan(Date.now());
  const capped = await chat(gateway, tokens.accessToken);
  expect(capped.status).toBe(424);
  expect(((await capped.json()) as { error: { code: string } }).error.code).toBe("grant_budget_exhausted");

  // Lifting it serves again at once.
  await fetch(`${gateway.baseUrl}/v1/link/grants/${tokens.grantId}/budget`, {
    method: "PUT",
    headers: { authorization: "Bearer k", "content-type": "application/json" },
    body: JSON.stringify({ budget: [] }),
  });
  expect((await grantOf(gateway, tokens.accessToken))).toMatchObject({ state: "ready", reason: null, available_at: null, plans: [{ state: "ready", available_at: null }] });
  expect((await chat(gateway, tokens.accessToken)).status).toBe(200);
});

// The parts of a window a popup test needs, posting what the gateway's pages post.
function fakeBrowser() {
  const listeners = new Set<(event: { source: unknown; origin: string; data: unknown }) => void>();
  const popup = { closed: false, close() { popup.closed = true; }, location: { href: "" } };
  const browser: LinkBrowser = {
    open: () => popup,
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
  };
  const post = (data: unknown, origin: string) => {
    for (const listener of [...listeners]) listener({ source: popup, origin, data });
  };
  return { browser, popup, post };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

// The step event a page posts to the window that opened it.
function stepEvent(html: string): [Record<string, string>, string] {
  return JSON.parse(/const \[event, eventOrigin\] = (.+);\n/.exec(html)![1]!) as [Record<string, string>, string];
}

test("the popup tells the app each step the user reached and where they left", async () => {
  const gateway = await start();
  const origin = new URL(gateway.baseUrl).origin;
  const { browser, popup, post } = fakeBrowser();
  const steps: LinkStep[] = [];
  const exits: LinkExit[] = [];
  // The options may come late, after the popup is open.
  const opened = DariLink.open(async () => ({
    gatewayUrl: gateway.baseUrl,
    clientId: gateway.clientId,
    redirectUri: REDIRECT_URI,
    onEvent: (step) => steps.push(step),
    onExit: (exit) => exits.push(exit),
  }), browser).catch((error: unknown) => error);
  await until(() => popup.location.href !== "");

  // A new user starts at connecting a plan.
  const introPage = await (await fetch(popup.location.href)).text();
  const [introEvent, eventOrigin] = stepEvent(introPage);
  expect(eventOrigin).toBe(new URL(REDIRECT_URI).origin);
  expect(introEvent).toMatchObject({ type: "dari-link-event", version: "1", event: "connect_subscription" });
  // A dari-link message with neither code nor error is no result.
  post({ type: "dari-link", state: introEvent.state }, origin);
  post(introEvent, origin);

  const choose = await (await fetch(popup.location.href, { headers: { cookie: gateway.userCookie } })).text();
  // End-user copy names no CLI command, and a purpose ends in one period.
  expect(choose).not.toContain("dari link");
  expect(choose).not.toContain("..");
  post(stepEvent(choose)[0], origin);
  expect(steps).toEqual(["connect_subscription", "choose_plans"]);

  // Closing now leaves at choose_plans.
  popup.close();
  expect(await opened).toMatchObject({ code: "popup_closed" });
  expect(exits).toEqual([{ error: "popup_closed", step: "choose_plans" }]);

  // Denying leaves at denied.
  const denying = fakeBrowser();
  const denyExits: LinkExit[] = [];
  const denied = DariLink.open({
    gatewayUrl: gateway.baseUrl,
    clientId: gateway.clientId,
    redirectUri: REDIRECT_URI,
    window: denying.browser,
    onExit: (exit) => denyExits.push(exit),
  }).catch((error: unknown) => error);
  await until(() => denying.popup.location.href !== "");
  const { message } = await gateway.approve(denying.popup.location.href, { deny: true });
  denying.post(message, origin);
  expect(await denied).toMatchObject({ code: "access_denied" });
  expect(denyExits).toEqual([{ error: "access_denied", step: "denied" }]);
});

test("the gateway serves the callback script, and the stub approves through its control URL", async () => {
  const gateway = await start();
  const metadata = (await (await fetch(`${gateway.baseUrl}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
  expect(metadata.callback_script).toBe(`${gateway.baseUrl}/v1/link/callback.js`);
  expect(metadata.connected_apps_uri).toBe(`${gateway.baseUrl}/v1/link/connections`);
  const script = await fetch(`${gateway.baseUrl}/v1/link/callback.js`);
  expect(script.headers.get("content-type")).toStartWith("text/javascript");
  const text = await script.text();
  expect(text).toContain('new BroadcastChannel("dari-link")');
  expect(text).toContain('type: "dari-link"');

  const request = await authorizeUrl({ gatewayUrl: gateway.baseUrl, clientId: gateway.clientId, redirectUri: REDIRECT_URI });
  const approved = await fetch(`${gateway.controlUrl}/approve`, { method: "POST", body: JSON.stringify({ url: request.url }) });
  const body = (await approved.json()) as { message: Record<string, string>; target_origin: string };
  expect(body.message).toMatchObject({ type: "dari-link", state: request.state });
  expect(body.message.code).toStartWith("dlk_code_");
  expect(body.target_origin).toBe(new URL(REDIRECT_URI).origin);
});

// client.ts uses only erasable TypeScript, so Node runs it as is.
test.skipIf(Bun.which("node") === null)("Node imports the link client with type stripping", () => {
  const path = new URL("./client.ts", import.meta.url).pathname;
  const run = Bun.spawnSync([
    "node",
    "--input-type=module",
    "-e",
    `const m = await import(${JSON.stringify(path)}); console.log(typeof m.DariLink.open, typeof m.renderButton);`,
  ]);
  expect(run.stderr.toString()).not.toContain("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX");
  expect(run.stdout.toString().trim()).toBe("function function");
});

test("renderButton draws the Connect with Dari button and wires its click", () => {
  let clicked = 0;
  let listener: (() => void) | undefined;
  const container = {
    innerHTML: "",
    querySelector: (selector: string) =>
      selector === "button[data-dari-link]" ? { addEventListener: (_type: "click", handler: () => void) => void (listener = handler) } : null,
  };
  DariLink.renderButton(container, { onClick: () => void (clicked += 1), theme: "light", label: "Connect <Dari>" });
  expect(container.innerHTML).toContain("<svg");
  expect(container.innerHTML).toContain("Connect &lt;Dari&gt;");
  expect(container.innerHTML).toContain("background:#fff");
  listener!();
  expect(clicked).toBe(1);
});

// A server app makes the PKCE pair itself: the page needs no Web Crypto and
// never sees the verifier.
test("DariLink.open takes a challenge and state from the server, and refuses an insecure page without one", async () => {
  const gateway = await start();
  const client = { gatewayUrl: gateway.baseUrl, clientId: gateway.clientId, redirectUri: REDIRECT_URI };
  const origin = new URL(gateway.baseUrl).origin;

  const insecure = fakeBrowser();
  const exits: LinkExit[] = [];
  const refused = await DariLink.open({ ...client, window: { ...insecure.browser, isSecureContext: false }, onExit: (exit) => exits.push(exit) })
    .catch((error: unknown) => error);
  expect(refused).toMatchObject({ code: "insecure_context" });
  expect(exits).toEqual([{ error: "insecure_context", step: null }]);
  expect(insecure.popup.location.href).toBe("");

  const pkce = await createAuthorization();
  const { browser, popup, post } = fakeBrowser();
  const opened = DariLink.open(
    async () => ({ ...client, codeChallenge: pkce.codeChallenge, state: pkce.state }),
    { ...browser, isSecureContext: false },
  );
  await until(() => popup.location.href !== "");
  const params = new URL(popup.location.href).searchParams;
  expect(params.get("code_challenge")).toBe(pkce.codeChallenge);
  expect(params.get("state")).toBe(pkce.state);
  const { message } = await gateway.approve(popup.location.href);
  post(message, origin);
  const result = await opened;
  expect(result).toEqual({ code: message.code!, state: pkce.state, codeVerifier: null });
  const tokens = await exchange({ ...client, code: result.code, codeVerifier: pkce.codeVerifier });
  expect(tokens.accessToken).toStartWith("dlk_at_");
});

test("an app gets one account per provider unless it allows pooling", async () => {
  const gateway = await startStubGateway({ plans: ["vercel_token_pass", "vercel_token_pass"] });
  stop = gateway.stop;
  const { app } = gateway;

  const single = await exchange({ ...app, ...(await gateway.connect()) });
  expect(single.plans.map((plan) => plan.id)).toEqual([gateway.keyIds[0]!]);

  const { linkToken } = await createLinkToken({ ...app, allowPooling: true });
  const { message } = await gateway.approve(`${app.gatewayUrl}/v1/link/authorize?link_token=${encodeURIComponent(linkToken)}`);
  const pooled = await exchange({ ...app, code: message.code! });
  expect(pooled.plans.map((plan) => plan.id).sort()).toEqual([...gateway.keyIds].sort());

  // Reopened without pooling, the pooled grant opens with one ticked, and saves as it opens.
  const update = await createLinkToken({ ...app, grantId: pooled.grantId });
  const saved = await gateway.approve(`${app.gatewayUrl}/v1/link/authorize?link_token=${encodeURIComponent(update.linkToken)}`);
  const updated = await exchange({ ...app, code: saved.message.code! });
  expect(updated.grantId).toBe(pooled.grantId);
  expect(updated.plans).toHaveLength(1);
});
