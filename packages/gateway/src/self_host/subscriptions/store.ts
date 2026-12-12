/**
 * SQLite storage for personal subscription credentials, the conversations
 * each one serves, and pending OAuth flows.
 *
 * With an encryption key (see secret_box.ts) tokens and pending sign-ins are
 * encrypted in the gateway's database file, each bound to its own row.
 * Without one they are PLAINTEXT there: anyone who can read that file can use
 * the connected subscriptions until the provider revokes them, so keep the
 * file on storage only the gateway's operator can read, and treat backups of
 * it as secrets.
 *
 * Choosing a subscription (`selectCredential`), for each provider:
 * - A conversation stays on the subscription it started on, so its prompt
 *   cache stays warm, until that subscription is held or reports at least
 *   SWITCH_AT_UTILIZATION of a window used.
 * - Otherwise it moves to the subscription with headroom whose reported
 *   usage resets soonest, so quota about to reset is spent before fresh
 *   quota. Ties go to the subscription used last, whose cached system prompt
 *   new conversations share, then onward from it in connection order
 *   (`position`). A request with no conversation stays on the subscription
 *   used last.
 * - When every subscription is past the threshold, the least used serves.
 * A hold ends on its own once `unavailable_until` passes; reported usage
 * stops counting once its window resets. A model hold (one model at its own
 * limit) leaves the subscription serving its other models.
 */
import type { Database } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";

import { subscriptionUsageFromWindows, type SubscriptionUsage } from "../../providers/subscription_limits.js";
import type { LinkCredentialVault } from "../credential_store.js";
import { type SecretBox, openWithoutKey } from "../secret_box.js";
import type { OAuthTokens, SubscriptionProvider } from "./oauth.js";

// The share of a usage window past which conversations leave a subscription
// at their next turn, before the provider starts refusing requests.
export const SWITCH_AT_UTILIZATION = 0.95;

// A conversation idle this long is forgotten; its next turn starts over.
const CONVERSATION_PIN_TTL_MS = 7 * 24 * 60 * 60_000;

export type SubscriptionCredential = {
  id: string;
  provider: SubscriptionProvider;
  // Stable env-var-style handle the CLI addresses a subscription by.
  name: string;
  // The user's own name for the subscription.
  label: string | null;
  accountEmail: string | null;
  accountId: string | null;
  // The Dari Link user who connected the plan on the approval page; null for
  // the gateway owner's own plans, which alone serve the gateway's keys.
  owner: string | null;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  // Monotonic counter incremented on every token write, for compare-and-swap refresh.
  tokenVersion: number;
  unavailableUntil: Date | null;
  unavailableReason: string | null;
  // The provider refused the refresh token: the sign-in is gone until the
  // user signs in again, which a hold does not say, since it ends on its own.
  // The reason the refusal's hold gave, to tell that hold from a usage limit's.
  signInRefused: string | null;
  // Models at their own usage limit on this plan, including expired holds.
  modelHolds: SubscriptionModelHold[];
  // The last usage a response reported, and when.
  usage: (SubscriptionUsage & { observedAt: Date }) | null;
  position: number;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
};

/**
 * What of a Link user's plan a credential store keeps: enough to serve it
 * again. Holds, reported usage, and the conversations it serves are learned
 * again from the provider.
 */
export type SavedPlan = Pick<
  SubscriptionCredential,
  | "id" | "provider" | "name" | "label" | "accountEmail" | "accountId" | "owner"
  | "accessToken" | "refreshToken" | "expiresAt" | "position" | "createdAt" | "updatedAt"
>;

export type SubscriptionModelHold = {
  model: string;
  until: Date;
  reason: string;
};

export type PendingOAuthSession = {
  token: string;
  provider: SubscriptionProvider;
  flow: Record<string, string>;
  // The subscription this flow reconnects; null connects another one.
  credentialName: string | null;
  // The Dari Link user connecting the plan; null for the gateway owner.
  owner: string | null;
  expiresAt: Date;
};

/**
 * A plan's name, as Activity shows the request it served: the user's label,
 * else its account's email; none when it has neither.
 */
export function planAccount(plan: Pick<SubscriptionCredential, "label" | "accountEmail">): { account?: string } {
  const account = plan.label ?? plan.accountEmail;
  return account ? { account } : {};
}

/** The parts of a plan that say which provider account it is. */
export type AccountRef = {
  provider: SubscriptionProvider;
  accountId: string | null;
  accountEmail: string | null;
};

/** Connecting an account the same user already has connected on this computer. */
export class SubscriptionAccountConnectedError extends Error {
  // The plan on this gateway that already holds the account.
  constructor(message: string, readonly existing: SubscriptionCredential) {
    super(message);
  }
}

/**
 * Whether two plans are the same provider account: by account id when both
 * carry one, otherwise by email (Claude Code sign-ins carry only an email).
 */
