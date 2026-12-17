/**
 * The self-hosted gateway's Dari Link storage, in SQLite: registered apps, the
 * grants users approve for them, each grant's tokens and usage, and the API
 * keys users add. A grant names the subscriptions it may use. The rules over
 * these tables are link/service.ts and link/grants.ts.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { type SecretBox, openWithoutKey } from "../self_host/secret_box.js";
import type { LinkBudget, LinkKind, LinkLimit, LinkUsageQuery } from "./contracts.js";
import { subscriptionUsageFromWindows, type SubscriptionUsage } from "../providers/subscription_limits.js";
import type { SubscriptionModelHold } from "../self_host/subscriptions/store.js";
import type { BudgetUse, LinkTokenCounts } from "./budget.js";
import type { LinkCredentialEntry, LinkCredentialMap } from "./credentials.js";
import {
  type LinkAppRecord,
  type LinkPin,
  type LinkRevoker,
  type LinkTokenIssue,
  type LinkTokenKind,
  type LinkTokenRecord,
  type LinkUsageRecord,
  KEEP_MODES,
  linkHash,
  storedInference,
  storedKeepModes,
} from "./grants.js";
import { LINK_PERSONAL_CLIENT_ID, type LinkGrantRecord, type LinkStore } from "./service.js";

type AppRow = {
  client_id: string;
  name: string;
  redirect_uris: string;
  client_secret_hash: string | null;
  keep_modes: string;
  inference: string | null;
};

type GrantRow = {
  id: string;
  client_id: string;
  credential_ids: string;
  created_at: number;
  budget: string | null;
  limits: string | null;
  subject: string | null;
};

/** An API key a user added on the approval page, for one model provider or gateway. */
export type LinkApiKey = { id: string; subject: string; provider: string; apiKey: string; createdAt: Date };

/**
 * Metadata for an `app`-kept plan or API key stored in SQLite (no long-lived
 * secret: pending secrets live at most 1 hour until code exchange delivers and
 * deletes them; holds and usage live here just like stored plans).
 */
export type LinkAppCredential = {
  id: string;
  subject: string;
  appClientId: string;
  kind: LinkKind;
  apiKeyProvider: string | null;
  name: string;
  label: string | null;
  accountEmail: string | null;
  accountId: string | null;
  unavailableUntil: Date | null;
  unavailableReason: string | null;
  modelHolds: SubscriptionModelHold[];
  usage: (SubscriptionUsage & { observedAt: Date }) | null;
  lastUsedAt: Date | null;
  createdAt: Date;
};

// Pending `app`-kept secrets expire after 1 hour if not exchanged.
export const LINK_PENDING_SECRET_TTL_MS = 60 * 60_000;

type KeyRow = { id: string; subject: string; provider: string; api_key: string; created_at: number };

type AppCredentialRow = {
  id: string;
  subject: string;
  app_client_id: string;
  kind: LinkKind;
  api_key_provider: string | null;
  name: string;
  label: string | null;
  account_email: string | null;
  account_id: string | null;
  pending_secret: string | null;
  pending_expires_at: number | null;
  delivered_refresh_hash: string | null;
  unavailable_until: number | null;
  unavailable_reason: string | null;
  usage_utilization: number | null;
  usage_resets_at: number | null;
  usage_observed_at: number | null;
  usage_windows: string | null;
  model_holds: string | null;
  last_used_at: number | null;
  created_at: number;
};

// Where a stored API key belongs, which its encryption is bound to.
function keyPlace(id: string): string {
  return `link_api_keys:${id}:api_key`;
}

// Where a pending `app`-kept secret belongs, which its encryption is bound to.
function pendingSecretPlace(id: string): string {
  return `link_app_credentials:${id}:pending_secret`;
}

type TokenRow = {
  kind: LinkTokenKind;
  expires_at: number | null;
  rotated_at: number | null;
  model: string | null;
  thinking: string | null;
  pins: string | null;
  tags: string | null;
  grant_id: string;
  client_id: string;
  credential_ids: string;
  budget: string | null;
  limits: string | null;
  revoked_at: number | null;
  revoked_by: string | null;
};

const TOKEN_WITH_GRANT = `SELECT link_tokens.kind, link_tokens.expires_at, link_tokens.rotated_at, link_tokens.model,
    link_tokens.thinking, link_tokens.pins, link_tokens.tags, link_grants.id AS grant_id, link_grants.client_id,
    link_grants.credential_ids, link_grants.budget, link_grants.limits, link_grants.revoked_at, link_grants.revoked_by
  FROM link_tokens JOIN link_grants ON link_grants.id = link_tokens.grant_id
  WHERE link_tokens.token_hash = ?`;

