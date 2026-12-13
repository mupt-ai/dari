import { createHash, randomUUID } from "node:crypto";
import { explicitModelSlug } from "../protocol/input/router_model.js";

export const DEVICE_PLAN_HEADER = "x-dari-device-plan";
export const ATTEMPT_HEADER = "x-dari-device-attempt";
const LIFETIME_MS = 60_000;
const CLOCK_SKEW_MS = 5_000;

// Authenticated by the relay's service credential and the paired socket.
// The digest binds the path and exact request body, including its output limits.
// Only the owner may admit, retry elsewhere or settle the logical request.
type DeviceAttempt = {
  owner: "hosted";
  id: string;
  expires: number;
  device: string;
  plan: string;
  model: string;
  request: string;
};

function digest(path: string, body: Uint8Array): string {
  return createHash("sha256").update(path).update("\0").update(body).digest("base64url");
}

export async function delegateRequest(request: Request, model: string): Promise<Request> {
  const plan = request.headers.get(DEVICE_PLAN_HEADER);
  if (!plan) throw new Error("Missing device plan.");
  const url = new URL(request.url);
  const target = url.pathname.match(/\/internal\/devices\/([^/]+)(\/v1\/.+)$/);
  if (!target || request.method !== "POST") throw new Error("Invalid device endpoint.");
  const body = new Uint8Array(await request.arrayBuffer());
  const headers = new Headers(request.headers);
  headers.set(ATTEMPT_HEADER, issueAttempt(decodeURIComponent(target[1]!), plan, model, target[2]! + url.search, body));
  return new Request(request.url, { method: "POST", headers, body, signal: request.signal, redirect: "error" });
}

export function issueAttempt(device: string, plan: string, model: string, path: string, body: Uint8Array): string {
  const attempt: DeviceAttempt = {
    owner: "hosted",
    id: randomUUID(),
    expires: Date.now() + LIFETIME_MS,
    device,
    plan,
    model,
    request: digest(path, body),
  };
  return Buffer.from(JSON.stringify(attempt)).toString("base64url");
}

// Shared across socket moves. Consume before dispatch, even if canceled.
export class DeviceAttempts {
  private readonly used = new Map<string, number>();

  accept(encoded: string, device: string | null, plan: string, path: string, body: Uint8Array): string | null {
    try {
      const attempt: DeviceAttempt = JSON.parse(Buffer.from(encoded, "base64url").toString());
      const now = Date.now();
      if (attempt.owner !== "hosted" || typeof attempt.id !== "string" || !attempt.id ||
          !Number.isSafeInteger(attempt.expires) || attempt.expires <= now || attempt.expires > now + LIFETIME_MS + CLOCK_SKEW_MS ||
          device === null || attempt.device !== device || attempt.plan !== plan ||
          typeof attempt.model !== "string" || !attempt.model || attempt.request !== digest(path, body) ||
          JSON.parse(Buffer.from(body).toString()).model !== explicitModelSlug(attempt.model)) return null;
      for (const [id, expiry] of this.used) if (expiry <= now) this.used.delete(id);
      if (this.used.has(attempt.id)) return null;
      this.used.set(attempt.id, attempt.expires);
      return attempt.model;
    } catch {
      return null;
    }
  }
}
