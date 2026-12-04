import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { selfHostedLink } from "../link/self_hosted.js";
import { SqliteLinkStore } from "../link/sqlite_store.js";
import { parseGatewayConfig } from "./config.js";
import { LinkCredentialVault, type CredentialStore } from "./credential_store.js";
import { startSelfHostedGateway } from "./main.js";
import { SecretBox } from "./secret_box.js";
import { refreshedAccessToken } from "./subscriptions/access.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { fakeFetch, jsonResponse } from "./subscriptions/test_support.js";

// An operator's store: any database with an id and a text column does this.
function operatorStore() {
  const rows = new Map<string, string>();
  const state = { rows, failing: false };
  const store: CredentialStore = {
    list: async () => [...rows].map(([id, data]) => ({ id, data })),
    async put({ id, data }) {
      if (state.failing) throw new Error("the operator's database is down");
      rows.set(id, data);
    },
    async delete(id) {
      if (state.failing) throw new Error("the operator's database is down");
      rows.delete(id);
    },
  };
  return Object.assign(state, { store });
}

// A gateway started on a database file and, with `store`, a credential store:
// Dari Link as its approval page drives it, over the gateway's own stores.
async function startGateway(options: {
  keys: Buffer[];
  store?: CredentialStore;
  db?: Database;
  responses?: Array<() => Response>;
}) {
  const db = options.db ?? new Database(":memory:");
  const box = new SecretBox(options.keys);
  const vault = options.store === undefined ? undefined : new LinkCredentialVault(options.store, box);
  const subscriptions = new SubscriptionStore(db, box, vault ?? null);
  const links = new SqliteLinkStore(db, box);
  await vault?.load(subscriptions, links);
  const fetch = fakeFetch(options.responses ?? []);
  const { approval } = selfHostedLink({
    gatewayKeys: ["k"],
    subscriptions,
    links,
    env: {},
    config: parseGatewayConfig({
      routers: { default: { models: ["openai/gpt-5.5"] } },
      link: { plans: ["vercel_token_pass", "anthropic_claude_code"] },
    }),
    fetch,
    ...(vault === undefined ? {} : { vault }),
  });
  return { db, subscriptions, links, approval, fetch };
}

const key = () => randomBytes(32);

test("what Link users connect lives in the operator's store, sealed, and a gateway on a new database serves it again", async () => {
  const operator = operatorStore();
  const keys = [key()];
  const first = await startGateway({ keys, store: operator.store, responses: [jsonResponse({ data: [] })] });
  const { session } = await first.approval.startConnect("vercel_token_pass", null);
  const plan = (await first.approval.completeConnect(null, session, "vck-ada-secret"))!;
  const added = await first.approval.addKey(plan.subject, "openai", "sk-ada-secret");

  // The store holds both, and nothing it holds can be read.
  expect([...operator.rows.keys()].sort()).toEqual([plan.credentialId, added.credentialId].sort());
  expect([...operator.rows.values()].join("\n")).not.toMatch(/vck-ada-secret|sk-ada-secret/);

  // The gateway's database file is lost; the next start has the user's plan and key.
  const second = await startGateway({ keys, store: operator.store });
  expect((await second.approval.subscriptions(plan.subject)).map((entry) => entry.id).sort())
    .toEqual([plan.credentialId, added.credentialId].sort());
  expect(second.subscriptions.get(plan.credentialId)).toMatchObject({ owner: plan.subject, accessToken: "vck-ada-secret" });
  expect(second.links.keys(plan.subject)[0]!.apiKey).toBe("sk-ada-secret");

  // What the user removes leaves the store.
  expect(await second.approval.remove(plan.subject, plan.credentialId)).toBe(true);
  expect([...operator.rows.keys()]).toEqual([added.credentialId]);

  // What the operator deletes from the store is gone from the gateway at its next start.
  operator.rows.delete(added.credentialId);
  const third = await startGateway({ keys, store: operator.store, db: second.db });
  expect(await third.approval.subscriptions(plan.subject)).toEqual([]);
});