const LIVE_GRANTS = `SELECT link_grants.id, link_grants.client_id, link_grants.credential_ids, link_grants.created_at,
    link_grants.budget, link_grants.limits, link_grants.subject, COALESCE(link_grants.name, link_apps.name) AS app_name
  FROM link_grants JOIN link_apps ON link_apps.client_id = link_grants.client_id
  WHERE link_grants.revoked_at IS NULL`;

export class SqliteLinkStore implements LinkStore {
  constructor(private readonly db: Database, private readonly box: SecretBox | null = null) {
    db.run(`CREATE TABLE IF NOT EXISTS link_apps (
      client_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      client_secret_hash TEXT,
      created_at INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS link_grants (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES link_apps (client_id),
      credential_ids TEXT NOT NULL,
      code_hash TEXT UNIQUE,
      code_challenge TEXT,
      redirect_uri TEXT,
      code_expires_at INTEGER,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      revoked_by TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS link_tokens (
      token_hash TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL REFERENCES link_grants (id),
      kind TEXT NOT NULL,
      expires_at INTEGER,
      rotated_at INTEGER,
      model TEXT,
      thinking TEXT,
      tags TEXT,
      created_at INTEGER NOT NULL
    )`);
    db.run("CREATE INDEX IF NOT EXISTS link_tokens_grant_id ON link_tokens (grant_id)");
    db.run(`CREATE TABLE IF NOT EXISTS link_usage (
      request_id TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL REFERENCES link_grants (id),
      received_at INTEGER NOT NULL,
      model TEXT,
      thinking TEXT,
      tags TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL
    )`);
    db.run("CREATE INDEX IF NOT EXISTS link_usage_grant_received ON link_usage (grant_id, received_at)");
    // Added after link_grants shipped: a gateway database from before gains it.
    const grantColumns = db.query<{ name: string }, []>("PRAGMA table_info(link_grants)").all();
    if (!grantColumns.some((column) => column.name === "budget")) db.run("ALTER TABLE link_grants ADD COLUMN budget TEXT");
    // The user who approved the grant on the approval page.
    if (!grantColumns.some((column) => column.name === "subject")) db.run("ALTER TABLE link_grants ADD COLUMN subject TEXT");
    const tokenColumns = db.query<{ name: string }, []>("PRAGMA table_info(link_tokens)").all();
    if (!tokenColumns.some((column) => column.name === "pins")) db.run("ALTER TABLE link_tokens ADD COLUMN pins TEXT");
    // A personal endpoint's name, and each grant's monthly spend limits.
    if (!grantColumns.some((column) => column.name === "name")) db.run("ALTER TABLE link_grants ADD COLUMN name TEXT");
    if (!grantColumns.some((column) => column.name === "limits")) db.run("ALTER TABLE link_grants ADD COLUMN limits TEXT");
    // Where each app lets sign-ins be kept; an app from before apps chose keeps every mode.
    const appColumns = db.query<{ name: string }, []>("PRAGMA table_info(link_apps)").all();
    if (!appColumns.some((column) => column.name === "keep_modes")) {
      db.run(`ALTER TABLE link_apps ADD COLUMN keep_modes TEXT NOT NULL DEFAULT '${JSON.stringify(KEEP_MODES)}'`);
    }
    // What each app takes; null for an app from before apps chose.
    if (!appColumns.some((column) => column.name === "inference")) db.run("ALTER TABLE link_apps ADD COLUMN inference TEXT");
    const usageColumns = db.query<{ name: string }, []>("PRAGMA table_info(link_usage)").all();
    if (!usageColumns.some((column) => column.name === "status")) db.run("ALTER TABLE link_usage ADD COLUMN status TEXT");
    // What a request cost, and the plan or key that served it.
    if (!usageColumns.some((column) => column.name === "cost_usd")) db.run("ALTER TABLE link_usage ADD COLUMN cost_usd REAL");
    if (!usageColumns.some((column) => column.name === "credential_id")) db.run("ALTER TABLE link_usage ADD COLUMN credential_id TEXT");
    // The app every personal endpoint's grant belongs to.
    db.run(
      "INSERT OR IGNORE INTO link_apps (client_id, name, redirect_uris, client_secret_hash, created_at) VALUES (?, ?, '[]', NULL, 0)",
      [LINK_PERSONAL_CLIENT_ID, "Personal Endpoint"],
    );
    // API keys users added on the approval page: one per user and provider.
    db.run(`CREATE TABLE IF NOT EXISTS link_api_keys (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      provider TEXT NOT NULL,
      api_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (subject, provider)
    )`);
    // Metadata, holds, usage, refresh hash, and short-lived pending secrets
    // for `app`-kept plans and API keys.
    db.run(`CREATE TABLE IF NOT EXISTS link_app_credentials (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      app_client_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      api_key_provider TEXT,
      name TEXT NOT NULL,
      label TEXT,
      account_email TEXT,
      account_id TEXT,
      pending_secret TEXT,
      pending_expires_at INTEGER,
      delivered_refresh_hash TEXT,
      unavailable_until INTEGER,
      unavailable_reason TEXT,
      usage_utilization REAL,
      usage_resets_at INTEGER,
      usage_observed_at INTEGER,
      usage_windows TEXT,
      model_holds TEXT,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL
    )`);
    db.run("CREATE INDEX IF NOT EXISTS link_app_credentials_subject ON link_app_credentials (subject)");
    this.encryptStored();
  }

