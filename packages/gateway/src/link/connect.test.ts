import { expect, test } from "bun:test";
import { createAuthorization, DariLink, type LinkBrowser, type LinkExit, type LinkStep } from "./client.js";

const client = { gatewayUrl: "https://link.example", clientId: "lnk_test", redirectUri: "http://127.0.0.1:9999/callback",
  fetch: Object.assign(async () => Response.json({}), { preconnect: fetch.preconnect }) };
function fakeBrowser() {
  const listeners = new Set<(event: { source: unknown; origin: string; data: unknown }) => void>();
  const popup = { closed: false, close() { popup.closed = true; }, location: { href: "" } };
  const browser: LinkBrowser = {
    open: () => popup,
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
  };
  const post = (data: unknown, origin: string) => {
    for (const listener of [...listeners]) listener({ source: popup, origin, data });
  };
  return { browser, popup, post };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

test("the popup tells the app each step the user reached and where they left", async () => {
  const origin = client.gatewayUrl;
  const { browser, popup, post } = fakeBrowser();
  const steps: LinkStep[] = [];
  const exits: LinkExit[] = [];
  // The options may come late, after the popup is open.
  const opened = DariLink.open(async () => ({
    ...client,
    onEvent: (step) => steps.push(step),
    onExit: (exit) => exits.push(exit),
  }), browser).catch((error: unknown) => error);
  await until(() => popup.location.href !== "");

  const state = new URL(popup.location.href).searchParams.get("state");
  post({ type: "dari-link", state }, origin);
  for (const event of ["connect_subscription", "choose_plans"]) {
    post({ type: "dari-link-event", version: "1", event, state }, origin);
  }
  expect(steps).toEqual(["connect_subscription", "choose_plans"]);

  // Closing now leaves at choose_plans.
  popup.close();
  expect(await opened).toMatchObject({ code: "popup_closed" });
  expect(exits).toEqual([{ error: "popup_closed", step: "choose_plans" }]);

  // Denying leaves at denied.
  const denying = fakeBrowser();
  const denyExits: LinkExit[] = [];
  const denied = DariLink.open({
    ...client,
    window: denying.browser,
    onExit: (exit) => denyExits.push(exit),
  }).catch((error: unknown) => error);
  await until(() => denying.popup.location.href !== "");
  const message = { type: "dari-link", error: "access_denied", state: new URL(denying.popup.location.href).searchParams.get("state") };
  denying.post(message, origin);
  expect(await denied).toMatchObject({ code: "access_denied" });
  expect(denyExits).toEqual([{ error: "access_denied", step: "denied" }]);
});

test.skipIf(Bun.which("node") === null)("Node imports the link client with type stripping", () => {
  const path = new URL("./client.ts", import.meta.url).pathname;
  const run = Bun.spawnSync([
    "node",
    "--input-type=module",
    "-e",
    `const m = await import(${JSON.stringify(path)}); console.log(typeof m.DariLink.open, typeof m.renderButton);`,
  ]);
  expect(run.stderr.toString()).not.toContain("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX");
  expect(run.stdout.toString().trim()).toBe("function function");
});

test("renderButton draws the Connect with Dari button and wires its click", () => {
  let clicked = 0;
  let listener: (() => void) | undefined;
  const container = {
    innerHTML: "",
    querySelector: (selector: string) =>
      selector === "button[data-dari-link]" ? { addEventListener: (_type: "click", handler: () => void) => void (listener = handler) } : null,
  };
  DariLink.renderButton(container, { onClick: () => void (clicked += 1), theme: "light", label: "Connect <Dari>" });
  expect(container.innerHTML).toContain("<svg");
  expect(container.innerHTML).toContain("Connect &lt;Dari&gt;");
  expect(container.innerHTML).toContain("background:#fff");
  listener!();
  expect(clicked).toBe(1);
});

// A server app makes the PKCE pair itself: the page needs no Web Crypto and
// never sees the verifier.
test("DariLink.open takes a challenge and state from the server, and refuses an insecure page without one", async () => {
  const origin = client.gatewayUrl;

  const insecure = fakeBrowser();
  const exits: LinkExit[] = [];
  const refused = await DariLink.open({ ...client, window: { ...insecure.browser, isSecureContext: false }, onExit: (exit) => exits.push(exit) })
    .catch((error: unknown) => error);
  expect(refused).toMatchObject({ code: "insecure_context" });
  expect(exits).toEqual([{ error: "insecure_context", step: null }]);
  expect(insecure.popup.location.href).toBe("");

  const pkce = await createAuthorization();
  const { browser, popup, post } = fakeBrowser();
  const opened = DariLink.open(
    async () => ({ ...client, codeChallenge: pkce.codeChallenge, state: pkce.state }),
    { ...browser, isSecureContext: false },
  );
  await until(() => popup.location.href !== "");
  const params = new URL(popup.location.href).searchParams;
  expect(params.get("code_challenge")).toBe(pkce.codeChallenge);
  expect(params.get("state")).toBe(pkce.state);
  const message = { type: "dari-link", code: "test-code", state: pkce.state };
  post(message, origin);
  const result = await opened;
  expect(result).toEqual({ code: message.code!, state: pkce.state, codeVerifier: null });
});
