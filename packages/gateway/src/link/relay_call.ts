import { RELAY_REPLACED_HEADER } from "../platform/routing_contract.js";

// Long enough for the next ask to be routed to the revision that took over.
export const RELAY_ASK_AGAIN_MS = 1_000;

/**
 * The Link relay's answer to `ask`. A relay revision that has been replaced
 * refuses a call for a computer that has left it, without handing the call
 * on, and says so (`RELAY_REPLACED_HEADER`). That call is asked once more and
 * reaches the revision the computer is on now. Nothing runs twice, because the
 * first ask never reached a computer; `ask` must be able to send the same
 * request again.
 */
export async function askLinkRelay(ask: () => Promise<Response>, waitMs = RELAY_ASK_AGAIN_MS): Promise<Response> {
  const response = await ask();
  if (response.status !== 503 || !response.headers.has(RELAY_REPLACED_HEADER)) return response;
  await response.body?.cancel();
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return await ask();
}
