/* Gemini clients hand back a part's `thoughtSignature` verbatim on the next
   turn. Dari puts the turn's reasoning state there: each reasoning item's
   continuation envelope (or portable state), as a JSON array behind a prefix
   that tells it apart from Google's own signatures. The field is bytes, which
   clients such as Antigravity CLI parse, so the whole value is base64. */
const PREFIX = "dari_reasoning:";

export function encodeGeminiThoughtSignature(states: readonly string[]): string {
  return Buffer.from(PREFIX + JSON.stringify(states)).toString("base64");
}

// Null for any signature Dari did not write, including the clients' synthetic
// `skip_thought_signature_validator`.
export function decodeGeminiThoughtSignature(signature: string): string[] | null {
  const decoded = Buffer.from(signature, "base64").toString("utf8");
  if (!decoded.startsWith(PREFIX)) return null;
  try {
    const states: unknown = JSON.parse(decoded.slice(PREFIX.length));
    return Array.isArray(states) && states.every((state) => typeof state === "string") ? states : null;
  } catch {
    return null;
  }
}