test("a plan's refreshed tokens are written to the store, and a store that is down does not fail the request", async () => {
  const operator = operatorStore();
  const keys = [key()];
  const claude = (suffix: string) =>
    jsonResponse({ access_token: `sk-ant-oat01-${suffix}`, refresh_token: `sk-ant-ort01-${suffix}`, expires_in: 60 });
  const gateway = await startGateway({ keys, store: operator.store, responses: [claude("first"), claude("second"), claude("third")] });
  const { session } = await gateway.approval.startConnect("anthropic_claude_code", null);
  const plan = (await gateway.approval.completeConnect(null, session, "pasted-code"))!;

  // The token expires within the refresh margin, so the next use refreshes it.
  const use = async () => await refreshedAccessToken(gateway.subscriptions, gateway.subscriptions.get(plan.credentialId)!, { fetch: gateway.fetch });
  expect(await use()).toBe("sk-ant-oat01-second");
  expect((await startGateway({ keys, store: operator.store })).subscriptions.get(plan.credentialId)!.refreshToken)
    .toBe("sk-ant-ort01-second");

  // The provider already replaced the tokens: the request is served, and the failure is reported.
  operator.failing = true;
  const reported = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await use()).toBe("sk-ant-oat01-third");
    expect(reported).toHaveBeenCalledTimes(1);
  } finally {
    reported.mockRestore();
  }
});

test("a plan or key the store did not take is not connected", async () => {
  const operator = operatorStore();
  const gateway = await startGateway({
    keys: [key()],
    store: operator.store,
    responses: [jsonResponse({ data: [] }), jsonResponse({ data: [] })],
  });
  const added = await gateway.approval.addKey(null, "openai", "sk-ada-first");

  operator.failing = true;
  const { session } = await gateway.approval.startConnect("vercel_token_pass", added.subject);
  await expect(gateway.approval.completeConnect(added.subject, session, "vck-ada-secret")).rejects.toThrow("database is down");
  // Replacing a key the store has leaves the one it has.
  await expect(gateway.approval.addKey(added.subject, "openai", "sk-ada-second")).rejects.toThrow("database is down");
  expect(gateway.subscriptions.linkPlans()).toEqual([]);
  expect(gateway.links.keys(added.subject).map((entry) => entry.apiKey)).toEqual(["sk-ada-first"]);
  // Nor is one removed here that the store still has.
  await expect(gateway.approval.remove(added.subject, added.credentialId)).rejects.toThrow("database is down");
  expect(gateway.links.keys(added.subject)).toHaveLength(1);
});

test("a store turned on takes the Link credentials the gateway's database already has", async () => {
  const keys = [key()];
  const before = await startGateway({ keys, responses: [jsonResponse({ data: [] })] });
  const added = await before.approval.addKey(null, "openai", "sk-ada-secret");

  const operator = operatorStore();
  await startGateway({ keys, store: operator.store, db: before.db });
  expect([...operator.rows.keys()]).toEqual([added.credentialId]);
  expect((await startGateway({ keys, store: operator.store })).links.keys(added.subject)[0]!.apiKey).toBe("sk-ada-secret");
});

// A refresh the store missed is still in the database file, as long as the
// file survives: the next start writes it to the store rather than putting the
// tokens the provider already replaced back in the file.
test("a start gives the store the newer tokens a plan has in the database file", async () => {
  const operator = operatorStore();
  const keys = [key()];
  const claude = (suffix: string) =>
    jsonResponse({ access_token: `sk-ant-oat01-${suffix}`, refresh_token: `sk-ant-ort01-${suffix}`, expires_in: 60 });
  const gateway = await startGateway({ keys, store: operator.store, responses: [claude("first"), claude("second")] });
  const { session } = await gateway.approval.startConnect("anthropic_claude_code", null);
  const plan = (await gateway.approval.completeConnect(null, session, "pasted-code"))!;
  operator.failing = true;
  const reported = spyOn(console, "error").mockImplementation(() => {});
  try {
    await refreshedAccessToken(gateway.subscriptions, gateway.subscriptions.get(plan.credentialId)!, {
      fetch: gateway.fetch,
      now: new Date(Date.now() + 1000),
    });
  } finally {
    reported.mockRestore();
  }

  operator.failing = false;
  const restarted = await startGateway({ keys, store: operator.store, db: gateway.db });
  expect(restarted.subscriptions.get(plan.credentialId)!.refreshToken).toBe("sk-ant-ort01-second");
  expect((await startGateway({ keys, store: operator.store })).subscriptions.get(plan.credentialId)!.refreshToken)
    .toBe("sk-ant-ort01-second");
});

