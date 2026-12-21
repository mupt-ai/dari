import { expect, test } from "bun:test";

import { HttpError } from "../http/errors.js";
import { gateway, REDIRECT_URI } from "./approval.fixtures.js";
import { pkceChallenge } from "./endpoints.js";
import { addTestApp } from "./test_support.js";
import type { LinkApproval, LinkApprovalPage, LinkConnect, LinkDevice, LinkGrant, LinkLimit, LinkPlanAdded, LinkSignIn, LinkSubscription } from "./contracts.js";

// Another site's form arrives without the user's cookie; it must not replace
// their identity, or plant a key of its own in a new one.
test("the page takes no submission another site sends", async () => {
  const browser = gateway();
  await browser.page();
  const before = new Map(browser.cookies);
  const forged = await browser.submit({ decision: "add_key", key_provider: "openai", api_key: "sk-attacker" }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" });
  expect(forged.status).toBe(403);
  expect(browser.cookies).toEqual(before);
  expect((await browser.submit({ decision: "select" }, { origin: "https://evil.example" })).status).toBe(403);
});

test("the connections page protects spend limits and disconnects a grant", async () => {
  const browser = gateway();
  browser.signInAs("usr_me");
  const choose = await browser.page();
  const id = /name="credential_id" value="([^"]+)"/.exec(choose)![1]!;
  const csrf = /name="csrf" value="([^"]+)"/.exec(choose)![1]!;
  // The user may limit the app while allowing it.
  expect(choose).toContain(`name="usd_${id}"`);
  expect(await (await browser.submit({ decision: "approve", csrf, credential_id: id, [`usd_${id}`]: "lots" })).text()).toContain("dollar amount");
  expect(browser.links.grants(null)).toEqual([]);
  await browser.submit({ decision: "approve", csrf, credential_id: id, [`usd_${id}`]: "25" });
  const [grant] = browser.links.grants(null);
  expect(grant!.limits).toEqual([{ credentialId: id, monthlyUsd: 25 }]);

  const page = await browser.connections();
  expect(page).toContain("Notes App");
  // Each app is a link to its own pane, which the address opens.
  expect(page).toContain(`href="#${grant!.id}"`);
  expect(page).toContain(`id="${grant!.id}"`);
  // Enter in a limit field presses the card's first submit button: Save, not Disconnect.
  expect(/<button[^>]*type="submit"[^>]*>/.exec(page.slice(page.indexOf(`id="${grant!.id}"`)))![0]).toContain('value="limits"');

  // A key's limit is a monthly dollar amount; a forged form changes nothing.
  expect(page).toContain(`name="usd_${id}"`);
  expect(await (await browser.manage({ csrf, grant_id: grant!.id, decision: "limits", [`usd_${id}`]: "lots" })).text())
    .toContain("dollar amount");
  await browser.manage({ csrf: "forged", grant_id: grant!.id, decision: "limits", [`usd_${id}`]: "10" });
  expect(browser.links.grant(grant!.id)!.limits).toEqual([{ credentialId: id, monthlyUsd: 25 }]);
  const saved = await browser.manage({ csrf, grant_id: grant!.id, decision: "limits", [`usd_${id}`]: "10" });
  expect(saved.headers.get("location")).toBe(`/v1/link/connections#${grant!.id}`);
  expect(browser.links.grant(grant!.id)!.limits).toEqual([{ credentialId: id, monthlyUsd: 10 }]);
  expect(await browser.connections()).toContain('value="10"');

  await browser.manage({ csrf, grant_id: grant!.id, decision: "disconnect" });
  expect(browser.links.grants(null)).toEqual([]);
  expect(await browser.connections()).toContain("No apps are connected.");
});

// A platform with accounts, as hosted Dari: its sign-in (link.dari.dev) hands
// back a ticket for the state it was sent with, for whoever is signed in there.
function accountSignIn() {
  const tickets = new Map<string, { subject: string; state: string; issuedAt: number }>();
  const signIn: LinkSignIn = {
    url: () => "https://link.dari.test/link/sign-in",
    signOutUrl: () => "https://link.dari.test/link/sign-out",
    redeem: async (ticket) => tickets.get(ticket) ?? null,
  };
  // The platform's sign-in page, for a browser signed in there as `subject`
  // (already, or once they sign in): back to the Link pages with a ticket.
  const signedInThere = (sentTo: Response, subject: string, issuedAt = Date.now()): string => {
    const at = new URL(sentTo.headers.get("location")!);
    expect(`${at.origin}${at.pathname}`).toBe("https://link.dari.test/link/sign-in");
    const ticket = `tkt_${tickets.size}`;
    tickets.set(ticket, { subject, state: at.searchParams.get("state")!, issuedAt });
    return `/v1/link/session?${new URLSearchParams({ ticket, next: at.searchParams.get("next")! })}`;
  };
  return { signIn, tickets, signedInThere };
}

// A browser signed in at the platform is never asked to sign in here: the
// page sends it to the platform's sign-in, which sends it straight back.
test("a browser already signed in at the platform comes back signed in, with no form to fill", async () => {
  const { signIn, signedInThere } = accountSignIn();
  const browser = gateway(signIn);

  const opened = await browser.open();
  expect(opened.status).toBe(303);
  expect(await opened.text()).toBe("");
  const at = new URL(opened.headers.get("location")!);
  const next = at.searchParams.get("next")!;
  expect(next).toStartWith("/v1/link/authorize?");
  expect(new URLSearchParams(next.split("?")[1]).get("client_id")).toBe(browser.clientId);
  expect(browser.cookies.has("dari_link_sign_in")).toBe(true);
  expect(browser.events.map((event) => [event.name, event.properties.method])).toEqual([["link.sign_in_started", "dari"]]);

  const back = await browser.get(signedInThere(opened, "usr_me"));
  expect(back.status).toBe(303);
  // Back where it started, marked as come back from the sign-in.
  expect(back.headers.get("location")).toBe(`${next}&signed_in=1`);
  // Signed in for a month; the platform's sign-in is a click away after that.
  expect(back.headers.getSetCookie().find((cookie) => cookie.startsWith("dari_link_user="))).toContain(`Max-Age=${30 * 24 * 60 * 60};`);
  expect(browser.cookies.has("dari_link_sign_in")).toBe(false);
  const choose = await (await browser.get(back.headers.get("location")!)).text();
  expect(choose).toContain("What Can Notes App Use?");
  expect(choose).toContain("<small>••••mine</small>");
  expect(browser.events.find((event) => event.name === "link.signed_in")).toMatchObject({ subject: "usr_me", clientId: browser.clientId });

  const csrf = /name="csrf" value="([^"]+)"/.exec(choose)![1]!;
  const id = /name="credential_id" value="([^"]+)"/.exec(choose)![1]!;
  const allowed = await browser.submit({ decision: "approve", csrf, credential_id: id });
  expect(new URL(allowed.headers.get("location")!).searchParams.get("code")).toStartWith("dlk_code_");
  expect(browser.events.at(-1)).toMatchObject({
    name: "link.approved", subject: "usr_me",
    properties: { app_name: "Notes App", key_providers: ["openrouter"], plan_count: 1, update: false },
  });
  expect(browser.events[0]!.session).not.toBeNull();
  expect(new Set(browser.events.map((event) => event.session)).size).toBe(1);

  // The next app that asks finds them signed in, without going anywhere.
  expect(await browser.page()).toContain("What Can Notes App Use?");
});

