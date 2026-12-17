import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { HttpError } from "../http/errors.js";
import type { LinkEvent, LinkKeep, LinkLimit, LinkSubscription } from "./contracts.js";
import { linkGrants } from "./grants.js";
import { LINK_PERSONAL_CLIENT_ID, type LinkUsers, linkPlatform, linkTokenGrant } from "./service.js";
import { SqliteLinkStore } from "./store.fixtures.js";
import { pkceChallenge } from "./endpoints.js";
import { addTestApp } from "./test_support.js";

const USER = "lu_1";
const KEY = "dak_personal";

const plan = (id: string, provider: string, apiKeyProvider?: string, keptBy: LinkKeep = "dari"): LinkSubscription => ({
  id,
  provider,
  ...(apiKeyProvider === undefined ? {} : { apiKeyProvider }),
  name: id,
  label: null,
  accountEmail: null,
  keptBy,
  unavailableUntil: null,
  usage: [],
  usageObservedAt: null,
  lastUsedAt: null,
});

// A platform whose one user, behind `KEY`, has an OpenAI and an Anthropic key,
// a ChatGPT plan on their computer, and a Vercel Token Pass, a Claude and an
// OpenCode Go plan stored elsewhere that Link never offers, and whose
// analytics receive `events`.
function platform() {
  const events: LinkEvent[] = [];
  const store = new SqliteLinkStore(new Database(":memory:"));
  const PLANS = [
    plan("key_openai", "api_key", "openai"),
    plan("key_anthropic", "api_key", "anthropic"),
    { ...plan("ldp_chatgpt", "openai_codex", undefined, "device"), device: { id: "gw_ada", name: "Ada's MacBook", online: true } },
  ];
  const users = {
    keeps: { openai_codex: ["device"], api_key: ["dari"] },
    async manager(apiKey: string) {
      if (apiKey !== KEY) throw new HttpError(401, "Missing or invalid Dari API key.", "authentication_error");
      return USER;
    },
    async plans() {
      return PLANS;
    },
    async plansWithIds(ids: readonly string[]) {
      return PLANS.filter((entry) => ids.includes(entry.id));
    },
    keyProviders: [{ id: "openrouter", name: "OpenRouter" }],
    async addKey(subject: string, provider: string) {
      PLANS.push(plan(`key_${provider}`, "api_key", provider));
      return { subject, credentialId: `key_${provider}` };
    },
    async removePlan(_subject: string, credentialId: string) {
      const at = PLANS.findIndex((entry) => entry.id === credentialId);
      // As hosted Dari: the computer signs its plan out, so it must be on.
      if (PLANS[at]?.device?.online === false) {
        throw new HttpError(409, "Open Dari on Ada's MacBook to continue.", "link_device_offline");
      }
      if (at >= 0) PLANS.splice(at, 1);
      return at >= 0;
    },
    track(event: LinkEvent) {
      events.push(event);
    },
  } as unknown as LinkUsers;
  return { store, users, events, plans: PLANS, link: linkPlatform(store, users) };
}

function spent(store: SqliteLinkStore, grantId: string, credentialId: string, costUsd: number, at: Date) {
  store.recordUsage({
    requestId: crypto.randomUUID(),
    grantId,
    receivedAt: at,
    model: "openai/gpt-6.1-sol",
    thinking: null,
    tags: {},
    inputTokens: 10,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    status: "completed",
    costUsd,
    credentialId,
  });
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof HttpError ? error.code : "thrown";
  }
  return "ok";
}

