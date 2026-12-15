/* What an app takes (`inference`) and where it lets users' sign-ins be kept
   (`keep_modes`), as Link holds it to that choice: at registration, in what
   the popup offers, at the link token and authorize request, and on every
   request a grant serves. */

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { createLinkToken, LinkError } from "./client.js";
import { pkceChallenge } from "./endpoints.js";
import { SqliteLinkStore } from "./sqlite_store.js";
import { startStubGateway, type StubGateway } from "../self_host/stub_gateway.js";

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

const REDIRECT_URI = "http://127.0.0.1:9999/callback";
const GLM = "dari/model/openai/gpt-6.3-astra";

async function stub(): Promise<StubGateway> {
  const gateway = await startStubGateway({ keys: ["openai"] });
  stop = gateway.stop;
  return gateway;
}

// A server app registered with the gateway key.
async function registerApp(gateway: StubGateway, keepModes?: unknown, inference?: unknown) {
  const response = await fetch(`${gateway.baseUrl}/v1/link/apps`, {
    method: "POST",
    headers: { authorization: "Bearer k", "content-type": "application/json" },
    body: JSON.stringify({
      name: "Notes App",
      redirect_uris: [REDIRECT_URI],
      confidential: true,
      ...(keepModes === undefined ? {} : { keep_modes: keepModes }),
      ...(inference === undefined ? {} : { inference }),
    }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

// What the app's own server asks for, with its secret.
async function linkToken(gateway: StubGateway, app: Record<string, unknown>, keep?: unknown) {
  const response = await fetch(`${gateway.baseUrl}/v1/link/link_token/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: app.client_id, secret: app.client_secret, ...(keep === undefined ? {} : { keep }) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, string> };
}

function authorizeParams(clientId: string, verifier: string, extra: Record<string, string> = {}) {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    state: "state-1",
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256",
    ...extra,
  };
}

// The stub user's approval of these plans and keys, then the code exchange.
async function connect(gateway: StubGateway, app: Record<string, unknown>, credentialIds: string[]) {
  const verifier = randomBytes(32).toString("base64url");
  const params = authorizeParams(app.client_id as string, verifier);
  const choose = await fetch(`${gateway.baseUrl}/v1/link/authorize?${new URLSearchParams(params)}`, { headers: { cookie: gateway.userCookie } });
  const csrf = /name="csrf" value="([^"]+)"/.exec(await choose.text())![1]!;
  const approved = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: gateway.userCookie },
    body: new URLSearchParams([...Object.entries(params), ["csrf", csrf], ["decision", "approve"], ...credentialIds.map((id) => ["credential_id", id])]),
  });
  expect(approved.status).toBe(303);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const exchanged = await fetch(`${gateway.baseUrl}/v1/link/token`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${app.client_id}:${app.client_secret}`)}` },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, code_verifier: verifier }),
  });
  expect(exchanged.status).toBe(200);
  return (await exchanged.json()) as { access_token: string };
}

async function chat(gateway: StubGateway, accessToken: string) {
  return await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: GLM, messages: [{ role: "user", content: "hello" }] }),
  });
}

// What the developer changes the app to, as hosted Dari's console does.
function setKeepModes(gateway: StubGateway, clientId: string, keepModes: string[]) {
  const db = new Database(gateway.dbPath);
  db.run("UPDATE link_apps SET keep_modes = ? WHERE client_id = ?", [JSON.stringify(keepModes), clientId]);
  db.close();
}

function setInference(gateway: StubGateway, clientId: string, inference: string | null) {
  const db = new Database(gateway.dbPath);
  db.run("UPDATE link_apps SET inference = ? WHERE client_id = ?", [inference, clientId]);
  db.close();
}

test("an app registers where it lets sign-ins be kept, and keeping them itself is opt-in", async () => {
  const gateway = await stub();
  // Left out: the user's computer or Dari, never the app itself.
  const plain = await registerApp(gateway);
  expect(plain.status).toBe(201);
  expect(plain.body.keep_modes).toEqual(["device", "dari"]);
  // Any combination, kept in one order.
  expect((await registerApp(gateway, ["dari", "app"])).body.keep_modes).toEqual(["app", "dari"]);
  const open = await fetch(`${gateway.baseUrl}/v1/link/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Notes App", redirect_uris: [REDIRECT_URI], keep_modes: ["app"] }),
  });
  expect(open.status).toBe(201);
  expect(((await open.json()) as { keep_modes: string[] }).keep_modes).toEqual(["app"]);

  // None, an unknown mode, or only the user's computer, which a self-hosted
  // gateway never keeps sign-ins on, would leave an app nothing to connect.
  for (const keepModes of [[], ["usb"], "dari", ["device"]]) {
    const refused = await registerApp(gateway, keepModes);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("keep_modes");
  }
  const openDevice = await fetch(`${gateway.baseUrl}/v1/link/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Notes App", redirect_uris: [REDIRECT_URI], keep_modes: ["device"] }),
  });
  expect(openDevice.status).toBe(400);
  expect(((await openDevice.json()) as { error: string }).error).toBe("invalid_client_metadata");
});

test("a link token or authorize request naming a mode the app did not choose is refused", async () => {
  const gateway = await stub();
  const dariOnly = (await registerApp(gateway, ["dari"])).body;

  for (const keep of ["app", ["dari", "app"], { default: ["dari"], api_key: ["app"] }]) {
    const refused = await linkToken(gateway, dariOnly, keep);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("keep_not_allowed");
    expect(refused.body.error_description).toContain('"app"');
  }
  // Left out, `keep` is what the app chose.
  expect((await linkToken(gateway, dariOnly)).status).toBe(200);
  expect((await linkToken(gateway, dariOnly, "dari")).status).toBe(200);

  // A browser app builds the authorize URL itself; the page refuses it the same way.
  const page = await fetch(`${gateway.baseUrl}/v1/link/authorize?${new URLSearchParams(authorizeParams(dariOnly.client_id as string, "v".repeat(43), { keep: "app" }))}`);
  expect(page.status).toBe(400);
  const refusal = await page.text();
  expect(refusal).toContain("Notes App can&#39;t connect this way yet.");
  expect(refusal).not.toContain("keep");

  // The SDK asks for a mix of the app's own storage and another mode.
  const mixed = (await registerApp(gateway, ["app", "dari"])).body;
  const args = { gatewayUrl: gateway.baseUrl, clientId: mixed.client_id as string, clientSecret: mixed.client_secret as string };
  expect((await createLinkToken({ ...args, keep: ["app", "dari"] })).linkToken).toStartWith("link-");
  expect((await createLinkToken({ ...args, keep: { api_key: ["app", "dari"] } })).linkToken).toStartWith("link-");
  const device = await createLinkToken({ ...args, keep: ["device", "app"] }).catch((error: unknown) => error);
  expect(device).toBeInstanceOf(LinkError);
  expect((device as LinkError).code).toBe("keep_not_allowed");
});

test("an app is offered and granted only plans and keys kept where it allows", async () => {
  const gateway = await stub();
  const [dariKey] = gateway.keyIds;
  const appOnly = (await registerApp(gateway, ["app"])).body;
  const verifier = randomBytes(32).toString("base64url");
  const params = authorizeParams(appOnly.client_id as string, verifier);
  // Omitted `keep` is the app's own storage: the user's Dari-kept key is not offered.
  const page = await (await fetch(`${gateway.baseUrl}/v1/link/authorize?${new URLSearchParams(params)}`, { headers: { cookie: gateway.userCookie } })).text();
  expect(page).not.toContain(`value="${dariKey}"`);
  expect(page).toContain("Notes App keeps the sign-ins you connect here");

  // Naming it anyway is refused, and no code is issued.
  const connections = await (await fetch(`${gateway.baseUrl}/v1/link/connections`, { headers: { cookie: gateway.userCookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(connections)![1]!;
  const forced = await fetch(`${gateway.baseUrl}/v1/link/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: gateway.userCookie },
    body: new URLSearchParams([...Object.entries(params), ["csrf", csrf], ["decision", "approve"], ["credential_id", dariKey!]]),
  });
  expect(forced.status).toBe(200);
  expect(await forced.text()).toContain("Notes App cannot use one of the plans you chose.");
});