test("a browser signed out at the platform signs in there, and only a fresh ticket for its own state signs it in here", async () => {
  const { signIn, tickets } = accountSignIn();
  const browser = gateway(signIn);

  // Every step goes to the platform's sign-in first, including a number
  // posted from an older page's phone form: nothing is texted here.
  const opened = await browser.open();
  for (const decision of ["select", "send_code", "approve"]) {
    const sent = await browser.submit({ decision, country: "+1", number: "4155550100" });
    expect(sent.status).toBe(303);
    expect(new URL(sent.headers.get("location")!).pathname).toBe("/link/sign-in");
  }
  const at = new URL((await browser.open()).headers.get("location")!);
  const next = at.searchParams.get("next")!;
  const state = at.searchParams.get("state")!;
  // Each trip there has a state of its own; the earlier one no longer holds.
  expect(new URL(opened.headers.get("location")!).searchParams.get("state")).not.toBe(state);

  // Signing in there can take a while (signing up, a texted code); the ticket
  // is fresh when they finish.
  const session = (ticket: string, to = next) => browser.get(`/v1/link/session?${new URLSearchParams({ ticket, next: to })}`);
  tickets.set("earlier", { subject: "usr_me", state: new URL(opened.headers.get("location")!).searchParams.get("state")!, issuedAt: Date.now() });
  tickets.set("other", { subject: "usr_me", state: "someone-elses", issuedAt: Date.now() });
  tickets.set("stale", { subject: "usr_me", state, issuedAt: Date.now() - 10 * 60 * 1000 });
  tickets.set("good", { subject: "usr_me", state, issuedAt: Date.now() });
  // A ticket for another trip's or another browser's state, a stale one, none,
  // or a `next` off the Link pages signs no one in and sends the browser nowhere.
  for (const refused of [
    await session("earlier"),
    await session("other"),
    await session("stale"),
    await session("unknown"),
    await session(""),
    await session("good", "https://evil.test/v1/link/authorize"),
    await session("good", "//evil.test/v1/link/authorize"),
    await session("good", "/v1/linkevil"),
    await session("good", ""),
  ]) {
    expect(refused.status).toBe(400);
    expect(refused.headers.get("location")).toBeNull();
    expect(await refused.text()).toContain("Sign-In Expired");
  }
  expect(browser.cookies.has("dari_link_user")).toBe(false);

  const signedIn = await session("good");
  expect(signedIn.status).toBe(303);
  expect(signedIn.headers.get("location")).toBe(`${next}&signed_in=1`);
  expect(await (await browser.get(signedIn.headers.get("location")!)).text()).toContain("What Can Notes App Use?");
  // The ticket is good once: its state left with it.
  browser.cookies.delete("dari_link_user");
  expect((await session("good")).status).toBe(400);
});

// Back from the platform's sign-in still signed out, the browser did not keep
// the cookie: the page says so instead of sending it round again.
test("a browser that does not keep the sign-in stops after one trip to the platform", async () => {
  const { signIn, signedInThere } = accountSignIn();
  const browser = gateway(signIn);

  // Cookies blocked outright: the ticket has no state to match, and the page
  // that says so sends nowhere.
  const opened = await browser.open();
  const back = signedInThere(opened, "usr_me");
  browser.cookies.clear();
  const blocked = await browser.get(back);
  expect(blocked.status).toBe(400);
  expect(blocked.headers.get("location")).toBeNull();

  // The sign-in cookie kept, but not who the user is (or it no longer holds):
  // the marked page stops there.
  const kept = await browser.get(signedInThere(await browser.open(), "usr_me"));
  const marked = kept.headers.get("location")!;
  browser.cookies.delete("dari_link_user");
  const stuck = await browser.get(marked);
  expect(stuck.status).toBe(200);
  expect(stuck.headers.get("location")).toBeNull();
  expect(stuck.headers.getSetCookie()).toEqual([]);
  const html = await stuck.text();
  expect(html).toContain("Sign-In Didn't Finish");
  expect(html).toContain("Allow cookies for this site");
  // Trying again is the user's click, from the page as it was before the trip.
  const retry = /<a class="btn primary" href="([^"]+)">Try Again<\/a>/.exec(html)![1]!.replaceAll("&amp;", "&");
  expect(retry).toStartWith("/v1/link/authorize?");
  expect(retry).not.toContain("signed_in");
  expect((await browser.get(retry)).status).toBe(303);
  // A cookie that does not hold is no one, marked or not.
  browser.cookies.set("dari_link_user", "forged.value");
  expect((await browser.get(marked)).status).toBe(200);
  expect((await browser.open()).status).toBe(303);

  // So do the other pages that send a browser to sign in by themselves.
  browser.cookies.clear();
  expect((await browser.get("/v1/link/connections/add")).status).toBe(303);
  expect(await (await browser.get("/v1/link/connections/add?signed_in=1")).text()).toContain("Sign-In Didn't Finish");
});

// An account with no computers and no plans may not be the one the user set
// Dari up with: the page says whose it is, before it asks them to install
// Dari, and offers another.
test("a sign-in that lands in an empty account says so and offers another account", async () => {
  const { signIn, signedInThere } = accountSignIn();
  const computers: LinkDevice[] = [];
  const names: Record<string, string | null> = { usr_new: "+14155550100", usr_mine: "ada@example.com", usr_unnamed: null, usr_odd: "<b>odd</b>" };
  const browser = gateway(signIn, {}, {
    devices: async () => computers,
    accountName: async (subject: string) => names[subject] ?? null,
  }, "usr_mine");
  const signInAt = async (subject: string) => {
    const back = await browser.get(signedInThere(await browser.open(), subject));
    return await (await browser.get(back.headers.get("location")!)).text();
  };

  const intro = await signInAt("usr_new");
  expect(intro).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  expect(intro).toContain("You're signed in as <strong>+14155550100</strong>, an account with no computers or plans yet.");
  expect(intro).toContain('<button class="link-alt" type="submit" name="decision" value="sign_out" formnovalidate>Use Another Account</button>');

  // Another account: signed out here and at the platform, then back to this
  // page, which sends the browser to the platform's sign-in again.
  const out = await browser.submit({ decision: "sign_out" });
  const signOut = new URL(out.headers.get("location")!);
  expect(`${signOut.origin}${signOut.pathname}`).toBe("https://link.dari.test/link/sign-out");
  expect(signOut.searchParams.get("next")).toStartWith("/v1/link/authorize?");
  expect(browser.cookies.has("dari_link_user")).toBe(false);
  const again = await browser.get(signOut.searchParams.get("next")!);
  expect(new URL(again.headers.get("location")!).pathname).toBe("/link/sign-in");
  const theirs = await browser.get(signedInThere(again, "usr_mine"));
  const choose = await (await browser.get(theirs.headers.get("location")!)).text();
  expect(choose).toContain("What Can Notes App Use?");
  expect(choose).not.toContain("no computers or plans");

  // Without a name the account is still called empty; a name is escaped.
  await browser.submit({ decision: "sign_out" });
  expect(await signInAt("usr_unnamed")).toContain("You're signed in to a Dari account with no computers or plans yet.");
  await browser.submit({ decision: "sign_out" });
  expect(await signInAt("usr_odd")).toContain("<strong>&lt;b&gt;odd&lt;/b&gt;</strong>");

  // An account with a computer has something on it.
  computers.push({ id: "gw_mac", name: "Ada's MacBook", online: true });
  await browser.submit({ decision: "sign_out" });
  const withComputer = await signInAt("usr_new");
  expect(withComputer).toContain("Notes App Uses Dari To Connect Your AI API Keys");
  expect(withComputer).not.toContain("no computers or plans");
  expect(withComputer).not.toContain("Use Another Account");
});

