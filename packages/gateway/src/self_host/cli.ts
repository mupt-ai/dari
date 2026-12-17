import { runRuntime, startServerRuntime } from "./main.js";

/** The Go launcher supplies the local database, session key and listener port. */
export async function runCli() {
  const env = process.env as Record<string, string>;
  const key = env.DARI_GATEWAY_KEYS?.trim();
  if (!env.DARI_GATEWAY_DB || !env.PORT || !key || key.includes(",") || env.DARI_GATEWAY_PREPAID_KEY) {
    throw new Error("Start the local runtime through the Dari CLI.");
  }
  await runRuntime(startServerRuntime(env, { gatewayKeys: [key], databasePath: env.DARI_GATEWAY_DB, port: Number(env.PORT) }));
}

if (import.meta.main) await runCli();
