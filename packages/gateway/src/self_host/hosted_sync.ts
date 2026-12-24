import type { Database } from "bun:sqlite";

import type { HostedConnection } from "./connected.js";

// Hosted Dari's per-call limit, and a size that stays well under its body cap.
const MAX_BATCH_ROWS = 16;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
// A row past this sheds the images and PDFs in its request, then the request,
// then its response. A million-token conversation's text still fits.
const MAX_ROW_BYTES = 16 * 1024 * 1024;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 15 * 60_000;
const DRAIN_INTERVAL_MS = 2_000;

type OutboxRow = { id: number; row_json: string; hosted_request_id: string | null };

/**
 * What a gateway connected to hosted Dari tells it: the requests it served,
 * for Activity, `POST /v1/gateway/requests`. Rows wait in a SQLite outbox,
 * sent in batches with backoff until hosted takes them. Requests a private
 * plan served are never queued. This computer's plans never leave it.
 */
export class HostedSync {
  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private draining: Promise<void> | null = null;
  private drainFailures = 0;
  private drainPausedUntil = 0;

  constructor(
    private readonly db: Database,
    private readonly hosted: HostedConnection,
    private readonly fetch: typeof globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS hosted_request_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      row_json TEXT NOT NULL,
      queued_at INTEGER NOT NULL
    )`);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(hosted_request_outbox)").all();
    if (!columns.some((column) => column.name === "hosted_request_id")) {
      db.run("ALTER TABLE hosted_request_outbox ADD COLUMN hosted_request_id TEXT");
    }
  }

  /** Send waiting requests now, then keep at it. */
  start(): void {
    this.drainTimer = setInterval(() => void this.drain(), DRAIN_INTERVAL_MS);
    this.drainTimer.unref?.();
    void this.drain();
  }

  stop(): void {
    if (this.drainTimer !== null) clearInterval(this.drainTimer);
    this.drainTimer = null;
  }

  /**
   * Queue a served request's log row for hosted Activity. For a request hosted
   * Dari served, `hostedRequestId` names hosted's row, which takes only the
   * routing decision from this one.
   */
  enqueue(row: Record<string, unknown>, hostedRequestId?: string): void {
    let json = JSON.stringify(row);
    if (json.length > MAX_ROW_BYTES && typeof row.client_request_json === "string") {
      json = JSON.stringify({ ...row, client_request_json: withoutFileData(row.client_request_json) });
    }
    if (json.length > MAX_ROW_BYTES) {
      const withoutRequest = { ...row, client_request_json: null, client_request_format: null };
      json = JSON.stringify(withoutRequest);
      if (json.length > MAX_ROW_BYTES) json = JSON.stringify({ ...withoutRequest, client_response_json: null });
    }
    this.db.run(
      "INSERT INTO hosted_request_outbox (row_json, queued_at, hosted_request_id) VALUES (?, ?, ?)",
      [json, this.now(), hostedRequestId ?? null],
    );
  }

  /** Drop rows queued before `cutoff` that hosted never took. */
  prune(cutoff: Date): void {
    this.db.run("DELETE FROM hosted_request_outbox WHERE queued_at < ?", [cutoff.getTime()]);
  }

  /** Send the queued request rows a batch at a time, unless hosted failed lately. */
  drain(): Promise<void> {
    this.draining ??= this.drainDue().finally(() => {
      this.draining = null;
    });
    return this.draining;
  }

  private async drainDue(): Promise<void> {
    while (this.now() >= this.drainPausedUntil) {
      const due = this.db
        .query<OutboxRow, [number]>("SELECT id, row_json, hosted_request_id FROM hosted_request_outbox ORDER BY id LIMIT ?")
        .all(MAX_BATCH_ROWS);
      const batch: OutboxRow[] = [];
      let bytes = 0;
      for (const row of due) {
        if (batch.length > 0 && bytes + row.row_json.length > MAX_BATCH_BYTES) break;
        batch.push(row);
        bytes += row.row_json.length;
      }
      if (batch.length === 0) return;
      // Rows are stored as JSON already; spliced in, they are not parsed again.
      const body = `{"gateway_id":${JSON.stringify(this.hosted.gatewayId)},"requests":[${
        batch.map((row) => `{"row":${row.row_json}${
          row.hosted_request_id === null ? "" : `,"hosted_request_id":${JSON.stringify(row.hosted_request_id)}`
        }}`).join(",")
      }]}`;
      let status: number;
      // Decisions whose hosted row is not stored yet: they wait for the next drain.
      let pending: string[] = [];
      try {
        const response = await this.call("POST", "/v1/gateway/requests", body);
        status = response.status;
        if (response.ok) {
          const result = await response.json() as {
            rejected?: Array<{ request_id: string | null; error: string }>;
            pending?: string[];
          };
          pending = result.pending ?? [];
          if (result.rejected?.length) console.error("hosted Activity refused requests", JSON.stringify(result.rejected));
        } else {
          console.error("hosted Activity sync failed", `HTTP ${status}: ${(await response.text()).slice(0, 300)}`);
        }
      } catch (error) {
        status = 0;
        console.error("hosted Activity sync failed", error instanceof Error ? error.message : String(error));
      }
      // Taken, or refused for good (a malformed or oversized batch): sent.
      if ((status >= 200 && status < 300) || status === 400 || status === 413) {
        const sent = batch.filter((row) => row.hosted_request_id === null || !pending.includes(row.hosted_request_id));
        if (sent.length > 0) {
          this.db.run(`DELETE FROM hosted_request_outbox WHERE id IN (${sent.map(() => "?").join(",")})`, sent.map((row) => row.id));
        }
        this.drainFailures = 0;
        if (sent.length < batch.length) return;
        continue;
      }
      // Anything else may pass later: the rows wait, and so does every send.
      this.drainFailures += 1;
      this.drainPausedUntil = this.now() + backoff(this.drainFailures);
    }
  }

  private call(method: string, path: string, body: unknown): Promise<Response> {
    return this.fetch(`${this.hosted.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.hosted.apiKey}`, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  }
}

// Every step resends the conversation's screenshots, which soon outweigh its
// text. The items stay, so Activity still shows where each one was.
function withoutFileData(requestJson: string): string {
  return JSON.stringify(JSON.parse(requestJson, (_key, value) => {
    if (value?.type === "image" && typeof value.url === "string" && value.url.startsWith("data:")) return { ...value, url: "" };
    if (value?.type === "document" && typeof value.data === "string") return { ...value, data: "" };
    return value;
  }));
}

function backoff(failures: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
}
