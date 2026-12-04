/**
 * A gateway operator's own storage for what its Dari Link users connect: their
 * plan sign-ins and API keys. Pass one to `startSelfHostedGateway` to keep
 * them in any database or secret manager instead of only the gateway's
 * database file.
 *
 * The store is where they live. At start the gateway reads every credential
 * from it into its database file, which it serves from, and drops any Link
 * credential there the store no longer has. From then on each change is
 * written to the store as it happens: a new plan or key, a plan's refreshed
 * tokens, a removal. The first time a database file starts with a store, the
 * Link credentials the file already holds are copied into it first, so
 * turning a store on moves them.
 *
 * `data` is opaque: JSON sealed under `DARI_GATEWAY_ENCRYPTION_KEY` (see
 * secret_box.ts) and bound to its id, so the store only ever holds
 * ciphertext. One gateway process uses a store at a time.
 */
import type { LinkApiKey, SqliteLinkStore } from "../link/sqlite_store.js";
import type { SecretBox } from "./secret_box.js";
import type { SavedPlan, SubscriptionCredential, SubscriptionStore } from "./subscriptions/store.js";

export type StoredCredential = { id: string; data: string };

export type CredentialStore = {
  /** Every stored credential. */
  list(): Promise<StoredCredential[]>;
  /** Store a credential, replacing the one with its id. */
  put(credential: StoredCredential): Promise<void>;
  /** Delete the credential with this id. Deleting one that is not stored is not an error. */
  delete(id: string): Promise<void>;
};

// A plan and a key as they are stored, with times in epoch milliseconds.
type StoredPlan = { kind: "plan" } & Omit<SavedPlan, "expiresAt" | "createdAt" | "updatedAt">
  & { expiresAt: number; createdAt: number; updatedAt: number };

type StoredKey = { kind: "key"; id: string; subject: string; provider: string; apiKey: string; createdAt: number };

// How many times a plan's refreshed tokens are written before giving up.
const REFRESH_SAVE_TRIES = 3;
// How long a call to the operator's store may take before it counts as failed.
const STORE_TIMEOUT_MS = 15_000;

function planRecord(plan: SubscriptionCredential): StoredPlan {
  return {
    kind: "plan",
    id: plan.id,
    provider: plan.provider,
    name: plan.name,
    label: plan.label,
    accountEmail: plan.accountEmail,
    accountId: plan.accountId,
    owner: plan.owner,
    accessToken: plan.accessToken,
    refreshToken: plan.refreshToken,
    position: plan.position,
    expiresAt: plan.expiresAt.getTime(),
    createdAt: plan.createdAt.getTime(),
    updatedAt: plan.updatedAt.getTime(),
  };
}

function keyRecord(key: LinkApiKey): StoredKey {
  return {
    kind: "key",
    id: key.id,
    subject: key.subject,
    provider: key.provider,
    apiKey: key.apiKey,
    createdAt: key.createdAt.getTime(),
  };
}

/** Link users' plans and keys, kept in the operator's credential store. */
export class LinkCredentialVault {
  constructor(
    private readonly store: CredentialStore,
    private readonly box: SecretBox,
    private readonly timeoutMs = STORE_TIMEOUT_MS,
  ) {}

