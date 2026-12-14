// The Dari window: the plans on this computer, and the Dari account. The page
// only draws; every change goes to the app (main_windows.go), which runs the
// bundled `dari` CLI as Dari for Mac does.
"use strict";

const KINDS = [
  { provider: "anthropic_claude_code", alias: "claude-code", name: "Claude", vendor: "Anthropic" },
  { provider: "openai_codex", alias: "codex", name: "ChatGPT", vendor: "OpenAI" },
  { provider: "xai_grok", alias: "grok", name: "Grok", vendor: "xAI" },
  { provider: "meta_muse", alias: "muse-code", name: "Muse", vendor: "Meta" },
  { provider: "opencode_go", alias: "opencode-go", name: "OpenCode Go", vendor: "OpenCode" },
  { provider: "vercel_token_pass", alias: "vercel-token-pass", name: "Token Pass", vendor: "Vercel" },
];
const kindOf = (provider) => KINDS.find((kind) => kind.provider === provider);
const providerName = (provider) =>
  kindOf(provider)?.name ??
  provider.split("_").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");

const TRASH =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6"/></svg>';

const root = document.getElementById("root");
let status = null;
let error = null;
let statusError = null; // the error the last failed read set
let dismissed = 0; // banners closed so far
let dismissing = 0; // closes the app has not answered yet
let connect = null; // { kind, step, signIn, message }
let work = null; // the sign-in's AbortController
let dialog = null;
let picking = false; // Add A Plan's list of kinds

/** Builds an element: h("div", { class: "row" }, child, "text"…). */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === "on") for (const [name, handler] of Object.entries(value)) node.addEventListener(name, handler);
    else if (key === "style") node.style.cssText = value;
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(child));
  }
  return node;
}

const mark = (provider, label) =>
  h("span", { class: "mark", role: "img", "aria-label": label ?? providerName(provider), style: `--mark:url(plans/${provider}.svg)` });

