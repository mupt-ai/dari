/* A provider sign-in started over the device relay finishes on this computer.
   A provider that only takes a loopback callback (Sign in with ChatGPT, on
   127.0.0.1:1455) is signed in here: the browser opens on this computer and
   the gateway listens on the callback itself, so the user never pastes
   anything. Other providers sign in as through any subscription request. */

import { spawn } from "node:child_process";

const SESSIONS = "/v1/organizations/current/credentials/oauth/sessions";
const COMPLETE = `${SESSIONS}/complete`;
// The longest a sign-in waits on the browser.
const LISTEN_MS = 10 * 60_000;

type Manage = (request: Request) => Promise<Response | null>;

/** Open a page in this computer's default browser. */
export function openBrowser(url: string): void {
  const [command, ...args] = process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["cmd", "/c", "start", "", url]
    : ["xdg-open", url];
  const child = spawn(command!, args, { stdio: "ignore", detached: true });
  child.on("error", () => {
    // No browser to open; the user follows the link the popup shows.
  });
  child.unref();
}

/**
 * `manage` (the subscription API), where a sign-in whose callback is a
 * loopback URL completes by itself: its `complete` answers 202 until the
 * browser returns, then with the plan, as `complete` does. `changed` runs
 * once the plan is stored.
 */
export function withLoopbackSignIn(
  manage: Manage,
  deps: { open: (url: string) => void; changed: () => void },
): Manage {
  // Sign-ins listening for their callback, by session token.
  const waiting = new Map<string, { result: Response | null; stop: () => void }>();

  const listen = (token: string, callback: URL, expiresAt: number) => {
    const entry = { result: null as Response | null, stop: () => {} };
    let server: ReturnType<typeof Bun.serve>;
    try {
      server = Bun.serve({
        hostname: callback.hostname,
        port: Number(callback.port),
        async fetch(request) {
          const url = new URL(request.url);
          if (url.pathname !== callback.pathname) return new Response("Not found", { status: 404 });
          const response = await manage(new Request(`http://device.local${COMPLETE}`, {
            method: "POST",
            body: JSON.stringify({ session_token: token, authorization_response: request.url }),
          }));
          entry.result = response ?? Response.json({ detail: "Sign-in failed." }, { status: 500 });
          if (entry.result.ok) deps.changed();
          setTimeout(entry.stop, 1000);
          return new Response(
            entry.result.ok
              ? "<!doctype html><title>Dari</title><p>You are connected. You can close this tab and return to the app."
              : "<!doctype html><title>Dari</title><p>That sign-in did not finish. Return to the app and try again.",
            { status: entry.result.ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } },
          );
        },
      });
    } catch {
      // The port is taken (another sign-in is waiting there): the user pastes
      // the page they land on instead.
      return;
    }
    const timer = setTimeout(() => entry.stop(), Math.min(LISTEN_MS, Math.max(0, expiresAt - Date.now())));
    timer.unref?.();
    entry.stop = () => {
      clearTimeout(timer);
      void server.stop(true);
    };
    waiting.set(token, entry);
  };

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method !== "POST" || (pathname !== SESSIONS && pathname !== COMPLETE)) return await manage(request);
    if (pathname === SESSIONS) {
      const response = await manage(request);
      if (response === null || !response.ok) return response;
      const started = await response.clone().json() as { session_token: string; authorization_url: string; expires_at: string };
      const callback = loopbackCallback(started.authorization_url);
      if (callback !== null) {
        listen(started.session_token, callback, Date.parse(started.expires_at));
        deps.open(started.authorization_url);
      }
      return response;
    }
    const body = await request.clone().json().catch(() => null) as { session_token?: unknown; authorization_response?: unknown } | null;
    const entry = typeof body?.session_token === "string" ? waiting.get(body.session_token) : undefined;
    // A pasted response completes as usual, ending the wait.
    if (entry === undefined || body?.authorization_response) {
      entry?.stop();
      if (entry !== undefined) waiting.delete(body!.session_token as string);
      const response = await manage(request);
      if (response?.ok) deps.changed();
      return response;
    }
    if (entry.result === null) {
      return Response.json({ detail: "Waiting for the sign-in to finish on this computer." }, { status: 202 });
    }
    waiting.delete(body!.session_token as string);
    return entry.result;
  };
}

/** The loopback URL a sign-in's authorization URL sends the browser back to, or null. */
function loopbackCallback(authorizationUrl: string): URL | null {
  if (!URL.canParse(authorizationUrl)) return null;
  const redirect = new URL(authorizationUrl).searchParams.get("redirect_uri");
  if (redirect === null || !URL.canParse(redirect)) return null;
  const callback = new URL(redirect);
  return callback.protocol === "http:" && callback.hostname === "127.0.0.1" && callback.port !== "" ? callback : null;
}
