<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/dari-logo-dark.svg">
    <img src="../../assets/dari-logo-light.svg" alt="Dari" width="72">
  </picture>
</p>

<h1 align="center">Dari TypeScript SDK</h1>

---

<p align="center">
  <strong>Let users run your app on their own model subscriptions.</strong><br>
  Connect accounts directly with providers, store credentials in your database, and choose which accounts can serve each request.
</p>

<p align="center">
  <a href="https://docs.dari.dev/self-hosted/quickstart"><img src="https://img.shields.io/badge/Docs-Self--Hosted-111111?style=for-the-badge" alt="Self-hosted SDK documentation"></a>
  <a href="#connect-chatgpt"><img src="https://img.shields.io/badge/Quickstart-Connect_ChatGPT-16A34A?style=for-the-badge" alt="Connect ChatGPT"></a>
</p>

<p align="center">
  <a href="https://github.com/mupt-ai/dari/actions/workflows/ci.yml"><img src="https://github.com/mupt-ai/dari/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-111111" alt="Apache-2.0 license"></a>
</p>

## Install

```bash
npm install @mupt-ai/dari-gateway
```

Import `@mupt-ai/dari-gateway/sdk` in your Node.js or Bun backend. No Dari account, callback through Dari, separate service, or particular database is required.

## Connect ChatGPT

Use a ChatGPT account with Codex access. Save this as `connect.ts` and run `bun connect.ts`. Open the printed URL and enter the code on OpenAI's site. This is the Codex device flow, distinct from Sign in with ChatGPT on a user's computer.

The script keeps credentials in memory and makes one request against your subscription. Set `MODEL` to a compatible model ID if your plan doesn't serve the first catalog entry.

```ts
import { authorize, complete, inference, listModels } from "@mupt-ai/dari-gateway/sdk";

const attempt = await authorize("openai_codex");
const { authorization } = attempt;
if (authorization.type !== "device_code") throw new Error("Expected a device code");
console.log(authorization.url, authorization.code);

let state = attempt.state;
let seconds = authorization.interval;
while (true) {
  await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  const result = await complete(state);
  if (result.status === "pending") {
    state = result.state ?? state;
    seconds = result.retryAfter;
    continue;
  }

  const { credentials } = result;
  const models = await listModels(credentials);
  const model = process.env.MODEL ?? models[0];
  if (!model || !models.includes(model)) throw new Error(`Choose one of: ${models.join(", ")}`);
  const response = await inference({
    endpoint: "responses",
    body: { model, input: "Suggest a title for a note about growing basil." },
    routes: [{ credentials }],
  });
  if (!response.ok) throw new Error(`Inference failed (${response.status})`);
  console.log(await response.text());
  break;
}
```

## Connect Accounts in a Web App

Build a picker from `providers` (`id`, `name`, `authorization`). Authenticate the user at both steps. Call `authorize(provider)` on the server, bind the private `state` to that user and attempt, and send only `authorization` to the browser. Never accept `state` from the browser.

| Provider ID | What Your App Does |
| --- | --- |
| `openai_codex`, `xai_grok`, `meta_muse`, `opencode_go` | Show `authorization.url` and `code`. Wait `interval` seconds, then call `complete(state)` once per poll. |
| `anthropic_claude_code` | Open `authorization.url`, then pass the pasted code to `complete(state, { code })`. |
| `vercel_token_pass` | Collect the key over HTTPS and call `complete(state, { key })`. |

On `pending`, save any replacement `result.state` privately and wait `retryAfter` seconds. Return only the status and delay to the browser. Discard denied attempts and expire them at `authorization.expiresAt`.

On `connected`, encrypt the entire `result.credentials` JSON object and store it per account. It contains actual provider secrets (`accessToken`, `refreshToken`), `provider`, an ISO `expiresAt`, and nullable `accountId` and `accountEmail`. Delete the attempt. Never log credentials, codes or private state.

### Refresh Before Inference

Inference doesn't refresh tokens. Lock the account across workers, re-read the credentials, and persist the entire replacement before releasing the lock. Here `accounts`, `encrypt` and `decrypt` belong to your app.

```ts
import { refresh, type SubscriptionCredentials } from "@mupt-ai/dari-gateway/sdk";

async function current(accountId: string) {
  return accounts.withLock(accountId, async () => {
    const saved: SubscriptionCredentials = decrypt(await accounts.load(accountId));
    if (Date.parse(saved.expiresAt) > Date.now() + 60_000) return saved;
    const next = await refresh(saved);
    await accounts.save(accountId, encrypt(next));
    return next;
  });
}
```

For sign-in and refresh failures, check `DariError.code`. Back off on `network_error` or `rate_limited`. Start a new attempt on `authorization_expired`, respect `authorization_denied`, and ask the user to reconnect on `reauthorization_required`.

## Serve Inference

For HTTP clients, mount `handle` at the paths below. Authenticate the caller first. Your app supplies `requireUser` and `authorizedRoute` to restrict the model and credentials to that user. Return the Web `Response` directly to preserve streaming, and pass the original `Request` for cancellation.

```ts
import { handle } from "@mupt-ai/dari-gateway/sdk";

export async function POST(request: Request) {
  const user = await requireUser(request);
  const { model, credentials } = await authorizedRoute(user.id);
  return handle(request, { routes: [{ model, credentials }] });
}
```

| POST Path | `inference` Endpoint |
| --- | --- |
| `/v1/responses` | `responses` |
| `/v1/chat/completions` | `chat/completions` |
| `/v1/messages` | `messages` |

