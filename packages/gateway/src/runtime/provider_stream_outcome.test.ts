import { expect, test } from "bun:test";

import {
  providerFailureFromCaught,
  providerFailureMessage,
  providerRefusal,
} from "./provider_stream_outcome.js";

test("scrubs provider failure details before exposing them", () => {
  expect(
    providerFailureMessage({
      errorMessage: "503 provider overloaded with sk-streamsecret9876",
    }),
  ).toBe("503 provider overloaded with sk-…");
});

test("preserves structured provider failure details for reporting", () => {
  expect(
    providerFailureFromCaught({
      status: 502,
      code: "provider_configuration_error",
      error: { message: "No base URL is configured" },
    }),
  ).toEqual({
    stopReason: "error",
    errorMessage: "Provider request failed.",
    content: [],
    status: 502,
    code: "provider_configuration_error",
    error: { message: "No base URL is configured" },
  });
});

test("a provider refusal reads as the provider's own message and status", () => {
  const refusal = (errorMessage: string) => providerRefusal({ errorMessage });
  // Anthropic's and OpenAI's SDKs: the status, then the body.
  expect(refusal('429 {"type":"error","error":{"type":"rate_limit_error","message":"Your credit balance is too low."}}'))
    .toEqual({ status: 429, text: "Your credit balance is too low." });
  // Google's: the body's own code, after words of its own.
  expect(refusal('got status: 429 Too Many Requests. {"error":{"code":429,"message":"Quota exceeded.","status":"RESOURCE_EXHAUSTED"}}'))
    .toEqual({ status: 429, text: "Quota exceeded." });
  expect(refusal('[{"error":{"code":503,"message":"The model is overloaded."}}]'))
    .toEqual({ status: 503, text: "The model is overloaded." });
  // Anything else stays as sent.
  expect(refusal("529 Overloaded")).toEqual({ status: 529, text: "Overloaded" });
  expect(refusal("socket hang up")).toEqual({ status: null, text: "socket hang up" });
});
