import { isRecord } from "@mupt-ai/dari-router/policy-engine";

import { HttpError } from "../http/errors.js";
import { deviceWentOffline } from "../grants/errors.js";
import { failureWithCode, isProviderFailureMessage, providerFailureFromCaught, providerFailureFromEvent } from "../runtime/provider_stream_outcome.js";
import type { CapturedProviderResponse, ProviderResponseCapture } from "./response_capture.js";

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

/**
 * The failure of a call to a plan on the user's computer, once the Link relay
 * said that computer went offline: `link_device_offline`, naming the computer,
 * rather than whatever the cut-off stream looked like to the provider client.
 * Undefined when the relay said no such thing: the computer's own failure
 * stays the provider's.
 */
export function failureWithDeviceOffline(
  failure: Record<string, unknown>,
  capture: ProviderResponseCapture | undefined,
): Record<string, unknown> | undefined {
  const offline = capture?.deviceOffline;
  if (offline === undefined) return undefined;
  const { code, message } = deviceWentOffline(offline.device);
  const marked = failureWithCode(failure, code, message);
  return offline.undelivered ? { ...marked, [UNDELIVERED]: true } : marked;
}

const UNDELIVERED = "link_device_undelivered";

/**
 * Whether the failure is a computer the relay never handed the call to: then
 * nothing reached a provider, and the same account on another computer may
 * serve it. A computer that dropped after it was handed the call may have
 * sent it on, so that call is not served again.
 */
export function deviceCallUndelivered(failure: Record<string, unknown>): boolean {
  return failure[UNDELIVERED] === true;
}

/** A stream from a computer whose failure, if the computer went offline, says so. */
export async function* withDeviceOffline(
  events: AsyncIterable<Record<string, unknown>>,
  capture: ProviderResponseCapture | undefined,
): AsyncIterable<Record<string, unknown>> {
  try {
    for await (const event of events) {
      if (event.type === "error") {
        const failure = failureWithDeviceOffline(providerFailureFromEvent(event), capture);
        yield failure === undefined ? event : { ...event, error: failure };
      } else if (event.type === "done" && isRecord(event.message) && isProviderFailureMessage(event.message)) {
        const failure = failureWithDeviceOffline(event.message, capture);
        yield failure === undefined ? event : { ...event, message: failure };
      } else {
        yield event;
      }
    }
  } catch (error) {
    // The cut-off stream broke the provider client's parser (a half-sent event).
    const failure = failureWithDeviceOffline(providerFailureFromCaught(error), capture);
    if (failure === undefined) throw error;
    yield { type: "error", error: failure };
  }
}