  // Seal API keys and pending app-kept secrets stored before encryption was
  // turned on, or under a key that no longer encrypts.
  private encryptStored(): void {
    const box = this.box;
    if (box === null) return;
    this.db.transaction(() => {
      for (const row of this.db.query<KeyRow, []>("SELECT * FROM link_api_keys").all()) {
        if (box.current(row.api_key)) continue;
        this.db.run("UPDATE link_api_keys SET api_key = ? WHERE id = ?", [
          box.seal(box.adopt(row.api_key, keyPlace(row.id)), keyPlace(row.id)),
          row.id,
        ]);
      }
      for (
        const row of this.db
          .query<{ id: string; pending_secret: string }, []>(
            "SELECT id, pending_secret FROM link_app_credentials WHERE pending_secret IS NOT NULL",
          )
          .all()
      ) {
        if (box.current(row.pending_secret)) continue;
        const place = pendingSecretPlace(row.id);
        this.db.run("UPDATE link_app_credentials SET pending_secret = ? WHERE id = ?", [
          box.seal(box.adopt(row.pending_secret, place), place),
          row.id,
        ]);
      }
    })();
  }

  private seal(value: string, place: string): string {
    return this.box === null ? value : this.box.seal(value, place);
  }

  private key(row: KeyRow): LinkApiKey {
    const stored = row.api_key;
    return {
      id: row.id,
      subject: row.subject,
      provider: row.provider,
      apiKey: this.box === null ? openWithoutKey(stored) : this.box.open(stored, keyPlace(row.id)),
      createdAt: new Date(row.created_at),
    };
  }

  /** Store a user's API key for a provider, replacing their earlier one for it. */
  addKey(subject: string, provider: string, apiKey: string, now = new Date()): LinkApiKey {
    const existing = this.keys(subject).find((key) => key.provider === provider);
    if (existing !== undefined) {
      this.db.run("UPDATE link_api_keys SET api_key = ? WHERE id = ?", [this.seal(apiKey, keyPlace(existing.id)), existing.id]);
      return { ...existing, apiKey };
    }
    const id = `key_${randomUUID().replaceAll("-", "")}`;
    this.db.run(
      "INSERT INTO link_api_keys (id, subject, provider, api_key, created_at) VALUES (?, ?, ?, ?, ?)",
      [id, subject, provider, this.seal(apiKey, keyPlace(id)), now.getTime()],
    );
    return { id, subject, provider, apiKey, createdAt: now };
  }

  /** Delete a user's API key; false when they have none by that id. */
  removeKey(subject: string, id: string): boolean {
    return this.db.run("DELETE FROM link_api_keys WHERE id = ? AND subject = ?", [id, subject]).changes > 0;
  }

  /** The API keys a user added, oldest first. */
  keys(subject: string): LinkApiKey[] {
    return this.db
      .query<KeyRow, [string]>("SELECT * FROM link_api_keys WHERE subject = ? ORDER BY created_at, rowid")
      .all(subject)
      .map((row) => this.key(row));
  }

  /** The API keys with these ids, whoever added them. */
  keysWithIds(ids: ReadonlySet<string>): LinkApiKey[] {
    return this.db
      .query<KeyRow, []>("SELECT * FROM link_api_keys ORDER BY created_at, rowid")
      .all()
      .filter((row) => ids.has(row.id))
      .map((row) => this.key(row));
  }

  /** Every user's API keys, oldest first. */
  allKeys(): LinkApiKey[] {
    return this.db
      .query<KeyRow, []>("SELECT * FROM link_api_keys ORDER BY created_at, rowid")
      .all()
      .map((row) => this.key(row));
  }

  /** Make users' API keys the ones a credential store holds (self_host/credential_store.ts). */
  restoreKeys(keys: readonly LinkApiKey[]): void {
    this.db.transaction(() => {
      this.db.run("DELETE FROM link_api_keys");
      for (const key of keys) {
        this.db.run(
          "INSERT INTO link_api_keys (id, subject, provider, api_key, created_at) VALUES (?, ?, ?, ?, ?)",
          [key.id, key.subject, key.provider, this.seal(key.apiKey, keyPlace(key.id)), key.createdAt.getTime()],
        );
      }
    })();
  }

