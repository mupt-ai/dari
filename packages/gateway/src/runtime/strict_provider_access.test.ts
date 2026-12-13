import { expect, test } from "bun:test";
import type { ResolvedRouter } from "../types.js";
import { strictProviderAccess } from "./strict_provider_access.js";

function resolve(model: string, overrides: Partial<ResolvedRouter> = {}) {
  const credentials = { strict: true, strict_providers: ["openai"], enabled_models: [], ...overrides } as unknown as ResolvedRouter;
  return strictProviderAccess(credentials, model);
}

test("provider grants accept explicit catalog IDs", () => {
  expect(resolve("dari/model/openai/gpt-5.5").credentials.enabled_models).toEqual(["openai/gpt-5.5"]);
});

test("mixed grants narrow to the requested model before credential lookup", () => {
  const grant = { enabled_models: ["custom/one", "custom/two"] };
  for (const model of ["custom/two", "openai/gpt-5.5"]) {
    expect(resolve(`dari/model/${model}`, grant).credentials.enabled_models).toEqual([model]);
  }
  expect(grant.enabled_models).toEqual(["custom/one", "custom/two"]);
  for (const id of ["dari/routing", "gpt-5.5", "dari/model/openai/not-a-real-model", "dari/model/anthropic/claude-sonnet-5-5"]) {
    expect(resolve(id, grant).refused).toBe(true);
  }
});

test("grant-only routers refuse ungranted requests with strict errors", () => {
  for (const [id, code] of [
    ["dari/routing", "strict_model_required"],
    ["gpt-5.5", "strict_model_required"],
    ["dari/model/openai/not-a-real-model", "model_not_enabled"],
    ["dari/model/anthropic/claude-sonnet-5-5", "model_not_enabled"],
  ]) {
    expect(() => resolve(id!)).toThrow(expect.objectContaining({ code }));
  }
});

test("non-strict routers do not acquire provider access", () => {
  expect(resolve("gpt-5.5", { strict: false }).credentials.enabled_models).toEqual([]);
});

test("invalid provider configuration fails explicitly", () => {
  expect(() => resolve("dari/model/openai/gpt-5.5", { strict_providers: ["typo"] })).toThrow("Unknown strict provider");
});
