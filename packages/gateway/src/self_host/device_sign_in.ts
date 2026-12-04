/* A provider sign-in started over the device relay finishes on this computer.
   A provider that only takes a loopback callback (Sign in with ChatGPT, on
   127.0.0.1:1455) is signed in here: the browser opens on this computer and
   the gateway listens on the callback itself, so the user never pastes
   anything. Other providers sign in as through any subscription request. */

import { spawn } from "node:child_process";

import { isApprovalPending } from "./subscriptions/oauth.js";

const SESSIONS = "/v1/organizations/current/credentials/oauth/sessions";
const COMPLETE = `${SESSIONS}/complete`;
// The longest a sign-in waits on the browser.
const LISTEN_MS = 10 * 60_000;
// How long a finished sign-in keeps answering with the plan it added.
const FINISHED_MS = 2 * 60_000;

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
  type Answer = { status: number; body: string };
  const reply = (answer: Answer) => new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
  const ok = (answer: Answer) => answer.status >= 200 && answer.status < 300;

  // Sign-ins listening for their callback, by session token; `failed` is what
  // a callback that did not connect came to, told to whoever asks next.
  const waiting = new Map<string, { token: string; failed: Answer | null }>();
  // A sign-in that connected keeps answering with its plan: asked again (two
  // pages waiting, an answer lost on the way, the callback tab refreshed), its
  // session is spent and would say only that.
  const finished = new Map<string, Answer>();
  // One `complete` at a time for a session; asks that overlap share its answer.
  const running = new Map<string, Promise<Answer | null>>();

  const complete = (token: string, request: Request): Promise<Answer | null> => {
    const done = finished.get(token);
    if (done !== undefined) return Promise.resolve(done);
    let run = running.get(token);
    if (run === undefined) {
      run = (async () => {
        const response = await alreadyHere(await manage(request));
        if (response === null) return null;
        const answer = { status: response.status, body: await response.text() };
        if (ok(answer)) {
          finished.set(token, answer);
          setTimeout(() => finished.delete(token), FINISHED_MS).unref?.();
          deps.changed();
        }
        return answer;
      })().finally(() => running.delete(token));
      running.set(token, run);
    }
    return run;
  };

  type Wait = { token: string; failed: Answer | null };
  // The callback server this gateway has open on a port, and the sign-in whose
  // browser it expects. A newer sign-in takes the server over as it is: none
  // is stopped and bound again while a browser may be on its way back.
  type Listener = { current: Wait; stop: () => void; idle: ReturnType<typeof setTimeout> | undefined };
  const listeners = new Map<number, Listener>();

  // Sign-ins that start at once take a port one after another, so each finds
  // the one before it there.
  const taking = new Map<number, Promise<unknown>>();
  const listen = (token: string, callback: URL, expiresAt: number): Promise<boolean> => {
    const port = Number(callback.port);
    const turn = (taking.get(port) ?? Promise.resolve()).then(() => take(token, callback, expiresAt));
    const settled = turn.catch(() => {});
    taking.set(port, settled);
    void settled.then(() => {
      if (taking.get(port) === settled) taking.delete(port);
    });
    return turn;
  };

  // Listens for the browser coming back; false when the port cannot be had.
  const take = async (token: string, callback: URL, expiresAt: number): Promise<boolean> => {
    const port = Number(callback.port);
    const entry: Wait = { token, failed: null };
    const forget = () => {
      if (waiting.get(token) === entry) waiting.delete(token);
    };
    let listener = listeners.get(port);
    if (listener !== undefined) {
      // A return of the earlier sign-in that already arrived finishes first.
      // Otherwise its browser can no longer come back: whoever asks is told.
      const earlier = listener.current;
      await running.get(earlier.token);
      if (!finished.has(earlier.token)) {
        earlier.failed ??= { status: 400, body: JSON.stringify({ detail: "Another sign-in started on this computer. Start again." }) };
      }
      listener = listeners.get(port);
    }
    if (listener !== undefined) {
      clearTimeout(listener.idle);
      listener.current = entry;
    } else {
      const opened: Listener = { current: entry, stop: () => {}, idle: undefined };
      let server: ReturnType<typeof Bun.serve>;
      try {
        server = Bun.serve({
          hostname: callback.hostname,
          port,
          async fetch(request) {
            const url = new URL(request.url);
            if (url.pathname !== callback.pathname) return new Response("Not found", { status: 404 });
            const wait = opened.current;
            const answer = await complete(wait.token, new Request(`http://device.local${COMPLETE}`, {
              method: "POST",
              body: JSON.stringify({ session_token: wait.token, authorization_response: request.url }),
            })) ?? { status: 500, body: JSON.stringify({ detail: "Sign-in failed." }) };
            // Connected, the wait is over and asks get the kept plan. Otherwise
            // the wait holds why, for whoever asks next.
            if (ok(answer)) {
              if (waiting.get(wait.token) === wait) waiting.delete(wait.token);
            } else {
              wait.failed = answer;
            }
            // The port stays a moment for a refreshed tab, unless a newer sign-in has it.
            if (opened.current === wait) {
              clearTimeout(opened.idle);
              opened.idle = setTimeout(opened.stop, 5000);
              opened.idle.unref?.();
            }
            return new Response(
              ok(answer)
                ? "<!doctype html><title>Dari</title><p>You are connected. You can close this tab and return to the app."
                : "<!doctype html><title>Dari</title><p>That sign-in did not finish. Return to the app and try again.",
              { status: ok(answer) ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } },
            );
          },
        });
      } catch {
        return false;
      }
      opened.stop = () => {
        clearTimeout(opened.idle);
        if (listeners.get(port) === opened) listeners.delete(port);
        void server.stop(true);
      };
      listeners.set(port, opened);
      listener = opened;
    }
    // The sign-in's session ending ends its wait, told or not, and the server
    // if it is still this sign-in's.
    const mine = listener;
    setTimeout(() => {
      forget();
      if (mine.current === entry) mine.stop();
    }, Math.min(LISTEN_MS, Math.max(0, expiresAt - Date.now()))).unref?.();
    waiting.set(token, entry);
    return true;
  };

  // Closes the server waiting for this sign-in's browser, if it still is.
  const close = (entry: Wait) => {
    for (const listener of listeners.values()) if (listener.current === entry) listener.stop();
  };

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method !== "POST" || (pathname !== SESSIONS && pathname !== COMPLETE)) return await manage(request);
    if (pathname === SESSIONS) {
      const response = await manage(request);
      if (response === null || !response.ok) return response;
      const started = await response.clone().json() as { session_token: string; authorization_url: string; expires_at: string };
      const callback = loopbackCallback(started.authorization_url);
      if (callback === null) return response;
      // Without the port the browser has nowhere to come back to, and the
      // sign-in shows no code to finish it another way.
      if (!(await listen(started.session_token, callback, Date.parse(started.expires_at)))) {
        return Response.json(
          { detail: `Another sign-in is using port ${callback.port} on this computer. Finish or close it, then try again.` },
          { status: 409 },
        );
      }
      deps.open(started.authorization_url);
      return response;
    }
    const body = await request.clone().json().catch(() => null) as { session_token?: unknown; authorization_response?: unknown } | null;
    const token = typeof body?.session_token === "string" ? body.session_token : undefined;
    if (token === undefined) return await manage(request);
    // An ask while the browser's return is being finished gets its answer.
    if (!body?.authorization_response) await running.get(token);
    const done = finished.get(token);
    if (done !== undefined) return reply(done);
    const entry = waiting.get(token);
    if (entry !== undefined && !body?.authorization_response) {
      // The browser has not come back, or it came back without connecting.
      if (entry.failed === null) return waitingForApproval();
      waiting.delete(token);
      close(entry);
      return reply(entry.failed);
    }
    // A pasted response completes as usual, ending the wait.
    waiting.delete(token);
    if (entry !== undefined) close(entry);
    const answer = await complete(token, request);
    if (answer === null) return null;
    // A provider that shows the user a code is asked again until they
    // approve: still waiting, as a loopback sign-in answers.
    if (answer.status === 400 && !body?.authorization_response) {
      const refused = parsed(answer.body) as { detail?: unknown } | null;
      if (typeof refused?.detail === "string" && isApprovalPending(refused.detail)) return waitingForApproval();
    }
    return reply(answer);
  };
}

// Over the relay a sign-in only wants the account's plan on this computer: one
// already here (connected with the CLI, say) is that plan, not a refusal.
async function alreadyHere(response: Response | null): Promise<Response | null> {
  if (response?.status !== 409) return response;
  const refused = await response.clone().json().catch(() => null) as { connected?: unknown } | null;
  return refused?.connected == null ? response : Response.json(refused.connected);
}

function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function waitingForApproval(): Response {
  return Response.json({ detail: "Waiting for the sign-in to finish." }, { status: 202 });
}

/** The loopback URL a sign-in's authorization URL sends the browser back to, or null. */
function loopbackCallback(authorizationUrl: string): URL | null {
  if (!URL.canParse(authorizationUrl)) return null;
  const redirect = new URL(authorizationUrl).searchParams.get("redirect_uri");
  if (redirect === null || !URL.canParse(redirect)) return null;
  const callback = new URL(redirect);
  return callback.protocol === "http:" && callback.hostname === "127.0.0.1" && callback.port !== "" ? callback : null;
}