  /**
   * Store metadata for an `app`-kept plan or API key and hold its sealed
   * secret pending for up to 1 hour until code exchange takes and deletes it.
   */
  addAppCredential(
    entry: {
      subject: string;
      appClientId: string;
      kind: LinkKind;
      apiKeyProvider?: string | null;
      name: string;
      label: string | null;
      accountEmail: string | null;
      accountId: string | null;
      secret: LinkCredentialEntry;
    },
    now = new Date(),
  ): LinkAppCredential {
    const prefix = entry.kind === "api_key" ? "key_" : "lkp_";
    const id = `${prefix}${randomUUID().replaceAll("-", "")}`;
    const sealed = this.seal(JSON.stringify(entry.secret), pendingSecretPlace(id));
    const expiresAt = now.getTime() + LINK_PENDING_SECRET_TTL_MS;
    this.db.run(
      `INSERT INTO link_app_credentials (
         id, subject, app_client_id, kind, api_key_provider, name, label,
         account_email, account_id, pending_secret, pending_expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        entry.subject,
        entry.appClientId,
        entry.kind,
        entry.apiKeyProvider ?? null,
        entry.name,
        entry.label,
        entry.accountEmail,
        entry.accountId,
        sealed,
        expiresAt,
        now.getTime(),
      ],
    );
    return this.appCredential(id)!;
  }

  /** One `app`-kept credential's metadata by id, or null. */
  appCredential(id: string): LinkAppCredential | null {
    const row = this.db.query<AppCredentialRow, [string]>("SELECT * FROM link_app_credentials WHERE id = ?").get(id);
    return row === null ? null : toAppCredential(row);
  }

  /** A user's `app`-kept credentials, oldest first. */
  appCredentials(subject: string): LinkAppCredential[] {
    return this.db
      .query<AppCredentialRow, [string]>("SELECT * FROM link_app_credentials WHERE subject = ? ORDER BY created_at, rowid")
      .all(subject)
      .map(toAppCredential);
  }

  /** The `app`-kept credentials with these ids, oldest first. */
  appCredentialsWithIds(ids: ReadonlySet<string>): LinkAppCredential[] {
    if (ids.size === 0) return [];
    return this.db
      .query<AppCredentialRow, []>("SELECT * FROM link_app_credentials ORDER BY created_at, rowid")
      .all()
      .filter((row) => ids.has(row.id))
      .map(toAppCredential);
  }

  /** Delete a user's `app`-kept credential; false when they have none by that id. */
  removeAppCredential(subject: string, id: string): boolean {
    return this.db.run("DELETE FROM link_app_credentials WHERE id = ? AND subject = ?", [id, subject]).changes > 0;
  }

  /**
   * Atomically take and delete unexpired pending secrets for `clientId`'s
   * `app`-kept credentials, recording each plan's delivered refresh token hash.
   * Decrypts and parses every matched secret before deleting any, inside one
   * transaction, so a decrypt or parse failure never clears pending secrets.
   */
  takePendingCredentials(clientId: string, credentialIds: readonly string[], now = new Date()): LinkCredentialMap {
    const nowMs = now.getTime();
    return this.db.transaction(() => {
      const pending: Array<{ id: string; secret: LinkCredentialEntry; refreshHash: string | null }> = [];
      for (const id of credentialIds) {
        const row = this.db
          .query<{ id: string; pending_secret: string | null }, [string, string, number]>(
            `SELECT id, pending_secret FROM link_app_credentials
             WHERE id = ? AND app_client_id = ? AND pending_secret IS NOT NULL AND pending_expires_at > ?`,
          )
          .get(id, clientId, nowMs);
        if (row === null || row.pending_secret === null) continue;
        const plain = this.box === null
          ? openWithoutKey(row.pending_secret)
          : this.box.open(row.pending_secret, pendingSecretPlace(row.id));
        const secret = JSON.parse(plain) as LinkCredentialEntry;
        if (
          typeof secret !== "object"
          || secret === null
          || typeof secret.kind !== "string"
          || (secret.kind !== "api_key" && typeof secret.refresh_token !== "string")
        ) {
          throw new Error(`Stored pending credential ${row.id} is malformed.`);
        }
        pending.push({
          id: row.id,
          secret,
          refreshHash: secret.kind === "api_key" ? null : linkHash(secret.refresh_token),
        });
      }
      // Purge expired pending secrets and clear taken ones only after every
      // matched secret decrypted and parsed cleanly.
      this.db.run(
        "UPDATE link_app_credentials SET pending_secret = NULL, pending_expires_at = NULL WHERE pending_expires_at IS NOT NULL AND pending_expires_at <= ?",
        [nowMs],
      );
      const taken: LinkCredentialMap = {};
      for (const entry of pending) {
        this.db.run(
          `UPDATE link_app_credentials
           SET pending_secret = NULL, pending_expires_at = NULL,
               delivered_refresh_hash = COALESCE(?, delivered_refresh_hash)
           WHERE id = ?`,
          [entry.refreshHash, entry.id],
        );
        taken[entry.id] = entry.secret;
      }
      return taken;
    })();
  }

  /** SHA-256 hex digest of the last delivered refresh token for an `app`-kept plan; null if none. */
  deliveredRefreshHash(credentialId: string): string | null {
    const row = this.db
      .query<{ delivered_refresh_hash: string | null }, [string]>(
        "SELECT delivered_refresh_hash FROM link_app_credentials WHERE id = ?",
      )
      .get(credentialId);
    return row?.delivered_refresh_hash ?? null;
  }

  /**
   * Compare-and-swap an `app`-kept plan's delivered refresh token hash.
   * Returns false when another request rotated it first.
   */
  compareAndSwapRefreshHash(credentialId: string, expectedHash: string | null, nextHash: string): boolean {
    if (expectedHash === null) {
      return this.db.run(
        "UPDATE link_app_credentials SET delivered_refresh_hash = ? WHERE id = ? AND delivered_refresh_hash IS NULL",
        [nextHash, credentialId],
      ).changes > 0;
    }
    return this.db.run(
      "UPDATE link_app_credentials SET delivered_refresh_hash = ? WHERE id = ? AND delivered_refresh_hash = ?",
      [nextHash, credentialId, expectedHash],
    ).changes > 0;
  }

  /** Record when an `app`-kept plan last served a request. */
  touchAppCredential(id: string, now = new Date()): void {
    this.db.run("UPDATE link_app_credentials SET last_used_at = ? WHERE id = ?", [now.getTime(), id]);
  }

  /** Hold an `app`-kept plan at its usage limit until `until`. */
  markAppCredentialUnavailable(id: string, until: Date, reason: string): boolean {
    return this.db.run(
      "UPDATE link_app_credentials SET unavailable_until = ?, unavailable_reason = ? WHERE id = ?",
      [until.getTime(), reason, id],
    ).changes > 0;
  }

  /** Hold a single model on an `app`-kept plan until `until`. */
  holdAppCredentialModel(id: string, model: string, until: Date, reason: string, now = new Date()): boolean {
    const existing = this.appCredential(id);
    if (existing === null) return false;
    const holds = existing.modelHolds.filter((hold) => hold.model !== model && hold.until > now);
    holds.push({ model, until, reason });
    return this.db.run(
      "UPDATE link_app_credentials SET model_holds = ? WHERE id = ?",
      [JSON.stringify(holds.map((hold) => ({ model: hold.model, until: hold.until.getTime(), reason: hold.reason }))), id],
    ).changes > 0;
  }

  /** Record quota usage windows reported by the provider on an `app`-kept plan. */
  recordAppCredentialUsage(id: string, usage: SubscriptionUsage, now = new Date()): void {
    const windows = usage.windows.map((window) => ({
      ...(window.modelFamily === undefined ? {} : { modelFamily: window.modelFamily }),
      minutes: window.minutes,
      utilization: window.utilization,
      resetsAt: window.resetsAt.getTime(),
    }));
    this.db.run(
      `UPDATE link_app_credentials
       SET usage_utilization = ?, usage_resets_at = ?, usage_observed_at = ?, usage_windows = ?
       WHERE id = ?`,
      [
        usage.utilization,
        usage.resetsAt.getTime(),
        now.getTime(),
        windows.length === 0 ? null : JSON.stringify(windows),
        id,
      ],
    );
  }

  budgetUses(grantId: string, since: number): BudgetUse[] {
    return this.db
      .query<UsageTokenRow & { received_at: number; cost_usd: number | null; credential_id: string | null }, [string, number]>(
        `SELECT received_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, credential_id
         FROM link_usage WHERE grant_id = ? AND received_at > ?`,
      )
      .all(grantId, since)
      .map((row) => ({
        at: new Date(row.received_at),
        ...tokenCounts(row),
        costUsd: row.cost_usd ?? 0,
        credentialId: row.credential_id,
      }));
  }

  /** Record what one of a grant's requests used; a repeated request id is ignored. */
  recordUsage(entry: LinkUsageEntry): void {
    this.db.run(
      `INSERT OR IGNORE INTO link_usage (request_id, grant_id, received_at, model, thinking, tags,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, status, cost_usd, credential_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.requestId,
        entry.grantId,
        entry.receivedAt.getTime(),
        entry.model,
        entry.thinking,
        JSON.stringify(entry.tags),
        entry.inputTokens,
        entry.outputTokens,
        entry.cacheReadTokens,
        entry.cacheWriteTokens,
        entry.status,
        entry.costUsd,
        entry.credentialId,
      ],
    );
  }

