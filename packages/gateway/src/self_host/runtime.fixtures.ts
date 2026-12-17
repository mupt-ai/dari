import { startServerRuntime } from "./main.js";

/** Local integration tests and the stub process only. */
export async function startRuntime(env: Record<string, string>) {
  const gatewayKeys = (env.DARI_GATEWAY_KEYS ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
  if (gatewayKeys.length === 0) {
    throw new Error("Set DARI_GATEWAY_KEYS to the comma-separated keys clients authenticate with.");
  }
  return startServerRuntime(env, {
    gatewayKeys,
    databasePath: env.DARI_GATEWAY_DB ?? ":memory:",
    port: Number(env.PORT ?? "0"),
  });
}
