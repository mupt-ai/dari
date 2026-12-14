import { spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";

// Only a gateway launched by this computer's CLI has this private file.
// Claim it synchronously with the idle check, before accepting more work.
// A cancelled, stale, or different process's request must never stop us.
export function claimUpdate(path: string, pending: number, serving: () => number): boolean {
  if (pending !== 0 || !existsSync(path) || serving() !== 0) return false;
  try {
    const [pid, expires] = readFileSync(path, "utf8").split(" ");
    if (pid !== String(process.pid) || !(Number(expires) > Date.now())) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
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