async function call(path, body, signal) {
  let response;
  try {
    response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (failure) {
    if (failure.name === "AbortError") throw failure;
    // Nothing answered: the app that serves this window has quit.
    throw new Error("Dari is not running. Open Dari again.");
  }
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(data?.error ?? "Something went wrong.");
  return data;
}

// MARK: Plans

/** What to call a quota window: "5 Hour", "Weekly", "Claude Fable Weekly". */
function windowLabel(window) {
  const minutes = window.minutes;
  const length =
    minutes === 10080 ? "Weekly"
    : minutes === 43200 ? "Monthly"
    : minutes % 1440 === 0 ? `${minutes / 1440} Day`
    : minutes % 60 === 0 ? `${minutes / 60} Hour`
    : `${minutes} Minute`;
  return window.model_family === "fable" ? `Claude Fable ${length}` : length;
}

const dateTime = (iso) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** "Used 3 minutes ago". */
function since(iso) {
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  for (const [name, size] of [["day", 86400], ["hour", 3600], ["min", 60]]) {
    if (seconds >= size) {
      const count = Math.floor(seconds / size);
      return `${count} ${name}${count === 1 || name === "min" ? "" : "s"} ago`;
    }
  }
  return "just now";
}

const clock = (iso) => {
  const date = new Date(iso);
  const today = date.toDateString() === new Date().toDateString();
  return today
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

/** A plan as Link lists it: its kind, its account and when it last served, its most-used quota window now, and Remove. */
function planRow(plan) {
  const now = Date.now();
  const windows = (plan.usage ?? [])
    .filter((item) => Date.parse(item.resets_at) > now)
    .sort((a, b) => b.utilization - a.utilization);
  const window = windows[0];
  const held = plan.unavailable_until && Date.parse(plan.unavailable_until) > now;
  const percent = window ? Math.round(window.utilization * 100) : null;
  const which = plan.account_email || plan.label;
  const used = plan.last_used_at ? `Used ${since(plan.last_used_at)}` : null;
  const title = providerName(plan.provider);
  let end = null;
  if (window) {
    const full = percent >= 100;
    // Every window it reported, and when each resets.
    const tip = windows.map((item) => `${windowLabel(item)} · ${Math.min(100, Math.round(item.utilization * 100))}% used · Resets ${clock(item.resets_at)}`).join("\n");
    end = h("span", { class: "usage", title: tip },
      windowLabel(window),
      h("span", { class: `meter${full ? " full" : ""}`, role: "meter", "aria-label": `${title} ${windowLabel(window)} Usage`, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.min(100, percent) },
        h("i", { style: `width:${Math.max(1, Math.min(100, percent))}%` })),
      h("span", { class: `percent${full ? " full" : ""}` }, `${Math.min(100, percent)}%`));
  } else if (held) {
    end = h("small", { class: "resets" }, `Resets ${clock(plan.unavailable_until)}`);
  }
  const detail = [which, used].filter(Boolean).join(" · ");
  return h("div", { class: "row" },
    mark(plan.provider),
    h("span", { class: "text" },
      h("strong", {}, title, held ? h("span", { class: "badge" }, "At Limit") : null),
      detail ? h("small", { title: detail }, detail) : null),
    end,
    h("button", { class: "icon", type: "button", "aria-label": `Remove ${title}${which ? ` ${which}` : ""}`, title: "Remove", on: { click: () => askRemove(plan) } }, ...svg(TRASH)));
}

function svg(markup) {
  const template = document.createElement("template");
  template.innerHTML = markup;
  return [...template.content.childNodes];
}

// MARK: This computer

const COMPUTER =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M2 20h20M9 16v4M15 16v4"/></svg>';
const DOWNLOAD =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5"/></svg>';
const SIGN_OUT =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg>';
const PLUS =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
const CHEVRON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';

function linkState(s) {
  if (s.paused) return "paused";
  if (s.gateway !== "running") return "off";
  return s.relay === "connected" ? "online" : s.relay === "connecting" ? "connecting" : "off";
}

const BADGES = {
  online: ["Online", "ok"],
  connecting: ["Connecting", "neutral"],
  paused: ["Paused", "neutral"],
  off: ["Offline", ""],
};

/** A manual download is available when the automatic update did not run. */
function updateRow(version) {
  return h("div", { class: "row" }, h("span", { class: "glyph" }, ...svg(DOWNLOAD)),
    h("span", { class: "text" },
      h("strong", {}, `Dari ${version} Is Available`),
      h("small", {}, "Quit Dari, then extract it over this folder.")),
    h("button", { class: "btn", type: "button", on: { click: () => act(() => call("/api/update/open", {})) } }, "Download"));
}

let typedCode = ""; // kept across redraws, which happen while the user types

/** Signing in waits on the browser: a way on when it did not open Dari. */
function waitingHelp() {
  const pair = () => { const code = typedCode.trim(); if (code) { typedCode = ""; act(() => call("/api/account/pair-code", { code })); } };
  return h("div", { class: "help" },
    h("p", { class: "note" }, "Nothing happened? Open the page again, or enter the code it shows."),
    h("div", { class: "entry" },
      h("input", { class: "field", id: "pair-code", type: "text", value: typedCode, autocomplete: "off", spellcheck: false, placeholder: "Code", "aria-label": "Pairing code",
        on: { input: (event) => { typedCode = event.target.value; }, keydown: (event) => { if (event.key === "Enter") pair(); } } }),
      h("button", { class: "btn", type: "button", on: { click: pair } }, "Pair"),
      h("button", { class: "btn", type: "button", on: { click: () => act(() => call("/api/account/sign-in", {})) } }, "Open Page Again")));
}

/** This computer: whether apps reach it, and what it is serving. */
function computerRow(s) {
  const icon = h("span", { class: "glyph" }, ...svg(COMPUTER));
  const name = s.device?.name || "This Computer";
  const signedIn = (s.paired || s.signed_in) && s.relay !== "refused";
  if (!signedIn) {
    const working = s.sign_in === "working";
    const waiting = s.sign_in === "waiting";
    return h("div", { class: "row" }, icon,
      h("span", { class: "text" },
        h("strong", {}, name),
        h("small", {}, working ? "Setting up this computer." : waiting ? "Finish signing in to Dari in your browser." : "Sign in to Dari so apps you approve can use these plans.")),
      working ? h("span", { class: "spin", role: "status", "aria-label": "Working" })
        : waiting ? h("button", { class: "btn", type: "button", on: { click: () => act(() => call("/api/account/cancel", {})) } }, "Cancel")
        : h("button", { class: "btn filled", type: "button", on: { click: () => act(() => call("/api/account/sign-in", {})) } }, "Sign In"));
  }
  const serving = s.serving ?? {};
  const plans = (s.plans ?? []).length;
  const detail = s.gateway_starting && s.gateway !== "running"
    ? "Setting up this computer."
    : serving.active > 0
    ? `Serving ${serving.active} ${serving.active === 1 ? "request" : "requests"}`
    : serving.last_at
      ? `Last served ${since(serving.last_at)}`
      : `${plans} ${plans === 1 ? "plan" : "plans"}`;
  const [text, tone] = BADGES[linkState(s)];
  return h("div", { class: "row" }, icon,
    h("span", { class: "text" }, h("strong", {}, name), h("small", {}, detail)),
    h("span", { class: `badge solid ${tone}` }, text));
}

// MARK: Drawing

function render() {
  const focused = document.activeElement?.id;
  root.replaceChildren(...(connect ? connectPane() : picking ? pickerPane() : listPane()), ...dialogPane());
  if (focused) document.getElementById(focused)?.focus();
}

const alertBox = () => {
  const message = error ?? status?.sign_in_error ?? status?.gateway_error;
  if (!message) return [];
  // Closing it forgets what it said, here and in the app.
  const close = () => { error = statusError = null; if (status) { delete status.sign_in_error; delete status.gateway_error; } render(); dismissed++; dismissing++; call("/api/error/dismiss", {}).catch(() => {}).finally(() => { dismissing--; }); };
  return [h("div", { class: "alert", role: "alert" }, h("span", {}, message),
    h("button", { class: "close", type: "button", "aria-label": "Dismiss", on: { click: close } }, "×"))];
};

let agentNames = [];
let setupAgent = "";
call("/api/agents").then((agents) => {
  agentNames = agents;
  setupAgent = agents[0];
  if (status && !connect && !dialog) render();
}).catch((failure) => { error = failure.message; });

function listPane() {
  if (!status) return [...alertBox(), error ? null : h("p", { class: "note" }, "Starting…")].filter(Boolean);
  const plans = status.plans ?? [];
  const signedIn = (status.paired || status.signed_in) && status.relay !== "refused";
  return [
    ...alertBox(),
    h("h1", {}, "Your Plans"),
    plans.length ? h("div", { class: "list" }, plans.map(planRow)) : null,
    h("button", { class: "quiet", type: "button", on: { click: () => { picking = true; render(); } } }, ...svg(PLUS), "Add A Plan"),
    agentNames.length ? h("div", { class: "row" },
      h("select", { "aria-label": "Coding Agent", on: { change: (event) => { setupAgent = event.target.value; } } },
        agentNames.map((agent) => h("option", { value: agent, selected: agent === setupAgent }, agent))),
      h("button", { class: "quiet", type: "button", on: { click: () => act(() => call("/api/setup", { agent: setupAgent })) } }, "Set Up Routing…")) : null,
    h("p", { class: "label" }, "This Computer"),
    h("div", { class: "list" }, computerRow(status), status.update ? updateRow(status.update) : null),
    status.sign_in === "waiting" && !signedIn ? waitingHelp() : null,
    signedIn && status.user_email
      ? h("div", { class: "footer" },
          h("span", { class: "who" }, status.user_email),
          // Signed in with the dari CLI, there is no pairing here to end.
          status.paired ? h("button", { class: "quiet", type: "button", on: { click: askSignOut } }, ...svg(SIGN_OUT), "Sign Out") : null)
      : null,
  ].filter(Boolean);
}

/** Add A Plan: each kind with its seller, one click to sign in. */
function pickerPane() {
  return [
    ...alertBox(),
    h("h1", {}, "Add A Plan"),
    h("div", { class: "list" }, KINDS.map((kind) =>
      h("button", { class: "row pick", type: "button", "aria-label": `Add ${kind.name}`, on: { click: () => startConnect(kind) } },
        mark(kind.provider),
        h("span", { class: "text" }, h("strong", {}, kind.name), h("small", {}, kind.vendor)),
        h("span", { class: "chevron" }, ...svg(CHEVRON))))),
    h("div", { class: "footer" }, h("button", { class: "link", type: "button", on: { click: () => { picking = false; render(); } } }, "Cancel")),
  ];
}

async function act(run) {
  try {
    error = null;
    await run();
  } catch (failure) {
    error = failure.message;
  }
  await refresh();
}

// MARK: Removing and signing out

/**
 * A dari://pair link this app did not ask for, from Dari Link's popup or any
 * other page, waits for a click. It says whose account would get to use this
 * computer: a page can open such a link with a code from an account of its own.
 */
function pairPane(pair) {
  const code = pair.code.toUpperCase();
  const who = pair.account
    ? `${pair.account} will be able to use the plans on this computer in apps that account approves.`
    : "The Dari account that made this code will be able to use the plans on this computer in apps it approves.";
  const check = pair.account
    ? `Pair only if that is your Dari account and Dari Link shows the code ${code}.`
    : `Pair only if you are signing in to Dari now and Dari Link shows the code ${code}.`;
  return [h("div", { class: "scrim", role: "presentation" },
    h("div", { class: "dialog", role: "alertdialog", "aria-labelledby": "dialog-title" },
      h("h2", { id: "dialog-title" }, "Pair This Computer?"),
      h("p", {}, who),
      h("p", {}, check),
      h("div", { class: "buttons" },
        h("button", { class: "btn", type: "button", on: { click: () => act(() => call("/api/account/dismiss", {})) } }, "Cancel"),
        h("button", { class: "btn filled", type: "button", on: { click: () => act(() => call("/api/account/pair", {})) } }, "Pair"))))];
}

function dialogPane() {
  if (!dialog && status?.pair) return pairPane(status.pair);
  if (!dialog) return [];
  return [h("div", { class: "scrim", role: "presentation" },
    h("div", { class: "dialog", role: "alertdialog", "aria-labelledby": "dialog-title" },
      h("h2", { id: "dialog-title" }, dialog.title),
      h("p", {}, dialog.text),
      h("div", { class: "buttons" },
        h("button", { class: "btn", type: "button", on: { click: () => { dialog = null; render(); } } }, "Cancel"),
        h("button", { class: "btn danger", id: "dialog-confirm", type: "button", on: { click: async () => { const run = dialog.run; dialog = null; render(); await act(run); } } }, dialog.confirm))))];
}

function askRemove(plan) {
  const title = providerName(plan.provider);
  const which = plan.account_email || plan.label;
  dialog = {
    title: `Remove ${title}?`,
    text: `${which ? `${title} · ${which}` : title} will be signed out on this computer. Apps and the dari CLI stop using it. You can add it again any time.`,
    confirm: "Remove",
    run: () => call("/api/plans/disconnect", { name: plan.name }),
  };
  render();
  document.getElementById("dialog-confirm")?.focus();
}

function askSignOut() {
  dialog = {
    title: "Sign Out Of Dari?",
    text: "Apps you connected stop reaching this computer. Its plans stay on it.",
    confirm: "Sign Out",
    run: () => call("/api/account/sign-out", {}),
  };
  render();
  document.getElementById("dialog-confirm")?.focus();
}

// MARK: Signing a plan in

function connectPane() {
  const { kind, step, signIn, message } = connect;
  const key = signIn?.input === "key";
  const failed = step === "failed";
  const helper = {
    starting: "Starting the sign-in.",
    browser: `Sign in to ${kind.name} in your browser. This window continues by itself.`,
    code: "Enter this code on the page that opened. This window continues by itself.",
    input: key ? `Copy your ${kind.name} key from the page that opened, and paste it here.` : "Approve on the page that opened, then paste the code it shows here.",
    failed: "That sign-in did not finish.",
  }[step];
  const waiting = step === "starting" || step === "browser" || step === "code" || connect.busy;
  const value = () => document.getElementById("paste").value.trim();
  return [h("div", { class: "step" },
    h("span", { class: "tile" }, mark(kind.provider)),
    h("h1", {}, `Add ${kind.name}`),
    h("p", {}, helper),
    step === "code" ? h("div", { class: "code" }, signIn.user_code) : null,
    step === "input"
      ? h("input", { class: "field", id: "paste", type: "text", autocomplete: "off", spellcheck: false, placeholder: key ? "Paste Key" : "Paste Code",
          on: { input: (event) => { connect.message = null; document.getElementById("submit").disabled = !event.target.value.trim(); }, keydown: (event) => { if (event.key === "Enter" && value()) submitCode(value()); } } })
      : null,
    signIn?.note && (step === "code" || step === "input") ? h("p", { class: "faint" }, signIn.note) : null,
    message ? h("p", { class: "error", role: "alert" }, message) : null,
    waiting ? h("span", { class: "spin", role: "status", "aria-label": "Working" }) : null,
    h("div", { class: "actions" },
      step === "code" ? h("button", { class: "btn wide", type: "button", on: { click: () => call("/api/plans/open", {}).catch(() => {}) } }, "Open The Page Again") : null,
      step === "input" ? h("button", { class: "btn wide filled", id: "submit", type: "button", disabled: true, on: { click: () => value() && submitCode(value()) } }, "Connect") : null,
      failed ? h("button", { class: "btn wide filled", type: "button", on: { click: () => startConnect(kind) } }, "Try Again") : null,
      h("button", { class: "link", type: "button", on: { click: cancelConnect } }, "Cancel")))];
}

async function startConnect(kind) {
  work?.abort();
  const controller = (work = new AbortController());
  // Sign in with ChatGPT comes back to this computer by itself.
  connect = { kind, step: kind.provider === "openai_codex" ? "browser" : "starting" };
  render();
  try {
    const signIn = await call("/api/plans/connect", { alias: kind.alias, provider: kind.provider }, controller.signal);
    if (controller.signal.aborted) return;
    if (signIn.status === "connected") return finished();
    connect = { kind, signIn, step: signIn.user_code ? "code" : "input" };
    render();
    if (signIn.user_code) await poll(kind, signIn, controller);
  } catch (failure) {
    fail(failure, controller);
  }
}

/** Asks every few seconds whether the code was entered and approved. */
async function poll(kind, signIn, controller) {
  while (!controller.signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (controller.signal.aborted) return;
    try {
      const next = await call("/api/plans/finish", { alias: kind.alias, session: signIn.session_token }, controller.signal);
      if (next.status === "connected") return finished();
    } catch (failure) {
      return fail(failure, controller);
    }
  }
}

async function submitCode(code) {
  const { kind, signIn } = connect;
  const controller = (work = new AbortController());
  connect.busy = true;
  connect.message = null;
  render();
  try {
    await call("/api/plans/finish", { alias: kind.alias, session: signIn.session_token, code }, controller.signal);
    if (!controller.signal.aborted) finished();
  } catch (failure) {
    fail(failure, controller);
  }
}

function fail(failure, controller) {
  if (controller.signal.aborted || !connect) return;
  connect = { kind: connect.kind, step: "failed", message: failure.message };
  render();
}

function cancelConnect() {
  work?.abort();
  connect = null;
  picking = false;
  render();
}

function finished() {
  connect = null;
  picking = false;
  refresh();
}

// MARK: Reading the status

async function refresh() {
  try {
    const seen = dismissed;
    status = await call("/api/status");
    // A read that began before a close, or while one is unanswered, may still
    // carry what the banner said.
    if (seen !== dismissed || dismissing) { delete status.sign_in_error; delete status.gateway_error; }
    if (error === statusError) error = null;
    statusError = null;
  } catch (failure) {
    error = statusError = failure.message;
  }
  if (!connect && !dialog) render();
}

refresh();
setInterval(refresh, 5000);
document.addEventListener("keydown", (event) => { if (event.key === "Escape") { if (dialog) { dialog = null; render(); } else if (connect) cancelConnect(); else if (picking) { picking = false; render(); } } });
