import { readCodexUsage } from "../../providers/codex_usage.js";
import { refreshedAccessToken } from "./access.js";
import type { OAuthFetch } from "../oauth.js";
import { planUsage } from "./reports.js";
import { codexSignIn, sdkPlan, type ProviderBaseUrls } from "./resets.js";
import type { PlanRecord, PlanStore } from "./store.js";

/**
 * Claude Code, ChatGPT, and Muse Code report usage on the responses the
 * gateway serves. OpenCode Go and Vercel Token Pass do not: Go reports it from
 * a usage endpoint that takes the plan's workspace, and Token Pass its
 * remaining credit from AI Gateway's credits endpoint. A Claude Code plan
 * that served nothing lately reports it from Claude Code's usage endpoint, as
 * hosted Dari reads it. Accounts rechecks supported plans on every listing.
 */
// Only idle sync skips recent attempts.
const READ_INTERVAL_MS = 60_000;

// Reads that recorded nothing (failed, or no running window), so such a plan is
// not re-read on every listing. A recorded reading stamps the credential
// itself, which a reconnect clears.
const unrecordedAt = new Map<string, number>();
const pendingReads = new Map<string, Promise<void>>();

type UsageReadOptions = { fetch: OAuthFetch; now: Date; baseUrls?: ProviderBaseUrls };

/** Recheck usage on demand or refresh stale plans during idle sync; a failed read keeps the last reading. */
export async function refreshStaleUsage(
  store: PlanStore,
  options: Omit<UsageReadOptions, "now"> & { now?: Date; onDemand?: boolean },
): Promise<void> {
  const now = options.now ?? new Date();
  const due = (at: number | undefined) => now.getTime() - (at ?? 0) >= READ_INTERVAL_MS;
  const stale = [...store.list("anthropic_claude_code"), ...store.list("opencode_go"), ...store.list("vercel_token_pass")];
  // Accounts and the CLI may ask for a Codex report; the idle sync doesn't poll for it.
  if (options.onDemand) stale.push(...store.list("openai_codex").filter(codexSignIn));
  await Promise.all(stale.map((credential) => {
    if (!options.onDemand && !due(credential.usage?.observedAt.getTime())) return;
    // A new listing can arrive after the first caller left but before its read
    // landed. Wait for that report instead of replying with the stale cache.
    const pending = pendingReads.get(credential.id);
    if (pending !== undefined) return pending;
    const read = (async () => {
      if (codexSignIn(credential)) {
        await readCodexPlanUsage(store, credential, { ...options, now });
        return;
      }
      if (!options.onDemand && !due(unrecordedAt.get(credential.id))) return;
      unrecordedAt.set(credential.id, now.getTime());
      await readUsage(store, credential, { ...options, now });
    })().catch((error: unknown) => {
      console.error(`subscription usage read failed for ${credential.name}:`, error instanceof Error ? error.message : error);
    }).finally(() => {
      pendingReads.delete(credential.id);
    });
    pendingReads.set(credential.id, read);
    return read;
  }));
}

async function readCodexPlanUsage(store: PlanStore, credential: PlanRecord, options: UsageReadOptions) {
  let tokenVersion: number | undefined;
  const usage = await readCodexUsage({
    credentialId: credential.id,
    onDemand: true,
    now: options.now.getTime(),
    fetch: options.fetch,
    ...(options.baseUrls?.codex === undefined ? {} : { baseUrl: options.baseUrls.codex }),
    accessToken: async () => {
      const token = await refreshedAccessToken(store, credential, options);
      const current = store.get(credential.id);
      if (current === null || current.accessToken !== token || !codexSignIn(current)) return null;
      tokenVersion = current.tokenVersion;
      return token;
    },
  });
  if (usage === null) return;
  const current = store.get(credential.id);
  // A reconnect can replace the account under the same id, and a reset can
  // record newer usage while the report is in flight. Neither should be lost.
  if (current === null || current.tokenVersion !== tokenVersion || (current.usage !== null && current.usage.observedAt > options.now)) return;
  store.recordUsage(credential.id, usage, options.now);
}

async function readUsage(
  store: PlanStore,
  credential: PlanRecord,
  options: UsageReadOptions,
): Promise<void> {
  const token = await refreshedAccessToken(store, credential, options);
  const source = store.get(credential.id);
  if (source === null || source.accessToken !== token) return;
  const usage = await planUsage(sdkPlan(source, token, options.baseUrls), options.fetch, options.now);
  if (usage === null) return;
  // A reconnect or a newer response can arrive while the report is in flight.
  const current = store.get(credential.id);
  if (current === null || current.tokenVersion !== source.tokenVersion || (current.usage !== null && current.usage.observedAt > options.now)) return;
  unrecordedAt.delete(credential.id);
  store.recordUsage(credential.id, usage, options.now);
}