test("signing out ends the platform's sign-in too, from the approval page or the connections page", async () => {
  const { signIn, signedInThere } = accountSignIn();
  const browser = gateway(signIn);
  await browser.get(signedInThere(await browser.open(), "usr_me"));

  const signedOut = await browser.submit({ decision: "sign_out" });
  expect(signedOut.status).toBe(303);
  const out = new URL(signedOut.headers.get("location")!);
  expect(`${out.origin}${out.pathname}`).toBe("https://link.dari.test/link/sign-out");
  expect(out.searchParams.get("next")).toStartWith("/v1/link/authorize?");
  expect(browser.cookies.has("dari_link_user")).toBe(false);

  await browser.get(signedInThere(await browser.open(), "usr_me"));
  const connections = await browser.connections();
  expect(connections).toContain('value="sign_out"');
  const csrf = /name="csrf" value="([^"]+)"/.exec(connections)![1]!;
  const managedOut = await browser.manage({ decision: "sign_out", csrf });
  expect(managedOut.headers.get("location")).toBe(`https://link.dari.test/link/sign-out?${new URLSearchParams({ next: "/v1/link/connections" })}`);
  expect(browser.cookies.has("dari_link_user")).toBe(false);

  // The connections page asks a browser with no one signed in to sign in.
  expect(await browser.connections()).toContain('value="sign_in"');
  const fromConnections = await browser.manage({ decision: "sign_in" });
  expect(new URL(fromConnections.headers.get("location")!).searchParams.get("next")).toBe("/v1/link/connections");
});

test("a browser Link remembered before it had accounts signs in", async () => {
  const { signIn } = accountSignIn();
  const browser = gateway(signIn);
  browser.signInAs("lu_before");
  expect(new URL((await browser.open()).headers.get("location")!).pathname).toBe("/link/sign-in");
  expect(new URL((await browser.submit({ decision: "select" })).headers.get("location")!).pathname).toBe("/link/sign-in");
  expect(await browser.connections()).toContain('value="sign_in"');
});

// A platform that keeps some plans on its users' computers, as hosted Dari
// does: `computers` are the user's, and a sign-in for a plan that lives on
// one starts only with one online. `connected` is what the sign-in under way
// came to; null while the provider still waits on the user.
function computerPlatform(options: Partial<LinkApprovalPage> = {}, params: Record<string, string> = {}) {
  const macbook: LinkDevice = { id: "gw_mac", name: "Ada's MacBook", online: true };
  const state = {
    computers: [] as LinkDevice[],
    plans: [] as LinkSubscription[],
    connected: null as LinkPlanAdded | null,
    // The code the provider shows for the sign-in; null when it shows none.
    userCode: null as string | null,
    // A relay that cannot be reached fails every start.
    down: false,
    pairings: 0,
    completions: [] as string[],
    removed: [] as string[],
    // The app each sign-in was started for.
    startedFor: [] as (string | null)[],
  };
  const approval = {
    keeps: { openai_codex: ["device"], anthropic_claude_code: ["device"], api_key: ["dari"] } as const,
    subscriptions: async () => state.plans,
    devices: async () => state.computers,
    pairDevice: async () => {
      state.pairings += 1;
      const code = `K7Q-4X${state.pairings}`;
      return {
        code,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        appUrl: `dari://pair?code=${code}&url=https%3A%2F%2Frouting.test`,
        downloadUrl: "https://dari.test/download/mac",
        windowsDownloadUrl: "https://dari.test/download/windows",
        command: `curl -fsSL https://dari.test/install.sh | bash -s -- --pair ${code}`,
      };
    },
    startConnect: async (kind: string, _subject: string | null, clientId: string | null): Promise<LinkConnect> => {
      state.startedFor.push(clientId);
      if (state.down) throw new HttpError(503, "The relay is down.", "link_relay_unavailable");
      const device = state.computers.find((computer) => computer.online);
      if (device === undefined) {
        throw state.computers.length === 0
          ? new HttpError(409, "Pair a computer first.", "link_device_required")
          : new HttpError(409, "Your computer is offline.", "link_device_offline");
      }
      return { session: `session-${kind}`, authorizationUrl: `https://provider.test/sign-in/${kind}`, userCode: state.userCode, onDevice: { device } };
    },
    completeConnect: async (_subject: string | null, _session: string, response: string) => {
      state.completions.push(response);
      return state.connected;
    },
    removeDevice: async (_subject: string, deviceId: string) => {
      state.removed.push(deviceId);
      state.computers = state.computers.filter((computer) => computer.id !== deviceId);
      return true;
    },
  };
  const browser = gateway(undefined, params, { ...approval, ...options });
  browser.signInAs("usr_ada");
  return { browser, state, macbook };
}

const claudeOnMacbook = (device: LinkDevice): LinkSubscription => ({
  id: "ldp_claude",
  provider: "anthropic_claude_code",
  name: "Claude",
  label: null,
  accountEmail: "ada@example.com",
  keptBy: "device",
  unavailableUntil: null,
  usage: [],
  usageObservedAt: null,
  lastUsedAt: null,
  device,
});

// A ChatGPT plan lives on the user's computer. With none paired, the page
// shows how to get Dari there and the code that pairs it, and asks again by
// itself; once the computer is online the sign-in runs there, and the plan it
// connects is the user's to share.
test("a plan on the user's computer waits for Dari there, then signs in on it", async () => {
  const { browser, state, macbook } = computerPlatform();
  expect((await browser.submit({ connect: "openai_codex" })).status).toBe(303);
  const pairing = await browser.visit();
  const pair = await pairing.text();
  expect(pair).toContain("Get Dari For Mac");
  expect(pair).toContain('<p class="code">K7Q-4X1</p>');
  // Open Dari sits under the download, as wide as it.
  expect(pair).toContain('<a class="btn outline full" href="dari://pair?code=K7Q-4X1&amp;url=https%3A%2F%2Frouting.test">Open Dari</a>');
  expect(pair).toContain('href="https://dari.test/download/mac"');
  expect(pair).toContain('data-copy="curl -fsSL https://dari.test/install.sh | bash -s -- --pair K7Q-4X1"');
  // The page asks for itself again, and may: nothing else on it can call out.
  const mark = pairing.headers.get("x-dari-link-page")!;
  expect(pair).toContain(`!== "${mark}"`);
  expect(pairing.headers.get("content-security-policy")).toContain("connect-src 'self'");

  // Asked again with nothing changed, it is the same page with the same code,
  // also through a failure that may pass, and while the computer it paired
  // has yet to come online.
  expect((await browser.visit()).headers.get("x-dari-link-page")).toBe(mark);
  state.down = true;
  const logged = console.error;
  console.error = () => {};
  try {
    expect((await browser.visit()).status).toBe(503);
  } finally {
    console.error = logged;
  }
  state.down = false;
  state.computers = [{ ...macbook, online: false }];
  expect((await browser.visit()).headers.get("x-dari-link-page")).toBe(mark);
  expect(state.pairings).toBe(1);

  // Online: the sign-in starts there, and the page waits on it without a box to paste into.
  state.computers = [macbook];
  const waiting = await browser.visit();
  const wait = await waiting.text();
  expect(wait).toContain("Finish Signing In On Ada&#39;s MacBook");
  expect(wait).toContain('href="https://provider.test/sign-in/openai_codex"');
  expect(wait).not.toContain("authorization_response");
  // Every sign-in is started for the app asking, whose choices it follows.
  expect(new Set(state.startedFor)).toEqual(new Set([browser.clientId]));
  expect(waiting.headers.get("x-dari-link-page")).not.toBe(mark);
  expect(waiting.headers.get("x-dari-link-page")).not.toBeNull();

  // Each ask is whether the computer finished; once it has, the plan is there to share.
  state.plans = [{ ...claudeOnMacbook(macbook), id: "ldp_chatgpt", provider: "openai_codex", name: "ChatGPT" }];
  state.connected = { subject: "usr_ada", credentialId: "ldp_chatgpt" };
  const choose = await browser.page();
  expect(state.completions).toEqual(["", ""]);
  expect(choose).toContain("What Can Notes App Use?");
  expect(choose).toContain('name="credential_id" value="ldp_chatgpt" checked');
  expect(choose).toContain("<small>ada@example.com</small>");
  expect(choose).toContain('<span class="wi on"><i aria-hidden="true"></i>Ada&#39;s MacBook</span>');
  expect(browser.events.filter((event) => event.name.startsWith("link.plan_connect")).map((event) => event.name))
    .toEqual(["link.plan_connect_started", "link.plan_connected"]);
});