test("a mode an app stops allowing stops serving its existing connections at once, and the rest keep serving", async () => {
  const gateway = await stub();
  const [dariKey] = gateway.keyIds;
  const app = (await registerApp(gateway, ["app", "dari"])).body;
  const clientId = app.client_id as string;
  const { access_token: accessToken } = await connect(gateway, app, [dariKey!]);
  expect((await chat(gateway, accessToken)).status).toBe(200);

  // Dropping a mode the connection does not use changes nothing for it.
  setKeepModes(gateway, clientId, ["dari"]);
  expect((await chat(gateway, accessToken)).status).toBe(200);

  // Dropping Dari stops the Dari-kept key on the very next request, and the grant says why.
  setKeepModes(gateway, clientId, ["app"]);
  const served = gateway.served.length;
  const refused = await chat(gateway, accessToken);
  expect(refused.status).toBe(424);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("plan_moved");
  expect(gateway.served).toHaveLength(served);
  const grant = (await (await fetch(`${gateway.baseUrl}/v1/link/grant`, { headers: { authorization: `Bearer ${accessToken}` } })).json()) as {
    plans: Array<{ id: string; state: string; reason: string }>;
  };
  expect(grant.plans.find((plan) => plan.id === dariKey)).toMatchObject({ state: "unavailable", reason: "plan_moved" });

  // Allowing it again serves it again: nothing was deleted.
  setKeepModes(gateway, clientId, ["app", "dari"]);
  expect((await chat(gateway, accessToken)).status).toBe(200);
});