  usageRecords(grantId: string, query: Pick<LinkUsageQuery, "since" | "until" | "requestId">): LinkUsageRecord[] {
    const rows = query.requestId !== undefined
      ? this.db
        .query<UsageRow, [string, string]>("SELECT * FROM link_usage WHERE grant_id = ? AND request_id = ?")
        .all(grantId, query.requestId)
      : this.db
        .query<UsageRow, [string, number, number]>(
          `SELECT * FROM link_usage WHERE grant_id = ? AND received_at >= ? AND received_at < ?`,
        )
        .all(grantId, query.since?.getTime() ?? 0, query.until?.getTime() ?? Number.MAX_SAFE_INTEGER);
    return rows.map((row) => ({
      status: row.status,
      model: row.model,
      thinking: row.thinking,
      tags: JSON.parse(row.tags) as Record<string, string>,
      ...tokenCounts(row),
    }));
  }

  addApp(app: LinkAppRecord, now = new Date()): void {
    this.db.run(
      "INSERT INTO link_apps (client_id, name, redirect_uris, client_secret_hash, keep_modes, inference, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [app.clientId, app.name, JSON.stringify(app.redirectUris), app.clientSecretHash, JSON.stringify(app.keepModes), app.inference, now.getTime()],
    );
  }

  hasOtherApp(except?: string): boolean {
    return this.db.query("SELECT 1 FROM link_apps WHERE client_id NOT IN (?, ?) LIMIT 1")
      .get(except ?? LINK_PERSONAL_CLIENT_ID, LINK_PERSONAL_CLIENT_ID) !== null;
  }