// A plan whose sign-in on the computer shows a code is finished wherever the
// user is: the page shows the code, never "finish on your computer".
test("a sign-in on the computer that shows a code shows the code", async () => {
  const { browser, state, macbook } = computerPlatform();
  state.computers = [macbook];
  state.userCode = "ABCD-1234";
  expect((await browser.submit({ connect: "openai_codex" })).status).toBe(303);
  const page = await browser.page();
  expect(page).toContain("ABCD-1234");
  expect(page).not.toContain("Finish Signing In On");
});

// A browser on Windows is offered Dari for Windows: its download, the zip to
// extract, no shell command, and no talk of a Mac, there or once a paired
// computer is off.
test("a browser on Windows is offered Dari for Windows", async () => {
  const { browser, macbook } = computerPlatform();
  browser.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36");
  await browser.submit({ connect: "openai_codex" });
  const pair = await (await browser.visit()).text();
  expect(pair).toContain("Get Dari For Windows");
  expect(pair).toContain('href="https://dari.test/download/windows"');
  expect(pair).toContain("extract the zip");
  expect(pair).toContain('<p class="code">K7Q-4X1</p>');
  expect(pair).not.toContain("install.sh");
  expect(pair).not.toContain("Mac");

  const paired = computerPlatform();
  paired.browser.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36");
  paired.state.computers = [{ ...macbook, name: "DESKTOP-ADA", online: false }];
  await paired.browser.submit({ connect: "openai_codex" });
  const offline = await (await paired.browser.visit()).text();
  expect(offline).toContain("Your Computer Is Offline");
  expect(offline).toContain("Open Dari on <strong>DESKTOP-ADA</strong>");
  expect(offline).not.toContain("Mac");
});

// A paired computer that is off: the page names it and waits, and the user
// can pair another instead.
test("a plan whose computer is offline waits for it, or for another the user pairs", async () => {
  const { browser, state, macbook } = computerPlatform();
  state.computers = [{ ...macbook, online: false }];
  await browser.submit({ connect: "anthropic_claude_code" });
  const offline = await browser.visit();
  const text = await offline.text();
  expect(text).toContain("Your Mac Is Offline");
  expect(text).toContain("Open Dari on <strong>Ada&#39;s MacBook</strong> to connect Claude.");
  expect(offline.headers.get("x-dari-link-page")).not.toBeNull();
  expect(state.pairings).toBe(0);

  expect((await browser.submit({ decision: "pair" })).status).toBe(303);
  expect(await browser.page()).toContain('<p class="code">K7Q-4X1</p>');

  // Claude's sign-in gives a code to paste back, wherever the plan is kept:
  // the page takes it, and asks nothing of the provider until it has one.
  state.computers = [macbook];
  const signIn = await browser.visit();
  const paste = await signIn.text();
  expect(paste).toContain("Sign In To Claude");
  expect(paste).toContain("Your plan stays on Ada&#39;s MacBook.");
  expect(paste).toContain('name="authorization_response"');
  expect(signIn.headers.get("x-dari-link-page")).toBeNull();
  expect(state.completions).toEqual([]);
  state.connected = { subject: "usr_ada", credentialId: "ldp_claude" };
  expect((await browser.submit({ decision: "complete", authorization_response: "code#state" })).status).toBe(303);
  expect(state.completions).toEqual(["code#state"]);
});

// The user sees which computer each plan is on, and that one is offline; an
// offline plan can still be shared. Their computers are theirs to remove.
test("the pages name each plan's computer, mark an offline one, and remove a computer", async () => {
  const { browser, state, macbook } = computerPlatform();
  const off = { ...macbook, online: false };
  state.computers = [off];
  state.plans = [claudeOnMacbook(off)];
  const choose = await browser.page();
  expect(choose).toContain('<span class="wi"><i aria-hidden="true"></i>Ada&#39;s MacBook &middot; Offline</span>');
  expect(choose).toContain('name="credential_id" value="ldp_claude" checked');

  const connections = await browser.connections();
  expect(connections).toContain("Your Computers");
  expect(connections).toContain('<strong>Ada&#39;s MacBook</strong><small>1 plan</small></span><span class="badge">Offline</span>');
  state.computers = [macbook];
  state.plans = [claudeOnMacbook(macbook)];
  const online = await browser.connections();
  expect(online).toContain('<span class="badge ok">Online</span>');
  expect(online).not.toContain('<span class="badge">Offline</span>');

  // Removing asks first, and needs the user's form token.
  const csrf = /name="csrf" value="([^"]+)"/.exec(online)![1]!;
  const confirm = await (await browser.manage({ decision: "remove_device", device_id: "gw_mac", csrf })).text();
  expect(confirm).toContain("Remove This Computer");
  expect(confirm).toContain("Ada&#39;s MacBook");
  // It says what happens to the plans on it, which depends on whether it is on.
  expect(confirm).toContain("Its plans are signed out on it");
  state.computers = [{ ...macbook, online: false }];
  expect(await (await browser.manage({ decision: "remove_device", device_id: "gw_mac", csrf })).text()).toContain("its plans stay signed in on it");
  state.computers = [macbook];
  await browser.manage({ decision: "remove_device_confirmed", device_id: "gw_mac", csrf: "forged" });
  expect(state.removed).toEqual([]);
  const removed = await browser.manage({ decision: "remove_device_confirmed", device_id: "gw_mac", csrf });
  expect(removed.headers.get("location")).toBe("/v1/link/connections#plans-and-keys");
  expect(state.removed).toEqual(["gw_mac"]);
});

