import { isRecord } from "@mupt-ai/dari-router/policy-engine";

import { delegateRequest } from "../link/device_attempt.js";
import { askLinkRelay } from "../link/relay_call.js";
import { DEVICE_OFFLINE_COMMENT, RELAY_UNDELIVERED_HEADER } from "../platform/routing_contract.js";

export type CapturedProviderResponse = {
  status: number;
  headers: Headers;
  bodyText: string;
};

export type ProviderFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ProviderResponseCapture = {
  fetch: ProviderFetch;
  // Sees each raw provider stream event, for refusals sent as an event.
  providerEvent: (event: unknown) => void;
  last: CapturedProviderResponse | undefined;
  // Headers of the last successful provider response, which carry a
  // subscription's remaining usage.
  succeeded: Headers | undefined;
  // The `subscription` of the last successful stream's
  // `response.subscription_usage` event, which Meta's Muse Code plans send
  // last instead of usage headers; null once a stream ends without one.
  streamedSubscriptionUsage: Promise<unknown>;
  // Set when the Link relay said the user's computer serving the call went
  // offline: refused before it answered, or its stream cut off mid-response.
  // The computer's name, when the relay knew it, and whether the relay said
  // no computer was handed the call (see RELAY_UNDELIVERED_HEADER).
  deviceOffline: { device: string | null; undelivered: boolean } | undefined;
};

const SUBSCRIPTION_USAGE_EVENT = "response.subscription_usage";
const MAX_SCANNED_LINE = 64 * 1024;

const CAPTURED_BODY_MAX_BYTES = 64 * 1024;

/**
 * A fetch wrapper that remembers the last failed provider response, and the
 * headers of the last successful one. pi-ai
 * flattens provider errors into one message string before they reach the
 * runtime, so this is the only place the status, rate-limit headers, and
 * structured error body of a rejected call can still be read.
 */
export function createProviderResponseCapture(
  options: { fetch?: ProviderFetch; watchSubscriptionUsage?: boolean; watchDeviceOffline?: boolean; deviceModel?: string } = {},
): ProviderResponseCapture {
  const capture: ProviderResponseCapture = {
    last: undefined,
    succeeded: undefined,
    streamedSubscriptionUsage: Promise.resolve(null),
    deviceOffline: undefined,
    // A refused HTTP response, with its headers, is the better record.
    providerEvent: (event) => {
      if (capture.last !== undefined) return;
      const refusal = refusalEvent(event);
      if (refusal !== undefined) capture.last = refusal;
    },
    fetch: async (input, init) => {
      // A call to a plan on the user's computer goes through the Link relay.
      const delegated = options.deviceModel === undefined ? undefined
        : await delegateRequest(new Request(input, init), options.deviceModel);
      const response = delegated !== undefined
        ? await askLinkRelay(() => globalThis.fetch(delegated.clone()))
        : options.watchDeviceOffline === true && canSendAgain(input, init)
        ? await askLinkRelay(() => globalThis.fetch(input, init))
        : await (options.fetch ?? globalThis.fetch)(input, init);
      if (response.ok) {
        capture.succeeded = response.headers;
        if (
          (options.watchSubscriptionUsage !== true && options.watchDeviceOffline !== true)
          || response.body === null
          || !response.headers.get("content-type")?.includes("text/event-stream")
        ) {
          return response;
        }
        const watched = watchEventStream(response.body, (device) => {
          if (options.watchDeviceOffline === true) capture.deviceOffline = { device, undelivered: false };
        });
        if (options.watchSubscriptionUsage === true) capture.streamedSubscriptionUsage = watched.usage;
        return new Response(watched.body, response);
      }
      const bodyText = await readBodyPrefix(response.clone());
      capture.last = { status: response.status, headers: response.headers, bodyText };
      if (options.watchDeviceOffline === true) {
        const device = refusedOffline(response.status, bodyText);
        if (device !== undefined) capture.deviceOffline = { device, undelivered: response.headers.get(RELAY_UNDELIVERED_HEADER) === "1" };
      }
      return response;
    },
  };
  return capture;
}

/**
 * Codex calls run over a WebSocket, outside fetch. There the ChatGPT backend
 * refuses a call with an `error` event carrying the HTTP status (`status`, or
 * `status_code`) and headers it would have answered with, read here as that
 * response; any other event is undefined.
 */