test("a personal endpoint is a grant of its own, called with a key that does not expire", async () => {
  const { store, link } = platform();
  const { grant, key } = await link.createEndpoint({
    apiKey: KEY,
    name: " Cursor ",
    credentialIds: ["key_openai", "key_anthropic"],
    limits: [{ credentialId: "key_anthropic", monthlyUsd: 5 }],
  });
  expect(key.startsWith("dlk_key_")).toBe(true);
  expect(grant).toMatchObject({
    clientId: LINK_PERSONAL_CLIENT_ID,
    appName: "Cursor",
    endpoint: true,
    credentialIds: ["key_anthropic", "key_openai"],
    limits: [{ credentialId: "key_anthropic", monthlyUsd: 5 }],
  });

  const years = new Date(Date.now() + 5 * 365 * 86_400_000);
  expect(await linkGrants(store).authenticate(key, years)).toMatchObject({
    status: "active",
    grant: { id: grant.id, credentialIds: new Set(["key_anthropic", "key_openai"]) },
  });

  // Another key serves the same grant; the first keeps working.
  const second = await link.issueEndpointKey({ apiKey: KEY, grantId: grant.id });
  expect((await linkGrants(store).authenticate(second!))?.status).toBe("active");
  expect((await linkGrants(store).authenticate(key))?.status).toBe("active");

  // Dropping a key drops its limit; the name changes on its own.
  expect(await link.updateGrant({ apiKey: KEY, grantId: grant.id, name: "Zed", credentialIds: ["key_openai"] })).toBe(true);
  expect((await link.grants(KEY))[0]).toMatchObject({ appName: "Zed", credentialIds: ["key_openai"], limits: [] });
  // A refused key list leaves the name as it was.
  expect(await codeOf(() => link.updateGrant({ apiKey: KEY, grantId: grant.id, name: "Vim", credentialIds: ["sub_someone_else"] })))
    .toBe("invalid_request");
  expect((await link.grants(KEY))[0]?.appName).toBe("Zed");

  // Revoking it stops every key.
  expect(await link.revokeGrant({ apiKey: KEY, grantId: grant.id })).toBe(true);
  expect((await linkGrants(store).authenticate(key))?.status).toBe("revoked");
});

test("removing a key leaves every grant that shared it, and ends a grant left with nothing", async () => {
  const { link, events, plans } = platform();
  const both = (await link.createEndpoint({
    apiKey: KEY,
    name: "Both",
    credentialIds: ["key_openai", "key_anthropic"],
    limits: [{ credentialId: "key_openai", monthlyUsd: 5 }],
  })).grant;
  const only = (await link.createEndpoint({ apiKey: KEY, name: "Only", credentialIds: ["key_openai"], limits: [] })).grant;

  expect(await link.removePlan({ apiKey: KEY, credentialId: "key_openai" })).toBe(true);
  const grants = await link.grants(KEY);
  expect(grants.map((grant) => [grant.id, grant.credentialIds])).toEqual([[both.id, ["key_anthropic"]]]);
  expect(grants[0]?.limits).toEqual([]);
  expect((await link.plans(KEY)).map((entry) => entry.id)).not.toContain("key_openai");
  expect(events.some((event) => event.name === "link.plan_removed")).toBe(true);
  expect(only.id).not.toBe(both.id);

  // A plan on a computer is removed too. One its computer could not sign
  // out leaves every app as it was.
  const chatgpt = (await link.createEndpoint({ apiKey: KEY, name: "ChatGPT", credentialIds: ["ldp_chatgpt"], limits: [] })).grant;
  const macbook = plans.at(-1)!;
  plans[plans.length - 1] = { ...macbook, device: { ...macbook.device!, online: false } };
  expect(await codeOf(() => link.removePlan({ apiKey: KEY, credentialId: "ldp_chatgpt" }))).toBe("link_device_offline");
  expect((await link.grants(KEY)).map((grant) => grant.id)).toContain(chatgpt.id);
  plans[plans.length - 1] = macbook;
  expect(await link.removePlan({ apiKey: KEY, credentialId: "ldp_chatgpt" })).toBe(true);
  expect((await link.grants(KEY)).map((grant) => grant.id)).not.toContain(chatgpt.id);

  // Gone is gone, and someone else's key is not theirs to remove.
  expect(await link.removePlan({ apiKey: KEY, credentialId: "key_openai" })).toBe(false);
  expect(await codeOf(() => link.removePlan({ apiKey: "other", credentialId: "key_anthropic" }))).toBe("authentication_error");
});