// ChatGPT on two computers, as one user has it: their personal account on
// both, a work account with the same email on one, and a plan from an older
// computer that names no account id. `grant` puts the page in update mode.
function accountsPlatform(grant?: { credentialIds: string[]; limits?: LinkLimit[] }) {
  const mini: LinkDevice = { id: "gw_mini", name: "Ada's Mac mini", online: true };
  const macbook: LinkDevice = { id: "gw_mac", name: "Ada's MacBook Pro", online: false };
  const chatgpt = (id: string, device: LinkDevice, accountId?: string): LinkSubscription => ({
    id, provider: "openai_codex", name: "ChatGPT", label: null, accountEmail: "ada@example.com",
    ...(accountId === undefined ? {} : { accountId }),
    keptBy: "device",
    unavailableUntil: null, usage: [], usageObservedAt: null, lastUsedAt: null, device,
  });
  const state = {
    approved: [] as LinkApproval[],
    plans: [
      chatgpt("ldp_mini_personal", mini, "acct_personal"),
      chatgpt("ldp_mac_personal", macbook, "acct_personal"),
      chatgpt("ldp_mac_work", macbook, "acct_work"),
      chatgpt("ldp_old", mini),
    ],
  };
  const browser = gateway(undefined, grant === undefined ? {} : { grant_id: "lgr_1" }, {
    keeps: { openai_codex: ["device"] },
    subscriptions: async () => state.plans,
    devices: async () => [mini, macbook],
    grant: async (_subject: string, id: string) =>
      ({ id, clientId: browser.clientId, credentialIds: grant!.credentialIds, budget: [], limits: grant!.limits ?? [] }) as unknown as LinkGrant,
    approve: async (request: LinkApproval) => {
      state.approved.push(request);
      return { code: "dlk_code_test" };
    },
  });
  browser.signInAs("usr_ada");
  const csrf = (page: string) => /name="csrf" value="([^"]+)"/.exec(page)![1]!;
  const ticked = (page: string) => [...page.matchAll(/name="credential_id" value="([^"]+)" checked/g)].map((match) => match[1]);
  return { browser, state, csrf, ticked };
}

// One row per account, however many computers it is on. Plans join one
// account only by the provider's own account id: one email with two ids is two
// accounts, and a plan without one is its own. Sharing an account shares it
// from every computer it is on, under one limit.
test("one account on two computers is one row, shared from both under one limit", async () => {
  const { browser, state, csrf, ticked } = accountsPlatform();
  const page = await browser.page();
  expect(page.match(/name="credential_id"/g)).toHaveLength(3);
  // Three accounts, told apart by number since they share an email.
  expect(page).toContain("<small>ada@example.com (1)</small>");
  expect(page).toContain("<small>ada@example.com (2)</small>");
  expect(page).toContain("<small>ada@example.com (3)</small>");
  expect(page).toContain('<span class="wi on"><i aria-hidden="true"></i>1 of 2 Computers On</span>');
  // Without pooling, a new connection shares the first account.
  expect(ticked(page)).toEqual(["ldp_mini_personal"]);

  const form = (ids: string[], extra: Array<[string, string]> = []): Array<[string, string]> =>
    [["decision", "approve"], ["csrf", csrf(page)], ...ids.map((id): [string, string] => ["credential_id", id]), ...extra];
  const allowed = await browser.submit(form(["ldp_mini_personal"], [["pct_ldp_mini_personal", ""], ["pct_ldp_mini_personal", "50"]]));
  expect(allowed.status).toBe(303);
  expect(state.approved[0]!.credentialIds).toEqual(["ldp_mini_personal", "ldp_mac_personal"]);
  expect(state.approved[0]!.limits).toEqual([
    { credentialId: "ldp_mini_personal", maxPercent: 50 },
    { credentialId: "ldp_mac_personal", maxPercent: 50 },
  ]);

  // Another account is more quota: refused, whether it shares the email or names no id.
  for (const other of ["ldp_mac_work", "ldp_old"]) {
    const refused = await (await browser.submit(form(["ldp_mini_personal", other]))).text();
    expect(refused).toContain("Notes App uses one account per provider: choose one ChatGPT account.");
  }
  expect(state.approved).toHaveLength(1);
});

