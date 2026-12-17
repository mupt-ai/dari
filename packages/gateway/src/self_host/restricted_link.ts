import { HttpError } from "../http/errors.js";
import type { LinkPlatform } from "../link/contracts.js";
import type { GatewayConfig } from "./config.js";
import { newLinkApp } from "../link/service.js";
import type { SqliteLinkStore } from "../link/sqlite_store.js";

/** Provision locally, never by opening registration or giving the app an operator key. */
export function provisionRestrictedLink(links: SqliteLinkStore, name: string, redirectUri: string) {
  validateRestrictedCallback(redirectUri);
  if (links.hasOtherApp()) throw new Error("Provision a fresh Link database or reuse its existing client.");
  const app = newLinkApp({ name, redirectUris: [redirectUri], confidential: true, keepModes: ["dari"], inference: "cloud" });
  links.addApp(app.record);
  return app;
}

export function validateRestrictedCallback(redirectUri: string) {
  const callback = URL.canParse(redirectUri) ? new URL(redirectUri) : null;
  if (!callback || callback.protocol !== "https:" || callback.origin + callback.pathname !== redirectUri
    || callback.pathname === "/" || callback.hostname.includes("*") || ["127.0.0.1", "localhost", "[::1]"].includes(callback.hostname)) {
    throw new Error("Set one exact HTTPS redirectUri with a callback path, no credentials, query, wildcard or fragment.");
  }
}

export type RestrictedLink = { issuer: string; clientId: string; syntheticUpstream: string };

/** A dedicated instance has one provisioned client. Parent tokens manage the
 * connection; only a plan-bound child can reach a provider. */
export function restrictLink(baseLink: LinkPlatform, options: RestrictedLink, links: SqliteLinkStore, config: GatewayConfig) {
  const plans = config.link?.plans ?? [];
  const upstream = options.syntheticUpstream;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(upstream) || plans.length !== 2
    || !plans.includes("openai_codex") || !plans.includes("anthropic_claude_code")
    || !["anthropic", "openai", "chatgpt", "openai-codex"].every((id) => config.providers[id])
    || Object.values(config.providers).some(({ baseUrl }) => new URL(baseUrl).origin !== upstream)) {
    throw new Error("Restricted Link requires both supported test plans and one loopback stand-in for all providers.");
  }
  const { issuer, clientId: restrictedClient } = options;
  const record = links.appRecord(restrictedClient);
  if (!record?.confidential || record.redirectUris.length !== 1 || record.inference !== "cloud"
    || record.keepModes.join() !== "dari" || !baseLink.bindChildPlan || links.hasOtherApp(restrictedClient)) {
    throw new Error("Restricted Link requires a dedicated database with one provisioned confidential client.");
  }
  validateRestrictedCallback(record.redirectUris[0]!);
  const noCredentials = async (): Promise<never> => {
    throw new HttpError(403, "Only seeded test accounts are available.", "credentials_disabled");
  };
  const link: LinkPlatform = {
    ...baseLink,
    addKey: noCredentials,
    approval: { ...baseLink.approval, addKey: noCredentials, startConnect: noCredentials, completeConnect: noCredentials },
    async registerApp() {
      throw new HttpError(403, "Registration is disabled. Use the provisioned client.", "registration_closed");
    },
    async exchangeToken(request) {
      if (request.clientId !== restrictedClient || !request.plan) {
        throw new HttpError(403, "Use a plan-bound child of the provisioned client.", "plan_required");
      }
      return baseLink.exchangeToken(request);
    },
  };
  async function check(request: Request) {
    const reply = (status: number, data: object) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
    const auth = request.headers.get("authorization") ?? "";
    const [clientId, clientSecret] = /^Basic [A-Za-z0-9+/]+=*$/i.test(auth)
      ? Buffer.from(auth.slice(6), "base64").toString().split(":") : [];
    if (!clientSecret || clientId !== restrictedClient || auth.split(" ")[1] !== Buffer.from(`${clientId}:${clientSecret}`).toString("base64")) {
      return reply(401, { error: "invalid_client" });
    }
    const app = await baseLink.authenticateClient({ clientId, clientSecret }).catch(() => null);
    if (!app?.confidential) return reply(401, { error: "invalid_client" });
    const body = await request.json().catch(() => null) as { issuer?: unknown; redirect_uri?: unknown } | null;
    if (body?.issuer !== issuer) return reply(400, { error: "issuer_mismatch" });
    if (app.redirectUris.length !== 1 || body.redirect_uri !== app.redirectUris[0]) return reply(400, { error: "callback_mismatch" });
    if (!baseLink.bindChildPlan || app.inference !== "cloud" || app.keepModes.join() !== "dari") {
      return reply(403, { error: "restricted_setup_required" });
    }
    return reply(200, { issuer, client_id: clientId, redirect_uri: app.redirectUris[0], registration: "restricted",
      keep_modes: app.keepModes, inference: app.inference, plan_pins: plans, synthetic: true });
  }
  return { link, check };
}