  appRecord(clientId: string): LinkAppRecord | null {
    const row = this.db.query<AppRow, [string]>("SELECT * FROM link_apps WHERE client_id = ?").get(clientId);
    return row === null
      ? null
      : {
          clientId: row.client_id,
          name: row.name,
          redirectUris: JSON.parse(row.redirect_uris) as string[],
          confidential: row.client_secret_hash !== null,
          clientSecretHash: row.client_secret_hash,
          keepModes: storedKeepModes(row.keep_modes),
          inference: storedInference(row.inference),
        };
  }

  saveGrant(request: Parameters<LinkStore["saveGrant"]>[0]): string | null {
    const budget = request.budget.length === 0 ? null : JSON.stringify(request.budget);
    const limits = request.limits.length === 0 ? null : JSON.stringify(request.limits);
    if (request.grantId !== undefined) {
      const updated = this.db.run(
        `UPDATE link_grants SET credential_ids = ?, budget = ?, limits = ?, code_hash = ?, code_challenge = ?, redirect_uri = ?,
           code_expires_at = ?
         WHERE id = ? AND client_id = ? AND subject = ? AND revoked_at IS NULL`,
        [
          JSON.stringify(request.credentialIds),
          budget,
          limits,
          request.codeHash,
          request.codeChallenge,
          request.redirectUri,
          request.codeExpiresAt,
          request.grantId,
          request.clientId,
          request.subject,
        ],
      ).changes;
      return updated === 0 ? null : request.grantId;
    }
    const id = `lgr_${randomUUID().replaceAll("-", "")}`;
    this.db.run(
      `INSERT INTO link_grants (id, client_id, credential_ids, code_hash, code_challenge, redirect_uri,
         code_expires_at, created_at, budget, limits, subject)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        request.clientId,
        JSON.stringify(request.credentialIds),
        request.codeHash,
        request.codeChallenge,
        request.redirectUri,
        request.codeExpiresAt,
        request.now,
        budget,
        limits,
        request.subject,
      ],
    );
    return id;
  }

  createEndpoint(request: Parameters<LinkStore["createEndpoint"]>[0]): string {
    const id = `lgr_${randomUUID().replaceAll("-", "")}`;
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO link_grants (id, client_id, credential_ids, created_at, limits, subject, name)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          LINK_PERSONAL_CLIENT_ID,
          JSON.stringify(request.credentialIds),
          request.now,
          request.limits.length === 0 ? null : JSON.stringify(request.limits),
          request.subject,
          request.name,
        ],
      );
      this.insertTokens(id, [request.key], request.now);
    })();
    return id;
  }

  updateGrant(
    grantId: string,
    change: { credentialIds?: string[]; budget?: LinkBudget[]; limits?: LinkLimit[]; name?: string },
  ): boolean {
    return this.db.transaction(() => {
      const changed = this.grant(grantId) !== null;
      if (changed && change.credentialIds !== undefined) {
        this.db.run("UPDATE link_grants SET credential_ids = ? WHERE id = ?", [JSON.stringify(change.credentialIds), grantId]);
      }
      if (changed && change.budget !== undefined) {
        this.db.run("UPDATE link_grants SET budget = ? WHERE id = ?", [
          change.budget.length === 0 ? null : JSON.stringify(change.budget),
          grantId,
        ]);
      }
      if (changed && change.limits !== undefined) {
        this.db.run("UPDATE link_grants SET limits = ? WHERE id = ?", [
          change.limits.length === 0 ? null : JSON.stringify(change.limits),
          grantId,
        ]);
      }
      if (changed && change.name !== undefined) {
        this.db.run("UPDATE link_grants SET name = ? WHERE id = ?", [change.name, grantId]);
      }
      return changed;
    })();
  }

  grants(subject: string | null): LinkGrantRecord[] {
    const order = " ORDER BY link_grants.created_at, link_grants.id";
    const rows = subject === null
      ? this.db.query<GrantRow & { app_name: string }, []>(LIVE_GRANTS + order).all()
      : this.db.query<GrantRow & { app_name: string }, [string]>(`${LIVE_GRANTS} AND link_grants.subject = ?${order}`).all(subject);
    return rows.map(grantRecord);
  }

  grant(grantId: string): LinkGrantRecord | null {
    const row = this.db.query<GrantRow & { app_name: string }, [string]>(`${LIVE_GRANTS} AND link_grants.id = ?`).get(grantId);
    return row === null ? null : grantRecord(row);
  }

  redeemCode(request: Parameters<LinkStore["redeemCode"]>[0]): string | null {
    return this.db.transaction(() => {
      const row = this.db
        .query<{ id: string }, [string, string, string, string, number]>(
          `SELECT id FROM link_grants WHERE code_hash = ? AND client_id = ? AND redirect_uri = ? AND code_challenge = ?
             AND code_expires_at > ? AND revoked_at IS NULL`,
        )
        .get(request.codeHash, request.clientId, request.redirectUri, request.codeChallenge, request.now);
      if (row === null) return null;
      this.db.run(
        "UPDATE link_grants SET code_hash = NULL, code_challenge = NULL, code_expires_at = NULL WHERE id = ?",
        [row.id],
      );
      this.insertTokens(row.id, request.tokens, request.now);
      return row.id;
    })();
  }

  tokenRecord(tokenHash: string): LinkTokenRecord | null {
    const row = this.db.query<TokenRow, [string]>(TOKEN_WITH_GRANT).get(tokenHash);
    return row === null
      ? null
      : {
          kind: row.kind,
          expiresAt: row.expires_at,
          rotatedAt: row.rotated_at,
          pins: childPins(row),
          tags: row.tags === null ? null : JSON.parse(row.tags) as Record<string, string>,
          grantId: row.grant_id,
          clientId: row.client_id,
          credentialIds: parseIds(row.credential_ids),
          budget: parseBudget(row.budget),
          limits: parseLimits(row.limits),
          revokedAt: row.revoked_at,
          revokedBy: row.revoked_by,
          usable: true,
        };
  }

  issueTokens(request: { grantId: string; tokens: LinkTokenIssue[]; rotate?: string; now: number; forgetBefore: number }): "ok" | "race" | "revoked" {
    return this.db.transaction((): "ok" | "race" | "revoked" => {
      const live = this.db
        .query<{ id: string }, [string]>("SELECT id FROM link_grants WHERE id = ? AND revoked_at IS NULL")
        .get(request.grantId);
      if (live === null) return "revoked";
      if (request.rotate !== undefined) {
        const rotated = this.db.run(
          "UPDATE link_tokens SET rotated_at = ? WHERE token_hash = ? AND rotated_at IS NULL",
          [request.now, request.rotate],
        ).changes;
        if (rotated === 0) return "race";
      }
      this.db.run(
        "DELETE FROM link_tokens WHERE grant_id = ? AND (expires_at < ? OR (rotated_at < ? AND kind != 'refresh'))",
        [request.grantId, request.forgetBefore, request.forgetBefore],
      );
      this.insertTokens(request.grantId, request.tokens, request.now);
      return "ok";
    })();
  }

  private insertTokens(grantId: string, tokens: LinkTokenIssue[], now: number): void {
    for (const token of tokens) {
      this.db.run(
        `INSERT INTO link_tokens (token_hash, grant_id, kind, expires_at, pins, tags, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          token.tokenHash,
          grantId,
          token.kind,
          token.expiresAt,
          token.pins === undefined ? null : JSON.stringify(token.pins),
          token.tags === undefined ? null : JSON.stringify(token.tags),
          now,
        ],
      );
    }
  }

  deleteToken(tokenHash: string): void {
    this.db.run("DELETE FROM link_tokens WHERE token_hash = ?", [tokenHash]);
  }

  /** The subscriptions a grant may use; empty once it is revoked. */
  credentialIds(grantId: string): ReadonlySet<string> {
    const row = this.db
      .query<GrantRow, [string]>("SELECT * FROM link_grants WHERE id = ? AND revoked_at IS NULL")
      .get(grantId);
    return new Set(row === null ? [] : parseIds(row.credential_ids));
  }

  revokeGrant(grantId: string, by: LinkRevoker, now = Date.now()): boolean {
    const result = this.db.run(
      "UPDATE link_grants SET revoked_at = ?, revoked_by = ?, code_hash = NULL WHERE id = ? AND revoked_at IS NULL",
      [now, by, grantId],
    );
    if (result.changes === 0) return false;
    this.db.run("DELETE FROM link_tokens WHERE grant_id = ? AND kind = 'refresh'", [grantId]);
    return true;
  }
}