  // A call that never answers fails like one that errors, so a change is
  // never left half made while a user waits. It may still land afterwards, so
  // `undo` then puts the store back as the failed change leaves the gateway.
  private timed<T>(call: () => Promise<T>, undo?: () => Promise<void>): Promise<T> {
    const pending = call();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (undo !== undefined) {
          void pending.then(undo).catch((error: unknown) => {
            console.error("dari-gateway could not undo a credential store write that finished late", error instanceof Error ? error.message : String(error));
          });
        }
        reject(new Error(`The credential store did not answer within ${this.timeoutMs / 1000} seconds.`));
      }, this.timeoutMs);
    });
    return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
  }

  private put(record: StoredPlan | StoredKey, undo?: () => Promise<void>): Promise<void> {
    const data = this.box.seal(JSON.stringify(record), place(record.id));
    return this.timed(() => this.store.put({ id: record.id, data }), undo);
  }

  private delete(id: string, undo?: () => Promise<void>): Promise<void> {
    return this.timed(() => this.store.delete(id), undo);
  }

  /** Store a Link user's plan as it now stands. */
  async savePlan(plan: SubscriptionCredential): Promise<void> {
    await this.put(planRecord(plan));
  }

  /** Store a plan just connected; one that fails is not left in the store. */
  async addPlan(plan: SubscriptionCredential): Promise<void> {
    await this.put(planRecord(plan), () => this.delete(plan.id));
  }

  /**
   * Store a plan's refreshed tokens. The provider has already replaced the
   * old ones, and the database file has the new ones, so a store that fails
   * does not fail the request: it is tried again, then reported.
   */
  async saveRefreshed(plan: SubscriptionCredential): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.savePlan(plan);
      } catch (error) {
        if (attempt < REFRESH_SAVE_TRIES) continue;
        console.error(
          "dari-gateway could not write a plan's refreshed tokens to the credential store; if the gateway's database file is lost before the next refresh, its user must connect the plan again",
          JSON.stringify({ credential_id: plan.id, error: error instanceof Error ? error.message : String(error) }),
        );
        return;
      }
    }
  }

  /**
   * Store a Link user's API key as it now stands. With `previous` (the key it
   * replaces, or null for a new one), a write that fails is not left in the
   * store.
   */
  async saveKey(key: LinkApiKey, previous?: LinkApiKey | null): Promise<void> {
    const undo = previous === undefined
      ? undefined
      : previous === null ? () => this.delete(key.id) : () => this.put(keyRecord(previous));
    await this.put(keyRecord(key), undo);
  }

  /** Remove a plan or key; a removal that fails is not left done in the store. */
  async remove(credential: SubscriptionCredential | LinkApiKey): Promise<void> {
    const record = "provider" in credential && "apiKey" in credential ? keyRecord(credential) : planRecord(credential as SubscriptionCredential);
    await this.delete(credential.id, () => this.put(record));
  }

  /** Bring the gateway's database and the store in line at start (see the module comment). */
  async load(subscriptions: SubscriptionStore, links: SqliteLinkStore): Promise<void> {
    if (!subscriptions.credentialStoreUsed()) {
      const stored = new Set((await this.timed(() => this.store.list())).map((credential) => credential.id));
      for (const plan of subscriptions.linkPlans()) if (!stored.has(plan.id)) await this.savePlan(plan);
      for (const key of links.allKeys()) if (!stored.has(key.id)) await this.saveKey(key);
      subscriptions.markCredentialStoreUsed();
    }
    const stored = await this.timed(() => this.store.list());
    const records = stored.map(({ id, data }) => JSON.parse(this.box.open(data, place(id))) as StoredPlan | StoredKey);
    const before = subscriptions.linkPlans().length;
    const newerHere = subscriptions.restoreLinkPlans(records.flatMap((record) => record.kind === "plan" ? [{
      ...record,
      expiresAt: new Date(record.expiresAt),
      createdAt: new Date(record.createdAt),
      updatedAt: new Date(record.updatedAt),
    }] : []));
    const dropped = before - subscriptions.linkPlans().length;
    if (dropped > 0) {
      console.warn(`dari-gateway removed ${dropped} Link user plan(s) its credential store does not hold; check that it is the right store`);
    }
    links.restoreKeys(records.flatMap((record) => record.kind === "key" ? [{ ...record, createdAt: new Date(record.createdAt) }] : []));
    for (const plan of newerHere) await this.savePlan(plan);
    // Seal again what an encryption key that no longer encrypts sealed.
    const saved = new Set(newerHere.map((plan) => plan.id));
    for (const [index, { id, data }] of stored.entries()) {
      if (!saved.has(id) && !this.box.current(data)) await this.put(records[index]!);
    }
  }
}

// Where a stored credential belongs, which its encryption is bound to.
function place(id: string): string {
  return `credential_store:${id}`;
}
