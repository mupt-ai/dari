#!/usr/bin/env bun
/**
 * The stub gateway as a process, for test runners that are not Bun:
 *
 * ```sh
 * dari-gateway-stub --keys openai
 * ```
 *
 * It prints one JSON line, `{"baseUrl", "gatewayKey", "planIds", "keyIds",
 * "userCookie", "controlUrl", "app"}`, then serves until it is killed. The API keys are the approval
 * page's user's: `userCookie` is the `Cookie` header that opens the page as them. `app` is a server
 * app registered on the gateway (`gatewayUrl`, `clientId`, `clientSecret`, `redirectUri`), and
 * `POST <controlUrl>/connect` (with `{"credential_ids"?, "deny"?, "disconnect"?, "plans"?,
 * "key_providers"?, "allow_pooling"?, "grant_id"?}`, all optional) is its user approving it: it answers
 * `{"code", "code_verifier", "state"}`, what Connect with Dari hands your page. `GET <controlUrl>/served`
 * answers `{"calls": [...]}`: every provider call so far, with its path,
 * model, thinking, and client headers. For an app you registered yourself, `POST <controlUrl>/approve` with
 * `{"url": <authorize URL>, "credential_ids"?, "deny"?, "disconnect"?}` goes through the
 * approval page and answers `{"message", "target_origin"}`, which `GET
 * <controlUrl>/messages` lists; `POST <controlUrl>/state` with `{"limited"?,
 * "five_hour"?, "weekly"?}` forces plan error states (see stub_gateway.ts).
 * Options: `--plans` (comma-separated
 * `vercel_token_pass`, `openai_codex`, and `anthropic_claude_code`: the gateway owner's, which Dari Link never offers),
 * `--link-plans` (comma-separated `vercel_token_pass`, `openai_codex`, and `anthropic_claude_code`: Link plans the user can connect in `"device"`, `"app"`, and `"dari"` modes),
 * `--keys` (comma-separated
 * `anthropic`, `openai`, and `openrouter`: an API key of the page's user for each; default `openai`), `--models` (the default
 * router's models), `--key` (the gateway key), `--port` (the gateway's port; 0 or none picks a free one),
 * `--redirect-uri` (the redirect URI `app` is registered with),
 * `--keep-modes` (comma-separated `device`, `app`, and `dari`: where `app` lets sign-ins be kept; default all three),
 * `--inference` (`cloud` or `both`: what `app` takes; default `cloud`, as the stub runs no local models),
 * `--oauth-token-ttl` (lifetime in seconds for stand-in provider OAuth tokens; default 3600),
 * and `--allow-http-redirect-host` (repeatable: a host apps may register http
 * redirect URIs on, such as `*.example.ts.net`).
 */
import { startStubGateway, type StubGatewayOptions } from "./stub_gateway.js";

const FLAGS = [
  "plans", "link-plans", "keys", "models", "key", "port", "oauth-token-ttl", "redirect-uri", "keep-modes", "inference", "allow-http-redirect-host",
] as const;

function option(name: typeof FLAGS[number]): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
}

const list = (value: string | undefined) => value?.split(",").map((item) => item.trim()).filter(Boolean);

const unknown = process.argv.slice(2).find((arg) => arg.startsWith("--") && !FLAGS.some((flag) => arg === `--${flag}`));
if (unknown !== undefined) {
  console.error(`Unknown flag ${unknown}. Flags: ${FLAGS.map((flag) => `--${flag}`).join(", ")}.`);
  process.exit(2);
}

const plans = list(option("plans"));
if (plans?.some((plan) => plan !== "vercel_token_pass" && plan !== "openai_codex" && plan !== "anthropic_claude_code")) {
  console.error("--plans takes vercel_token_pass, openai_codex, and anthropic_claude_code, comma-separated.");
  process.exit(2);
}
const linkPlans = list(option("link-plans"));
if (linkPlans?.some((plan) => plan !== "vercel_token_pass" && plan !== "openai_codex" && plan !== "anthropic_claude_code")) {
  console.error("--link-plans takes vercel_token_pass, openai_codex, and anthropic_claude_code, comma-separated.");
  process.exit(2);
}
const keys = list(option("keys"));
if (keys?.some((key) => key !== "anthropic" && key !== "openai" && key !== "openrouter")) {
  console.error("--keys takes anthropic, openai, and openrouter, comma-separated.");
  process.exit(2);
}
const models = list(option("models"));
const gatewayKey = option("key");
const port = option("port");
if (port !== undefined && !/^\d+$/.test(port)) {
  console.error("--port takes a port number.");
  process.exit(2);
}
const oauthTokenTtl = option("oauth-token-ttl");
if (oauthTokenTtl !== undefined && !/^\d+$/.test(oauthTokenTtl)) {
  console.error("--oauth-token-ttl takes a whole number of seconds.");
  process.exit(2);
}
const redirectUri = option("redirect-uri");
const inference = option("inference");
if (inference !== undefined && inference !== "cloud" && inference !== "both") {
  console.error("--inference takes cloud or both.");
  process.exit(2);
}
const keepModes = list(option("keep-modes"));
if (keepModes?.some((mode) => mode !== "device" && mode !== "app" && mode !== "dari")) {
  console.error("--keep-modes takes device, app, and dari, comma-separated.");
  process.exit(2);
}
const httpHosts = process.argv.flatMap((arg, index) => arg === "--allow-http-redirect-host" ? [process.argv[index + 1] ?? ""] : []);
const gateway = await startStubGateway({
  ...(plans ? { plans: plans as NonNullable<StubGatewayOptions["plans"]> } : {}),
  ...(linkPlans ? { linkPlans: linkPlans as NonNullable<StubGatewayOptions["linkPlans"]> } : {}),
  ...(keys ? { keys: keys as NonNullable<StubGatewayOptions["keys"]> } : {}),
  ...(models ? { models } : {}),
  ...(gatewayKey ? { gatewayKey } : {}),
  ...(port ? { port: Number(port) } : {}),
  ...(redirectUri ? { redirectUri } : {}),
  ...(inference ? { inference } : {}),
  ...(keepModes ? { keepModes: keepModes as NonNullable<StubGatewayOptions["keepModes"]> } : {}),
  ...(oauthTokenTtl ? { oauthTokenTtlSeconds: Number(oauthTokenTtl) } : {}),
  ...(httpHosts.length > 0 ? { allowHttpRedirectHosts: httpHosts } : {}),
});
console.log(JSON.stringify({
  baseUrl: gateway.baseUrl,
  gatewayKey: gateway.gatewayKey,
  planIds: gateway.planIds,
  linkPlanIds: gateway.linkPlanIds,
  devicePlanIds: gateway.devicePlanIds,
  keyIds: gateway.keyIds,
  userCookie: gateway.userCookie,
  controlUrl: gateway.controlUrl,
  app: gateway.app,
}));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void gateway.stop().then(() => process.exit(0));
  });
}