export function sameConnectedAccount(a: AccountRef, b: AccountRef): boolean {
  if (a.provider !== b.provider) return false;
  if (a.accountId !== null && b.accountId !== null) return a.accountId === b.accountId;
  return a.accountEmail !== null && b.accountEmail !== null
    && a.accountEmail.toLowerCase() === b.accountEmail.toLowerCase();
}

const PROVIDER_LABELS: Record<SubscriptionProvider, string> = {
  anthropic_claude_code: "Claude",
  openai_codex: "ChatGPT",
  meta_muse: "Muse Code",
  opencode_go: "OpenCode Go",
  xai_grok: "Grok",
  vercel_token_pass: "Vercel Token Pass",
};

function connectedAccountMessage(plan: SubscriptionCredential): string {
  return `This ${PROVIDER_LABELS[plan.provider]} account is already connected on This Computer as ${plan.name}. Disconnect it first.`;
}

const BASE_NAMES: Record<SubscriptionProvider, string> = {
  anthropic_claude_code: "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN",
  openai_codex: "OPENAI_CODEX_OAUTH_TOKEN",
  meta_muse: "META_MUSE_OAUTH_TOKEN",
  opencode_go: "OPENCODE_GO_OAUTH_TOKEN",
  xai_grok: "XAI_GROK_OAUTH_TOKEN",
  vercel_token_pass: "VERCEL_TOKEN_PASS_API_KEY",
};

type CredentialRow = {
  id: string;
  provider: SubscriptionProvider;
  name: string;
  label: string | null;
  account_email: string | null;
  account_id: string | null;
  owner: string | null;
  access_token: string;
  refresh_token: string;
  expires_at: number;
  unavailable_until: number | null;
  unavailable_reason: string | null;
  sign_in_refused: string | null;
  usage_utilization: number | null;
  usage_resets_at: number | null;
  usage_observed_at: number | null;
  usage_windows: string | null;
  model_holds: string | null;
  position: number;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  token_version: number;
};

// Columns added after the table first shipped; existing databases gain them
// on open.
const ADDED_COLUMNS = {
  sign_in_refused: "TEXT",
  usage_utilization: "REAL",
  usage_resets_at: "INTEGER",
  usage_observed_at: "INTEGER",
  usage_windows: "TEXT",
  model_holds: "TEXT",
  owner: "TEXT",
  private: "INTEGER", // read once, by clearLegacyPrivate
  auto_redeem_resets: "INTEGER", // no longer read; resets follow each model's sources
  token_version: "INTEGER NOT NULL DEFAULT 1",
} as const;

type SessionRow = {
  token: string;
  provider: SubscriptionProvider;
  flow_json: string;
  credential_name: string | null;
  owner: string | null;
  expires_at: number;
};