test("an app from before apps chose keeps every mode", async () => {
  // A gateway database from before has no keep_modes column; opening it adds one.
  const db = new Database(":memory:");
  db.run("CREATE TABLE link_apps (client_id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, client_secret_hash TEXT, created_at INTEGER NOT NULL)");
  db.run("INSERT INTO link_apps VALUES ('lnk_old', 'Old App', '[]', NULL, 0)");
  expect(new SqliteLinkStore(db).appRecord("lnk_old")?.keepModes).toEqual(["device", "app", "dari"]);

  // So every `keep` it could ask for before still works.
  const gateway = await stub();
  const app = (await registerApp(gateway)).body;
  setKeepModes(gateway, app.client_id as string, ["device", "app", "dari"]);
  for (const keep of [undefined, "app", ["app", "dari"]]) {
    expect((await linkToken(gateway, app, keep)).status).toBe(200);
  }
});

test("a self-hosted gateway, which runs no local models, registers apps for subscriptions and keys", async () => {
  const gateway = await stub();
  // Left out: subscriptions and keys here, as local models are hosted Dari's.
  expect((await registerApp(gateway)).body.inference).toBe("cloud");
  expect((await registerApp(gateway, undefined, "both")).body.inference).toBe("both");
  for (const inference of ["local", "remote", 1]) {
    const refused = await registerApp(gateway, undefined, inference);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("inference");
  }
});

test("a link token asks for at most what the app takes, and an app from before apps chose is unchanged", async () => {
  const gateway = await stub();
  const cloud = (await registerApp(gateway, undefined, "cloud")).body;
  for (const inference of ["local", "both"]) {
    const refused = await fetch(`${gateway.baseUrl}/v1/link/link_token/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: cloud.client_id, secret: cloud.client_secret, inference }),
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe("inference_not_allowed");
  }
  expect((await linkToken(gateway, cloud)).status).toBe(200);

  // An app that takes only local models refuses a link token naming plans or key providers.
  setInference(gateway, cloud.client_id as string, "local");
  for (const named of [{ plans: ["openai_codex"] }, { key_providers: ["openai"] }]) {
    const refused = await fetch(`${gateway.baseUrl}/v1/link/link_token/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: cloud.client_id, secret: cloud.client_secret, ...named }),
    });
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { error: string; error_description: string };
    expect(body.error).toBe("inference_not_allowed");
    expect(body.error_description).toContain("takes only local models");
  }

  // Before apps chose, an app took anything it asked for.
  const legacy = (await registerApp(gateway)).body;
  setInference(gateway, legacy.client_id as string, null);
  const args = { gatewayUrl: gateway.baseUrl, clientId: legacy.client_id as string, clientSecret: legacy.client_secret as string };
  expect((await createLinkToken(args)).linkToken).toStartWith("link-");
  expect((await createLinkToken({ ...args, inference: "both" })).linkToken).toStartWith("link-");
});

test("an app that stops taking subscriptions and keys stops serving them at once", async () => {
  const gateway = await stub();
  const [dariKey] = gateway.keyIds;
  const app = (await registerApp(gateway, ["dari"], "cloud")).body;
  const { access_token: accessToken } = await connect(gateway, app, [dariKey!]);
  expect((await chat(gateway, accessToken)).status).toBe(200);
  // Local models only now: the key serves nothing, and no request falls back to it.
  setInference(gateway, app.client_id as string, "local");
  const refused = await chat(gateway, accessToken);
  expect(refused.status).toBe(424);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("plan_moved");
  setInference(gateway, app.client_id as string, "both");
  expect((await chat(gateway, accessToken)).status).toBe(200);
});
