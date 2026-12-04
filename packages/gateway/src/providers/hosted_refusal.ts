import { isRecord } from "@mupt-ai/dari-router/policy-engine";

import { HttpError } from "../http/errors.js";
import type { CapturedProviderResponse } from "./response_capture.js";

const HOSTED_REFUSAL = "hosted_refusal";
// What a client acts on beside the error body: when to retry, and Codex's
// own usage-limit notice.
const RELAYED_HEADERS = ["retry-after", "x-codex-promo-message"];

type HostedRefusal = {
  status: number;
  message: string;
  code?: string;
  headers: Record<string, string>;
  // The rest of hosted's error object, such as a plan's `resets_at`.
  fields: Record<string, unknown>;
};

/** The `error.code` of hosted Dari's error response, if it has one. */
export function hostedErrorCode(captured: CapturedProviderResponse | undefined): string | undefined {
  if (captured === undefined) return undefined;
  try {
    const { error } = JSON.parse(captured.bodyText) as { error?: unknown };
    return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keep hosted Dari's own refusal on a failure, so a gateway connected to it
 * answers the client with hosted's status and words rather than wrapping
 * them in its own 502. Hosted answers in its client's shape: Anthropic's
 * `{type, error}` or OpenAI's `{error}`, both with `error.message`.
 */
export function failureWithHostedRefusal(
  failure: Record<string, unknown>,
  captured: CapturedProviderResponse | undefined,
): Record<string, unknown> {
  if (captured === undefined) return failure;
  let body: { type?: unknown; error?: unknown };
  try {
    body = JSON.parse(captured.bodyText) as typeof body;
  } catch {
    return failure;
  }
  const error = body.error;
  if (!isRecord(error) || typeof error.message !== "string" || !error.message.trim()) return failure;
  const { message, code, type, ...fields } = error;
  // An OpenAI-shaped error's type is one an OpenAI client reads (Codex's
  // `usage_limit_reached`); an Anthropic one's is not.
  if (body.type !== "error" && type !== undefined) fields.type = type;
  const headers = Object.fromEntries(RELAYED_HEADERS.flatMap((name) => {
    const value = captured.headers.get(name);
    return value === null ? [] : [[name, value]];
  }));
  const refusal: HostedRefusal = {
    status: captured.status,
    message,
    ...(typeof code === "string" ? { code } : {}),
    headers,
    fields,
  };
  return { ...failure, [HOSTED_REFUSAL]: refusal };
}

export function hostedRefusalError(failure: Record<string, unknown>): HttpError | null {
  const refusal = failure[HOSTED_REFUSAL];
  if (!isRecord(refusal)) return null;
  const { status, message, code, headers, fields } = refusal as HostedRefusal;
  return new HttpError(status, message, code ?? "provider_execution_failed", undefined, headers, fields);
}
