<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/dari-logo-dark.svg">
    <img src="assets/dari-logo-light.svg" alt="Dari" width="72">
  </picture>
</p>

<h1 align="center">Dari Gateway</h1>

<p align="center">
  <b>One endpoint for your coding agents, on your own keys and subscriptions.</b><br>
  Anthropic Messages, OpenAI Chat Completions, and OpenAI Responses, served on the model your router picks.
</p>

<p align="center">
  <a href="https://docs.dari.dev/gateway/self-hosting"><img src="https://img.shields.io/badge/Self--Host_Guide-docs.dari.dev-111111?style=for-the-badge" alt="Self-host guide at docs.dari.dev"></a>
  <a href="#run"><img src="https://img.shields.io/badge/Quick_Start-Run_It_Locally-16A34A?style=for-the-badge" alt="Quick start: run it locally"></a>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-111111" alt="Apache-2.0 license"></a>
  <img src="https://img.shields.io/badge/runtime-Bun_1.3%2B-111111" alt="Requires Bun 1.3 or later">
</p>

The gateway is the runtime behind Dari's hosted routing service, packaged to run on your own machine. Point a client at it, and each request is served on the model your router picks, using your provider API keys or your connected Claude Code and ChatGPT subscriptions. It needs no Dari account.

## Features