test("removing a computer that is on signs its plans out first; one that is off keeps them", async () => {
  const { link, users, plans } = platform();
  const removed: string[] = [];
  const computer = () => plans.find((entry) => entry.id === "ldp_chatgpt")?.device;
  Object.assign(users, {
    devices: async () => [computer() ?? { id: "gw_ada", name: "Ada's MacBook", online: true }],
    removeDevice: async (_subject: string, deviceId: string) => {
      removed.push(deviceId);
      return true;
    },
  });
  const chatgpt = (await link.createEndpoint({ apiKey: KEY, name: "ChatGPT", credentialIds: ["ldp_chatgpt"], limits: [] })).grant;

  // Off: nothing can sign the plan out, so it stays on the computer, and its apps keep it for when it is paired again.
  const macbook = plans.at(-1)!;
  plans[plans.length - 1] = { ...macbook, device: { ...macbook.device!, online: false } };
  expect(await link.removeDevice({ apiKey: KEY, deviceId: "gw_ada" })).toBe(true);
  expect(plans.map((entry) => entry.id)).toContain("ldp_chatgpt");
  expect((await link.grants(KEY)).map((grant) => grant.id)).toContain(chatgpt.id);

  // On: the plan is removed as removing it alone does, and only the computer's own.
  plans[plans.length - 1] = macbook;
  expect(await link.removeDevice({ apiKey: KEY, deviceId: "gw_ada" })).toBe(true);
  expect(plans.map((entry) => entry.id)).toEqual(["key_openai", "key_anthropic"]);
  expect((await link.grants(KEY)).map((grant) => grant.id)).not.toContain(chatgpt.id);
  expect(removed).toEqual(["gw_ada", "gw_ada"]);

  expect(await link.removeDevice({ apiKey: KEY, deviceId: "gw_other" })).toBe(false);
  expect(removed).toHaveLength(2);

  // A plan the computer will not sign out stays on it, and the computer still leaves.
  plans.push(macbook);
  Object.assign(users, {
    removePlan: async () => {
      throw new HttpError(502, "The computer could not sign the plan out.", "link_device_error");
    },
  });
  expect(await link.removeDevice({ apiKey: KEY, deviceId: "gw_ada" })).toBe(true);
  expect(plans.map((entry) => entry.id)).toContain("ldp_chatgpt");
  expect(removed).toHaveLength(3);
});

test("the user adds an API key for a provider Link offers keys for", async () => {
  const { link } = platform();

  const added = await link.addKey({ apiKey: KEY, provider: "openrouter", key: "sk-or-1" });
  expect(added).toMatchObject({ id: "key_openrouter", apiKeyProvider: "openrouter" });
  expect((await link.plans(KEY)).map((entry) => entry.id)).toContain("key_openrouter");

  expect(await codeOf(() => link.addKey({ apiKey: KEY, provider: "nobody", key: "x" }))).toBe("invalid_request_error");
  expect(await codeOf(() => link.addKey({ apiKey: "other", provider: "openrouter", key: "x" }))).toBe("authentication_error");
});

test("an endpoint takes only the user's own keys, and limits only on them", async () => {
  const { link } = platform();
  const create = (credentialIds: string[], limits = [] as LinkLimit[]) =>
    codeOf(() => link.createEndpoint({ apiKey: KEY, name: "Mine", credentialIds, limits }));
  expect(await create(["sub_someone_else"])).toBe("invalid_request");
  expect(await create([])).toBe("invalid_request");
  expect(await create(["key_anthropic"], [{ credentialId: "key_openai", monthlyUsd: 5 }])).toBe("invalid_request");
  // A share of quota is for a plan, which Link never offers, not a key.
  expect(await create(["key_openai"], [{ credentialId: "key_openai", maxPercent: 50 }])).toBe("invalid_request");
  expect(await codeOf(() => link.createEndpoint({ apiKey: "other", name: "Mine", credentialIds: ["key_openai"], limits: [] })))
    .toBe("authentication_error");
});

