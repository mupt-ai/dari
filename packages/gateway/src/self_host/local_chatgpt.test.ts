import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { localChatGPTBinding } from "./local_chatgpt.js";
import { SubscriptionStore } from "./subscriptions/index.js";
import { tokens } from "./subscriptions/test_support.js";

test("only the owner's ChatGPT sign-in has a binding, which changes with its account", () => {
  const store = new SubscriptionStore(new Database(":memory:"));
  const account = store.connect(tokens({ provider: "openai_codex", accountId: "workspace" }), null)!;
  const binding = localChatGPTBinding(store, account);
  expect(binding).toMatch(/^siwc_[a-f0-9]{64}$/);
  expect(localChatGPTBinding(store, { ...account, refreshToken: "codex" })).toBeNull();
  expect(localChatGPTBinding(store, { ...account, owner: "other" })).toBeNull();
  expect(localChatGPTBinding(store, { ...account, accountId: "other" })).not.toBe(binding);
});
