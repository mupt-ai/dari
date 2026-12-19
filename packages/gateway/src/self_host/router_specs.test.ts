import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadRouterSpecDirectory, RouterSpecStore, storedSpec } from "./router_specs.js";

const SPEC = "name: Thinking Off\nmain:\n  - models:\n      - id: openai/gpt-6.1-sol\n        thinking:\n          - off\n";
const PLAIN = (name: string) => `name: ${name}\nmain:\n  - models:\n      - anthropic/claude-opus-5-5\n`;
const THINKING_OFF = [{ kind: "tier", route: "auto", models: [{ id: "openai/gpt-6.1-sol", thinking: ["off"], sources: ["plan"] }] }];

test("a saved spec outlives the process, as written, until it is removed", () => {
  const db = new Database(":memory:");
  new RouterSpecStore(db).save("thinking", storedSpec(SPEC));

  const reopened = new RouterSpecStore(db);
  expect(reopened.get("thinking")).toMatchObject({
    source: "saved",
    name: "Thinking Off",
    text: SPEC,
    router: { main: THINKING_OFF },
  });
  expect(reopened.remove("thinking")?.name).toBe("Thinking Off");
  expect(new RouterSpecStore(db).get("thinking")).toBeUndefined();
});

test("a saved spec is served in place of a spec file of its id", () => {
  const files = new Map([["shared", storedSpec(PLAIN("From File"))]]);
  const store = new RouterSpecStore(new Database(":memory:"), files);
  expect(store.get("shared")).toMatchObject({ source: "file", name: "From File" });
  store.save("shared", storedSpec(SPEC));
  expect(store.get("shared")).toMatchObject({ source: "saved", name: "Thinking Off" });
  store.remove("shared");
  expect(store.get("shared")).toMatchObject({ source: "file", name: "From File" });
});

test("a routers directory serves each YAML file as the router its name names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dari-routers-"));
  writeFileSync(join(dir, "thinking.yaml"), SPEC);
  writeFileSync(join(dir, "plain.yml"), PLAIN("Plain"));
  writeFileSync(join(dir, "README.md"), "not a spec");
  const specs = await loadRouterSpecDirectory(dir);
  expect([...specs.keys()]).toEqual(["plain", "thinking"]);
  expect<unknown>(specs.get("thinking")?.router.main).toEqual(THINKING_OFF);

  writeFileSync(join(dir, "broken.yaml"), "name: Broken\nmodels:\n  - openai/gpt-6.1-sol\n");
  await expect(loadRouterSpecDirectory(dir)).rejects.toThrow("Router spec broken.yaml: The router spec has unknown field models");
});