test("a key at its monthly limit leaves the grant until the month ends", async () => {
  const { store, users, link } = platform();
  const { grant, key } = await link.createEndpoint({
    apiKey: KEY,
    name: "Cursor",
    credentialIds: ["key_anthropic", "key_openai"],
    limits: [{ credentialId: "key_openai", monthlyUsd: 2 }],
  });
  const now = new Date("2026-11-20T12:00:00Z");
  // Last month's spend counts for nothing now.
  spent(store, grant.id, "key_openai", 5, new Date("2026-10-31T23:00:00Z"));
  expect((await linkTokenGrant(store, users, key, now))!.credentialIds.size).toBe(2);

  spent(store, grant.id, "key_openai", 2, new Date("2026-11-03T00:00:00Z"));
  expect([...(await linkTokenGrant(store, users, key, now))!.credentialIds]).toEqual(["key_anthropic"]);

  // The new month serves both again.
  expect((await linkTokenGrant(store, users, key, new Date("2026-12-01T00:00:00Z")))!.credentialIds.size).toBe(2);

  // Raising a limit brings its key back at once.
  expect(await link.setLimits({ apiKey: KEY, grantId: grant.id, limits: [{ credentialId: "key_openai", monthlyUsd: 10 }] })).toBe(true);
  expect((await linkTokenGrant(store, users, key, now))!.credentialIds.size).toBe(2);
});

test("analytics hear of a connection when its app exchanges the code, and of whoever ends it", async () => {
  const { store, events, link } = platform();
  const app = addTestApp(store, "Notes", ["https://notes.test/cb"]);
  const request = { clientId: app.clientId, redirectUri: "https://notes.test/cb", codeChallenge: pkceChallenge("v".repeat(43)) };
  const { code } = await link.approval.approve({ ...request, subject: USER, credentialIds: ["key_openai"], budget: [], limits: [] });
  expect(events).toEqual([]);

  const { refreshToken } = await link.exchangeCode({ ...request, code });
  await Bun.sleep(0);
  await link.revokeToken({ clientId: app.clientId, token: refreshToken });

  const grant = { subject: USER, clientId: app.clientId, session: null };
  expect(events).toEqual([
    { ...grant, name: "link.connected", properties: expect.objectContaining({ app_name: "Notes", endpoint: false, plan_count: 1 }) },
    { ...grant, name: "link.disconnected", properties: expect.objectContaining({ by: "app" }) },
  ]);
});

// Link lists, grants, and serves API keys and the plans on the user's
// computers: a plan stored anywhere else is never one of them.
test("Link offers API keys and the plans on the user's computers", async () => {
  const { link } = platform();
  expect((await link.plans(KEY)).map((entry) => entry.id)).toEqual(["key_openai", "key_anthropic", "ldp_chatgpt"]);
  const endpoint = await link.createEndpoint({ apiKey: KEY, name: "Mine", credentialIds: ["ldp_chatgpt"], limits: [] });
  expect(endpoint.grant.credentialIds).toEqual(["ldp_chatgpt"]);
  for (const credential of ["sub_pass", "sub_claude", "sub_go"]) {
    expect(await codeOf(() => link.createEndpoint({ apiKey: KEY, name: "Mine", credentialIds: [credential], limits: [] })))
      .toBe("invalid_request");
  }
});