`handle` also serves Gemini API calls at `POST /v1beta/models/{model}:generateContent` (and `streamGenerateContent`, `countTokens`), with the model in the path, and lists the routes' models at `GET /v1/models` (OpenAI and Codex clients, or Anthropic's list for Anthropic clients) and `GET /v1beta/models` (Gemini clients). Lists name each model as `dari/model/<id>`, and leave out a plan the calling coding agent cannot use. A model list is built from the same `routes` as inference, so authorize it the same way.

Scripts and workers can call `inference({ endpoint, body, routes, signal })` directly. Both APIs return a Web `Response`. Check `response.ok` before reading a non-streaming reply.

### API Keys and Local Models

- **Provider key:** Pass `{ provider: "openai", apiKey }` as `credentials` to allow paid inference. Add `baseUrl` to a key or subscription to serve it at another endpoint, such as a proxy. For keys and subscriptions, `listModels(credentials)` filters the catalog, not live account permissions or quota. Provider restrictions still apply: Claude Code and Muse Code plans are limited to their respective clients.
- **Local model:** Configure a trusted OpenAI-compatible endpoint on your server. Add `contextWindow`, `maxOutputTokens`, `input` and `thinking` when you know the engine's limits. Never take its URL from the caller. Loopback means the backend's machine or container. For a remote user's Mac, [Dari Link](https://docs.dari.dev/link/overview) handles pairing and relay access. The SDK needs a direct network path.

```ts
import { inference, listModels } from "@mupt-ai/dari-gateway/sdk";

const local = { provider: "local", baseUrl: "http://127.0.0.1:8081/v1" } as const;
const [model] = await listModels(local); // Reads /v1/models and prefixes IDs with local/
if (!model) throw new Error("Start a model on the local engine");
const response = await inference({
  endpoint: "chat/completions",
  body: { model, messages: [{ role: "user", content: "Suggest a note title." }] },
  routes: [{ credentials: local }],
});
if (!response.ok) throw new Error(`Engine returned ${response.status}`);
console.log(await response.text());
```

## Pool Accounts and Set Fallbacks

`routes` sets strict priority. A credential array pools accounts **within one step**. Omit `model` to keep the requested model, or pin a different model at each step. For example, given two authorized Codex accounts, try both before using an explicitly approved paid OpenAI key:

```ts
const routes = [
  { model: preferredModel, credentials: [accountA, accountB] },
  { model: backupModel, credentials: { provider: "openai", apiKey } },
];
```

By default, exhaustion triggers fallback. Invalid requests and permission failures stop execution. Set `fallbackOnTransient: true` to allow switching on temporary failures before output starts. A timeout can mean the first provider already did the work, so retrying may cost twice. The SDK never switches midstream.

For continuity across requests, give each credential a stable, non-secret `id` from your app. Pass `conversationId` and a `state` array of previous routing updates. Save each `onStateChange` update in order, scoped to the appropriate user and pool. This state contains pins, usage and cooldowns, not provider tokens. A `signInRefused` update means the provider refused that account's access token: refresh it before its next request. `planConcurrency` sets how many calls one plan account serves at once, by kind of plan.

- A conversation stays on its eligible account to preserve prompt caches. Exhaustion breaks the pin. A model-specific cooldown leaves the account available for other models.
- New conversations prefer the least-used account when provider usage is comparable. Otherwise the pool keeps input order.
- To execute provider calls yourself, `selectSubscription({ credentials, model, conversationId, state })` returns the preferred subscription or `null`.
- `readUsage(plan)` reads a plan's usage from its provider outside a request and returns it as a `usage` update. Claude Code and ChatGPT plans report usage on every response, so this matters most for a plan that has been idle, and for OpenCode Go and Vercel Token Pass. Pass a fresh access token and the plan's `id`.
- `listResets(plan)` lists the limit resets a Claude Code plan, or a ChatGPT plan signed in with Codex, has banked. `useReset(plan, resetId, spendId)` spends one and returns `"reset"` when the provider restored the plan. `spendId` is your own name for the spend. Keep it until you see an answer: a retry with the same ID is spent only once.

## Route Between Models

A `RoutingPolicy` chooses among eligible candidates in one step. Each distinct model gets its own pool. If the chosen pool runs out, the policy selects again from the remaining models before execution moves to the next route.

```ts
const routes = [
  {
    router: policy,
    candidates: [
      { model: fastModel, credentials: [accountA, accountB] },
      { model: capableModel, credentials: accountC },
    ],
  },
  localFallback,
  paidFallback,
];
```

Use a [local policy](https://docs.dari.dev/framework/policies) to select without contacting Dari. To opt into hosted selection, use `createAutoRouter({ apiKey })` with a Dari API key. It sends conversation content and eligible candidates to Dari. Provider credentials and execution stay with your backend. Each reselection can incur another selection charge.

Pass `onUsage` to record the serving model, account `id` and token counts, once per request. `onFallback` reports `from`, `to` and the reason (`exhausted` or `transient`). `onRequest` delivers the whole request once it settles: the conversation, a summary with its status, attempt count and tokens, and the row behind Dari's Activity. It holds prompt content, so store it as you would the conversation. No callback includes provider secrets.

## Development

From the repository root, build the router before checking the SDK:

```bash
bun install
(cd packages/router && bun run build)
(cd packages/gateway && bun run typecheck && bun test src/sdk)
```

## License

[Apache-2.0](LICENSE)