function refusalEvent(event: unknown): CapturedProviderResponse | undefined {
  if (!isRecord(event) || event.type !== "error") return undefined;
  const status = typeof event.status === "number" ? event.status : event.status_code;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400) return undefined;
  const headers = new Headers();
  if (isRecord(event.headers)) {
    for (const [name, value] of Object.entries(event.headers)) {
      if (typeof value === "string" || typeof value === "number") headers.set(name, String(value));
    }
  }
  // The headers are kept as headers, not repeated in the body.
  const { headers: _headers, ...body } = event;
  return { status, headers, bodyText: JSON.stringify(body).slice(0, CAPTURED_BODY_MAX_BYTES) };
}

// A request whose body can be sent a second time: not a stream already read.
function canSendAgain(input: string | URL | Request, init: RequestInit | undefined): boolean {
  if (input instanceof Request) return false;
  const body = init?.body;
  return body == null || typeof body === "string" || body instanceof Uint8Array || body instanceof ArrayBuffer;
}

// The relay's 503 `link_device_offline`, with the computer's name when it
// knew it; undefined for any other refusal.
function refusedOffline(status: number, bodyText: string): string | null | undefined {
  if (status !== 503) return undefined;
  try {
    const { error } = JSON.parse(bodyText) as { error?: unknown };
    if (!isRecord(error) || error.code !== "link_device_offline") return undefined;
    return typeof error.device === "string" && error.device ? error.device : null;
  } catch {
    return undefined;
  }
}

// The computer's name on the relay's closing comment, or null when it named none.
function offlineDevice(line: string): string | null {
  try {
    const name: unknown = JSON.parse(line.slice(DEVICE_OFFLINE_COMMENT.length));
    return typeof name === "string" && name ? name : null;
  } catch {
    return null;
  }
}

/**
 * Passes a server-sent event stream through unchanged while watching for its
 * subscription usage event and for the Link relay's word that the computer
 * serving it went offline. The usage resolves when the stream ends or is
 * cancelled.
 */
function watchEventStream(source: ReadableStream<Uint8Array>, onDeviceOffline: (device: string | null) => void): {
  body: ReadableStream<Uint8Array>;
  usage: Promise<unknown>;
} {
  let found: unknown = null;
  let settle: (usage: unknown) => void = () => undefined;
  const usage = new Promise<unknown>((resolve) => { settle = resolve; });
  const decoder = new TextDecoder();
  const reader = source.getReader();
  // The usage event is small; a longer line (an image, a large output item)
  // is skipped rather than buffered.
  let line = "";
  let skipping = false;
  const take = (complete: string) => {
    if (complete.startsWith(DEVICE_OFFLINE_COMMENT)) {
      onDeviceOffline(offlineDevice(complete));
      return;
    }
    if (!complete.startsWith("data:") || !complete.includes(SUBSCRIPTION_USAGE_EVENT)) return;
    try {
      const event = JSON.parse(complete.slice(5)) as { type?: unknown; subscription?: unknown };
      if (event.type === SUBSCRIPTION_USAGE_EVENT) found = event.subscription ?? null;
    } catch {
      // Not this event; the stream itself is the client's to parse.
    }
  };
  const scan = (text: string) => {
    const pieces = text.split("\n");
    for (let index = 0; index < pieces.length; index += 1) {
      if (!skipping) line += pieces[index];
      if (line.length > MAX_SCANNED_LINE) {
        line = "";
        skipping = true;
      }
      if (index < pieces.length - 1) {
        if (!skipping) take(line.trimEnd());
        line = "";
        skipping = false;
      }
    }
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          scan(decoder.decode() + "\n");
          settle(found);
          controller.close();
          return;
        }
        scan(decoder.decode(value, { stream: true }));
        controller.enqueue(value);
      } catch (error) {
        settle(found);
        controller.error(error);
      }
    },
    async cancel(reason) {
      settle(found);
      await reader.cancel(reason);
    },
  });
  return { body, usage };
}

async function readBodyPrefix(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.length > CAPTURED_BODY_MAX_BYTES ? text.slice(0, CAPTURED_BODY_MAX_BYTES) : text;
  } catch {
    return "";
  }
}

const CAPTURE_KEY = Symbol("providerResponseCapture");

/**
 * A provider call that throws before returning a stream loses its capture with
 * the started state, so the error carries it to the attempt runner instead.
 */
export function attachProviderResponseCapture(
  error: unknown,
  capture: ProviderResponseCapture | undefined,
): unknown {
  if (capture !== undefined && typeof error === "object" && error !== null) {
    (error as Record<symbol, unknown>)[CAPTURE_KEY] = capture;
  }
  return error;
}

export function providerResponseCaptureFromError(error: unknown): ProviderResponseCapture | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const capture = (error as Record<symbol, unknown>)[CAPTURE_KEY];
  return capture === undefined ? undefined : (capture as ProviderResponseCapture);
}