- **One endpoint, three protocols.** `/v1/messages`, `/v1/chat/completions`, and `/v1/responses` (plus `/v1/models`) reach API-key providers in the [Pi AI](https://www.npmjs.com/package/@mupt-ai/pi-ai) catalog, such as Anthropic, OpenAI, and OpenRouter, or any OpenAI-compatible server.
- **Subscription pooling.** Connect several Claude Code (Max/Pro) or ChatGPT plans. Each conversation stays on one plan so its prompt cache stays warm. Claude Code plans report their usage on every response: once a plan has used 95% of a window, its conversations move to another plan at their next turn, and new conversations start on the plan whose quota resets soonest. A plan that reports a usage limit is held until its reset, and the request it refused is served by the next plan at once.
- **Cross-plan failover.** One model can be served by several kinds of plan: OpenCode Go and Vercel Token Pass both serve the Kimi and GLM models. Each model tries the plans that serve it in a fixed order, the maker's plan first: Claude Code, ChatGPT, Grok, Muse Code, OpenCode Go, Vercel Token Pass, then its provider's API key if you set one. When a plan reaches its usage limit with no other plan of its kind left, or refuses its token, the same request moves to the model's next plan, then to the key, before anything reaches the client.
- **Failover.** A provider failure retries the router's next model.
- **Prompt-cache aware.** Conversations keep their identity and serving model across turns, so provider caches stay warm. Responses carry `X-Dari-Selected-Model`, `X-Dari-Thinking-Level`, and `X-Dari-Conversation-Id` headers for status lines.
- **Coding agents.** `dari claude`, `dari codex`, `dari opencode`, and `dari pi` from the [Dari CLI](https://github.com/mupt-ai/dari) launch straight against your gateway.
- **Activity.** Each ordinary request's model, tokens, cost, conversation, and tool and skill use is kept in the gateway database and read at `GET /v1/organizations/current/routing/activity/...` (overview, series, models, people-keys, conversations, tools-skills, and the rest) with a gateway key, or with `dari activity`. It is the same code that serves Activity on hosted Dari.

Dari Auto Routing (choosing among a router's models with Dari's trained policy) is optional and needs a Dari API key; without it, `dari/routing` serves the router's first available model.

## Run

> [!IMPORTANT]
> **Activity stays on your gateway.** Requests through your own gateway never reach Dari. The gateway keeps their Activity itself, read with `dari activity` or the Activity API; the Activity dashboard and billing are hosted only (sign in with `dari auth login`).

The easiest way to run it on your own machine is the [Dari CLI](https://github.com/mupt-ai/dari): run `dari claude` (or any agent) while signed out, and it installs this gateway's standalone binary, runs it in the background, and connects your agents.

To run it yourself, use [Bun](https://bun.sh) 1.3 or later, or the standalone binary for your platform from the [releases](https://github.com/mupt-ai/dari/releases). Configuration is optional: without a [router spec](#configure) for `default`, the gateway serves a default router of current Anthropic and OpenAI models, each once its provider has a subscription or API key. To choose models, write `routers/default.yaml` (start from [`router.example.yaml`](router.example.yaml)); for custom provider endpoints or Dari Link, a `dari-gateway.yaml` (start from [`dari-gateway.example.yaml`](dari-gateway.example.yaml)). Then:

```bash
export DARI_GATEWAY_KEYS="$(openssl rand -hex 24)" # keys your clients send
export ANTHROPIC_API_KEY=... OPENAI_API_KEY=...    # optional with subscriptions
bunx @mupt-ai/dari-gateway
```

Or with Docker:

```bash
docker run -p 8080:8080 \
  -e DARI_GATEWAY_KEYS -e ANTHROPIC_API_KEY \
  -v "$PWD/routers:/config/routers" \
  -v dari-gateway-data:/data \
  ghcr.io/mupt-ai/dari-gateway
```

| Variable | Meaning |
| --- | --- |
| `DARI_GATEWAY_KEYS` | Required. Comma-separated bearer keys clients authenticate with. |
| `DARI_GATEWAY_CONFIG` | Config file: custom provider endpoints and Dari Link. Default `dari-gateway.yaml`, when present. |
| `DARI_GATEWAY_LOCAL_MODELS` | Optional. A directory the Dari CLI registers the models engines on this computer serve in, one `.json` per running launch; every router lists them after its own models and serves them from the engine, never from hosted Dari. |
| `DARI_GATEWAY_PRIVATE_SESSIONS` | Optional, on a gateway connected to hosted Dari. A directory the Dari CLI registers each `dari <agent> --private` launch in; calls under `/private/<token>` are served on the launch's local model alone, until the user lets its agent leave private mode, and stay out of Activity. |
| `DARI_GATEWAY_ROUTERS_DIR` | A directory of [router specs](#configure), read at startup: each `<id>.yaml` or `<id>.yml` is router `<id>`. Default `routers/` beside the config file, when present. |
| `DARI_GATEWAY_DB` | SQLite database for subscriptions, Dari Link grants, router specs saved through the API (and by `dari setup <agent>`), conversation state, and Activity (each request's log row and its request and response bodies; none for a ZDR router's requests). Default `dari-gateway.db`. Without `DARI_GATEWAY_ENCRYPTION_KEY` it stores subscription tokens in plaintext; protect it like a secret either way. |
| `DARI_GATEWAY_RETENTION_DAYS` | How many days of Activity the database keeps, and of requests still waiting to sync to hosted Dari. Older ones are deleted at startup and every hour. Default `7`. |
| `DARI_GATEWAY_ENCRYPTION_KEY` | Encrypts the subscription tokens, pending sign-ins, and API keys in the database: a 32-byte key in base64 (`openssl rand -base64 32`) or hex. Each value is sealed with AES-256-GCM and bound to its own row, so a copied database, or a token moved into another row, is useless without the key. Keep the key outside the database's storage and backups (a secret manager, not the same disk). To rotate, list the new key first and the old one after a comma, start the gateway once (it re-encrypts everything under the first), then drop the old one. Required for Dari Link: without it the approval page takes nobody's plans or keys. Losing the key loses the stored subscriptions; users connect again. |
| `DARI_LINK_SESSION_SECRET` | Signs the cookie that remembers the user of Dari Link's approval and connections pages. Unset, each gateway process makes its own, so a restart forgets who connected which plans. Set it on any gateway that serves Dari Link. |
| `DARI_AUTO_ROUTING_API_KEY` | Optional. Select among a router's models with Dari Auto Routing. |
| `PORT` | Listen port. Default `8080`. |
| `DARI_GATEWAY_HOST` | Listen address. Default `127.0.0.1`, so only this machine can connect. The container image sets `0.0.0.0`; set it yourself to expose a process on your network. |
| Provider keys | Each provider's standard variable, such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `META_API_KEY`, or `OPENROUTER_API_KEY`. The gateway checks each key at startup and will not start if a provider rejects one. |

## Configure

Each router is a router spec: a whole router as one YAML file with no credentials, the same file hosted Dari applies with `dari router apply`. `routers/<id>.yaml` is router `<id>`, served at `/<id>/v1/...`; `routers/default.yaml` is served at `/v1/...`.

```yaml
name: Opus 5.5 + DeepSeek Subagents
models:
  - id: anthropic/claude-opus-5-5
    sources: [plan, reset, key]   # where it is served from, in order
  - id: deepseek-ai/DeepSeek-V4.1-Flash-1017
    thinking: [high]
    provider: opencode-go   # served by this provider, not the one its id names
  - local/qwen3-coder       # a model of a provider under `providers` in dari-gateway.yaml
reset_min_hours: 24         # spend a banked reset only when a plan would be out this long
roles:
  main: { model: anthropic/claude-opus-5-5 }
  subagent: { model: deepseek-ai/DeepSeek-V4.1-Flash-1017, prompt: Be brief. }
routing: { session_pinning: false, retries: 1 }
native_compaction: false    # let Codex compact server-side; compacted requests route only to supporting models
private: false              # keep no trace, ask providers not to retain
agents: { codex: [openai/gpt-6.1-sol] }   # a coding agent's own list, in place of `models`
```

The config file holds what is not a router:

```yaml
providers:                 # endpoints outside the built-in catalog
  local:
    baseUrl: http://localhost:8000/v1
    apiKeyEnv: LOCAL_API_KEY
```

Model ids are `provider/model`. Clients send `model: "dari/routing"` to let the router choose, or `model: "dari/model/<id>"` to pin one of its models. A Claude Code subscription serves Anthropic models only for Claude Code itself; a ChatGPT subscription serves OpenAI models for every client; other plans serve every client the models they serve (see **Cross-plan failover**). Each coding agent is offered the router's models that a credential can serve it, or its own `agents` list (`claude_code`, `codex`, `muse_code`, `opencode`, `pi`, `openclaw`, `hermes`) when the router has one.

Each model lists its `sources`, tried in order: `plan` (connected subscriptions), `reset` (when those plans are out, spend a banked reset, but only if the plan would otherwise be out at least `reset_min_hours`, or the reset would expire first; only right after `plan`), and `key` (the provider's API key). A model without `sources` uses `[plan, key]` here; on hosted Dari a model without them uses `[plan]`. The gateway has no Dari credits. `hosted` settings and a model's `fast` apply only on hosted Dari and are ignored here; `routing.rules` runs only on hosted Dari and is refused; `zdr` makes every request to the router private, recorded nowhere, and asks providers not to retain it; it is the gateway's own, refused by hosted Dari, which sets a router's ZDR itself. A model's `provider` must be one that serves it, such as `opencode-go`, `fireworks`, `openrouter`, or `vercel-ai-gateway` for the DeepSeek, Kimi, and GLM models; the plan-only provider `vercel-token-pass` serves through a connected subscription. Without a `provider`, a model its maker serves uses its maker's key, and one its maker does not (an open-weights model) uses the first key of any provider that runs it, Fireworks first; `GET /v1/canonical-models` lists each model's `providers`.

With any gateway key:

- `PUT /v1/routers/<id>` with `{"spec_yaml": "<the file's text>"}` (or `{"spec": {...}}`) checks the spec, saves it, and serves it at once at `/<id>/v1/...` (`default` at `/v1/...`), in place of a spec file of that id. It answers `{"id", "name"}`, or 400 with the reason.
- `GET /v1/routers` lists `{"routers": [{"id", "name", "source"}]}`, `source` being `saved`, `file`, or `default` (the built-in default router).
- `GET /v1/routers/<id>` answers the spec as `application/yaml`, as written.
- `DELETE /v1/routers/<id>` removes a saved spec, so a spec file of that id, or the built-in default, serves again. Routers from files are changed in their files.

`dari setup <agent>` opens the model picker on a running gateway, with any gateway key. It reads `GET /v1/router/models` and saves with `PUT /v1/router/models[/<agent>]` (`DELETE /v1/router/models/<agent>` drops an agent's own list), which saves the router's spec with that list changed, served at once.

### Model catalog

`GET /v1/models?detail=1` (any gateway key; optionally `&provider=openrouter,meta`) and `listModelCatalog({ providers?, fetch?, signal? })` list each provider's tool-capable models as `dari/model/<id>`-ready ids with context window, max output tokens, input modalities, accepted thinking levels, and list prices in USD per million tokens (input, output, cache read, cache write, long-context tiers) with `price_as_of`. OpenRouter and Vercel AI Gateway are read live from their public models endpoints; other providers (default: OpenAI, Anthropic, Meta, xAI, Fireworks) come from the bundled Pi catalog.

### Prepaid chat

Use prepaid chat when **your application holds the funds** and needs one bounded provider call plus a durable cost receipt. The gateway doesn't collect payments or track balances. The ceiling is per request, not a total budget. Only give the prepaid key to your trusted server.

On a standalone gateway set `DARI_GATEWAY_PREPAID_KEY` (a new Bearer secret **not** in `DARI_GATEWAY_KEYS`) and `DARI_GATEWAY_PREPAID_OPENAI_KEY` (the operator's provider key). Keep `DARI_GATEWAY_DB` on persistent storage. This is one tenant per database. All workers must share that database: losing it or restoring an old copy loses duplicate protection. Removing the provider key disables new inference but keeps receipt lookup and cancellation available. Ordinary keys and BYOK requests don't use this path.

1. With the prepaid Bearer key, `GET /v1/prepaid` for `model`, `required_microusd`, `max_output_tokens` and `max_body_bytes`. Reserve at least `required_microusd` in your ledger. It's a full-context upper bound at catalog prices, not the final charge. Verify those rates before enabling.
2. `POST /v1/chat/completions` with `X-Dari-Prepaid-Id` (a fresh lowercase UUID for each model turn) and `X-Dari-Max-Cost-Microusd` (the reserved integer micro-USD). Send `model: "openai/gpt-6-luna"`, text `messages`, and `max_completion_tokens` from 16 to 4096. Client functions, `tool_choice` and prior tool results are supported. No streaming, retries or fallback models.
3. On success, debit the cost in `X-Dari-Cost-Microusd` once for the matching operation ID. A duplicate returns 409, never a replay of the completion. Receipts contain no chat content.
4. On any ambiguity, `GET /v1/prepaid/{id}`. A 202 means pending; poll until `settled`, `rejected` or `waived`. After ten minutes a receipt read waives unresolved charges at the operator's expense. A 404 is **not** permission to release funds. `POST /v1/prepaid/{id}/cancel` permanently rejects an unused ID or returns its existing receipt. It cannot stop a dispatched request.

For embedded use, import `createPrepaidGateway` from `@mupt-ai/dari-gateway`. Supply `providerKey`, an async `authenticate(token)` returning `{ organizationId, apiKeyId }` or `null`, and `store`. Use `sqlitePrepaidStore(db)` from `@mupt-ai/dari-gateway/bun` with a file-backed Bun SQLite database or implement `PrepaidStore` for your own database. Key claims by organization and operation ID, not by the rotating key. `claim` must commit before returning success; `settle` and `receipt` must atomically exclude each other at the expiry deadline. Never delete or reopen a claim.

## Coding agents

```bash
export DARI_GATEWAY_URL=http://localhost:8080
export DARI_GATEWAY_KEY=<one of DARI_GATEWAY_KEYS>

dari accounts subscription connect claude-code   # or codex, muse-code, opencode-go, grok, vercel-token-pass; repeat to pool plans
dari claude
```

In gateway mode the CLI makes no calls to Dari's hosted API; `dari activity` reads the gateway's own Activity.

## Dari Link

Dari Link lets another app send one user's model requests through the gateway on only the plans and API keys that user grants it: never credits, or anything else of the user's.

**What Link offers.** Link offers API keys and plans. The `keep` option on `POST /v1/link/link_token/create` (`createLinkToken`) picks who keeps each plan's or key's sign-in: `"device"` (on the user's computer, in the Dari app there; hosted Dari only), `"app"` (in the developer's own database: Dari hands the provider tokens to the app once at code exchange as a plain `dcr_…` bundle and deletes them; the app sends them back on each request in `Dari-Credentials`, and refreshes expiring tokens through `POST /v1/link/credentials/refresh`), or `"dari"` (sealed in Dari's database, or on a self-hosted gateway in its own database or `credentialStore`). Omitted, `keep` defaults to `["device", "dari"]`: on hosted Dari, plans stay on the user's computer (reached over Dari's relay) and API keys with Dari; on a self-hosted gateway (where `"device"` is never allowed), API keys and any plans listed under `link.plans` live on the gateway (or in `"app"` mode). `keep` accepts a single mode, an ordered fallback list such as `["app", "device"]`, or a per-kind map `{ openai_codex: ["dari", "device"], default: ["device"] }`: Dari picks the first mode currently allowed for each kind, so new connections fall through without redeploying when a mode is turned off. Each `plans[]` entry on the grant carries `kept_by` (`"device"`, `"app"`, or `"dari"`). An app is written the same for hosted and self-hosted gateways: the same popup, tokens, and requests.

**Which apps a plan serves.** A Claude plan (`anthropic_claude_code`) serves only Claude Code, and a Meta Muse plan (`meta_muse`) only Muse Code; the grant marks each with `client` (`claude_code`, `muse_code`), and each of its models too. To any other app such a plan is no plan of the grant's, and the request goes to another plan or key of the grant. Every other plan (`openai_codex`, `xai_grok`, `opencode_go`, `vercel_token_pass`) and every API key serves any app. A plan on a computer serves only while the computer is online (`device.online`), and not while its user has run `dari link pause` there (`dari link resume` serves again; `dari link status` and `unpair` read and end the pairing).

**API keys.** A user adds an API key on the page: one per model provider (Anthropic, OpenAI, Meta, Moonshot AI, xAI) or gateway (OpenRouter, Vercel AI Gateway). A key shows on the grant as `kind: "api_key"` with `provider` (never the key itself), and serves that provider's catalog models to any app, such as an Anthropic key for Claude models. A gateway key serves any model of its gateway named by its full id, such as `openrouter/anthropic/claude-sonnet-4.5`; the grant's `models` lists none of them. A child token can be pinned to such a model the same way (`model=openrouter/anthropic/claude-sonnet-4.5`). Such an entry carries `model_prefix` (`"openrouter/"`): any id the gateway lists, with that prefix, is a model name here, sent as `dari/model/openrouter/<id>` or just `openrouter/<id>`. Every entry has a `title` to show ("OpenRouter"). The usage a provider bills on the user's key is the user's cost. `key_providers` (`keyProviders` in the client) narrows the API keys to the providers the app can run, such as `anthropic openrouter`, so a user is never offered, or shown ticked, a key the app cannot use. A user keeps one key per provider, and adding another replaces it.

**Connect with Dari.** For the user it is one button. It opens Dari in a popup, where they add an API key or a plan (or already have), pick which the app may use, and approve; the popup closes and the app has a code. The app never sees a key or a plan's token, and nobody needs the CLI.

An app with a server (a confidential client) is a button, one endpoint, and one string stored per user:

```ts
// In your app's bundle. The client uses only fetch and Web Crypto.
import { DariLink } from "@mupt-ai/dari-gateway/link/client";

DariLink.renderButton(document.getElementById("connect-dari"), {
  onClick: async () => {
    const { code, codeVerifier } = await DariLink.open({
      gatewayUrl: "https://routing.dari.dev",
      clientId: "lnk_…",
      redirectUri: "https://app.example.com/dari/callback",
      onExit: ({ error, step }) => analytics.track("dari_link_exit", { error, step }),
    });
    await fetch("/api/dari/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, codeVerifier }),
    });
  },
});
```

Your server redeems the code and keeps the grant's refresh token with the user. It never changes and is useless without the client secret, and every later call takes it:

```ts
import { exchange, linkFetch } from "@mupt-ai/dari-gateway/link/client";

const client = { gatewayUrl: "https://routing.dari.dev", clientId, clientSecret };
const { refreshToken } = await exchange({ ...client, redirectUri, code: req.body.code, codeVerifier: req.body.codeVerifier });
// Save refreshToken to your database, with the signed-in user.

const dari = linkFetch({ ...client, refreshToken });
await dari("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "dari/routing", messages }) });
```

The gateway refuses a model the grant cannot serve, a plan at its limit, a spent budget, and a revoked grant on every request, each with its own code (see the error table below), so the app checks none of them first.

- `DariLink.open` makes the PKCE pair in the page and resolves with `{ code, state, codeVerifier }`. That needs a secure page (https, or localhost); elsewhere it rejects with `insecure_context` before opening anything. To keep the verifier off the page, or to connect from a page that is not secure, make the pair on your server with `createAuthorization()`, keep `codeVerifier` and `state` with the user's session, and pass `codeChallenge` and `state` to `DariLink.open`: it then resolves with a null `codeVerifier`, and your server checks `state` and redeems the code with the verifier it kept.
- The endpoint that redeems the code changes the user's account, so protect it from cross-site requests like any other.
- A browser-only app (a public client) has no secret and redeems the code itself; its refresh token rotates on every use, so it keeps the whole token set and passes `loadTokens` and `saveTokens` wherever a server passes `refreshToken`.
- Get `clientId` (and a server's `clientSecret`) by registering the app: on hosted Dari under **Settings → Dari Link Apps**, or with the API or CLI in step 1 below.
- Call `DariLink.open` from the click handler, so the browser allows the popup. It opens the popup before awaiting anything, so its options may be a function returning a promise (`DariLink.open(async () => ({ ...await fetchConfig() }))`), fetched after the popup is open; Safari blocks a popup opened after an `await`. It rejects with a `LinkError`: `access_denied` when the user denies, `popup_closed`, or `popup_blocked`.
- `onEvent(step)` hears each step the user reaches in the popup (`connect_subscription` when they have no plan to share yet, `choose_plans`), and `onExit({ error, step })` says where they left before it rejects (`step` is `denied` when they denied, null when they reached none), so you can tell "closed while connecting a plan" from "closed after seeing the plans". The popup posts each step as `{"type": "dari-link-event", "version": "1", "event": "<step>", "state"}` to your redirect URI's origin; only the result is `{"type": "dari-link", ...}`, with `code` or `error`. A client reading the messages itself should ignore any other type, and any `dari-link` message with neither `code` nor `error`.
- The popup posts its result to your window with `response_mode=web_message`, readable only by your redirect URI's origin; `DariLink.open` accepts it only from the popup, from the origin the gateway's metadata names (`web_message_origin`), and with the state it made.
- Put `DariLink.callback()` on your redirect URI's page. A popup that sent the user to a provider's sign-in along the way can lose its link to your window; the approval then arrives on that page inside the popup, and `callback()` hands it to the window that opened it and closes the popup. A page whose CSP keeps it from bundling the client can load `<script src="<gateway>/v1/link/callback.js"></script>` (the metadata's `callback_script`) instead. The contract is stable: on the `BroadcastChannel` named `dari-link`, the page posts `{"type": "dari-link", "state", "code"}` or `{"type": "dari-link", "state", "error", "error_description"}`, then closes.
- Users see the apps they connected on the gateway's connections page, `/v1/link/connections`, in the browser they connected from: what each shares and used, its limits, Add Key (share another of their keys with it, or add a new one for it), and Disconnect, and the keys they can remove. The grant's `manage_url` (that app's card) and the metadata's `connected_apps_uri` point there; an app needn't link to it, since update mode covers its own connection.
- **Update mode.** An app's one Connect button manages the connection too: once connected, open the same flow with `grantId` (`grant_id=<lgr_…>` on the authorize request). The page, "Manage <App>", is the connection's whole screen: the grant's plans and keys ticked, each with its usage and limit, Connect Another (a plan or key connected there comes back ticked), a trash button on each unticked one that removes it from Dari after asking, Save, and Disconnect. Save saves to the same grant: its id and every token it issued keep working, and the new code redeems for more tokens of it, which you may keep or drop. Disconnect, after asking, ends the grant and returns `error=grant_revoked` to the app, which `DariLink.open` rejects with as a `LinkError` (`unlinked`). A `grant_id` that is not this browser's user's grant for this app (another browser, cleared cookies) starts a new connection instead, and leaves that grant as it was.
- One grant may back several records in your app (one per plan, say) only with a confidential client: a public client's refresh token rotates on every use, so two records holding it race.

**Flow** (OAuth 2.0 authorization code with PKCE S256; `GET /.well-known/oauth-authorization-server` lists the endpoints):

1. Register once.
   - A browser, desktop, or CLI app is a public client: `POST /v1/link/register` with `{"client_name", "redirect_uris"}` (RFC 7591; no key; https URIs or http on localhost; 20 registrations a minute per gateway) returns `{"client_id", ...}`. A self-hosted gateway also allows http on the private dev hosts its config lists under `link.allowHttpRedirectHosts` (exact names, or `*.example.ts.net` for any subdomain); by default there are none.
   - On hosted Dari, an organization owner or admin can register either kind under **Settings → Dari Link Apps** instead.
   - A server is a confidential client: the same `POST /v1/link/register` with `"token_endpoint_auth_method": "client_secret_basic"`, or `POST /v1/link/apps` with your key and `"confidential": true` (hosted Dari: **Settings → Dari Link Apps**), also returns a `client_secret` (`dlk_cs_…`), shown once. The app sends it with HTTP Basic (`client_id:client_secret`) on every `/v1/link/token` and `/v1/link/revoke` call. Registering hands out no access: the user still approves every grant.
2. Send the user to `GET /v1/link/authorize?response_type=code&client_id=…&redirect_uri=…&state=…&code_challenge=…&code_challenge_method=S256`. Optional parameters:
   - `scope=route`, the only scope.
   - `plans`: `supported` (every plan and every API key), or a list of kinds to offer: `api_key` and any plan kind (`anthropic_claude_code`, `openai_codex`, `xai_grok`, `meta_muse`, `opencode_go`, `vercel_token_pass`). Omitted, it offers all of them. A kind that is none of these is a 400.
   - `purpose_any_app`: up to 200 characters, shown beside the plans as what the app says it does with them.
   - `allow_pooling=true` (`allowPooling` in the client): the user may share several keys of one provider. By default they share at most one per provider: the page ticks the first of each, ticking another unticks it, and an approval with two is refused.
   - `response_mode=web_message`: for a page opened as a popup. The result is posted to the window that opened it (`{"type": "dari-link", "code" | "error", "state"}`, addressed to the redirect URI's origin) instead of sent on a redirect; a page with no opener left redirects to `redirect_uri` instead. `DariLink.open` does this for you.
   - `grant_id`: update mode (above).

   The gateway serves the page itself, hosted and self-hosted alike. A new user sees what connecting means, picks a provider to add an API key for (or, on hosted Dari, a plan to connect on their computer), and allows the app with what they added ticked. The connections page also has Add A Plan, Get Dari For Mac, and Your Computers, where they see each paired computer, whether it is online, and remove it. A self-hosted gateway needs no sign-in: their first key makes them a user. A platform with accounts (`LinkApprovalPage.signIn`; on hosted Dari, the user's Dari account) has them sign in first, and they are that account, with the keys it already has. Either way the gateway remembers them in a signed HttpOnly cookie, so the next app that asks finds their keys and takes one click: for a year without accounts, since the cookie is who they are; for 30 days with them, and they can sign out from the approval and connections pages. A self-hosted gateway takes their keys only when it encrypts what it stores (`DARI_GATEWAY_ENCRYPTION_KEY`). A key a user adds this way is theirs alone: it serves only the grants they approve, never a gateway key, and the gateway owner's own plans are never offered on the page.

   The user approves; they can later cap the tokens the app may use per 5 hours and per week (see **Budgets**). The app gets `code` and `state`, or `error=access_denied`, on `redirect_uri` or as the popup's message.
3. `POST /v1/link/token` (form or JSON; CORS open) with `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier` (plus optional `credentials`, the app's current `dcr_…` bundle when using `keep: "app"`) returns an access token (`dlk_at_…`, one hour), a refresh token (`dlk_rt_…`), and `credentials` (whenever the grant has any `app`-kept plan or `credentials` was sent), with the grant's fields below. `grant_type=refresh_token` with `refresh_token` returns a new access token:
   - Every access token lives until its own expiry, so requests in flight on an older one complete.
   - A public client's refresh token rotates on every use. Presenting the rotated one again within a minute is refused as `invalid_grant` with `"error_code": "refresh_race"` and nothing is revoked: use the tokens the winning request received. Presenting it later revokes the grant.
   - A confidential client's refresh token never rotates, so any number of instances can refresh one grant.
   - For `app`-kept plans, `POST /v1/link/credentials/refresh` (client-authenticated, form `refresh_token` and `credentials`) refreshes any provider access token expiring within 5 minutes, drops entries no longer in the grant or refused by their provider (`{"credentials", "dropped"}`), and returns `409 refresh_race` if another process already rotated a plan's refresh token.
4. Call the gateway's ordinary endpoints (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1/models`) with `Authorization: Bearer dlk_at_…` (and `Dari-Credentials: dcr_…` when serving `app`-kept plans; never logged, recorded in Activity, or forwarded). A link token is served on the default router, or on one of its user's own routers (below), and is served exactly what it names:
   - `dari/routing` chooses among the router's models that a granted plan serves.
   - Any other name is a model, served as exactly that model: any catalog model of a granted plan's provider, whether or not the user's router lists it. It may be named `dari/model/<provider>/<model>`, by its bare id (`gpt-5.5`, `claude-sonnet-5-5`), or as a dated snapshot of either (`claude-haiku-4-5-20251001` is `claude-haiku-4-5`), so an app forwarding Claude Code or Codex traffic needs no model map. A name no catalog model has, or one two models share, fails with `model_not_granted`. It is served with the client's own thinking settings: a level the request names is served exactly or refused (400 `thinking_level_unavailable`); Anthropic's `thinking: {"type": "disabled"}` is sent as it is, on every Claude model (`X-Dari-Thinking-Level: off`); a thinking budget (`thinking: {"type": "enabled", "budget_tokens": 8000}`) is sent as it is (`X-Dari-Thinking-Level: budget:8000`); and when it names none, none is chosen for it and the provider's default applies (`X-Dari-Thinking-Level: default`). `X-Dari-Thinking-Level` is what the provider was sent: a level, `off`, `default`, or `budget:<tokens>`. It never fails over to another model: a provider failure is returned as it is. Only when a granted plan hits its usage limit or refuses its token is the request retried on the same model, on the next granted plan that serves it (in the order under **Cross-plan failover**), then on the grant's API key for the model's provider.
   - `opus`, `sonnet`, `haiku`, and the other Anthropic tier names route, as `dari/routing` does.
   - `POST /v1/messages/count_tokens` is not served: it answers an Anthropic-shaped 404, on which Claude Code estimates locally.
   - A non-streamed response carries `X-Dari-Usage: {"input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"}` (input excludes cache reads and writes) beside `X-Dari-Selected-Model` and `X-Dari-Thinking-Level`, the same whatever protocol the app speaks. A stream reports usage in its protocol's own final event; `GET /v1/link/usage` has both.
5. The app ends its grant with `POST /v1/link/revoke` (RFC 7009). Send `client_id` and any of the grant's tokens as `token`. The endpoint always returns 200. All tokens for a revoked grant stop working immediately.
   Users can disconnect an app and set plan and key limits on the connections page. On hosted Dari, a personal key manages that user's grants. On a self-hosted gateway, a gateway key manages every grant.

   - `GET /v1/link/grants` lists grants. `DELETE /v1/link/grants/<id>` revokes one.
   - `PUT /v1/link/grants/<id>/limits` sets plan and key limits. `PUT /v1/link/grants/<id>/budget` sets the grant's token budget.
   - `PUT /v1/link/grants/<id>` with `{"credential_ids": [...]}` changes which plans and keys the app shares.
   - `DELETE /v1/link/plans/<id>` removes one of the user's API keys from every grant. A grant that loses its last connection ends.

**The grant.** The token response and `GET /v1/link/grant` (bearer: the access token) describe the grant:

```json
{
  "grant_id": "lgr_…", "client_id": "lnk_…", "app_name": "Notes", "created_at": "…", "scope": "route",
  "budget": [{"window_minutes": 10080, "max_tokens": 5000000, "used_tokens": 312000, "resets_at": null}],
  "state": "ready", "reason": null, "available_at": null,
  "manage_url": "https://routing.dari.dev/v1/link/connections#lgr_…",
  "plans": [{
    "id": "…", "kind": "api_key", "kept_by": "dari", "provider": "openai", "title": "OpenAI", "plan": "OpenAI API Key", "label": "Key ending 4f2a", "account_email": null, "account": "…", "client": null,
    "state": "ready", "reason": null, "available_at": null, "unavailable_until": null,
    "usage": [], "spent_usd": 1.24, "monthly_limit_usd": null, "limit_resets_at": null,
    "models": [{"id": "dari/model/openai/gpt-6.3-astra", "name": "GPT-6.3 Astra", "client": null, "deprecated": false, "context_window": 272000}, {"id": "dari/model/openai/gpt-6.2-astra", "name": "GPT-6.2 Astra", "client": null, "deprecated": true, "context_window": 272000}]
  }, {
    "id": "…", "kind": "anthropic_claude_code", "kept_by": "device", "title": "Claude", "plan": "Claude Pro/Max/Ultra", "label": "ada@example.com", "account_email": "ada@example.com", "account": "…", "client": "claude_code",
    "device": {"id": "…", "name": "Ada's MacBook", "online": true},
    "state": "ready", "reason": null, "available_at": null, "unavailable_until": null,
    "usage": [{"window_minutes": 300, "utilization": 0.31, "resets_at": "…"}], "spent_usd": 0, "monthly_limit_usd": null, "limit_resets_at": null,
    "models": [{"id": "dari/model/anthropic/claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "client": "claude_code", "deprecated": false, "context_window": 1000000}]
  }],
  "models": [{"id": "dari/model/openai/gpt-6.3-astra", "name": "GPT-6.3 Astra", "client": null, "deprecated": false, "context_window": 272000}, {"id": "dari/model/openai/gpt-6.2-astra", "name": "GPT-6.2 Astra", "client": null, "deprecated": true, "context_window": 272000}],
  "routes": true, "routing_context_window": 272000,
  "routers": [{"id": "rtr_…", "name": "Research", "endpoint": "https://routing.dari.dev/rtr_…/v1", "model": "dari/routing", "context_window": 272000, "serves": true}]
}
```

`routers` lists the user's own routers the grant is served on, beyond the default one (hosted Dari; empty elsewhere). Send the same request to a router's `endpoint` (its base URL; `/chat/completions`, `/responses`, `/messages`, and `/models` follow it) naming `model`: the router chooses among its own models, with its own settings (strategy, rules, thinking levels), over this grant's plans and keys only, never the organization's keys, bindings, or credits. Models of the router that no granted plan or key serves are left out. `serves` is false while none of the router's models is one the grant serves, or the user's plan refuses routing; a request then fails as it does on `dari/routing`. A router that is not one of the user's answers 404 `router_not_found`.

An entry's `state` is `ready` when a request it serves would be served now, else `unavailable`, and `reason` is then the code such a request gets (null when ready): `subscription_exhausted`, the provider refused the plan at its usage limit and Dari holds it until `available_at` (a 100% reading alone does not trigger a hold); `grant_budget_exhausted`, at the limit the user set for this app; or `link_device_offline`, a plan kept on a computer (`device`: `id`, `name`, `online`) that is offline. Of several, it is the one a request gets: the user's limit, then an offline computer, then the plan's own limit. `available_at` is when it serves again (null when ready or unknown, as for an offline computer). The grant's own `state` is `ready` while at least one plan or key is ready and its budget is not used up; otherwise `unavailable`, with `reason` `grant_budget_exhausted` while a window of its budget is at its cap (see **Budgets**), else the plans' reason (`model_not_granted` with none), until `available_at`. `label` names the key by its ending. Entries with the same `account` are one provider account kept in more than one place, such as a ChatGPT account on the user's computer and on Dari: they share one quota, so show them as one, with the latest `usage` reading (`usage_observed_at`); it is an opaque key, not the provider's account id, and two entries with one `account_email` can be two accounts. An entry's `client` is the one client it serves (`claude_code`, `muse_code`), null for any app. An entry's `models` are those it serves now, each with the name a request uses (`id`), the catalog's display name (`name`), `client`, the one client it is served to (null for any app), `deprecated` (still served, so keep it for whoever already chose it, but leave it out of a model picker), and `context_window`, the largest prompt it takes at standard price, which a coding agent compacts against; the top-level `models` are what any app can name now (a model only one client is served is listed only under its plan), `routes` says whether `dari/routing` serves it, and `routing_context_window` is the largest standard-price prompt `dari/routing` takes (each of `routers` has its own `context_window`). `GET /v1/models` with a link token lists the models the calling client can name in the OpenAI list shape, empty when none can serve: a model only Claude Code is served is not listed to another app. `GET /v1/link/grant` makes no provider call, so it is the cheap check before a long run: a dead grant answers 401.

**Budgets.** A user can cap the tokens an app may use per five hours and per week. Set this budget through the API with `PUT /v1/link/grants/<id>/budget` and `{"budget": [{"window_minutes": 10080, "max_tokens": 5000000}]}` (the user's key; `window_minutes` is `300` or `10080`; `[]` removes it). The budget covers the whole grant: all its plans and API keys together.

Tokens are what Dari recorded for the grant's requests, child tokens' included: input + output + cache read + cache write, the same total `GET /v1/link/usage` and the connections page show. Windows roll: a window's `used_tokens` are those of requests received in its last `window_minutes`. Before each request, a grant with any window at its cap is refused with 424 `grant_budget_exhausted`, with `resets_at` (and `Retry-After`) set to when enough of the window's oldest requests roll off to bring it under the cap; a budget window's `resets_at` is that same time, and null while under the cap. A request is counted once it finishes, so requests in flight may take a window past its cap.

**Usage.** Every request a grant's tokens make, child tokens' included, streamed or not, is recorded once it finishes (a moment after the response). `GET /v1/link/usage` (bearer: the access token; CORS open) reads it back:

- `tag=<key>=<value>`, repeatable: only requests carrying every given tag, from `X-Dari-Tags` or the child token's `tags`;
- `since`, `until`: ISO 8601 times bounding when a request was received (`since` inclusive, `until` exclusive);
- `group_by=tag:<key>`: also total per value of that tag, in `by_tag` (`value` null for requests without it).

Every response to a link token carries `X-Request-Id`. `GET /v1/link/usage/requests/<id>` (same bearer) answers that one request's usage in the same shape once it is recorded, and 404 until then.

```json
{
  "requests": 7, "errors": 1, "input_tokens": 70, "output_tokens": 14, "cache_read_tokens": 28, "cache_write_tokens": 2,
  "complete_through": "2026-11-14T07:00:00.000Z",
  "by_model": [{"model": "openai/gpt-5.5", "thinking": "high", "requests": 4, "errors": 0, "input_tokens": 40, "output_tokens": 8, "cache_read_tokens": 16, "cache_write_tokens": 0}],
  "by_tag": [{"value": "7", "requests": 3, "errors": 0, "input_tokens": 30, "output_tokens": 6, "cache_read_tokens": 12, "cache_write_tokens": 0}]
}
```

`errors` counts the requests the provider or Dari failed (they count in `requests` too); a request the client aborted is not an error. `complete_through` says how far the counts are complete: every request received before it has been recorded. On the self-hosted gateway, which serves and records every request itself, it is the time the oldest request still being served was received, or 30 seconds ago when none is (a request still resolving has not started being tracked). On hosted Dari it is `null`: requests are recorded from several instances after they finish, so no instance can say; read again until the counts stop changing.

Token counts mean the same for every protocol: `input_tokens` excludes cache reads and writes (an OpenAI response's cached tokens are moved out of its input count). `by_model` has one entry per model and thinking level served (`thinking` as `X-Dari-Thinking-Level` reported it), most requests first. A provider failure counts in `requests` and `errors`, with the tokens the provider reported, if any; a request refused before any provider call (such as a 424) is not counted. A child token cannot read usage (403 `permission_denied`). So a server that gives each trial a child token tagged `trial=<id>` gets that trial's cost with `?tag=trial=<id>`, with no relay in between.

**Child tokens.** A server that hands work to sandboxes or workers trades its access token for a child token (RFC 8693) instead of relaying their traffic: `POST /v1/link/token` with `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `subject_token=<dlk_at_…>`, `subject_token_type=urn:ietf:params:oauth:token-type:access_token`, and

- `model` (required, repeatable up to 16 times): the models the token serves, each named as a request may name it (`dari/model/openai/gpt-5.5`, `gpt-5.5`, a dated snapshot); each must be one the grant serves some client now, or the whole mint fails with `invalid_target`. A model only one client is served (a Claude plan's, for Claude Code) can be minted, and the child token's requests for it are served only from that client;
- `thinking`: the level requests for a model are served at, whatever the request asks for. Give it once to pin every model to it, or once per `model` in the same order, with `default` for a model left unpinned (`model=a&thinking=high&model=b&thinking=default`). A level a model does not offer fails with `invalid_target`;
- `expires_in`: 60 to 43200 seconds (default 3600), so it can outlive the access token that minted it;
- `tags`: labels for its requests, like the `X-Dari-Tags` header (`run=r1,trial=7`);
- `credentials`: optional, for `app`-kept plans; Dari seals the matching plan's current provider access token inside the returned child token (`dlk_ct_…`) without persisting it, capping its expiry at the earlier of `expires_in` and the carried token's expiry.

It returns `{"access_token": "dlk_ct_…", "issued_token_type", "token_type": "Bearer", "expires_in", "grant_id", "models": [{"model", "thinking"}], "tags"}`, each `model` by its catalog name and `thinking` null when not pinned. A child token serves only those models on the gateway's ordinary endpoints, and `GET /v1/models` lists just them: any other model, and `dari/routing`, fail with `model_not_granted`. It cannot refresh, mint another token, or read `/v1/link/grant`, and it stops working when the grant is revoked.

A sandbox given a child token needs to reach only the gateway's host (for hosted Dari, `routing.dari.dev`) over HTTPS; it never talks to a provider, the approval page, or the app.

**Errors.** Token and revocation endpoints answer in the OAuth shape, `{"error", "error_description"}`; every other endpoint in the gateway's, `{"error": {"code", "message", ...}}`.

| Status | Code | Meaning | What to do |
| --- | --- | --- | --- |
| 400 | `invalid_grant` | The code or refresh token is used, expired, or revoked | Send the user through approval again |
| 400 | `invalid_grant` + `error_code: refresh_race` | Another request rotated this refresh token a moment ago | Use the tokens that request saved |
| 400 | `invalid_target` | The grant serves no model by the child token's `model` now, or the model lacks its `thinking` level; `error_code` (and `resets_at`) says why a model is not served, as the 424 codes below do | Act on `error_code`, or mint for a model in the grant's `models`, at a level it offers |
| 400 | `invalid_request`, `unsupported_grant_type` | A missing or malformed parameter (including malformed `Dari-Credentials`) | Fix the request |
| 400 | `keep_unavailable` | No offered kind has an allowed mode left in `keep` | Add a fallback mode to `keep` |
| 401 | `invalid_client` | Unknown client, or a missing or wrong client secret | Check the client id and secret |
| 401 | `link_token_expired` | The access or child token passed its expiry | Refresh (or mint a new child token) and retry |
| 401 | `credentials_expired` | An `app`-kept plan's provider access token is expired or within 60 s of expiry (`plans` lists their ids) | Call `POST /v1/link/credentials/refresh`, save `credentials`, and retry once (`linkFetch` does this automatically) |
| 401 | `grant_revoked` | The grant is gone; `revoked_by` is `user`, `app`, or `reuse_detected`, and `revoked_at` says when | Show the user Reconnect (and drop any saved `credentials`) |
| 403 | `permission_denied` | A child token read the grant or its usage | Use the access token |
| 400 | `thinking_level_unavailable`, `unsupported_reasoning_effort` | The model does not offer the level the request names | Name a level the model supports |
| 409 | `refresh_race` | Another process already rotated an `app`-kept plan's refresh token on `/v1/link/credentials/refresh` | Reload saved `credentials` from storage and retry (`linkFetch` does this automatically) |
| 424 | `grant_budget_exhausted` | The grant is at the token budget the user set for this app, or the plans and keys that serve the request are at the limits the user set for it; `resets_at` and `Retry-After` say when the first is back, when known | Wait for the window, or ask the user to raise the budget |
| 424 | `subscription_exhausted` | The plans that serve the request are at their limits; `resets_at` and `Retry-After` say when the first is back, when known | Wait, or ask the user for another plan |
| 424 | `credentials_missing` | An `app`-kept plan needed for the request is missing from `Dari-Credentials` (`plans` lists their ids) | Send the user's saved `Dari-Credentials`, or open Link to reconnect |
| 424 | `plan_moved` | Dari turned off a plan's `kept_by` mode for its kind (`plans` lists their ids) | Open Link in update mode so the user reconnects it |
| 424 | `link_device_offline` | The plans that can serve the request live on the user's computers, and none is online (a computer's plan serves only while Dari runs there); no `resets_at`, as nobody knows when it is back. It is returned only when no other plan or key of the grant can serve the request. A computer that goes offline mid-request gets it too: as this error if nothing was sent yet, and mid-stream as the stream's error event (Chat Completions' error chunk, Responses' `response.failed`, Messages' `error` with `error.code`) | Tell the user to open Dari on the computer (`plans[].device.name` names it), or ask for an API key |
| 424 | `model_not_granted` | The name is no catalog model, or no granted plan serves it, or any model the router lists | Name a model in the grant's `models` |
| 5xx | `link_request_failed` and others | The gateway failed; the message carries only a `request_id`, which its log line has with the cause | Retry, and report the request id |

Error text replaces anything shaped like an `sk-` key with `sk-…`, and responses replace the serving plan's own credential wherever it appears.

**Client.** `@mupt-ai/dari-gateway/link/client` (fetch and Web Crypto only; browsers, Node, Bun, Deno; erasable TypeScript only, so `node` runs the `.ts` file as is) has `DariLink` (`open`, `callback`, `renderButton`), `createLinkToken` (takes `keep`, `plans`, `keyProviders`, `purposes`, `allowPooling`, `grantId`), `exchange`, `linkFetch`, `grant`, `childToken`, `usage`, `revoke`, `refresh`, `refreshCredentials`, `createAuthorization` (a PKCE pair and state made on your server), `registerClient`, and `authorizeUrl` (the approval URL without a popup; takes `keep`, `plans`, `keyProviders`, `purposes`, `allowPooling`, and `grantId`). Every call takes `clientSecret` for a confidential client. `exchange`, `linkFetch`, `childToken`, and `grant` also take `credentials: { load, save }` for `keep: "app"` (the SDK treats the `dcr_…` bundle as an opaque string, sends `Dari-Credentials`, refreshes once on `401 credentials_expired` with single-flight per process per grant and `409 refresh_race` reload, and saves updated bundles).

`linkFetch`, `grant`, `childToken`, and `usage` take one grant's tokens in either of two ways:

- `refreshToken`, for a confidential client: its refresh token never rotates, so it is all the app stores. The client makes an access token from it, keeps it in the process, replaces it before it expires or once after a 401 for an expired token, and shares one refresh among concurrent calls. Any number of processes can do this at once.
- `loadTokens` and `saveTokens`, for a public client, whose refresh token rotates on every use: your storage is the source of truth. The client reads the token set with `loadTokens` on every call and passes every new one to `saveTokens` before using it, so processes that share the storage share the rotation. `loadTokens` returning null throws `LinkError` `not_linked`, with no call to the gateway.

`grant` returns what `GET /v1/link/grant` does, with its top-level fields in camelCase (`grantId`, `availableAt`, `manageUrl`, `routingContextWindow`). `usage({ tags, since, until, groupByTag })` reads the grant's usage, and `childToken({ models: [{ model, thinking? }] })` mints for several models at once. `grant` and `usage` also take a `linkFetch` you already made as `fetcher` in place of the tokens, and `childToken` an `accessToken`. `registerClient({ ..., confidential: true })` returns a `clientSecret` too.

A refused call throws a `LinkError` with the most specific `code`. Its `unlinked` is true when the grant is gone (`invalid_grant` from a refresh, `grant_revoked`, or `not_linked`): show the user Reconnect. `linkFetch` is a fetch, so a revoked grant's 401 `grant_revoked` comes back as the response it is, with no refresh attempted.

**Reusable server connection (Node or Bun).** For a confidential app, store one encrypted `LinkConnectionSecret` per connection: `{ refreshToken, grant: { grantId, plans, models }, credentials? }`. The store below is yours. `load()` reads the latest record or returns `undefined`; `update(apply)` locks the row, writes `apply(current)`, and rejects on deletion or rollback. `insert` must not overwrite another connection.

```ts
import { createLink } from "@mupt-ai/dari-gateway/link";

const link = createLink({ gatewayUrl, clientId, clientSecret });
// Send only linkToken to the browser to open the approval popup.
const { linkToken } = await link.createToken({ redirectUri, keep: ["device", "dari"] });

// On approval, after verifying state:
const previous = await store.load();
await link.connect({ code, redirectUri }, previous, async (draft, apply) => {
  if (previous) await store.update(apply);
  else await store.insert(draft);
});

// On the server or a worker with access to the same store:
const connection = await link.connection(store);
const child = await connection.child({ models: [{ model: "openai/gpt-5.5" }], expiresIn: 3600 });
// Give a sandbox only child.accessToken and child.openAiBase or child.anthropicBase.
```

`link.connect` merges same-grant approvals with the locked row, rejects a competing replacement, and tries to revoke the replaced grant after commit or an unsaved new grant on rollback. Reject the callback only if the write did not commit. Keep naming, limits and other post-commit work outside it. Refreshes only change entries that still match the bundle sent for refresh.

Use `connection.grant()` for live status and `connection.usage({ tags })` for accounting. `connection.forward(path, { body, headers, tags, signal })` posts JSON text to `/v1/messages`, `/v1/responses` or `/v1/chat/completions`, resolves model names, and streams the response. Authorize the call yourself and supply trusted tags. For a picker, `@mupt-ai/dari-gateway/link` exports `linkModels(grant)`, `linkedModel(models, id)` and `resolveLinkModel(models, name)`. Send only the picker data to the browser. Reopen the connection after edits to refresh its model snapshot.

A server-side integration, start to finish:

```ts
import { childToken, exchange, grant, LinkError, revoke, usage } from "@mupt-ai/dari-gateway/link/client";

// Registered once, under Settings → Dari Link Apps or with POST /v1/link/register.
const client = { gatewayUrl, clientId, clientSecret: process.env.DARI_LINK_CLIENT_SECRET };

// 1. Redeem the code Connect with Dari handed your page, and store the refresh token.
const { refreshToken } = await exchange({ ...client, redirectUri, code, codeVerifier });
// Save refreshToken to your database, with the signed-in user.

// 2. From any instance: what the user shared, the cheap check before a long run.
const { plans, models, manageUrl } = await grant({ ...client, refreshToken });

// 3. Hand a sandbox one model for one trial; it calls the gateway itself.
const sandbox = await childToken({
  ...client,
  refreshToken,
  models: [{ model: models[0].id, thinking: "high" }],
  expiresIn: 6 * 3600,
  tags: { run, trial },
});

// 4. What the trial used.
const used = await usage({ ...client, refreshToken, tags: { trial } });

// 5. When the user disconnects in the app.
await revoke({ ...client, token: refreshToken });

// Anywhere: the grant is gone, so offer Reconnect.
if (error instanceof LinkError && error.unlinked) await markUnlinked(userId);
```

**Forwarding proxy.** An app that fronts real Claude Code or Codex processes (agents it runs for the user) forwards their requests to the gateway as they are:

- pass the client's own headers through, dropping only hop-by-hop headers (`host`, `connection`, `content-length`, `transfer-encoding`, `keep-alive`, `upgrade`, `te`, `trailer`, `proxy-*`) and the client's own auth (`authorization`, `x-api-key`), and set `Authorization: Bearer dlk_…`;
- keep the model as the client named it: bare and dated ids are served as exactly that model;
- never add or change `user-agent`, `x-app`, or other client headers. A Claude Code plan serves only what really is Claude Code; anything else that sends Claude Code's headers is impersonating it;
- treat a `LinkError` whose `unlinked` is true, and a 401 `grant_revoked` response, as unlinked: stop the agent and show Reconnect.

```ts
import { LinkError, linkFetch } from "@mupt-ai/dari-gateway/link/client";

const DROP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "trailer", "authorization", "x-api-key"]);

// user: your own record of the signed-in user, with the refresh token you saved.
async function forward(request: Request, user: { id: string; refreshToken: string }): Promise<Response> {
  const headers = new Headers();
  request.headers.forEach((value, name) => {
    if (!DROP.has(name) && !name.startsWith("proxy-")) headers.set(name, value);
  });
  const gatewayFetch = linkFetch({ ...client, refreshToken: user.refreshToken });
  const { pathname, search } = new URL(request.url);
  try {
    // linkFetch sets the bearer and refreshes; the body (and its model) is unchanged.
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const response = await gatewayFetch(`${pathname}${search}`, { method: request.method, headers, body });
    if (response.status === 401 && (await response.clone().json()).error?.code === "grant_revoked") await markUnlinked(user.id);
    return response;
  } catch (error) {
    if (error instanceof LinkError && error.unlinked) await markUnlinked(user.id);
    throw error;
  }
}
```

A child token is simpler still when the agent runs somewhere you control: give the agent the `dlk_ct_…` token as its API key and base URL, and it calls the gateway itself.

**Connect with Dari button.** Use `DariLink.renderButton(container, { onClick, theme })`, or this markup, rather than drawing your own: the Dari mark (`DARI_MARK_SVG` from the client) at 20px, then "Connect with Dari" in your UI font at 14px, medium weight; 40px tall, 8px radius, 12px padding before the mark and 16px after the text, 8px between them. `theme: "dark"` (the default, for light pages) is a black button with white text and an inverted mark; `light` (for dark pages) is white with black text and a light gray border. Keep the words "Connect with Dari" (or "Reconnect Dari" for a revoked grant), and do not recolor the mark.

```html
<button type="button" style="display:inline-flex;align-items:center;gap:8px;height:40px;padding:0 16px 0 12px;border-radius:8px;border:1px solid #000;background:#000;color:#fff;font:500 14px/1 system-ui,sans-serif;cursor:pointer">
  <!-- DARI_MARK_SVG, with its disc white and its figure black on this dark button -->
  Connect with Dari
</button>
```

**Users with their own gateway.** A user who runs their own gateway links it the same way: ask for its base URL, read `GET <base>/.well-known/oauth-authorization-server`, and register there with `POST /v1/link/register` (a server registers as a confidential client with `"token_endpoint_auth_method": "client_secret_basic"`). Keep each registration (client id, endpoints) keyed by the metadata's `issuer`, and show the issuer's host to the user wherever the link appears, so they can see which gateway an app is using.

**Plan-bound workers (self-hosted).** For a grant with just one gateway-kept account, pass its `planId`, `planKind` (`openai_codex` or `anthropic_claude_code`) and exactly one catalog model to `connection.child` or `childToken`. The SDK rejects a missing or mismatched confirmation. Never retry without the pin. The gateway rechecks the grant, owner, account, kind and actual credential at dispatch. A worker receives only its short-lived child token, never the refresh token or client secret. The app still has to authenticate its own users and isolate their connections, jobs and results.

For an isolated test, run the real self-hosted server with synthetic accounts and a loopback provider:

```ts
import { startStubGateway } from "@mupt-ai/dari-gateway/bun";

const gateway = await startStubGateway({
  restrictedLink: true, extraAccounts: true,
  linkPlans: ["openai_codex", "anthropic_claude_code"],
  redirectUri: "https://app.test/api/dari-link/callback",
});
try {
  // Give only the app server these settings. Never log them.
  const { gatewayUrl: issuer, clientId, clientSecret, redirectUri } = gateway.app;
  const check = await fetch(`${issuer}/v1/link/check`, {
    method: "POST", redirect: "error",
    headers: { authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`, "content-type": "application/json" },
    body: JSON.stringify({ issuer, redirect_uri: redirectUri }),
  });
  if (!check.ok) throw new Error("Check the client, issuer and exact callback.");
  // Verify issuer, client_id, redirect_uri, registration: "restricted",
  // synthetic: true and plan_pins before starting a test authorization.
} finally {
  await gateway.stop();
}
```

This mode provisions a single confidential client before listening. Registration and new credential intake are closed. Use `keep: "dari"` and one requested plan kind with PKCE. Test browser sessions use `gateway.userCookie` and `gateway.secondUserCookie`; `gateway.restart()` keeps the same database until `stop()`. The fixture is not a deployment recipe or permission to run third-party workloads on a subscription. No live provider sign-in is part of this setup.

**Testing an integration.** `startStubGateway` from `@mupt-ai/dari-gateway/bun` (Bun) runs a self-hosted gateway whose user has stand-in API keys (`keys`, default `["openai"]`), whose provider calls go to a local stand-in that answers "hi" (or your `upstream`), so tests make no paid calls. `gateway.app` is a server app already registered on it (`gatewayUrl`, `clientId`, `clientSecret`, `redirectUri`: your app's Dari Link settings in the test), and `gateway.connect({ credentialIds?, deny?, plans?, keyProviders?, allowPooling?, grantId? })` is its user approving it (sharing what the page ticks unless `credentialIds`): it resolves with what `DariLink.open` hands your page, `{ code, codeVerifier, state }`, or rejects with the `LinkError` it would. For an app you registered yourself, `gateway.approve(authorizeUrl, { credentialIds?, deny? })` goes through the approval page as a user would and returns what it hands your app, `{message, targetOrigin}` (the popup's `web_message` post, or the redirect's query), also kept in `gateway.messages`. `plans` are stand-in plans of the gateway owner's, which serve the gateway key and never a Link grant; `gateway.setState({ limited: true })` holds them at their usage limit, and `{ five_hour: 0.4, weekly: 0.9 }` makes their replies report that usage. `gateway.calls` records each provider call's path, model, thinking settings, the effort it is served at (for Claude models that take a per-turn effort, the latest effort message, not the top-level `output_config.effort` that stays fixed for caching), and client headers, to assert on. Under any other test runner, run it as a process: `dari-gateway-stub --keys openai` (Bun runs it) prints one JSON line, `{"baseUrl", "gatewayKey", "planIds", "keyIds", "userCookie", "controlUrl", "app"}` (`userCookie` is the `Cookie` header that opens the approval page as the keys' user); `POST <controlUrl>/connect` takes `connect`'s options in snake case and answers `{"code", "code_verifier", "state"}`, `GET <controlUrl>/served` answers `{"calls": [...]}`, `POST <controlUrl>/approve` with `{"url", "credential_ids"?, "deny"?}` answers `{"message", "target_origin"}` (listed at `GET <controlUrl>/messages`), and `POST <controlUrl>/state` takes the same fields as `setState`. A gateway config can send ChatGPT plan traffic elsewhere the same way, with `providers.openai-codex.baseUrl`.

## Embed

Import `createGateway` from `@mupt-ai/dari-gateway`. Use `/node` or `/bun` to serve it, `/models` for the browser-safe model registry, `/keys` for provider keys, and `/link` or `/link/client` for Dari Link. Custom deployments use `/platform` for selectors and platform types, `/platform/provider` for provider calls, and `/platform/relay` for a standalone relay. Internal file paths are not exported.

### Strict access with your own keys

Use `createGateway` when your application already authorizes callers and stores keys. Call `gateway.fetch(request)` inside your server. No listener, database, or Dari account is required for direct provider calls.

```ts
import { createGateway } from "@mupt-ai/dari-gateway";

const gateway = createGateway({
  async resolveGrant({ token }) {
    const session = await verifySession(token);
    const key = await vault.read(session.org, session.keyId);
    return {
      subject: session.org,
      models: [{ model: "openai/gpt-4o", provider: "openai", credential: { type: "key", key } }],
    };
  },
  onUsage: ({ summary }) => recordUsage(summary),
  onError: reportError,
});
```

For multiple credential types or application-specific context, supply a credential resolver instead. The application verifies the token, chooses the allowed model and credential IDs, approves endpoint origins, and persists usage. The handler builds a strict router per request, without a selector decision, leases, fallback, or a process-wide credential cache.

```ts
import { createGateway, createLiveCatalog } from "@mupt-ai/dari-gateway";

const catalog = await createLiveCatalog();
const gateway = createGateway({
  routerId: "app",
  async resolveGrant({ token }) {
    const session = await verifySession(token); // reject invalid or expired tokens
    return {
      context: session,
      organizationId: session.org,
      models: [{ model: session.model, credentialId: session.keyId }],
    };
  },
  async credential(session, id) {
    return { kind: "direct", apiKey: await vault.read(session.org, id) };
  },
  modelConfig: catalog.listedModelConfig,
  modelPrice: catalog.gatewayModelPrice,
  servedModelCost: catalog.servedModelCost,
  onUsage: (session, { summary, tags }) => record(session, summary, tags),
  onError: reportError,
});
```

Clients request `dari/model/<provider>/<model>`. Instead of pinning models, a grant may set `models: []` and `provider: { provider, credentialId }` for that provider's catalog. Treat request tags as untrusted. A `custom` credential takes an approved `baseUrl`, `apiKey`, and optional headers; a `dari` credential takes the router URL and key. An `amazon-bedrock` credential takes `key: BedrockKey` and uses its region and bearer, access keys, or role. Signed Bedrock models must share one identity. For unlisted custom aliases a reported cost, including zero, wins; otherwise the serving model is priced if known, or the cost stays null.

For Node HTTP, `serveNode(req, res, { gateway, mountPath })` from `@mupt-ai/dari-gateway/node` returns false outside the mount. `beforeRequest` can refuse before decoding; `rewriteBody` can apply `withoutProviderNetworkTools`, `providerModelBody`, or `withoutEffort` to JSON requests.

`createLiveCatalog()` loads bundled metadata only. Call `refreshGateway(id)` explicitly or `keepGatewaysFresh()` for immediate and hourly refreshes; await `ready` and call `stop()` on shutdown. Failed refreshes retain the last valid listing. For a browser picker, import `createModelRegistry`, `mergeGatewayModels`, and pricing helpers from `@mupt-ai/dari-gateway/models`, not the server entry point.

### Full platform

Deployments with their own storage and accounting compose the runtime with a `GatewayPlatform` (router resolution, conversation state, session pins, subscription holds, request records, error reporting, and optionally Dari Link grants through `link`) and a selector backend:

```ts
import { createGateway } from "@mupt-ai/dari-gateway";
import { createPrioritySelectorBackend } from "@mupt-ai/dari-gateway/platform";
import { startServer } from "@mupt-ai/dari-gateway/bun";

const gateway = createGateway({ platform, selector: createPrioritySelectorBackend() });
const server = startServer({ gateway, port: 8080 });
```

Do not mix `platform` and `selector` with `resolveGrant`. The root entry needs no Bun APIs. The optional Bun listener above binds to loopback by default. For the full SQLite-backed server, use `startSelfHostedGateway` from `@mupt-ai/dari-gateway/bun`. `src/self_host/` is the reference platform.

Platforms can also:

- implement `resolveProviderCredential({ provider, model, routerId, organizationId, apiKey, clientHarness? })` to supply a per-request `{ apiKey, baseUrl?, headers?, subscription? }`, such as a tenant's own key, in place of the router's resolved key. With `subscription` (`"openai_codex"`, `"anthropic_claude_code"`, or `"meta_muse"`), `apiKey` is that plan's access token: Codex's `auth.json` `tokens.access_token`, the token `claude setup-token` prints, or the Model API key a Meta sign-in mints. The platform keeps it fresh. Strict routers serve these supplied plans, but never subscriptions the gateway resolved itself. A plan serves only its own provider's models; a Claude Code plan serves only Claude Code clients, and a Muse Code plan only Muse Code clients (recognized by their `x-client-id`);
- resolve a model's plans per model: `provider_credentials[model]` is `{ apiKey, subscription, credentialId, accountId? }` for the plan that serves it first, and `provider_keys` hold only API keys. `model_fallbacks[model]` lists what serves it next, in order, each `{ config, subscription }`: a plan kind, whose token the gateway asks `nextSubscription` for when it gets there, or `null` for the API key of `config.provider`. The gateway moves down the list within a request when a plan reaches its usage limit with no other plan of its kind left or refuses its token, and skips API keys while `credit_exhausted` is set;
- cap the calls one plan account runs at once with `planConcurrency` (per kind; the defaults are `DEFAULT_PLAN_CONCURRENCY` in `providers/plan_concurrency`). Calls past it wait in order, a waiting call whose client disconnects leaves the queue, and a stream holds its slot until it ends. Plans with the same `accountId` (from `provider_credentials` or `nextSubscription`) share one cap; a plan without one is capped by its `credentialId`;
- resolve routers with `strict: true` to serve only the requested `dari/model/<id>` at the requested thinking level, with no selector, lease, or personal subscription. Set `strict_providers: ["openai"]` on the resolved router to permit any bundled-catalog model from that provider without enumerating `enabled_models`. Use `dari/model/openai/gpt-6.2-sol`; bare IDs and unknown models remain refused. This grant is ignored on non-strict routers and does not discover uncatalogued models;
- resolve routers with `session_pinning: true` to route each session once and serve that pair for the rest of the session. Each subagent (Claude Code agent id, Codex subagent thread, OpenCode child session) is routed once on its own. Pins are kept through `readSessionPin` and `writeSessionPin`, keyed by router and an opaque pin key; background requests and `dari/model/<id>` requests never use them;
- resolve routers with `native_compaction: true` to let Codex compact context server-side with the provider's native compaction. Requests carrying compaction state are routed only to models that support it;
- set `provider_reports_usage: true` in a trusted endpoint's `model_configs` entry to read its billed `usage.cost` and expose the response's `model` as `summary.served_model`. This works for JSON and streaming Chat Completions, Responses, and Messages. The routing decision stays in `selected_model`. If the endpoint omits the cost, normal pricing still applies;
- set `adaptive_thinking: true` on a Messages model alias that requires adaptive thinking. Budgeted thinking becomes adaptive with low, medium, or high effort; requests without a budget are unchanged;
- read exact usage from `recordRequest`: the summary carries input, output, cache-read, and cache-write tokens and `total_cost_usd`, preferring the provider's billed cost (`cost_source: "provider"`, from OpenRouter and Vercel AI Gateway). Each record also carries the router's non-secret routing settings as `router` (enabled models, thinking levels, and the strict, speculative-routing, and session-pinning flags). Failed and aborted requests are recorded too;
- set `requestHistory: false` to skip Activity collection. Private requests always skip it. Implement `recordAccounting` to receive terminal usage instead of `recordRequest` when history is absent. Without that hook, `recordRequest` receives a content-free row and an empty interaction;
- attribute cost with `X-Dari-Tags: run=r1,trial=3`, which is parsed into `RequestRecord.tags` and the `recordUsage` payload's `tags`.
- keep their users' own provider API keys with `@mupt-ai/dari-gateway/keys`, without Dari Link or any call to Dari: `KEY_PROVIDERS` for the form, `verifyKey(provider, key)` (refuses plan sign-ins such as `sk-ant-oat…`, other providers' keys, and keys the provider itself rejects; returns `last4` and a `fingerprint` for audit logs), and `secretBox(keys)` to seal each key bound to its row (`seal(key, where)`, `open(sealed, where)`, `current(sealed)` for rotation; the same format as `DARI_GATEWAY_ENCRYPTION_KEY`). Serve a request on one by returning `{ apiKey }` from `resolveProviderCredential`. `verifyKey` also checks a key for an OpenAI-compatible endpoint such as a LiteLLM proxy (`{ endpoint: { baseUrl } }`), and Amazon Bedrock's `BedrockKey` (a region with an `ABSK…` API key, an access key pair, or a role your gateway assumes); `bedrockAuth(key)` gives what serves it.

## Development

The gateway and router share one workspace at the repository root, so the gateway always runs on the router beside it:

```bash
bun install --frozen-lockfile              # from the repository root
(cd packages/router && bun run build)
cd packages/gateway
bun run typecheck
bun test
```

Tests make no provider or network calls.

## License

[Apache-2.0](LICENSE) © 2026 Mupt AI.
