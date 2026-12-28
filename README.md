<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/dari-logo-dark.svg">
    <img src="assets/dari-logo-light.svg" alt="Dari" width="72">
  </picture>
</p>

<h1 align="center">Dari</h1>

---

<p align="center">
  <b>Run your coding agent on your own plans or local models.</b><br>
  Switch models and pool subscriptions without changing how your agent uses tools.
</p>

<p align="center">
  <a href="https://docs.dari.dev"><img src="https://img.shields.io/badge/Documentation-docs.dari.dev-111111?style=for-the-badge" alt="Documentation at docs.dari.dev"></a>
  <a href="https://github.com/mupt-ai/dari/releases/latest"><img src="https://img.shields.io/github/v/release/mupt-ai/dari?style=for-the-badge&label=Download&color=16A34A" alt="Latest release"></a>
</p>

<p align="center">
  <a href="https://github.com/mupt-ai/dari/actions/workflows/ci.yml"><img src="https://github.com/mupt-ai/dari/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-111111" alt="Apache-2.0 license"></a>
</p>

- **Using a coding agent?** [Install the CLI](#install) to connect a ChatGPT subscription or [run a model locally](#run-models-locally) on your Mac.
- **Building an app?** Use [Dari Link](https://docs.dari.dev/link/overview) to reach a model on your user's Mac, or [embed the SDK](#self-hosted-typescript-sdk) to connect directly to providers from your backend.

## Install

```bash
curl -fsSL https://dari.dev/install.sh | bash
```

On Windows, in PowerShell:

```powershell
irm https://dari.dev/install.ps1 | iex
```

The installer enables background updates to stable releases on macOS and Linux. Run `dari update --disable-auto` to turn them off or `dari update --enable-auto` to turn them back on. For a fixed version, set `DARI_CLI_VERSION` when running the installer.

## Get Started

Install your preferred coding agent, then launch it through Dari:

```bash
dari claude
# Or: dari codex, dari opencode, dari pi, dari agy
```

On first launch, you can sign in to Dari and connect a subscription. Every launch goes through a gateway on this computer, so no server setup is needed. Grok Build, OpenClaw, and Hermes Agent use [saved setup](#use-your-agent) instead.

With automatic routing, Dari chooses a model and reasoning level for each request. To choose yourself, use the agent's `/model` command.

## Use Your Agent

Every argument after the agent name is passed through:

```bash
dari claude --print "Review this diff"
dari codex exec "Fix the failing tests"
```

The agent must be on `PATH`, or set `DARI_<AGENT>_PATH`. Supported status lines show the serving model, thinking level, and lease turns left (turns before the routing choice is reconsidered).

**Tiers and local fallback.** A router lists tiers of models; a request is served by the first tier something can pay for, and a conversation moves back up as soon as a higher tier is live. `dari setup <agent>` offers a local model as a final tier (`- models: [local/qwen4-35b-a3b]`) and asks before installing missing files. For more, write a router spec: see [Router Spec](https://docs.dari.dev/routers/router-spec). Set the order your plans of one kind serve in with `dari accounts order claude NAME...`.

**Another organization.** A launch runs in your current organization, which `dari org switch` changes for every command, and every launch goes through this computer's gateway, which is connected to that organization.

**Running the agent without `dari`.** A launch routes only its own session and leaves the agent's config alone. To route the agent every time, write Dari into its own config:

```bash
dari setup claude --cli      # also: codex, pi, opencode, agy
dari setup claude --remove   # undo it and restore what was there
```

Setup keeps your last `/model` choice while that model remains available; rerun it after changing the router's models. Codex 0.156 or newer reads its `/model` list from the router and keeps it current (`dari setup codex --refresh` updates it at once). Plain `claude` starts the gateway when a session opens, and on macOS setup also starts it at login; elsewhere, run `dari gateway start` after a restart.

- **Desktop apps:** `dari setup claude --desktop` configures the Claude app, or pass `--cli --desktop` for both. The Codex app shares `codex`'s config, so either flag sets up both. `dari setup agy --cli` also covers the Antigravity app, through a one-line addition to your shell profile.
- **Grok Build:** run `dari setup grok --cli`, then `grok` or `dari grok`. It adds one Dari model to `~/.grok/config.toml` (or `$GROK_HOME/config.toml`); `--router <router>` changes the saved router. The desktop Agents Window is not configured.
- **OpenClaw and Hermes Agent:** `dari openclaw` and `dari hermes` refuse to start until `dari setup <agent> --cli` has run.
- **Muse Code** has no setup and routes only through `dari muse`.

## Pool Multiple Subscriptions

Connect several Claude Code or ChatGPT accounts instead of switching by hand when one runs out of usage:

```bash
dari accounts
```

Choose **Add a Subscription** for each account. Dari keeps a conversation on one account to preserve its prompt cache, and retries on another when one hits a usage limit. `dari accounts` also shows your plans and usage, and is where you add provider API keys and configure automatic routing.

Subscription restrictions still apply: Claude Code subscriptions serve Claude Code only, ChatGPT subscriptions can serve other supported agents, and pooling does not raise provider limits.

To connect accounts from the command line, run:

```bash
dari accounts subscription connect claude-code   # repeat for another Claude account
dari accounts subscription connect codex         # repeat for another ChatGPT account
dari accounts subscription list
```

## Where Requests Go

The CLI starts a local gateway for your agent automatically. Run `dari gateway status` to inspect it.

- **Signed out**, the CLI calls providers directly using plans and keys saved through `dari accounts`. It ignores provider keys exported in your shell. Automatic routing requires a Dari API key.
- **Signed in** with `dari auth login`, the CLI serves connected plans on this computer and sends other requests to hosted Dari. Sign in to see Activity, per-request costs, and usage analytics.

## Run Models Locally

On an Apple silicon Mac with at least 24 GB of memory, run Inkling-2-Mini on Dari's own Metal engine. No account, API key, or Ollama is involved.

```bash
dari pi --local        # or: dari claude --local, dari codex --local, ...
```

The first `--local` launch shows what this Mac can run, lets you adjust the context window, and downloads the model. The launch starts on the local model and `/model` still switches to anything else. Without a terminal, run `dari local pull inkling-2-mini` first: only `pull` installs or downloads anything.

`dari local` shows this Mac, the model, and the engine's status. `dari local run inkling-2-mini` serves an OpenAI-compatible API at `http://127.0.0.1:8081/v1`, and `dari local list` and `dari local show` list and inspect models. The engine is a separate open-source project, [dari-inference](https://github.com/mupt-ai/dari-inference), installed at the CLI's version. Its README covers context windows, weights, SSH forwarding, and development (`DARI_INFERENCE_SOURCE` points the CLI at a checkout).

## Self-Hosted TypeScript SDK

Connect a user's ChatGPT subscription directly from Node.js or Bun. You don't need the CLI, a Dari account, or a separate service.

```bash
npm install @mupt-ai/dari-gateway
```

```ts
import { authorize } from "@mupt-ai/dari-gateway/sdk";

const { authorization, state } = await authorize("openai_codex");
```

Keep `state` on your server, tied to the signed-in user. Send only `authorization` to the browser so the user can enter the device code on OpenAI's site. This is the Codex device flow, not Sign in with ChatGPT on the user's computer.

The [SDK quickstart](packages/gateway/README.md#connect-chatgpt) completes sign-in and makes a request. The [routing examples](packages/gateway/README.md#pool-accounts-and-set-fallbacks) show how to try subscriptions before a paid API key.

## Read Agent Transcripts From Go

The [`transcripts`](transcripts) package reads the sessions Claude Code, Codex, Antigravity, OpenCode, and Pi keep on your computer, and gives every agent's as the same events: messages, tool calls, reasoning, compaction, token usage, and status. It pages back through a session, follows one that is running, and picks up where it left off. It needs no account and imports only the standard library.

```go
file := transcripts.File{Harness: transcripts.Claude, Path: path}
r, err := transcripts.Open(file, transcripts.Options{})
page, err := r.Tail(100)
for event, err := range r.Follow(ctx) {
	// ...
}
```

## Development

The CLI, SDK, and [router framework](packages/router) ship at one version. See [RELEASING.md](RELEASING.md).

```bash
go test ./... && go build ./cmd/dari
bun install
(cd packages/router && bun run build && bun test)
(cd packages/gateway && bun test)
```

See [CONTRIBUTING.md](CONTRIBUTING.md). The local engine lives in [dari-inference](https://github.com/mupt-ai/dari-inference).

## License

[Apache-2.0](LICENSE) © 2026 Mupt AI.
