import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";

const TAKEOVER_WAIT_MS = 10_000;
const START_LIMIT_MS = 20_000;

/**
 * End this process if it is not ready to take over in time: the CLI waits for
 * it to serve or exit. The returned function lifts the limit.
 */
export function limitStart(): () => void {
  const limit = setTimeout(() => {
    console.error(`dari-gateway: Not ready after ${START_LIMIT_MS / 1000} seconds.`);
    process.exit(1);
  }, START_LIMIT_MS);
  return () => clearTimeout(limit);
}

/**
 * Whether this gateway was asked to leave, in a private file only a gateway
 * launched by this computer's CLI has: `<pid> <expires>`, and `now` from a
 * gateway that is ready to serve in its place (`takeOver`). An older CLI asks
 * without it and starts the next gateway only once this process is gone, so
 * that one waits until it is idle. A cancelled, stale, or
 * different process's request must never stop us.
 */
export function claimUpdate(path: string, idle: () => boolean): boolean {
  if (!existsSync(path)) return false;
  try {
    const [pid, expires, now] = readFileSync(path, "utf8").split(" ");
    if (pid !== String(process.pid) || !(Number(expires) > Date.now())) return false;
    if (now !== "now" && !idle()) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the port from the gateway serving it, process `pid`. It stops listening
 * as it claims the request, so new connections are refused only for the moment
 * until `listen` succeeds. One that never claims it keeps the port, and this
 * throws.
 */
export async function takeOver<T>(path: string, pid: string, listen: () => T): Promise<T> {
  const expires = Date.now() + TAKEOVER_WAIT_MS;
  writeFileSync(path, `${pid} ${expires} now`, { mode: 0o600 });
  try {
    for (;;) {
      try {
        return listen();
      } catch (error) {
        if ((error as { code?: unknown }).code !== "EADDRINUSE" || Date.now() > expires) throw error;
      }
      await Bun.sleep(1);
    }
  } finally {
    rmSync(path, { force: true });
  }
}

// Keep the shell's original proxy spelling and trust settings for both
// downloads and the replacement gateway. Never forward the entire environment.
export function updateEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {
    HOME: env.HOME,
    PATH: env.PATH,
    DARI_CONFIG_DIR: env.DARI_CONFIG_DIR,
    DARI_GATEWAY_PORT: env.PORT,
    DARI_ROUTING_URL: env.DARI_ROUTING_URL,
    DARI_AUTO_ROUTING_URL: env.DARI_AUTO_ROUTING_URL,
  };
  for (const [key, value] of Object.entries(env)) {
    if (/^(?:https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir|node_extra_ca_certs)$/i.test(key)) {
      child[key] = value;
    }
  }
  return child;
}

// Linux has no login item or tray running the CLI. Only the CLI it came
// from may check, and the gateway's provider and relay keys stay here.
export function checkForUpdate(executable: string, env: NodeJS.ProcessEnv): void {
  const child = spawn(executable, ["update", "--auto"], {
    detached: true,
    stdio: "ignore",
    env: updateEnvironment(env),
  });
  // A removed or relocated CLI must not bring the gateway down.
  child.on("error", () => {});
  child.unref();
}
