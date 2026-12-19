import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readLocalModels } from "./local_models.js";

const entry = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  pid: process.pid,
  id: "local/qwen",
  baseUrl: "http://127.0.0.1:8123/v1",
  contextWindow: 32768,
  maxOutputTokens: 8192,
  input: ["text"],
  thinking: ["off", "high"],
  ...overrides,
});

function dir(files: Record<string, string>): string {
  const path = mkdtempSync(join(tmpdir(), "local-models-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
  return path;
}

test("only entries of running launches are listed", () => {
  const listed = readLocalModels(dir({
    "a.json": entry(),
    "dead.json": entry({ pid: 2 ** 22 + 1, id: "local/gone" }),
    "other.json": entry({ id: "openai/gpt-6.1-sol" }),
    "broken.json": "{",
  }));
  expect(listed.models).toEqual([{ id: "local/qwen", sources: ["key"], thinking: ["off", "high"] }]);
  expect(listed.providers.local?.baseUrl).toBe("http://127.0.0.1:8123/v1");
});

test("an engine at another address is not offered beside the first", () => {
  const listed = readLocalModels(dir({
    "a.json": entry(),
    "b.json": entry({ id: "local/other", baseUrl: "http://127.0.0.1:9999/v1" }),
  }));
  expect(listed.models.map((model) => model.id)).toEqual(["local/qwen"]);
});
