import { HttpError } from "../http/errors.js";
import type { ModelInput } from "./config.js";

/** A local engine the CLI started for a router's `local/<model>` tier. */
export type LocalEngine = { baseUrl: string; contextWindow: number; input: ModelInput[] };

// The CLI owns engine discovery, offline startup and session locking. Keep its
// stdin open while in use; gateway exit (even a crash) releases the session.
const engines = new Map<string, Promise<{ engine: LocalEngine; touch(): void }>>();
// The engine runs with the context window saved in `dari local`.
export async function localEngine(cli: string | undefined, model: string): Promise<LocalEngine> {
  if (process.platform === "win32") {
    throw new HttpError(424, "Subscriptions exhausted. Local inference is unavailable on Windows.", "local_unavailable");
  }
  const unavailable = new HttpError(
    424,
    `Local ${model} unavailable. Run dari local pull ${model}.`,
    "local_unavailable",
  );
  if (!cli) throw unavailable;
  let pending = engines.get(model);
  if (!pending) {
    pending = (async () => {
      const child = Bun.spawn([cli, "local", "fallback-session", model], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
        env: {
          HOME: process.env.HOME,
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          DARI_CONFIG_DIR: process.env.DARI_CONFIG_DIR,
          DARI_DISABLE_UPDATE_CHECK: "1",
        },
      });
      let idle: ReturnType<typeof setTimeout>;
      void child.exited.then(() => {
        clearTimeout(idle);
        if (engines.get(model) === pending) engines.delete(model);
      });
      try {
        const reader = child.stdout.getReader();
        let line = "";
        while (!line.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw unavailable;
          line += new TextDecoder().decode(chunk.value);
        }
        const engine = parseEngine(line);
        if (engine === null) throw unavailable;
        return {
          engine,
          touch() {
            clearTimeout(idle);
            idle = setTimeout(() => {
              engines.delete(model);
              child.stdin.end();
            }, 30 * 60_000);
          },
        };
      } catch (error) {
        child.stdin.end();
        throw error;
      }
    })();
    engines.set(model, pending);
  }
  try {
    const engine = await pending;
    engine.touch();
    return engine.engine;
  } catch {
    if (engines.get(model) === pending) engines.delete(model);
    throw unavailable;
  }
}

// `fallback-session` prints one JSON line: the engine's endpoint, its context
// window, and what it reads.
function parseEngine(line: string): LocalEngine | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const { base_url: baseUrl, context_window: contextWindow, input } = (raw ?? {}) as Record<string, unknown>;
  if (typeof baseUrl !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseUrl)) return null;
  if (!Number.isSafeInteger(contextWindow) || (contextWindow as number) < 1) return null;
  const kinds = Array.isArray(input) ? input.filter((kind): kind is ModelInput => kind === "text" || kind === "image") : ["text" as const];
  return { baseUrl, contextWindow: contextWindow as number, input: kinds };
}
