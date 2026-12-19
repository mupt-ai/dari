import { timingSafeEqual } from "node:crypto";

// A self-hosted gateway is one tenant; these stand in for the hosted
// organization and the user a personal subscription belongs to.
export const SELF_HOSTED_ORGANIZATION_ID = "self-hosted";
export const SELF_HOSTED_USER_ID = "self-hosted";

export function gatewayKeyIndex(keys: readonly string[], presented: string): number | null {
  const candidate = Buffer.from(presented);
  for (const [index, key] of keys.entries()) {
    const expected = Buffer.from(key);
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
      return index;
    }
  }
  return null;
}

/** The id of the gateway key presented (`gateway_key_1`, ...), or null for an unknown key. */
export function gatewayKeyId(keys: readonly string[], presented: string): string | null {
  const index = gatewayKeyIndex(keys, presented);
  return index === null ? null : `gateway_key_${index + 1}`;
}