// A refused limit reopens on the limits step with the accounts and limits
// just posted, so allowing after the fix shares what the user chose.
test("a refused limit reopens on the limits step with what was posted", async () => {
  const { browser, state, csrf, ticked } = accountsPlatform();
  const page = await browser.page();
  const refused = await (await browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mac_work"], ["pct_ldp_mac_work", "150"]])).text();
  expect(refused).toContain("Each plan limit is a percent");
  expect(refused).toContain('<div data-steps data-start="1">');
  expect(ticked(refused)).toEqual(["ldp_mac_work"]);
  expect(refused).toContain('name="pct_ldp_mac_work" value="150"');
  // Restored as typed, never read as another amount or as none.
  for (const typed of ["5.", "lots"]) {
    const again = await (await browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mac_work"], ["pct_ldp_mac_work", typed]])).text();
    expect(again).toContain(`name="pct_ldp_mac_work" value="${typed}"`);
    expect(again).toContain(`<small data-limit-of="pct_ldp_mac_work">Up To ${typed}%</small>`);
  }
  expect(state.approved).toEqual([]);
});

// Managing an app shares its account from a computer the account is new on,
// under the account's limit.
test("managing an app shares its account from a computer it is new on", async () => {
  const { browser, state, csrf, ticked } = accountsPlatform({ credentialIds: ["ldp_mini_personal"], limits: [{ credentialId: "ldp_mini_personal", maxPercent: 75 }] });
  const page = await browser.page();
  expect(page).toContain("Manage Notes App");
  expect(ticked(page)).toEqual(["ldp_mini_personal"]);
  expect(page).toContain('<input type="radio" name="pct_ldp_mini_personal" value="75" checked>');
  expect(page).toContain('<small data-limit-of="pct_ldp_mini_personal">Up To 75%</small>');

  expect((await browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mini_personal"], ["pct_ldp_mini_personal", "75"]])).status).toBe(303);
  expect(state.approved[0]).toMatchObject({
    grantId: "lgr_1",
    credentialIds: ["ldp_mini_personal", "ldp_mac_personal"],
    limits: [{ credentialId: "ldp_mini_personal", maxPercent: 75 }, { credentialId: "ldp_mac_personal", maxPercent: 75 }],
  });
});

// Saving an account's one limit never loosens a computer's: the page shows
// the tightest share among them. A plan still limited in dollars keeps its
// dollars unless its account is given a share.
test("an account's limit is its computers' tightest share, and a dollar limit is kept", async () => {
  {
    const { browser, state, csrf } = accountsPlatform({
      credentialIds: ["ldp_mini_personal", "ldp_mac_personal"],
      limits: [{ credentialId: "ldp_mini_personal", maxPercent: 75 }, { credentialId: "ldp_mac_personal", maxPercent: 50 }],
    });
    const page = await browser.page();
    expect(page).toContain('<input type="radio" name="pct_ldp_mini_personal" value="50" checked>');
    await browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mini_personal"], ["credential_id", "ldp_mac_personal"], ["pct_ldp_mini_personal", "50"]]);
    expect(state.approved[0]!.limits).toEqual([
      { credentialId: "ldp_mini_personal", maxPercent: 50 },
      { credentialId: "ldp_mac_personal", maxPercent: 50 },
    ]);
  }
  const { browser, state, csrf } = accountsPlatform({ credentialIds: ["ldp_mini_personal"], limits: [{ credentialId: "ldp_mini_personal", monthlyUsd: 20 }] });
  const page = await browser.page();
  // Never shown as a share.
  expect(page).not.toContain('value="20" checked');
  const save = (share: string) => browser.submit([["decision", "approve"], ["csrf", csrf(page)], ["credential_id", "ldp_mini_personal"], ["pct_ldp_mini_personal", share]]);
  await save("");
  // The account's other computer takes the same dollars.
  expect(state.approved[0]!.limits).toEqual([{ credentialId: "ldp_mini_personal", monthlyUsd: 20 }, { credentialId: "ldp_mac_personal", monthlyUsd: 20 }]);
  await save("60");
  expect(state.approved[1]!.limits).toEqual([{ credentialId: "ldp_mini_personal", maxPercent: 60 }, { credentialId: "ldp_mac_personal", maxPercent: 60 }]);
});

// Dari on the user's computer opens this page to add a plan there, for no app
// yet: the same steps, ending on the connections page with the plan listed.
test("a signed-in user adds a plan of their own from the connections page", async () => {
  const { browser, state, macbook } = computerPlatform();
  state.computers = [macbook];
  const add = "/v1/link/connections/add";
  const select = await (await browser.get(add)).text();
  expect(select).toContain("Add A Plan");
  expect(select).toContain('name="connect" value="openai_codex"');
  const csrf = /name="csrf" value="([^"]+)"/.exec(select)![1]!;
  const post = (form: Record<string, string>) => browser.addPlan(form);

  // A forged form starts nothing.
  await post({ connect: "openai_codex", csrf: "forged" });
  expect(browser.cookies.has("dari_link_connect")).toBe(false);
  const started = await post({ connect: "openai_codex", csrf });
  expect(started.headers.get("location")).toBe(add);
  // The sign-in is this page's: an app that asks does not pick it up.
  expect(await browser.page()).not.toContain("Finish Signing In");
  expect(await (await browser.get(add)).text()).toContain("Finish Signing In On Ada&#39;s MacBook");

  state.plans = [{ ...claudeOnMacbook(macbook), id: "ldp_chatgpt", provider: "openai_codex", name: "ChatGPT" }];
  state.connected = { subject: "usr_ada", credentialId: "ldp_chatgpt" };
  const done = await browser.get(add);
  expect(done.headers.get("location")).toBe("/v1/link/connections#plans-and-keys");
  const connections = await browser.connections();
  expect(connections).toContain("ada@example.com &middot; Kept On Ada&#39;s MacBook");
  expect(connections).toContain(`href="${add}"`);

  // A user with no plans, computers or apps still finds the way to add one.
  state.plans = [];
  state.computers = [];
  expect(await browser.connections()).toContain(`href="${add}"`);

  // No one signed in: nothing is offered.
  browser.cookies.clear();
  expect((await browser.get(add)).headers.get("location")).toBe("/v1/link/connections");
});

// Dari for Mac's Sign In: the signed-in user's browser hands the Mac a pairing
// code with the state the app sent, so the app pairs by itself. A state the
// app could not have sent pairs nothing.
test("the Mac app's sign-in hands the Mac a pairing code with its state", async () => {
  const { browser, state } = computerPlatform();
  const opened = await browser.get("/v1/link/devices/connect?state=s_mac_0123456789abcdef");
  expect(opened.status).toBe(200);
  const html = await opened.text();
  expect(html).toContain("dari://pair?code=K7Q-4X1&amp;url=https%3A%2F%2Frouting.test&amp;state=s_mac_0123456789abcdef");
  expect(state.pairings).toBe(1);

  for (const bad of ["", "short", "has spaces in it, so not the app's"]) {
    expect((await browser.get(`/v1/link/devices/connect?${new URLSearchParams({ state: bad })}`)).status).toBe(400);
  }
  expect(state.pairings).toBe(1);
});

test("link_token/create normalizes keep against platform allowance and fails keep_unavailable when nothing is left", async () => {
  const browser = gateway(undefined, {}, { keeps: { anthropic_claude_code: ["app"], openai_codex: ["app"] } });
  const app = addTestApp(browser.links, "MyApp", [REDIRECT_URI], true);
  const createToken = async (body: Record<string, unknown>) => {
    const response = await browser.send(new Request("http://gateway.test/v1/link/link_token/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: app.clientId, secret: app.clientSecret, ...body }),
    }));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  const deviceOnly = await createToken({ keep: "device" });
  expect(deviceOnly.status).toBe(400);
  expect(deviceOnly.body.error).toBe("keep_unavailable");

  const fallthrough = await createToken({ keep: ["device", "app"], plans: ["anthropic_claude_code"] });
  expect(fallthrough.status).toBe(200);
  expect(typeof fallthrough.body.link_token).toBe("string");

  // Per-kind map where the requested plan has no allowed mode fails keep_unavailable.
  const emptyForPlan = await createToken({ plans: ["openai_codex"], keep: { openai_codex: ["device"], default: ["app"] } });
  expect(emptyForPlan.status).toBe(400);
  expect(emptyForPlan.body.error).toBe("keep_unavailable");

  // Malformed keep fails 400 invalid_request.
  const invalid = await createToken({ keep: "cloud" });
  expect(invalid.status).toBe(400);
  expect(invalid.body.error).toBe("invalid_request");
  const badKind = await createToken({ keep: { bogus_kind: ["app"] } });
  expect(badKind.status).toBe(400);
  expect(badKind.body.error).toBe("invalid_request");
});

test("choose page hides another app's app-kept plans and update mode prompts reconnect for moved plans", async () => {
  const otherAppPlan: LinkSubscription = {
    id: "lkp_other",
    provider: "openai_codex",
    name: "ChatGPT",
    label: null,
    accountEmail: "other@example.com",
    keptBy: "app",
    appClientId: "lnk_different_app",
    unavailableUntil: null,
    usage: [],
    usageObservedAt: null,
    lastUsedAt: null,
  };
  const movedDariPlan: LinkSubscription = {
    id: "lkp_moved",
    provider: "openai_codex",
    name: "ChatGPT",
    label: null,
    accountEmail: "moved@example.com",
    keptBy: "dari",
    unavailableUntil: null,
    usage: [],
    usageObservedAt: null,
    lastUsedAt: null,
  };

  // Platform switched `dari` off for openai_codex, leaving only `app`.
  const browser = gateway(undefined, { grant_id: "lgr_moved", keep: "app" }, {
    keeps: { openai_codex: ["app"] },
    subscriptions: async () => [otherAppPlan, movedDariPlan],
    grant: async (_subject: string, id: string) =>
      ({ id, clientId: browser.clientId, credentialIds: [movedDariPlan.id], budget: [], limits: [] }) as unknown as LinkGrant,
  });
  browser.signInAs("usr_ada");

  const html = await browser.page();
  expect(html).not.toContain("other@example.com");
  expect(html).not.toContain('value="lkp_moved"');
  expect(html).toContain("can no longer be kept");
  expect(html).toContain("Reconnect");
});

test("hosted update mode keeps grant_id across sign-in and single dari-kept plan does not repeat Kept By Dari", async () => {
  const dariPlan: LinkSubscription = {
    id: "lkp_dari",
    provider: "openai_codex",
    name: "ChatGPT",
    label: null,
    accountEmail: "ada@example.com",
    keptBy: "dari",
    unavailableUntil: null,
    usage: [],
    usageObservedAt: null,
    lastUsedAt: null,
  };
  const tickets = new Map<string, { subject: string; state: string; issuedAt: number }>();
  const browser = gateway({
    url: () => "https://link.dari.test/link/sign-in",
    signOutUrl: () => "https://link.dari.test/link/sign-out",
    redeem: async (ticket) => tickets.get(ticket) ?? null,
  }, { grant_id: "lgr_existing", keep: "dari" }, {
    deviceOnboarding: { chatgpt: false },
    keeps: { openai_codex: ["dari"] },
    subscriptions: async () => [dariPlan, { ...dariPlan, id: "lkp_unshared", accountEmail: "other@example.test" }],
    grant: async (_subject: string, id: string) =>
      ({ id, clientId: browser.clientId, credentialIds: [dariPlan.id], budget: [], limits: [] }) as unknown as LinkGrant,
  });

  // Before sign-in, grant_id goes through the sign-in's `next` URL.
  const started = await browser.open();
  const toSignIn = new URL(started.headers.get("location")!);
  expect(toSignIn.searchParams.get("next")).toContain("grant_id=lgr_existing");

  // Completing sign-in returns to Manage mode, and the single dari-kept plan says "Kept by Dari" once.
  tickets.set("tkt_1", { subject: "usr_ada", state: toSignIn.searchParams.get("state")!, issuedAt: Date.now() });
  const returned = await browser.get(`/v1/link/session?${new URLSearchParams({ ticket: "tkt_1", next: toSignIn.searchParams.get("next")! })}`);
  const choose = await (await browser.get(returned.headers.get("location")!)).text();
  expect(choose).toContain("<title>Manage ");
  expect(choose.match(/Kept By Dari/g)).toHaveLength(1);
  expect(choose).toContain("Disconnect Notes App");
  expect(choose).not.toContain("Connect Another");
  expect(choose).not.toContain("lkp_unshared");
  const csrf = /name="csrf" value="([^"]+)"/.exec(choose)![1]!;
  const refused = await browser.submit({ decision: "approve", csrf, credential_id: "lkp_unshared" });
  expect(await refused.text()).toContain("cannot use one of the plans you chose");
});