test("a plan its computer stopped reporting leaves its grants until the computer reports it again", async () => {
  const { link, plans } = platform();
  const { grant } = await link.createEndpoint({
    apiKey: KEY,
    name: "Mine",
    credentialIds: ["ldp_chatgpt", "key_openai"],
    limits: [{ credentialId: "ldp_chatgpt", maxPercent: 50 }],
  });
  const chatgpt = plans.splice(plans.findIndex((entry) => entry.id === "ldp_chatgpt"), 1)[0]!;

  expect((await link.grants(KEY))[0]).toMatchObject({ credentialIds: ["key_openai"], limits: [] });
  // The grant still takes changes, and they keep the missing plan and its limit.
  expect(await link.setLimits({ apiKey: KEY, grantId: grant.id, limits: [{ credentialId: "key_openai", monthlyUsd: 5 }] }))
    .toBe(true);
  expect(await link.updateGrant({ apiKey: KEY, grantId: grant.id, credentialIds: ["key_openai", "key_anthropic"] })).toBe(true);

  plans.push(chatgpt);
  expect((await link.grants(KEY))[0]).toMatchObject({
    credentialIds: ["key_anthropic", "key_openai", "ldp_chatgpt"],
    limits: [{ credentialId: "key_openai", monthlyUsd: 5 }, { credentialId: "ldp_chatgpt", maxPercent: 50 }],
  });
});

test("a ChatGPT plan signs in the way the app it is connected for chose", async () => {
  const store = new SqliteLinkStore(new Database(":memory:"));
  const apps: Record<string, "chatgpt" | "codex" | undefined> = { app_codex: "codex", app_default: undefined };
  const repo = Object.assign(Object.create(store) as SqliteLinkStore, {
    appRecord: (clientId: string) => {
      if (!(clientId in apps)) return null;
      const chatgptSignIn = apps[clientId];
      return {
        clientId, name: clientId, redirectUris: [], confidential: false, clientSecretHash: null, keepModes: ["device"],
        ...(chatgptSignIn === undefined ? {} : { chatgptSignIn }),
      };
    },
  });
  const started: string[] = [];
  const users = {
    keeps: { openai_codex: ["device"] },
    async startConnect(_kind: string, _subject: string | null, options: { chatgptSignIn: string }) {
      started.push(options.chatgptSignIn);
      return { session: "s", authorizationUrl: "https://auth.test", userCode: null };
    },
  } as unknown as LinkUsers;
  const { approval } = linkPlatform(repo, users);
  await approval.startConnect("openai_codex", USER, "app_codex");
  await approval.startConnect("openai_codex", USER, "app_default");
  // A plan added for no app takes the default; one for an app that is gone starts nowhere.
  await approval.startConnect("openai_codex", USER, null);
  await expect(approval.startConnect("openai_codex", USER, "app_gone")).rejects.toMatchObject({ status: 400, code: "invalid_client" });
  expect(started).toEqual(["codex", "chatgpt", "chatgpt"]);
});

test("app-kept plans can only be granted to their owning app, and grantForRefreshToken authenticates the client", async () => {
  const { store, plans, link } = platform();
  const appA = addTestApp(store, "App A", ["https://appa.test/cb"], true);
  const appB = addTestApp(store, "App B", ["https://appb.test/cb"], true);
  plans.push({ ...plan("lkp_a", "openai_codex", undefined, "app"), appClientId: appA.clientId });

  const challenge = pkceChallenge("v".repeat(43));
  // App B cannot approve App A's app-kept plan, and neither can a personal endpoint.
  expect(await codeOf(() => link.approval.approve({
    subject: USER,
    clientId: appB.clientId,
    redirectUri: "https://appb.test/cb",
    codeChallenge: challenge,
    credentialIds: ["lkp_a"],
    budget: [],
    limits: [],
  }))).toBe("invalid_request");
  expect(await codeOf(() => link.createEndpoint({
    apiKey: KEY,
    name: "Mine",
    credentialIds: ["lkp_a"],
    limits: [],
  }))).toBe("invalid_request");

  // App A can approve its own app-kept plan and inspect its grant via grantForRefreshToken.
  const { code } = await link.approval.approve({
    subject: USER,
    clientId: appA.clientId,
    redirectUri: "https://appa.test/cb",
    codeChallenge: challenge,
    credentialIds: ["lkp_a"],
    budget: [],
    limits: [],
  });
  const tokens = await link.exchangeCode({
    clientId: appA.clientId,
    clientSecret: appA.clientSecret!,
    code,
    redirectUri: "https://appa.test/cb",
    codeChallenge: challenge,
  });
  const detail = await link.grantForRefreshToken({
    clientId: appA.clientId,
    clientSecret: appA.clientSecret!,
    refreshToken: tokens.refreshToken,
  });
  expect(detail.subscriptions.map((sub) => ({ id: sub.id, keptBy: sub.keptBy, appClientId: sub.appClientId }))).toEqual([
    { id: "lkp_a", keptBy: "app", appClientId: appA.clientId },
  ]);

  // Another client cannot read App A's grant with App A's refresh token.
  expect(await codeOf(() => link.grantForRefreshToken({
    clientId: appB.clientId,
    clientSecret: appB.clientSecret!,
    refreshToken: tokens.refreshToken,
  }))).toBe("invalid_grant");
});

