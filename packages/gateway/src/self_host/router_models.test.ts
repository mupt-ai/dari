import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { migrateSavedModelLists } from "./router_models.js";
import { testRouters } from "./routers_test_support.js";

// Earlier gateways kept the picker's lists in a table of their own; each
// becomes its router's saved spec once, and the table goes.
test("model lists an earlier gateway saved become their routers' specs", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE router_models (router_id TEXT NOT NULL, agent TEXT NOT NULL, models TEXT NOT NULL, PRIMARY KEY (router_id, agent))");
  const insert = db.query("INSERT INTO router_models VALUES (?, ?, ?)");
  insert.run("default", "", JSON.stringify([{ id: "openai/gpt-6.2-sol", thinking: ["high"] }]));
  insert.run("default", "codex", JSON.stringify([{ id: "openai/gpt-6.1-terra" }]));
  insert.run("gone", "", JSON.stringify([{ id: "openai/gpt-6.2-sol" }]));
  const routers = testRouters({ solo: { models: ["openai/gpt-5.5"] } }, db);

  migrateSavedModelLists(db, routers);

  const served = routers.get("default")!;
  expect(served.source).toBe("saved");
  expect(served.router.models).toEqual([{ id: "openai/gpt-6.2-sol", thinking: ["high"] }]);
  expect(served.router.agentModels).toEqual({ codex: [{ id: "openai/gpt-6.1-terra" }] });
  expect(routers.get("solo")!.source).toBe("file");
  expect(routers.get("gone")).toBeUndefined();
  expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'router_models'").get()).toBeNull();
  // A second start finds nothing to move.
  migrateSavedModelLists(db, routers);
});
