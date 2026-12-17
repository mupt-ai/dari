import type { Database } from "bun:sqlite";
import type { PrepaidStore } from "../prepaid.js";

/** Use one persistent database for all workers. Claims never expire or get pruned. */
export function sqlitePrepaidStore(db: Database): PrepaidStore {
  const main = db.query<{ file: string }, []>("SELECT file FROM pragma_database_list WHERE name = 'main'").get();
  if (!main?.file) throw new Error("Prepaid inference requires a persistent SQLite database.");
  db.run(`CREATE TABLE IF NOT EXISTS prepaid_dispatches (
    organization_id TEXT NOT NULL, operation_id TEXT NOT NULL, api_key_id TEXT NOT NULL,
    request_hash TEXT, ceiling_microusd INTEGER NOT NULL,
    cost_microusd INTEGER CHECK (cost_microusd BETWEEN 0 AND ceiling_microusd),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()), resolved_at INTEGER, resolved_by TEXT,
    PRIMARY KEY (organization_id, operation_id)
  )`);
  // Never report a successful claim or settlement that a caller could roll back.
  function requireAutocommit() {
    if (db.inTransaction) throw new Error("Prepaid writes must commit independently.");
  }
  return {
    async claim({ organizationId, apiKeyId, id }, hash, ceiling) {
      requireAutocommit();
      const rejected = ceiling === 0;
      return db.query(`INSERT INTO prepaid_dispatches (
          organization_id, operation_id, api_key_id, request_hash, ceiling_microusd,
          cost_microusd, resolved_at, resolved_by
        ) VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? THEN unixepoch() END, ?)
        ON CONFLICT (organization_id, operation_id) DO NOTHING`)
        .run(organizationId, id, apiKeyId, hash, ceiling, rejected ? 0 : null, rejected, rejected ? apiKeyId : null).changes === 1;
    },
    async settle({ organizationId, apiKeyId, id }, cost, lifetime) {
      requireAutocommit();
      return db.query(`UPDATE prepaid_dispatches SET cost_microusd = ?, resolved_at = unixepoch(), resolved_by = ?
        WHERE organization_id = ? AND operation_id = ? AND cost_microusd IS NULL
          AND created_at > unixepoch() - ?`).run(cost, apiKeyId, organizationId, id, lifetime).changes === 1;
    },
    async receipt({ organizationId, apiKeyId, id }, lifetime) {
      requireAutocommit();
      db.query(`UPDATE prepaid_dispatches SET cost_microusd = 0, resolved_at = unixepoch(), resolved_by = ?
        WHERE organization_id = ? AND operation_id = ? AND cost_microusd IS NULL
          AND created_at <= unixepoch() - ?`).run(apiKeyId, organizationId, id, lifetime);
      const row = db.query<{ cost_microusd: number | null; ceiling_microusd: number }, [string, string]>(
        `SELECT cost_microusd, ceiling_microusd FROM prepaid_dispatches WHERE organization_id = ? AND operation_id = ?`,
      ).get(organizationId, id);
      if (!row) return null;
      return { cost_microusd: row.cost_microusd, waived: row.cost_microusd === 0 && row.ceiling_microusd > 0 };
    },
  };
}
