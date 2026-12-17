// In-memory Link grant fixture. Does not store provider credentials.
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import type { LinkBudget, LinkLimit, LinkUsageQuery } from "./contracts.js";
import type { BudgetUse, LinkTokenCounts } from "./budget.js";
import {
  type LinkAppRecord,
  type LinkPin,
  type LinkRevoker,
  type LinkTokenIssue,
  type LinkTokenKind,
  type LinkTokenRecord,
  type LinkUsageRecord,
  KEEP_MODES,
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
  constructor(private readonly db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS link_apps (
      client_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      client_secret_hash TEXT,
      inference TEXT,
      keep_modes TEXT NOT NULL DEFAULT '${JSON.stringify(KEEP_MODES)}',
      created_at INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS link_grants (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES link_apps (client_id),
      credential_ids TEXT NOT NULL,
      name TEXT, limits TEXT, subject TEXT, budget TEXT,
      code_hash TEXT UNIQUE,
      code_challenge TEXT,
      redirect_uri TEXT,
      code_expires_at INTEGER,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      revoked_by TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS link_tokens (
      token_hash TEXT PRIMARY KEY, pins TEXT,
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
      request_id TEXT PRIMARY KEY, status TEXT, cost_usd REAL, credential_id TEXT,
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
    // The app every personal endpoint's grant belongs to.
    db.run(
      "INSERT OR IGNORE INTO link_apps (client_id, name, redirect_uris, client_secret_hash, created_at) VALUES (?, ?, '[]', NULL, 0)",
      [LINK_PERSONAL_CLIENT_ID, "Personal Endpoint"],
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
