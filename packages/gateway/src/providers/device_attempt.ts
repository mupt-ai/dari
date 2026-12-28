import { createHash, randomUUID } from "node:crypto";

export const DEVICE_PLAN_HEADER = "x-dari-device-plan";
export const ATTEMPT_HEADER = "x-dari-device-attempt";
export const LIFETIME_MS = 60_000;

// Authenticated by the relay's service credential and the paired socket.
// The digest binds the path and exact request body, including its output limits.
// Only the owner may admit, retry elsewhere or settle the logical request.
export type DeviceAttempt = {
  owner: "hosted";
  id: string;
  expires: number;
  device: string;
  plan: string;
  model: string;
  request: string;
};

export function digest(path: string, body: Uint8Array): string {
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