test("an app is granted, shared, and connects only what is kept where it allows", async () => {
  const { store, users, link } = platform();
  users.startConnect = async () => ({ session: "s", authorizationUrl: "https://auth.test", userCode: null });
  // Keys kept by Dari only: the user's computer is not this app's.
  const app = addTestApp(store, "Dari Only", ["https://dari.test/cb"], true, ["dari"]);
  const challenge = pkceChallenge("v".repeat(43));
  const approve = (credentialIds: string[]) => link.approval.approve({
    subject: USER,
    clientId: app.clientId,
    redirectUri: "https://dari.test/cb",
    codeChallenge: challenge,
    credentialIds,
    budget: [],
    limits: [],
  });
  expect(await codeOf(() => approve(["key_openai", "ldp_chatgpt"]))).toBe("keep_not_allowed");
  await approve(["key_openai"]);
  const [grant] = await link.grants(KEY);
  // Sharing more through the API is held to the same choice.
  expect(await codeOf(() => link.updateGrant({ apiKey: KEY, grantId: grant!.id, credentialIds: ["key_openai", "ldp_chatgpt"] }))).toBe("keep_not_allowed");
  expect(await link.updateGrant({ apiKey: KEY, grantId: grant!.id, credentialIds: ["key_openai", "key_anthropic"] })).toBe(true);
  // A sign-in starts, or a key is added, for it only where it allows.
  expect(await codeOf(() => link.approval.startConnect("openai_codex", USER, app.clientId, "device"))).toBe("keep_not_allowed");
  const appOnly = addTestApp(store, "App Only", ["https://app.test/cb"], true, ["app"]);
  expect(await codeOf(() => link.approval.addKey(USER, "openrouter", "sk-or", { keep: "dari", clientId: appOnly.clientId }))).toBe("keep_not_allowed");
});

test("an app that takes only local models is granted no plan or key, and starts no sign-in", async () => {
  const { store, users, plans, link } = platform();
  users.startConnect = async () => ({ session: "s", authorizationUrl: "https://auth.test", userCode: null });
  plans.push({ ...plan("ldp_local", "local", undefined, "device"), name: "local/inkling-2-mini" });
  const app = addTestApp(store, "Notes", ["https://notes.test/cb"], true, ["device", "dari"], "local");
  const approve = (credentialIds: string[]) => link.approval.approve({
    subject: USER,
    clientId: app.clientId,
    redirectUri: "https://notes.test/cb",
    codeChallenge: pkceChallenge("v".repeat(43)),
    credentialIds,
    budget: [],
    limits: [],
  });
  expect(await codeOf(() => approve(["ldp_local", "ldp_chatgpt"]))).toBe("inference_not_allowed");
  expect(await codeOf(() => approve(["key_openai"]))).toBe("inference_not_allowed");
  await approve(["ldp_local"]);
  expect(await codeOf(() => link.approval.startConnect("openai_codex", USER, app.clientId, "device"))).toBe("inference_not_allowed");
  expect(await codeOf(() => link.approval.addKey(USER, "openrouter", "sk-or", { keep: "dari", clientId: app.clientId }))).toBe("inference_not_allowed");
  // One that takes only plans and keys is granted no local model.
  const cloud = addTestApp(store, "Cloud", ["https://cloud.test/cb"], true, ["device", "dari"], "cloud");
  expect(await codeOf(() => link.approval.approve({
    subject: USER,
    clientId: cloud.clientId,
    redirectUri: "https://cloud.test/cb",
    codeChallenge: pkceChallenge("v".repeat(43)),
    credentialIds: ["ldp_local"],
    budget: [],
    limits: [],
  }))).toBe("inference_not_allowed");
});