// A local model on the user's computer, as hosted Dari lists one.
const localModelOn = (device: LinkDevice): LinkSubscription => ({
  id: "ldp_local",
  provider: "local",
  name: "local/inkling-2-mini",
  label: null,
  accountEmail: null,
  keptBy: "device",
  unavailableUntil: null,
  usage: [],
  usageObservedAt: null,
  lastUsedAt: null,
  device,
});

// What an app takes (`inference`) bounds what the page offers: an app that
// takes only local models is never offered a plan or key, a request asks for
// at most what the app takes, and asking for local models alone offers no
// plan as a fallback, whatever else the app takes.
test("an app is offered only the local models or plans and keys it takes", async () => {
  const { browser, state, macbook } = computerPlatform();
  state.computers = [macbook];
  state.plans = [claudeOnMacbook(macbook), localModelOn(macbook)];
  const page = async (clientId: string, extra: Record<string, string> = {}) => {
    const response = await browser.get(`/v1/link/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: pkceChallenge("v".repeat(43)),
      code_challenge_method: "S256",
      ...extra,
    })}`);
    return { status: response.status, text: await response.text() };
  };
  const offers = (text: string) => [...text.matchAll(/name="credential_id" value="([^"]+)"/g)].map((match) => match[1]);

  const localOnly = addTestApp(browser.links, "Notes", [REDIRECT_URI], false, ["device", "dari"], "local");
  expect(offers((await page(localOnly.clientId)).text)).toEqual(["ldp_local"]);
  // Naming plans or key providers for it is refused, not quietly answered with local models.
  expect((await page(localOnly.clientId, { plans: "openai_codex" })).status).toBe(400);
  expect((await page(localOnly.clientId, { key_providers: "openai" })).status).toBe(400);
  for (const inference of ["cloud", "both"]) {
    const refused = await page(localOnly.clientId, { inference });
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("Notes can&#39;t connect this way yet.");
  }

  const both = addTestApp(browser.links, "Both", [REDIRECT_URI], false, ["device", "dari"], "both");
  expect(offers((await page(both.clientId)).text).sort()).toEqual(["ldp_claude", "ldp_local"]);
  expect(offers((await page(both.clientId, { inference: "local" })).text)).toEqual(["ldp_local"]);
  expect(offers((await page(both.clientId, { inference: "cloud" })).text)).toEqual(["ldp_claude"]);

  const cloudOnly = addTestApp(browser.links, "Cloud", [REDIRECT_URI], false, ["device", "dari"], "cloud");
  expect(offers((await page(cloudOnly.clientId)).text)).toEqual(["ldp_claude"]);
  expect((await page(cloudOnly.clientId, { inference: "local" })).status).toBe(400);

  // An app from before apps chose: cloud unless it asks, and anything it asks.
  const legacy = addTestApp(browser.links, "Legacy", [REDIRECT_URI], false);
  expect(offers((await page(legacy.clientId)).text)).toEqual(["ldp_claude"]);
  expect(offers((await page(legacy.clientId, { inference: "both" })).text).sort()).toEqual(["ldp_claude", "ldp_local"]);
});

function onboarding(chatgpt: boolean, params: Record<string, string> = {}) {
  const approved: LinkApproval[] = [];
  const { browser, state, macbook } = computerPlatform({
    deviceOnboarding: { chatgpt },
    approve: async (approval) => { approved.push(approval); return { code: "demo-code" }; },
  }, { scope: "route", state: "demo-state", inference: "both", ...params });
  state.computers = [macbook];
  state.plans = [localModelOn(macbook), { ...claudeOnMacbook(macbook), id: "gpt", provider: "openai_codex" }];
  const submit = async (fields: Record<string, string>) => {
    const csrf = /name="csrf" value="([^"]+)"/.exec(await browser.connections())![1]!;
    return browser.submit({ csrf, ...fields });
  };
  return { browser, state, macbook, approved, submit };
}

test("device onboarding needs explicit local consent, rechecks availability and returns state on cancellation", async () => {
  const { browser, state, macbook, approved, submit } = onboarding(false, { inference: "local" });
  const page = await browser.page();
  expect(page).not.toMatch(/chatgpt/i);
  expect(page).toContain('type="checkbox" data-device="model" name="credential_id" value="ldp_local"');
  expect(page).not.toContain(" checked");
  expect(page).toContain("Local Inference via Dari");
  expect(page).not.toContain("Open Dari for Mac");
  expect(page).not.toContain('value="reload"');
  expect(page).not.toMatch(/Choose what|Keep your Mac online/);
  expect(page).toContain('value="approve"');
  expect(page).not.toContain("API Key");
  expect(page).toContain("local/inkling-2-mini");
  expect(await (await submit({ decision: "approve" })).text()).toContain("Select at least one");
  expect(approved).toHaveLength(0);
  const deny = await submit({ decision: "deny" });
  expect(deny.headers.get("location")).toContain("error=access_denied&state=demo-state");
  const allow = () => submit({ decision: "approve", credential_id: "ldp_local" });
  macbook.online = false;
  const offline = await (await allow()).text();
  expect(offline).toContain("Check your Mac");
  expect(offline).toContain("Open Dari for Mac");
  expect(offline).toContain('value="reload"');
  state.plans = [];
  expect(await browser.page()).toContain("Dari for Mac");
  expect(approved).toHaveLength(0);
  macbook.online = true;
  state.plans = [localModelOn(macbook)];
  expect((await allow()).headers.get("location")).toContain("code=demo-code&state=demo-state");
  expect(approved[0]?.credentialIds).toEqual(["ldp_local"]);
});

test("the first page offers all local models and approves only a valid selection as a whole", async () => {
  const { browser, state, macbook, approved } = onboarding(true);
  state.plans[1]!.localChatGPT = `siwc_${"a".repeat(64)}`;
  state.plans.push({ ...localModelOn(macbook), id: "second", name: "Second Model" });
  const page = await browser.page();
  expect(page.match(/type="checkbox" data-device=/g)).toHaveLength(3);
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
  const allow = (...ids: string[]) => browser.submit([
    ["csrf", csrf], ["decision", "approve"], ...ids.map((id): [string, string] => ["credential_id", id]),
  ]);
  state.plans.push({ ...state.plans[1]!, id: "other" });
  await allow("gpt", "other");
  state.plans[2]!.device = { ...macbook, id: "different" };
  await allow("second", "gpt");
  state.plans[2]!.device = macbook;
  await allow("ldp_local", "unknown");
  state.plans[2]!.needsReconnect = true;
  await allow("ldp_local", "second");
  expect(approved).toHaveLength(0);
  state.plans[2]!.needsReconnect = false;
  expect((await allow("ldp_local", "second")).headers.get("location")).toContain("code=demo-code");
  expect(approved[0]?.credentialIds).toEqual(["ldp_local", "second"]);
  expect((await allow("ldp_local", "second", "gpt")).headers.get("location")).toContain("code=demo-code");
  expect(approved[1]?.credentialIds).toEqual(["ldp_local", "second", "gpt"]);
});

