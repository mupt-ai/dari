import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { sql } from "../activity/sql.js";
import { ActivityStore } from "./activity_store.js";

const thinkingLevels = (store: ActivityStore) =>
  store.reads.all<{ request_id: string; selected_reasoning_effort: string | null }>(
    sql`select request_id, selected_reasoning_effort from routing_requests order by request_id`,
  );

test("a step's thinking level is its own column, read from a database's earlier steps once", async () => {
  const db = new Database(":memory:");
  // A database from before the column.
  db.run(`create table routing_requests (
    id text primary key, organization_id text, request_id text not null unique, source_protocol text,
    conversation_id text, agent_session_id text, received_at text not null, decision_details text)`);
  db.run(`insert into routing_requests values
    ('a', 'org', 'req_a', 'openai_chat', null, null, '2026-03-02T00:00:00.000000Z', '{"selected_reasoning_effort":"high"}'),
    ('b', 'org', 'req_b', 'openai_chat', null, null, '2026-03-02T00:00:00.000000Z', '{"selected_reasoning_effort":3}'),
    ('c', 'org', 'req_c', 'openai_chat', null, null, '2026-03-02T00:00:00.000000Z', null)`);

  const store = new ActivityStore(db);
  expect(await thinkingLevels(store)).toEqual([
    { request_id: "req_a", selected_reasoning_effort: "high" },
    { request_id: "req_b", selected_reasoning_effort: null },
    { request_id: "req_c", selected_reasoning_effort: null },
  ]);
  // Opening it again changes nothing.
  expect(await thinkingLevels(new ActivityStore(db))).toHaveLength(3);
});

test("recording a step writes its thinking level", async () => {
  const store = new ActivityStore(new Database(":memory:"));
  store.record({
    request_id: "req_1",
    organization_id: "org",
    source_protocol: "openai_chat",
    status: "completed",
    decision_details: { strategy: "dari", selected_reasoning_effort: "low" },
  });
  expect(await thinkingLevels(store)).toEqual([{ request_id: "req_1", selected_reasoning_effort: "low" }]);
});