export class SubscriptionStore {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox | null = null,
    // Where Link users' plans are kept besides this database, when the
    // gateway has a credential store.
    private readonly vault: Pick<LinkCredentialVault, "saveRefreshed"> | null = null,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS subscription_credentials (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      name TEXT NOT NULL UNIQUE,
      label TEXT,
      account_email TEXT,
      account_id TEXT,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      unavailable_until INTEGER,
      unavailable_reason TEXT,
      usage_utilization REAL,
      usage_resets_at INTEGER,
      usage_observed_at INTEGER,
      usage_windows TEXT,
      model_holds TEXT,
      owner TEXT,
      private INTEGER,
      auto_redeem_resets INTEGER,
      position INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_used_at INTEGER,
      token_version INTEGER NOT NULL DEFAULT 1
    )`);
    const columns = new Set(
      db.query<{ name: string }, []>("PRAGMA table_info(subscription_credentials)").all().map((column) => column.name),
    );
    for (const [column, type] of Object.entries(ADDED_COLUMNS)) {
      if (!columns.has(column)) db.run(`ALTER TABLE subscription_credentials ADD COLUMN ${column} ${type}`);
    }
    db.run(`CREATE TABLE IF NOT EXISTS subscription_conversation_pins (
      conversation_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      credential_id TEXT NOT NULL,
      used_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, provider)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS subscription_oauth_sessions (
      token TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      flow_json TEXT NOT NULL,
      credential_name TEXT,
      owner TEXT,
      expires_at INTEGER NOT NULL
    )`);
    const sessionColumns = new Set(
      db.query<{ name: string }, []>("PRAGMA table_info(subscription_oauth_sessions)").all().map((column) => column.name),
    );
    if (!sessionColumns.has("owner")) db.run("ALTER TABLE subscription_oauth_sessions ADD COLUMN owner TEXT");
    // Shared with private mode (private_mode.ts).
    db.run("CREATE TABLE IF NOT EXISTS gateway_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.encryptStored();
  }

  /**
   * This gateway's own id for Sign in with ChatGPT (`ext_agent_host_id`):
   * opaque, made on first use, and the same for every later sign-in.
   */
  agentHostId(): string {
    this.db.run("INSERT OR IGNORE INTO gateway_settings (key, value) VALUES ('chatgpt_agent_host_id', ?)", [
      `urn:uuid:${randomUUID()}`,
    ]);
    return this.db
      .query<{ value: string }, []>("SELECT value FROM gateway_settings WHERE key = 'chatgpt_agent_host_id'")
      .get()!.value;
  }

  /** Whether stored tokens are encrypted. */
  get encrypted(): boolean {
    return this.box !== null;
  }

  // Seal what was stored before encryption was turned on, or under a key that
  // no longer encrypts.
  private encryptStored(): void {
    const box = this.box;
    if (box === null) return;
    this.db.transaction(() => {
      const credentials = this.db
        .query<Pick<CredentialRow, "id" | "access_token" | "refresh_token">, []>(
          "SELECT id, access_token, refresh_token FROM subscription_credentials",
        )
        .all();
      for (const row of credentials) {
        if (box.current(row.access_token) && box.current(row.refresh_token)) continue;
        this.db.run("UPDATE subscription_credentials SET access_token = ?, refresh_token = ? WHERE id = ?", [
          box.seal(box.adopt(row.access_token, tokenPlace(row.id, "access_token")), tokenPlace(row.id, "access_token")),
          box.seal(box.adopt(row.refresh_token, tokenPlace(row.id, "refresh_token")), tokenPlace(row.id, "refresh_token")),
          row.id,
        ]);
      }
      const sessions = this.db
        .query<Pick<SessionRow, "token" | "flow_json">, []>("SELECT token, flow_json FROM subscription_oauth_sessions")
        .all();
      for (const row of sessions) {
        if (box.current(row.flow_json)) continue;
        this.db.run("UPDATE subscription_oauth_sessions SET flow_json = ? WHERE token = ?", [
          box.seal(box.adopt(row.flow_json, flowPlace(row.token)), flowPlace(row.token)),
          row.token,
        ]);
      }
    })();
  }

  private seal(value: string, place: string): string {
    return this.box === null ? value : this.box.seal(value, place);
  }

  private open(stored: string, place: string): string {
    return this.box === null ? openWithoutKey(stored) : this.box.open(stored, place);
  }

  private credential(row: CredentialRow): SubscriptionCredential {
    return credentialFromRow({
      ...row,
      access_token: this.open(row.access_token, tokenPlace(row.id, "access_token")),
      refresh_token: this.open(row.refresh_token, tokenPlace(row.id, "refresh_token")),
    });
  }

  /** The gateway owner's subscriptions, grouped by provider, in connection order. */
  list(provider?: SubscriptionProvider): SubscriptionCredential[] {
    return this.every(provider).filter((credential) => credential.owner === null);
  }

  /** The subscriptions a Dari Link user connected. */
  owned(owner: string): SubscriptionCredential[] {
    return this.every().filter((credential) => credential.owner === owner);
  }

  /** Every subscription a Dari Link user connected. */
  linkPlans(): SubscriptionCredential[] {
    return this.every().filter((credential) => credential.owner !== null);
  }

  /**
   * Whether this database has started with a credential store before
   * (`markCredentialStoreUsed`).
   */
  credentialStoreUsed(): boolean {
    return this.db.query("SELECT 1 FROM gateway_settings WHERE key = 'credential_store_used'").get() !== null;
  }

  markCredentialStoreUsed(): void {
    this.db.run("INSERT OR IGNORE INTO gateway_settings (key, value) VALUES ('credential_store_used', '1')");
  }

  /**
   * Make Link users' plans the ones a credential store holds: a plan it has
   * is stored here, and a Link user's plan it does not have is removed. A
   * plan already here keeps its holds and usage, and its tokens too when they
   * are the newer ones (a refresh the store missed): those plans are returned,
   * for the store to take.
   */
  restoreLinkPlans(plans: readonly SavedPlan[]): SubscriptionCredential[] {
    const newerHere: SubscriptionCredential[] = [];
    this.db.transaction(() => {
      const kept = new Set(plans.map((plan) => plan.id));
      for (const local of this.linkPlans()) {
        if (kept.has(local.id)) continue;
        this.db.run("DELETE FROM subscription_credentials WHERE id = ?", [local.id]);
        this.db.run("DELETE FROM subscription_conversation_pins WHERE credential_id = ?", [local.id]);
      }
      for (const plan of plans) {
        const tokens = [
          this.seal(plan.accessToken, tokenPlace(plan.id, "access_token")),
          this.seal(plan.refreshToken, tokenPlace(plan.id, "refresh_token")),
          plan.expiresAt.getTime(),
        ];
        const local = this.get(plan.id);
        if (local !== null && local.updatedAt > plan.updatedAt) {
          newerHere.push(local);
          continue;
        }
        if (local !== null) {
          this.db.run(
            `UPDATE subscription_credentials SET access_token = ?, refresh_token = ?, expires_at = ?, label = ?,
               account_email = ?, account_id = ?, owner = ?, updated_at = ?, token_version = token_version + 1 WHERE id = ?`,
            [...tokens, plan.label, plan.accountEmail, plan.accountId, plan.owner, plan.updatedAt.getTime(), plan.id],
          );
          continue;
        }
        this.db.run(
          `INSERT INTO subscription_credentials (id, provider, name, label, account_email, account_id, owner,
             access_token, refresh_token, expires_at, position, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            plan.id,
            plan.provider,
            // Its name, unless one of the owner's plans took it since.
            this.freeName(plan.name),
            plan.label,
            plan.accountEmail,
            plan.accountId,
            plan.owner,
            ...tokens,
            plan.position,
            plan.createdAt.getTime(),
            plan.updatedAt.getTime(),
          ],
        );
      }
    })();
    return newerHere;
  }

  /** The subscriptions with these ids, whoever connected them. */
  withIds(ids: ReadonlySet<string>, provider?: SubscriptionProvider): SubscriptionCredential[] {
    return this.every(provider).filter((credential) => ids.has(credential.id));
  }

  private every(provider?: SubscriptionProvider): SubscriptionCredential[] {
    const rows = provider === undefined
      ? this.db.query<CredentialRow, []>("SELECT * FROM subscription_credentials ORDER BY provider, position").all()
      : this.db
        .query<CredentialRow, [string]>("SELECT * FROM subscription_credentials WHERE provider = ? ORDER BY position")
        .all(provider);
    return rows.map((row) => this.credential(row));
  }

  get(id: string): SubscriptionCredential | null {
    const row = this.db.query<CredentialRow, [string]>("SELECT * FROM subscription_credentials WHERE id = ?").get(id);
    return row === null ? null : this.credential(row);
  }

  /**
   * The gateway owner's subscription by name, or a Dari Link user's with
   * `owner`: the owner's endpoints never reach a Link user's plan.
   */
  getByName(name: string, owner: string | null = null): SubscriptionCredential | null {
    const row = this.db
      .query<CredentialRow, [string, string | null]>("SELECT * FROM subscription_credentials WHERE name = ? AND owner IS ?")
      .get(normalizeName(name), owner);
    return row === null ? null : this.credential(row);
  }

  /**
   * The subscription a request without a conversation would use now, or null
   * when none is connected or every one is held: one of the gateway owner's,
   * or with `only` one of those subscription ids, as for a Dari Link grant.
   */
  activeCredential(
    provider: SubscriptionProvider,
    now = new Date(),
    only?: ReadonlySet<string>,
  ): SubscriptionCredential | null {
    return this.selectCredential(provider, undefined, now, only);
  }

  /**
   * The subscription that serves a conversation's next turn (see the module
   * comment), or null when none is connected or every one is held. A
   * conversation is remembered on the subscription chosen for it. The choice
   * is among the gateway owner's, or with `only` among those subscription ids,
   * as for a Dari Link grant.
   */
  selectCredential(
    provider: SubscriptionProvider,
    conversationId: string | undefined,
    now = new Date(),
    only?: ReadonlySet<string>,
    model?: string,
  ): SubscriptionCredential | null {
    const all = only === undefined ? this.list(provider) : this.withIds(only, provider);
    const available = all.filter((credential) => !isHeld(credential, now)
      && (model === undefined || !activeModelHolds(credential, now).some((hold) => hold.model === model)));
    if (available.length === 0) return null;
    const order = rotationFrom(all, lastUsed(all));
    const withHeadroom = available.filter((credential) => hasHeadroom(credential, now));

    const current = conversationId === undefined
      ? lastUsed(available)
      : this.pinnedCredential(conversationId, provider, available, now);
    let chosen = current !== null && withHeadroom.includes(current) ? current : null;
    if (chosen === null) {
      chosen = withHeadroom.length > 0
        ? [...withHeadroom].sort(soonestResetFirst(now, order))[0]!
        : [...available].sort(leastUsedFirst(now, order))[0]!;
    }
    if (conversationId !== undefined && model === undefined) this.pinConversation(conversationId, provider, chosen.id, now);
    return chosen;
  }

  /** Record the usage a response reported for a subscription. */
  recordUsage(id: string, usage: SubscriptionUsage, now = new Date()): void {
    if (usage.windows.length > 0) {
      // Responses may omit meters belonging to another model family. Only
      // replace matching windows, including explicit resets, and age out the rest.
      const previous = this.get(id)?.usage?.windows ?? [];
      const windows = [...previous.filter((old) => !usage.windows.some((window) =>
        window.minutes === old.minutes && window.modelFamily === old.modelFamily,
      )), ...usage.windows];
      usage = subscriptionUsageFromWindows(windows.map((window) => ({ ...window, used: window.utilization })), now) ?? usage;
    }
    this.db.run(
      `UPDATE subscription_credentials SET usage_utilization = ?, usage_resets_at = ?, usage_observed_at = ?,
         usage_windows = ? WHERE id = ?`,
      [usage.utilization, usage.resetsAt.getTime(), now.getTime(), windowsJson(usage), id],
    );
  }

  // A pin idle past CONVERSATION_PIN_TTL_MS is forgotten: the conversation is
  // assigned like a new one.
  private pinnedCredential(
    conversationId: string,
    provider: SubscriptionProvider,
    available: SubscriptionCredential[],
    now: Date,
  ): SubscriptionCredential | null {
    const row = this.db
      .query<{ credential_id: string }, [string, string, number]>(
        `SELECT credential_id FROM subscription_conversation_pins
         WHERE conversation_id = ? AND provider = ? AND used_at >= ?`,
      )
      .get(conversationId, provider, now.getTime() - CONVERSATION_PIN_TTL_MS);
    return available.find((credential) => credential.id === row?.credential_id) ?? null;
  }

  private pinConversation(conversationId: string, provider: SubscriptionProvider, credentialId: string, now: Date): void {
    this.db.run(
      `INSERT INTO subscription_conversation_pins (conversation_id, provider, credential_id, used_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (conversation_id, provider) DO UPDATE SET credential_id = excluded.credential_id, used_at = excluded.used_at`,
      [conversationId, provider, credentialId, now.getTime()],
    );
    this.db.run("DELETE FROM subscription_conversation_pins WHERE used_at < ?", [now.getTime() - CONVERSATION_PIN_TTL_MS]);
  }

  /**
   * Store tokens from a completed OAuth flow. `reconnectName` replaces that
   * subscription (null when it is not connected) and keeps its place, as long
   * as it is still the same account. Otherwise the sign-in is connected last
   * in order under the first free name. A sign-in refused as a second copy
   * throws `SubscriptionAccountConnectedError`: the same account is already
   * connected for this owner (`owner` is the Dari Link user connecting it;
   * null is the gateway owner).
   */
  connect(
    tokens: OAuthTokens,
    reconnectName: string | null,
    now = new Date(),
    owner: string | null = null,
  ): SubscriptionCredential | null {
    const connected = this.db.transaction(() => {
      const existing = reconnectName !== null ? this.getByName(reconnectName, owner ?? null) : null;
      if (reconnectName !== null && existing?.provider !== tokens.provider) return null;

      if (existing !== null) {
        // Another account must not inherit the previous account's holds,
        // reported usage, or conversations (whose cache is the previous
        // account's). Reconnecting the same account keeps them.
        const sameAccount = sameConnectedAccount(existing, tokens);
        if (!sameAccount) this.refuseSecondCopy(tokens, owner ?? null, existing.id);
        const usage = sameAccount ? existing.usage : null;
        const refusalHold = existing.signInRefused !== null && existing.unavailableReason === existing.signInRefused;
        this.db.run(
          `UPDATE subscription_credentials SET access_token = ?, refresh_token = ?, expires_at = ?,
             account_id = ?, account_email = ?, unavailable_until = ?, unavailable_reason = ?, sign_in_refused = NULL,
             usage_utilization = ?, usage_resets_at = ?, usage_observed_at = ?, usage_windows = ?, model_holds = ?,
             updated_at = ?, token_version = token_version + 1
           WHERE id = ?`,
          [
            this.seal(tokens.accessToken, tokenPlace(existing.id, "access_token")),
            this.seal(tokens.refreshToken, tokenPlace(existing.id, "refresh_token")),
            tokens.expiresAt.getTime(),
            tokens.accountId,
            tokens.accountEmail,
            // Signing in again ends a refused sign-in's hold, but not a usage limit's.
            sameAccount && !refusalHold ? existing.unavailableUntil?.getTime() ?? null : null,
            sameAccount && !refusalHold ? existing.unavailableReason : null,
            usage?.utilization ?? null,
            usage?.resetsAt.getTime() ?? null,
            usage?.observedAt.getTime() ?? null,
            usage === null ? null : windowsJson(usage),
            sameAccount ? modelHoldsJson(existing.modelHolds) : null,
            now.getTime(),
            existing.id,
          ],
        );
        if (!sameAccount) {
          this.db.run("DELETE FROM subscription_conversation_pins WHERE credential_id = ?", [existing.id]);
        }
        return this.get(existing.id);
      }

      this.refuseSecondCopy(tokens, owner ?? null, null);
      const id = `cred_${randomUUID().replaceAll("-", "")}`;
      const position = this.db
        .query<{ next: number }, []>("SELECT COALESCE(MAX(position), 0) + 1 AS next FROM subscription_credentials")
        .get()!.next;
      this.db.run(
        `INSERT INTO subscription_credentials (id, provider, name, account_email, account_id, owner,
           access_token, refresh_token, expires_at, position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          tokens.provider,
          this.freeName(BASE_NAMES[tokens.provider]),
          tokens.accountEmail,
          tokens.accountId,
          owner,
          this.seal(tokens.accessToken, tokenPlace(id, "access_token")),
          this.seal(tokens.refreshToken, tokenPlace(id, "refresh_token")),
          tokens.expiresAt.getTime(),
          position,
          now.getTime(),
          now.getTime(),
        ],
      );
      return this.get(id);
    })();
    return connected;
  }

  // Throws when the owner's other plans already hold this account.
  // `exceptId` is the plan being reconnected, which may not be a copy.
  private refuseSecondCopy(tokens: AccountRef, owner: string | null, exceptId: string | null): void {
    const local = this.every(tokens.provider).find((credential) =>
      credential.owner === owner && credential.id !== exceptId && sameConnectedAccount(credential, tokens));
    if (local !== undefined) throw new SubscriptionAccountConnectedError(connectedAccountMessage(local), local);
  }

  /**
   * Persist refreshed tokens, a Link user's in the gateway's credential store
   * too. Keeps the stored account id when the refresh carries none.
   */
  async updateTokens(id: string, tokens: OAuthTokens, now = new Date()): Promise<void> {
    this.db.run(
      `UPDATE subscription_credentials SET access_token = ?, refresh_token = ?, expires_at = ?,
         account_id = COALESCE(?, account_id), sign_in_refused = NULL, updated_at = ?, token_version = token_version + 1 WHERE id = ?`,
      [
        this.seal(tokens.accessToken, tokenPlace(id, "access_token")),
        this.seal(tokens.refreshToken, tokenPlace(id, "refresh_token")),
        tokens.expiresAt.getTime(),
        tokens.accountId,
        now.getTime(),
        id,
      ],
    );
    const plan = this.vault === null ? null : this.get(id);
    if (plan !== null && plan.owner !== null) await this.vault!.saveRefreshed(plan);
  }

  /**
   * Atomically persist refreshed tokens only when `token_version` still equals
   * `expectedVersion`, bumping `token_version` in the same SQL UPDATE. Returns
   * true if the swap committed, false if another refresh won the race.
   */
  async compareAndSwapTokens(
    id: string,
    expectedVersion: number,
    tokens: OAuthTokens,
    now = new Date(),
  ): Promise<boolean> {
    const changed = this.db.run(
      `UPDATE subscription_credentials
       SET access_token = ?, refresh_token = ?, expires_at = ?,
           account_id = COALESCE(?, account_id), sign_in_refused = NULL, updated_at = ?,
           token_version = token_version + 1
       WHERE id = ? AND token_version = ?`,
      [
        this.seal(tokens.accessToken, tokenPlace(id, "access_token")),
        this.seal(tokens.refreshToken, tokenPlace(id, "refresh_token")),
        tokens.expiresAt.getTime(),
        tokens.accountId,
        now.getTime(),
        id,
        expectedVersion,
      ],
    ).changes;
    if (changed === 0) return false;
    const plan = this.vault === null ? null : this.get(id);
    if (plan !== null && plan.owner !== null) await this.vault!.saveRefreshed(plan);
    return true;
  }

  /**
   * Treat a plan's access token as expired, so its next use refreshes it: the
   * provider refused the token before its stored expiry. Null when the plan
   * is not connected.
   */
  expireAccessToken(id: string): SubscriptionCredential | null {
    this.db.run("UPDATE subscription_credentials SET expires_at = 0 WHERE id = ?", [id]);
    return this.get(id);
  }

  touch(id: string, now = new Date()): void {
    this.db.run("UPDATE subscription_credentials SET last_used_at = ? WHERE id = ?", [now.getTime(), id]);
  }

  /** An empty label clears it. Null when the subscription is not connected. */
  rename(name: string, label: string | null, now = new Date()): SubscriptionCredential | null {
    const normalized = label?.trim() || null;
    if (normalized !== null && normalized.length > 120) {
      throw new RangeError("Subscription name must be at most 120 characters.");
    }
    const credential = this.getByName(name);
    if (credential === null) return null;
    this.db.run("UPDATE subscription_credentials SET label = ?, updated_at = ? WHERE id = ?", [
      normalized,
      now.getTime(),
      credential.id,
    ]);
    return this.get(credential.id);
  }

  /**
   * Clear the marks of plans connected as private, before private mode
   * replaced them; true when any was marked.
   */
  clearLegacyPrivate(): boolean {
    return this.db.run("UPDATE subscription_credentials SET private = NULL WHERE private = 1").changes > 0;
  }

  /** Remove a subscription. Returns what was removed, or null when it was not connected. */
  disconnect(name: string, owner: string | null = null): SubscriptionCredential | null {
    const credential = this.getByName(name, owner);
    if (credential === null) return null;
    this.db.run("DELETE FROM subscription_credentials WHERE id = ?", [credential.id]);
    this.db.run("DELETE FROM subscription_conversation_pins WHERE credential_id = ?", [credential.id]);
    return credential;
  }

  /**
   * Hold an exhausted subscription until its reset. A hold only grows: a later
   * report with an earlier reset never shortens a longer one. Returns whether
   * a subscription for the same provider is available now.
   */
  markUnavailable(id: string, until: Date, reason: string, now = new Date()): boolean {
    const credential = this.get(id);
    if (credential === null) return false;
    if (!isHeld(credential, now) || until > credential.unavailableUntil!) {
      this.db.run(
        "UPDATE subscription_credentials SET unavailable_until = ?, unavailable_reason = ?, updated_at = ? WHERE id = ?",
        [until.getTime(), reason, now.getTime(), id],
      );
    }
    return this.activeCredential(credential.provider, now) !== null;
  }

  /**
   * The provider refused this subscription's refresh token: hold it as
   * `markUnavailable` does, and remember that its sign-in is gone. That lasts
   * past the hold, until the plan is signed in again or a refresh works.
   */
  markSignInRefused(id: string, until: Date, reason: string, now = new Date()): boolean {
    const available = this.markUnavailable(id, until, reason, now);
    this.db.run("UPDATE subscription_credentials SET sign_in_refused = ? WHERE id = ?", [reason, id]);
    return available;
  }

  /**
   * Hold one model at its own usage limit on a subscription, which keeps
   * serving its other models. A hold only grows, like the plan's. Returns
   * whether the subscription is connected.
   */
  holdModel(id: string, model: string, until: Date, reason: string, now = new Date()): boolean {
    const credential = this.get(id);
    if (credential === null) return false;
    const current = activeModelHolds(credential, now);
    const existing = current.find((hold) => hold.model === model);
    if (existing === undefined || until > existing.until) {
      const holds = [...current.filter((hold) => hold.model !== model), { model, until, reason }];
      this.db.run("UPDATE subscription_credentials SET model_holds = ?, updated_at = ? WHERE id = ?", [
        modelHoldsJson(holds),
        now.getTime(),
        id,
      ]);
    }
    return true;
  }

  /** Clear a subscription's usage-limit holds (a Dari Link user's with `owner`). Null when it is not connected. */
  markAvailable(name: string, now = new Date(), owner: string | null = null): SubscriptionCredential | null {
    const credential = this.getByName(name, owner);
    if (credential === null) return null;
    this.db.run(
      `UPDATE subscription_credentials SET unavailable_until = NULL, unavailable_reason = NULL, model_holds = NULL,
         updated_at = ? WHERE id = ?`,
      [now.getTime(), credential.id],
    );
    return this.get(credential.id);
  }

  createSession(
    session: Omit<PendingOAuthSession, "token">,
    now = new Date(),
  ): PendingOAuthSession {
    const token = randomBytes(32).toString("base64url");
    this.db.run("DELETE FROM subscription_oauth_sessions WHERE expires_at <= ?", [now.getTime()]);
    this.db.run(
      `INSERT INTO subscription_oauth_sessions (token, provider, flow_json, credential_name, owner, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        token,
        session.provider,
        this.seal(JSON.stringify(session.flow), flowPlace(token)),
        session.credentialName,
        session.owner,
        session.expiresAt.getTime(),
      ],
    );
    return { token, ...session };
  }

  /** A pending session, including an expired one so callers can say it expired. */
  getSession(token: string): PendingOAuthSession | null {
    const row = this.db
      .query<SessionRow, [string]>("SELECT * FROM subscription_oauth_sessions WHERE token = ?")
      .get(token);
    if (row === null) return null;
    return {
      token: row.token,
      provider: row.provider,
      flow: JSON.parse(this.open(row.flow_json, flowPlace(row.token))) as Record<string, string>,
      credentialName: row.credential_name,
      owner: row.owner,
      expiresAt: new Date(row.expires_at),
    };
  }

  deleteSession(token: string): void {
    this.db.run("DELETE FROM subscription_oauth_sessions WHERE token = ?", [token]);
  }

  private freeName(base: string): string {
    let name = base;
    const taken = (candidate: string) =>
      this.db.query("SELECT 1 FROM subscription_credentials WHERE name = ?").get(normalizeName(candidate)) !== null;
    for (let index = 2; taken(name); index += 1) name = `${base}_${index}`;
    return name;
  }
}

export function isHeld(credential: SubscriptionCredential, now: Date): boolean {
  return credential.unavailableUntil !== null && credential.unavailableUntil > now;
}

/** The models held at their own limit on a subscription now, by model. */
export function activeModelHolds(credential: SubscriptionCredential, now: Date): SubscriptionModelHold[] {
  return credential.modelHolds
    .filter((hold) => hold.until > now)
    .sort((a, b) => a.model.localeCompare(b.model));
}

/** The usage a subscription last reported, while its window has not reset. */
/**
 * The last reported usage of every window that has not reset. A short window
 * resetting leaves the longer ones in force, so the binding window is the
 * most used of those still running.
 */
export function currentUsage(credential: SubscriptionCredential, now: Date): SubscriptionUsage | null {
  const usage = credential.usage;
  if (usage === null) return null;
  // Usage recorded before per-window reports has only the binding window.
  if (usage.windows.length === 0) return usage.resetsAt > now ? usage : null;
  return subscriptionUsageFromWindows(usage.windows.map((window) => ({ ...window, used: window.utilization })), now);
}

function hasHeadroom(credential: SubscriptionCredential, now: Date): boolean {
  return (currentUsage(credential, now)?.utilization ?? 0) < SWITCH_AT_UTILIZATION;
}

function lastUsed(credentials: SubscriptionCredential[]): SubscriptionCredential | null {
  let latest: SubscriptionCredential | null = null;
  for (const credential of credentials) {
    if (credential.lastUsedAt !== null && (latest === null || credential.lastUsedAt > latest.lastUsedAt!)) {
      latest = credential;
    }
  }
  return latest;
}

// Each credential's rank in connection order starting at `anchor` (the one
// used last), wrapping past the end; without an anchor, connection order.
function rotationFrom(all: SubscriptionCredential[], anchor: SubscriptionCredential | null): Map<string, number> {
  const start = anchor === null ? 0 : all.indexOf(anchor);
  return new Map(all.map((credential, index) => [credential.id, (index - start + all.length) % all.length]));
}

// Spend quota about to reset first; a subscription with no current usage
// report (fresh, or its window reset) comes after, then rotation order.
function soonestResetFirst(now: Date, order: Map<string, number>) {
  const sharedReset = (credential: SubscriptionCredential): number => {
    const usage = currentUsage(credential, now);
    if (usage === null) return Infinity;
    if (usage.windows.length === 0) return usage.resetsAt.getTime();
    const binding = usage.windows.filter((window) => window.modelFamily === undefined)
      .reduce<SubscriptionUsage["windows"][number] | null>(
        (most, window) => most === null || window.utilization > most.utilization ? window : most, null,
      );
    return binding?.resetsAt.getTime() ?? Infinity;
  };
  return (a: SubscriptionCredential, b: SubscriptionCredential): number => {
    const resetA = sharedReset(a);
    const resetB = sharedReset(b);
    return resetA - resetB || order.get(a.id)! - order.get(b.id)!;
  };
}

function leastUsedFirst(now: Date, order: Map<string, number>) {
  return (a: SubscriptionCredential, b: SubscriptionCredential): number =>
    (currentUsage(a, now)?.utilization ?? 0) - (currentUsage(b, now)?.utilization ?? 0)
    || order.get(a.id)! - order.get(b.id)!;
}

/** Subscription names are env-var-style identifiers; matching is case-insensitive. */
export function normalizeName(name: string): string {
  return name.trim().toUpperCase();
}

// Where a stored secret belongs, which its encryption is bound to.
function tokenPlace(id: string, column: "access_token" | "refresh_token"): string {
  return `subscription_credentials:${id}:${column}`;
}

function flowPlace(token: string): string {
  return `subscription_oauth_sessions:${token}:flow_json`;
}

function credentialFromRow(row: CredentialRow): SubscriptionCredential {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    label: row.label,
    accountEmail: row.account_email,
    accountId: row.account_id,
    owner: row.owner,
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    expiresAt: new Date(row.expires_at),
    tokenVersion: row.token_version ?? 1,
    unavailableUntil: row.unavailable_until === null ? null : new Date(row.unavailable_until),
    unavailableReason: row.unavailable_reason,
    signInRefused: row.sign_in_refused,
    usage: row.usage_utilization === null || row.usage_resets_at === null || row.usage_observed_at === null
      ? null
      : {
        utilization: row.usage_utilization,
        resetsAt: new Date(row.usage_resets_at),
        observedAt: new Date(row.usage_observed_at),
        windows: parseWindows(row.usage_windows),
      },
    modelHolds: parseModelHolds(row.model_holds),
    position: row.position,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at),
  };
}

function windowsJson(usage: SubscriptionUsage): string {
  return JSON.stringify(usage.windows.map((window) => ({ ...window, resetsAt: window.resetsAt.getTime() })));
}

function modelHoldsJson(holds: SubscriptionModelHold[]): string | null {
  if (holds.length === 0) return null;
  return JSON.stringify(holds.map((hold) => ({ ...hold, until: hold.until.getTime() })));
}

function parseModelHolds(value: string | null): SubscriptionModelHold[] {
  if (value === null) return [];
  return (JSON.parse(value) as Array<{ model: string; until: number; reason: string }>)
    .map((hold) => ({ ...hold, until: new Date(hold.until) }));
}

// Rows recorded before windows were stored have none.
function parseWindows(value: string | null): SubscriptionUsage["windows"] {
  if (value === null) return [];
  return (JSON.parse(value) as Array<Omit<SubscriptionUsage["windows"][number], "resetsAt"> & { resetsAt: number }>)
    .map((window) => ({ ...window, resetsAt: new Date(window.resetsAt) }));
}