test("a cloud-only client cannot fall back to local, a stored plan, or a managed login", async () => {
  const { browser, state, approved, submit } = onboarding(false, { inference: "cloud", keep: "dari" });
  const page = await browser.page();
  expect(page).toContain("instead of cloud inference");
  expect(page).toContain("without provider, pooling or storage options");
  await submit({ connect: "openai_codex", grant_id: "missing" });
  await submit({ decision: "chatgpt" });
  for (const credential_id of ["ldp_local", "gpt"]) await submit({ decision: "approve", credential_id });
  expect(approved).toHaveLength(0);
  expect(state.startedFor).toEqual([]);
});

test("ChatGPT consent only lists locally signed-in accounts, never starts a remote login", async () => {
  const { browser, state, macbook, approved, submit } = onboarding(true, { inference: "local" });
  const page = await browser.page();
  expect(page).toContain('href="dari://setup/chatgpt"');
  expect(page).toContain("Sign in with ChatGPT");

  const allow = () => submit({ decision: "approve", credential_id: "gpt" });
  const choose = browser.page;
  expect(page).toContain("Sign in on this Mac, then select Reload.");
  expect(page).not.toContain('value="gpt"');
  await allow();
  state.plans[1]!.localChatGPT = `siwc_${"a".repeat(64)}`;
  expect(await choose()).toContain('value="gpt"');
  expect(await choose()).not.toContain("Use this Mac’s account");
  expect((await submit({ decision: "deny" })).headers.get("location")).toContain("access_denied");
  macbook.online = false;
  expect(await choose()).toContain("Bring your Mac online");
  await allow();
  expect(state.startedFor).toEqual([]);
  expect(approved).toHaveLength(0);
  macbook.online = true;
  expect((await allow()).headers.get("location")).toContain("code=demo-code");
  expect(approved[0]?.credentialIds).toEqual(["gpt"]);
});

test("native project methods restrict both the picker and forged submissions", async () => {
  for (const access of ["local", "chatgpt", "both"] as const) {
    const { browser, state, submit, approved } = onboarding(true);
    const record = browser.links.appRecord.bind(browser.links);
    browser.links.appRecord = id => ({ ...record(id)!, deviceAccess: access });
    state.plans[1]!.localChatGPT = `siwc_${"a".repeat(64)}`;
    const page = await browser.page();
    expect(page.includes('value="ldp_local"')).toBe(access !== "chatgpt");
    expect(page.includes('value="gpt"')).toBe(access !== "local");
    if (access === "both") continue;
    await submit({ decision: "approve", credential_id: access === "local" ? "gpt" : "ldp_local" });
    expect(approved).toHaveLength(0);
    state.plans = [];
    const setup = await browser.page();
    if (access === "local") expect(setup).not.toMatch(/chatgpt/i);
    else {
      expect(setup).toContain("Sign in with ChatGPT");
      expect(setup).not.toContain("dari://setup/local");
    }
  }
});

test("a disabled service does not send a native-only project back to Mac setup", async () => {
  const { browser } = onboarding(false);
  const record = browser.links.appRecord.bind(browser.links);
  browser.links.appRecord = id => ({ ...record(id)!, deviceAccess: "chatgpt" });
  const page = await browser.page();
  expect(page).not.toMatch(/chatgpt|dari:\/\/setup|value="approve"/i);
  expect(page).toContain("check connection availability");
});

test("an incompatible request to a native-only project has no fallback", async () => {
  const { browser, state, submit, approved } = onboarding(true, { response_mode: "web_message" });
  const record = browser.links.appRecord.bind(browser.links);
  browser.links.appRecord = id => ({ ...record(id)!, deviceAccess: "chatgpt" });
  state.plans[1]!.localChatGPT = `siwc_${"a".repeat(64)}`;
  const page = await browser.page();
  expect(page).not.toMatch(/chatgpt|data-device="model"|value="approve"/i);
  expect(page).toContain("reconnect from the supported Mac app");
  await submit({ decision: "approve", credential_id: "ldp_local" });
  expect(approved).toHaveLength(0);
});

test("a popup cannot share ChatGPT even with a paired Mac and a signed-in plan", async () => {
  const { browser, state, submit, approved } = onboarding(true, { response_mode: "web_message" });
  state.plans[1]!.localChatGPT = `siwc_${"a".repeat(64)}`;
  const page = await browser.page();
  expect(page).not.toMatch(/chatgpt/i);
  expect(page).toContain('name="credential_id" value="ldp_local"');
  expect(await (await submit({ decision: "chatgpt" })).text()).not.toContain("dari://setup/chatgpt");
  await submit({ decision: "approve", credential_id: "gpt" });
  expect(approved).toHaveLength(0);
});

test("device onboarding shows the escaped Dari identity and signs out of that account", async () => {
  const { signIn, signedInThere } = accountSignIn();
  const browser = gateway(signIn, { inference: "local" }, {
    deviceOnboarding: { chatgpt: true },
    keeps: { openai_codex: ["device"] },
    accountName: async subject => subject === "usr_me" ? "<ada>@example.test" : null,
  });
  await browser.get(signedInThere(await browser.open(), "usr_me"));
  const page = await browser.page();
  expect(page).toContain("&lt;ada&gt;@example.test");
  expect(page).toContain('value="sign_out"');
  const out = await browser.submit({ decision: "sign_out" });
  expect(out.headers.get("location")).toStartWith(signIn.signOutUrl());
  expect(browser.cookies.has("dari_link_user")).toBe(false);
});

test("incompatible request options need an app change, not Mac setup", async () => {
  const { browser } = onboarding(true, { allow_pooling: "true" });
  const page = await browser.page();
  expect(page).toContain("without provider, pooling or storage options");
  expect(page).not.toMatch(/chatgpt/i);
  expect(page).not.toContain('class="list device-choices"');
  expect(page).toContain('value="deny"');
});

test("an existing online plan may need reconnecting or waiting, not installation", async () => {
  const { state, browser } = onboarding(true);
  const plan = state.plans[1]!;
  plan.localChatGPT = `siwc_${"a".repeat(64)}`;
  plan.needsReconnect = true;
  const choose = browser.page;
  expect(await choose()).toContain("Reconnect in Dari");
  plan.needsReconnect = false;
  plan.unavailableUntil = new Date(Date.now() + 60000).toISOString();
  const page = await choose();
  expect(page).toContain("Try Reload again later");
  expect(page).not.toContain("Download for Mac");
  expect(page).toContain('value="gpt" disabled');
  state.plans.push({ ...plan, id: "other", device: { id: "other", name: "Offline Mac", online: false } });
  const mixed = await choose();
  expect(mixed).toContain("Bring your Mac online");
  expect(mixed).toContain("Try Reload again later");
  plan.unavailableUntil = new Date(0).toISOString();
  expect(await choose()).not.toContain('value="gpt" disabled');
});
