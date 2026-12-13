import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import type { Gateway } from "./gateway.js";
import { decodeRequestBody } from "./ingress/request_body.js";
import { isRecord } from "./telemetry/ingest_values.js";
import { errorResponse, HttpError } from "./http/errors.js";

export { withoutProviderNetworkTools } from "./http/provider_network_tools.js";

type Payload = Record<string, unknown>;

interface NodeMount {
  mountPath: string;
  /** Return a response to decline a matched call before reading its body. */
  beforeRequest?: () => Response | void | Promise<Response | void>;
  /** Return a new JSON object to rewrite the body, or the original to keep its bytes. */
  rewriteBody?: (payload: Payload) => Payload;
}

export interface NodeHandlerOptions extends NodeMount {
  gateway?: never;
  url: URL;
  handle: (request: Request) => Response | Promise<Response>;
}

export type ServeNodeOptions = NodeHandlerOptions | NodeMount & {
  gateway: Gateway;
  handle?: never;
};

/** Serve a Fetch handler under a Node HTTP path. Unmatched requests are left untouched. */
export async function serveNode(
  request: IncomingMessage,
  response: ServerResponse,
  options: ServeNodeOptions,
): Promise<boolean> {
  const target = options.gateway
    ? new URL(request.url ?? "/", "http://localhost")
    : new URL(options.url);
  const { pathname } = target;
  const prefix = options.mountPath.replace(/\/$/, "");
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return false;
  target.pathname = pathname.slice(prefix.length) || "/";

  const abort = new AbortController();
  request.once("aborted", () => abort.abort());
  response.once("close", () => {
    if (!response.writableEnded) abort.abort();
  });
  const refused = await options.beforeRequest?.();
  if (refused) request.resume();
  const answer = refused ?? (await dispatch(request, target, options, abort.signal));
  if (abort.signal.aborted) {
    await answer.body?.cancel();
    return true;
  }
  const headers = Object.fromEntries(answer.headers);
  const cookies = answer.headers.getSetCookie();
  response.writeHead(answer.status, cookies.length ? { ...headers, "set-cookie": cookies } : headers);
  if (!answer.body || request.method === "HEAD") {
    response.end();
    await answer.body?.cancel();
  } else {
    try {
      const stream = Readable.fromWeb(answer.body as unknown as NodeReadableStream);
      await pipeline(stream, response, { signal: abort.signal });
    } catch (error) {
      if (!abort.signal.aborted) throw error;
    }
  }
  return true;
}

async function dispatch(
  request: IncomingMessage,
  target: URL,
  options: ServeNodeOptions,
  signal: AbortSignal,
): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  let body: BodyInit | undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    try {
      // Keep the socket writable for a 4xx even when a decoder stops reading early.
      const raw = await decodeRequestBody(request.iterator({ destroyOnReturn: false }), headers);
      body = options.rewriteBody ? rewriteJson(raw, options.rewriteBody) : raw;
    } catch (error) {
      request.resume();
      return errorResponse(error instanceof HttpError
        ? error
        : new HttpError(400, "Request body could not be decoded."));
    }
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  const input = new Request(target, { method: request.method, headers, body, signal });
  return options.gateway ? options.gateway.fetch(input) : options.handle(input);
}

function rewriteJson(raw: ArrayBuffer, rewrite: (payload: Payload) => Payload): ArrayBuffer | string {
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return raw; // Leave invalid JSON to the handler's protocol-specific validation.
  }
  if (!isRecord(payload)) return raw;
  const rewritten = rewrite(payload);
  return rewritten === payload ? raw : JSON.stringify(rewritten);
}

/** Let the endpoint or pinned model choose effort across Chat, Responses and Messages. */
export function withoutEffort(payload: Payload): Payload {
  const {
    reasoning: _reasoning,
    reasoning_effort: _effort,
    thinking: _thinking,
    ...rest
  } = payload;
  if (isRecord(rest.output_config) && "effort" in rest.output_config) {
    const { effort: _outputEffort, ...kept } = rest.output_config;
    rest.output_config = kept;
  }
  return rest;
}

/** Qualify a native model ID for a strict provider grant. */
export function providerModelBody(payload: Payload, provider: string): Payload {
  const model = payload.model;
  if (typeof model !== "string" || model.startsWith("dari/model/")) return payload;
  const id = model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;
  return { ...payload, model: `dari/model/${provider}/${id}` };
}