// The documented rotation: new key first, old key after it, one start, then
// the old key is dropped.
test("a start with a new encryption key first seals the store's credentials under it", async () => {
  const operator = operatorStore();
  const [older, newer] = [key(), key()];
  const first = await startGateway({ keys: [older], store: operator.store, responses: [jsonResponse({ data: [] })] });
  const added = await first.approval.addKey(null, "openai", "sk-ada-secret");

  await startGateway({ keys: [newer, older], store: operator.store });
  expect((await startGateway({ keys: [newer], store: operator.store })).links.keys(added.subject)[0]!.apiKey).toBe("sk-ada-secret");
});

test("a store that never answers fails the change instead of leaving it half made", async () => {
  const hung: CredentialStore = { list: async () => [], put: () => new Promise(() => {}), delete: async () => {} };
  const db = new Database(":memory:");
  const box = new SecretBox([key()]);
  const vault = new LinkCredentialVault(hung, box, 20);
  const links = new SqliteLinkStore(db, box);
  const { approval } = selfHostedLink({
    gatewayKeys: ["k"],
    subscriptions: new SubscriptionStore(db, box, vault),
    links,
    env: {},
    config: parseGatewayConfig({ routers: { default: { models: ["openai/gpt-5.5"] } } }),
    fetch: fakeFetch([jsonResponse({ data: [] })]),
    vault,
  });
  await expect(approval.addKey("lu_ada", "openai", "sk-ada-secret")).rejects.toThrow("did not answer within");
  expect(links.keys("lu_ada")).toEqual([]);
});

test("a store that never lists fails the start instead of hanging it", async () => {
  const hung: CredentialStore = { list: () => new Promise(() => {}), put: async () => {}, delete: async () => {} };
  const db = new Database(":memory:");
  const box = new SecretBox([key()]);
  const vault = new LinkCredentialVault(hung, box, 20);
  await expect(vault.load(new SubscriptionStore(db, box, vault), new SqliteLinkStore(db, box))).rejects.toThrow("did not answer within");
});

test("a write that lands after the gateway gave up is undone", async () => {
  const rows = new Map<string, string>();
  const slow: CredentialStore = {
    list: async () => [],
    put: async ({ id, data }) => {
      await Bun.sleep(60);
      rows.set(id, data);
    },
    delete: async (id) => {
      rows.delete(id);
    },
  };
  const db = new Database(":memory:");
  const box = new SecretBox([key()]);
  const vault = new LinkCredentialVault(slow, box, 20);
  const links = new SqliteLinkStore(db, box);
  const { approval } = selfHostedLink({
    gatewayKeys: ["k"],
    subscriptions: new SubscriptionStore(db, box, vault),
    links,
    env: {},
    config: parseGatewayConfig({ routers: { default: { models: ["openai/gpt-5.5"] } } }),
    fetch: fakeFetch([jsonResponse({ data: [] })]),
    vault,
  });
  await expect(approval.addKey("lu_ada", "openai", "sk-ada-secret")).rejects.toThrow("did not answer within");
  await Bun.sleep(120);
  // The store took the write late, and the gateway then removed it again.
  expect([...rows.keys()]).toEqual([]);
});

test("a credential store without an encryption key stops the gateway from starting", async () => {
  await expect(startSelfHostedGateway({ DARI_GATEWAY_KEYS: "k", DARI_GATEWAY_DB: ":memory:" }, { credentialStore: operatorStore().store }))
    .rejects.toThrow("A credential store needs DARI_GATEWAY_ENCRYPTION_KEY");
});