export type LinkUsageEntry = {
  requestId: string;
  grantId: string;
  receivedAt: Date;
  model: string | null;
  thinking: string | null;
  tags: Record<string, string>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  // The request's outcome, as the request record's `status`.
  status: string;
  // What it cost in US dollars (a plan's at API prices), and the plan or key
  // that served it.
  costUsd: number | null;
  credentialId: string | null;
};

type UsageTokenRow = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
};

type UsageRow = UsageTokenRow & {
  status: string | null;
  model: string | null;
  thinking: string | null;
  tags: string;
};

function tokenCounts(row: UsageTokenRow): LinkTokenCounts {
  return {
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
  };
}

// A child token's models. One minted before `pins` existed kept its one model
// in `model` and `thinking`.
function childPins(row: TokenRow): LinkPin[] | null {
  if (row.kind !== "child") return null;
  if (row.pins !== null) return JSON.parse(row.pins) as LinkPin[];
  return row.model === null ? [] : [{ model: row.model, thinking: row.thinking }];
}

function grantRecord(row: GrantRow & { app_name: string }): LinkGrantRecord {
  return {
    id: row.id,
    clientId: row.client_id,
    appName: row.app_name,
    subject: row.subject,
    credentialIds: parseIds(row.credential_ids),
    createdAt: new Date(row.created_at).toISOString(),
    budget: parseBudget(row.budget),
    limits: parseLimits(row.limits),
  };
}

