import { readFileSync } from "node:fs";
import { join } from "node:path";

import { providerForModel } from "@mupt-ai/dari-router/policy-engine";
import { antigravityModel } from "../harnesses/antigravity.js";
import { HttpError } from "../http/errors.js";
import { LOCAL_PROVIDER, PRIVATE_HEADER } from "../platform/routing_contract.js";
import { explicitModelId } from "../protocol/input/router_model.js";
import { alive } from "./local_models.js";

/**
 * A launch with `--private`, which the Dari CLI registers for the length of the
 * launch (`DARI_GATEWAY_PRIVATE_SESSIONS` names the directory): `<token>.json`
 * for the session whose calls come in under `/private/<token>`.
 *
 * Until the user lets its agent leave private mode, the session reaches nothing
 * beyond this computer: each call is served on its local model, whatever model
 * the call names. After, calls for the local model are served on the model the
 * launch would otherwise have started on, and the rest as named. Either way its
 * requests stay out of Activity.
 */
export type PrivateSession = {
  // The local model the launch starts on, as the agent names it.
  model: string;
  escalateTo: string;
  escalated: boolean;
};

const SESSION_PATH = /^\/private\/([0-9a-f]{32})(\/.*)$/;

/** The session a call's path names, with the path past it; null for any other call. */
export function privateSessionPath(pathname: string): { token: string; rest: string } | null {
  const match = SESSION_PATH.exec(pathname);
  return match === null ? null : { token: match[1]!, rest: match[2]! };
}

export function readPrivateSession(dir: string | undefined, token: string): PrivateSession {
  let raw: Record<string, unknown> | null = null;
  try {
    if (dir !== undefined) raw = JSON.parse(readFileSync(join(dir, `${token}.json`), "utf8"));
  } catch {
    raw = null;
  }
  const { model, escalateTo, escalated, pid } = raw ?? {};
  // Only a model an engine on this computer serves keeps the session on it.
  if (typeof pid !== "number" || !alive(pid) || typeof model !== "string" || typeof escalateTo !== "string"
    || providerForModel(explicitModelId(model) ?? model) !== LOCAL_PROVIDER) {
    throw new HttpError(403, "This private session has ended; start another with --private.", "permission_denied");
  }
  return { model, escalateTo, escalated: escalated === true };
}

/** The call as the session makes it: at the path past the session, private, and on the session's model. */
export async function privateSessionRequest(request: Request, session: PrivateSession, rest: string): Promise<Request> {
  const url = new URL(request.url);
  url.pathname = rest;
  const headers = new Headers(request.headers);
  headers.set(PRIVATE_HEADER, "true");
  // A Gemini API call names its model in its path.
  const gemini = GEMINI_MODEL_CALL.exec(rest);
  if (gemini !== null) {
    // Keep the effort suffix only for this exact local model. Once the
    // user leaves private mode, switch away from its variants as well.
    const requested = decodeURIComponent(gemini[2]!);
    const base = antigravityModel(requested).model;
    const model = base === session.model
      ? (session.escalated ? session.escalateTo : requested)
      : servedModel(session, requested);
    url.pathname = `${gemini[1] ?? ""}/v1beta/models/${encodeURIComponent(model)}:${gemini[3]}`;
  }
  let body: string | undefined;
  if (request.method === "POST") {
    body = await request.text();
    const payload = gemini === null ? jsonObject(body) : null;
    if (typeof payload?.model === "string" && servedModel(session, payload.model) !== payload.model) {
      body = JSON.stringify({ ...payload, model: servedModel(session, payload.model) });
      headers.delete("content-length");
    }
  }
  return new Request(url, { method: request.method, headers, body, signal: request.signal });
}

const GEMINI_MODEL_CALL = /^(\/[^/]+)?\/v1beta\/models\/(.+):(generateContent|streamGenerateContent|countTokens)$/;

// The model a call that names `model` is served on: the session's own until
// it leaves private mode, and after, the one it would have started on in
// place of its own.
function servedModel(session: PrivateSession, model: string): string {
  if (!session.escalated) return session.model;
  return model === session.model ? session.escalateTo : model;
}

function jsonObject(body: string): Record<string, unknown> | null {
  try {
    const payload: unknown = JSON.parse(body);
    return typeof payload === "object" && payload !== null && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
