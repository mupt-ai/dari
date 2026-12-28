import { explicitModelSlug } from "../protocol/input/router_model.js";
import { digest, LIFETIME_MS, type DeviceAttempt } from "./device_attempt.js";

const CLOCK_SKEW_MS = 5_000;

// The computer's side of an attempt, as dlink checks it (dari-link/internal).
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