test("hosted Share Another preserves legacy access but only adds an online local model", async () => {
  const { store, users, plans, link } = platform();
  const redirectUri = "https://notes.test/cb";
  const { clientId } = addTestApp(store, "Notes", [redirectUri]);
  const request = { subject: USER, clientId, redirectUri, codeChallenge: pkceChallenge("v".repeat(43)), budget: [], limits: [] };
  await link.approval.approve({ ...request, credentialIds: ["key_openai"] });
  const hosted = linkPlatform(store, { ...users, deviceOnboarding: { chatgpt: false } });
  const [grant] = await hosted.grants(KEY);
  expect(grant?.canShareLocal).toBe(true);
  const grantId = grant!.id;
  const local = { ...plan("local", "local", undefined, "device"), device: { id: "mac", name: "Mac", online: true } };
  plans.push(local, { ...local, id: "offline", device: { ...local.device, online: false } }, { ...local, id: "expired", needsReconnect: true });
  const update = (credentialIds: string[]) => hosted.updateGrant({ apiKey: KEY, grantId, credentialIds });
  for (const id of ["key_anthropic", "ldp_chatgpt", "offline", "expired"]) {
    expect(await codeOf(() => update(["key_openai", id]))).toBe("invalid_request");
    expect(await codeOf(() => hosted.approval.share(USER, grantId, [id]))).toBe("invalid_request");
    expect(await codeOf(() => hosted.approval.approve({ ...request, grantId, credentialIds: [id] }))).toBe("invalid_request");
  }
  expect((await hosted.grants(KEY))[0]?.credentialIds).toEqual(["key_openai"]);
  expect(await update(["key_openai", "local"])).toBe(true);
  expect(await update(["local"])).toBe(true);
  expect(await codeOf(() => update(["key_openai", "local"]))).toBe("invalid_request");
  await hosted.approval.disconnect(USER, grantId);
  expect(await hosted.grants(KEY)).toEqual([]);
});


test("managed Link permits one signed-in account for native PKCE apps, never a server, key or Codex grant", async () => {
  const { store, users, plans } = platform();
  const hosted = linkPlatform(store, { ...users, deviceOnboarding: { chatgpt: true } });
  const redirectUri = "http://127.0.0.1/cb";
  const { clientId } = addTestApp(store, "Notes", [redirectUri], false, ["device"], "local");
  const request = { subject: USER, clientId, redirectUri, codeChallenge: pkceChallenge("v".repeat(43)), budget: [], limits: [] };
  const approve = (credentialIds: string[]) => hosted.approval.approve({ ...request, credentialIds });
  expect(await codeOf(() => approve(["ldp_chatgpt"]))).toBe("invalid_request");
  plans[2]!.localChatGPT = `siwc_${"f".repeat(64)}`;
  expect(await codeOf(() => approve(["ldp_chatgpt", "key_openai"]))).toBe("invalid_request");
  expect(await codeOf(() => approve(["key_openai"]))).toBe("invalid_request");
  const server = addTestApp(store, "Server", [redirectUri], true, ["device"], "local");
  expect(await codeOf(() => hosted.approval.approve({ ...request, clientId: server.clientId, credentialIds: ["ldp_chatgpt"] }))).toBe("invalid_request");
  expect((await approve(["ldp_chatgpt"])).code).toStartWith("dlk_code_");
  expect((await hosted.grants(KEY))[0]?.canShareLocal).toBe(false);
});
