import { Database } from "bun:sqlite";

import type { LinkApprovalPage, LinkEvent, LinkSignIn, LinkSubscription } from "./contracts.js";
import { handleLinkRequest, linkUserCookie, pkceChallenge } from "./endpoints.js";
import { linkPlatform } from "./service.js";
import { SqliteLinkStore } from "./store.fixtures.js";
import { addTestApp } from "./test_support.js";

const BASE = "http://gateway.test";
export const REDIRECT_URI = "http://127.0.0.1:9999/callback";

// Only the display metadata the approval pages receive, never a provider secret.
const plan: LinkSubscription = {
  id: "key_test", provider: "api_key", apiKeyProvider: "openrouter", name: "OpenRouter",
  label: "Key ending mine", accountEmail: null, keptBy: "dari",
  unavailableUntil: null, usage: [], usageObservedAt: null, lastUsedAt: null,
};

export function gateway(
  signIn?: LinkSignIn,
  request: Record<string, string> = {},
  approval: Partial<LinkApprovalPage> = {},
  owner = "usr_me",
) {
  const links = new SqliteLinkStore(new Database(":memory:"));
  const events: LinkEvent[] = [];
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected approval page operation"); };
  const link = linkPlatform(links, {
    sessionSecret: () => "approval-test-secret",
    signIn,
    track: (event) => events.push(event),
    keeps: approval.keeps ?? { api_key: ["dari"] },
    keyProviders: [{ id: "openrouter", name: "OpenRouter" }],
    plans: async (subject) => subject === owner ? [plan] : [],
    plansWithIds: async (ids) => ids.includes(plan.id) ? [plan] : [],
    openRegistration: false,
    registerApp: unexpected,
    manager: unexpected,
    completeThrough: () => null,
    addKey: unexpected,
    removePlan: unexpected,
  });
  Object.assign(link.approval, approval);
  const execution = { link, resolveRouter: unexpected };
  const app = addTestApp(links, "Notes App", [REDIRECT_URI], false);
  const params = {
    response_type: "code",
    client_id: app.clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: pkceChallenge("v".repeat(43)),
    code_challenge_method: "S256",
    ...request,
  };
  const cookies = new Map<string, string>();
  let userAgent: string | undefined;
  const send = async (request: Request): Promise<Response> => {
    if (userAgent !== undefined) request.headers.set("user-agent", userAgent);
    request.headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    const response = await handleLinkRequest(request, execution);
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const [name, ...value] = pair!.split("=");
      if (value.join("=") === "") cookies.delete(name!);
      else cookies.set(name!, value.join("="));
    }
    return response;
  };
  const visit = async () => {
    const open = () => send(new Request(`${BASE}/v1/link/authorize?${new URLSearchParams(params)}`));
    const response = await open();
    return response.status === 303 ? await open() : response;
  };
  return {
    clientId: app.clientId,
    // The approval page as the app opens it, without following a redirect.
    open: async () => await send(new Request(`${BASE}/v1/link/authorize?${new URLSearchParams(params)}`)),
    send,
    links,
    cookies,
    events,
    get: async (path: string) => await send(new Request(`${BASE}${path}`)),
    // The browser is this user's, as after a first plan made them one.
    signInAs: (subject: string) => {
      const [name, value] = linkUserCookie(link.approval.sessionSecret(), subject).split("=");
      cookies.set(name!, value!);
    },
    // The browser says what it runs on.
    setUserAgent: (next: string) => { userAgent = next; },
    // The approval page as the browser lands on it, following its own redirect.
    visit,
    page: async () => await (await visit()).text(),
    // Pairs repeat a field, as several ticked plans do.
    submit: async (form: Record<string, string> | Array<[string, string]>, headers: Record<string, string> = {}) =>
      await send(new Request(`${BASE}/v1/link/authorize`, {
        method: "POST",
        headers,
        body: new URLSearchParams(Array.isArray(form) ? [...Object.entries(params), ...form] : { ...params, ...form }),
      })),
    connections: async () => await (await send(new Request(`${BASE}/v1/link/connections`))).text(),
    addPlan: async (form: Record<string, string>) =>
      await send(new Request(`${BASE}/v1/link/connections/add`, { method: "POST", body: new URLSearchParams(form) })),
    manage: async (form: Record<string, string>) =>
      await send(new Request(`${BASE}/v1/link/connections`, { method: "POST", body: new URLSearchParams(form) })),
  };
}