function parseLimits(value: string | null): LinkLimit[] {
  return value === null ? [] : JSON.parse(value) as LinkLimit[];
}

function parseIds(value: string): string[] {
  return JSON.parse(value) as string[];
}

// An entry without maxTokens (a share-of-plan limit from before token caps) is no limit.
function parseBudget(value: string | null): LinkBudget[] {
  const entries = value === null ? [] : JSON.parse(value) as Array<Partial<LinkBudget>>;
  return entries.filter((entry): entry is LinkBudget => typeof entry.maxTokens === "number");
}

function toAppCredential(row: AppCredentialRow): LinkAppCredential {
  const modelHolds = parseModelHolds(row.model_holds);
  const usage = parseAppUsage(row);
  return {
    id: row.id,
    subject: row.subject,
    appClientId: row.app_client_id,
    kind: row.kind,
    apiKeyProvider: row.api_key_provider,
    name: row.name,
    label: row.label,
    accountEmail: row.account_email,
    accountId: row.account_id,
    unavailableUntil: row.unavailable_until === null ? null : new Date(row.unavailable_until),
    unavailableReason: row.unavailable_reason,
    modelHolds,
    usage,
    lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at),
    createdAt: new Date(row.created_at),
  };
}

function parseModelHolds(raw: string | null): SubscriptionModelHold[] {
  if (raw === null) return [];
  const entries = JSON.parse(raw) as Array<{ model: string; until: number; reason: string }>;
  return entries.map((entry) => ({ model: entry.model, until: new Date(entry.until), reason: entry.reason }));
}

function parseAppUsage(row: AppCredentialRow): (SubscriptionUsage & { observedAt: Date }) | null {
  if (row.usage_observed_at === null) return null;
  const observedAt = new Date(row.usage_observed_at);
  if (row.usage_windows !== null) {
    const parsed = JSON.parse(row.usage_windows) as Array<{
      modelFamily?: "fable";
      minutes: number;
      utilization: number;
      resetsAt: number;
    }>;
    const windows = parsed.map((window) => ({
      ...(window.modelFamily === undefined ? {} : { modelFamily: window.modelFamily }),
      minutes: window.minutes,
      used: window.utilization,
      resetsAt: new Date(window.resetsAt),
    }));
    const derived = subscriptionUsageFromWindows(windows, observedAt);
    if (derived !== null) return { ...derived, observedAt };
  }
  if (row.usage_utilization === null || row.usage_resets_at === null) return null;
  return {
    utilization: row.usage_utilization,
    resetsAt: new Date(row.usage_resets_at),
    windows: [],
    observedAt,
  };
}
