<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/dari-logo-dark.svg">
    <img src="assets/dari-logo-light.svg" alt="Dari" width="72">
  </picture>
</p>

<h1 align="center">Dari</h1>

<p align="center">
  <b>The model layer for coding agents.</b><br>
  Use any model, pool your subscriptions, run locally, and see every request.
</p>

<p align="center">
  <a href="https://docs.dari.dev"><img src="https://img.shields.io/badge/Documentation-docs.dari.dev-111111?style=for-the-badge" alt="Documentation at docs.dari.dev"></a>
  <a href="https://github.com/mupt-ai/dari/releases/latest"><img src="https://img.shields.io/github/v/release/mupt-ai/dari?style=for-the-badge&label=Download&color=16A34A" alt="Latest release"></a>
</p>

Dari sits between your coding agent and the model providers. Start your agent with `dari claude` instead of `claude` and it works exactly as before, except its model requests go through Dari: to a model Dari picks for each request, to one you choose, to whichever of your subscriptions has capacity, or to a model on your own computer. The agent still reads files, runs tools, and edits code itself.

## Install

```bash
curl -fsSL https://dari.dev/install.sh | bash
```

## Get Started

Install your preferred coding agent, then launch it through Dari:

```bash
dari claude
# Or: dari codex, dari opencode, dari pi, dari agy
```

The first launch asks where requests go, signs you in if needed, and offers to connect a coding-agent subscription. Hosted Dari is the default and needs no server setup. Grok Build, OpenClaw, and Hermes Agent use [saved setup](#use-your-agent) instead.

With automatic routing, Dari chooses a model and reasoning level for each request. To choose yourself, use the agent's `/model` command.

## Use Your Agent

Every argument after the agent name is passed through:

```bash
dari claude --print "Review this diff"
dari codex exec "Fix the failing tests"
```

The agent must be on `PATH`, or set `DARI_<AGENT>_PATH`. Supported status lines show the serving model, thinking level, and lease turns left (turns before the routing choice is reconsidered).

**Another organization.** `--org <slug or ID>` runs one launch in another of your organizations; `dari org switch` changes the default for every command. Without `--router` the launch uses that organization's router for the agent:

```bash
dari codex --org acme --router rtr_123 exec "Fix the failing tests"
```

`--org` uses your browser sign-in on hosted Dari, so it does not go with `DARI_API_KEY`, `DARI_ROUTING_API_KEY`, a gateway, or `--default`. Grok Build, OpenClaw, and Hermes Agent route on their own setup, so they do not take it.

**Running the agent without `dari`.** A launch routes only its own session and leaves the agent's config alone. To route the agent every time, write Dari into its own config:

```bash
dari setup claude --cli      # also: codex, pi, opencode, agy
dari setup claude --remove   # undo it and restore what was there
```

Setup follows `dari gateway setup` between routing modes and keeps your last `/model` choice while that model remains available; rerun it after changing the router's models. Codex 0.156 or newer reads its `/model` list from the router and keeps it current (`dari setup codex --refresh` updates it at once). Plain `claude` starts the gateway when a session opens, and on macOS setup also starts it at login; elsewhere, run `dari gateway start` after a restart.

- **Desktop apps:** `dari setup claude --desktop` configures the Claude app, or pass `--cli --desktop` for both. The Codex app shares `codex`'s config, so either flag sets up both. `dari setup agy --cli` also covers the Antigravity app, through a one-line addition to your shell profile.
- **Grok Build:** run `dari setup grok --cli`, then `grok` or `dari grok`. It adds one Dari model to `~/.grok/config.toml` (or `$GROK_HOME/config.toml`); `--router <router>` changes the saved router. The desktop Agents Window is not configured.
- **OpenClaw and Hermes Agent:** `dari openclaw` and `dari hermes` refuse to start until `dari setup <agent> --cli` has run.
- **Muse Code** has no setup and routes only through `dari muse`.

## Pool Multiple Subscriptions

Connect several Claude Code or ChatGPT accounts instead of switching by hand when one runs out of usage:

```bash
dari accounts
```

Choose **Add a subscription** for each account. Dari keeps a conversation on one account to preserve its prompt cache, and retries on another when one hits a usage limit. `dari accounts` also shows your plans and usage, and is where you add provider API keys and configure automatic routing.

Subscription restrictions still apply: Claude Code subscriptions serve Claude Code only, ChatGPT subscriptions can serve other supported agents, and pooling does not raise provider limits. See [subscriptions](https://docs.dari.dev/gateway/subscriptions) for details. For scripts:

```bash
dari accounts subscription connect claude-code   # repeat for another Claude account
dari accounts subscription connect codex         # repeat for another ChatGPT account
dari accounts subscription list
```

## Choose Where Requests Go

Hosted Dari is the default. You can also run fully locally, or connect to a gateway your team hosts:

```bash
dari gateway setup
dari gateway status
```

Switching modes updates agents already configured with Dari. Accounts stay with the mode in which you connected them. Activity, per-request costs, and usage analytics exist only in hosted mode; local and self-hosted requests are not recorded there. A local gateway uses credentials saved through `dari accounts`, not keys exported in your shell, and automatic routing in local mode needs a Dari API key.

See the [gateway quickstart](https://docs.dari.dev/gateway/quickstart) and the [self-hosting guide](https://docs.dari.dev/gateway/self-hosting).

## Run Models Locally

On an Apple silicon Mac with at least 24 GB of memory and [`uv`](https://docs.astral.sh/uv/) (`brew install uv`), run Inkling-2-Mini on Dari's own Metal engine. No account, API key, or Ollama is involved.

```bash
dari pi --local        # or: dari claude --local, dari codex --local, ...
```

The first `--local` launch shows what this Mac can run, lets you adjust the context window, and downloads the model. The launch starts on the local model and `/model` still switches to anything else. Without a terminal, run `dari local pull inkling-2-mini` first: only `pull` installs or downloads anything.

`dari local` shows this Mac, the model, and the engine's status. `dari local run inkling-2-mini` serves an OpenAI-compatible API at `http://127.0.0.1:8081/v1`, and `dari local list` and `dari local show` list and inspect models. The engine is a separate open-source project, [dari-inference](https://github.com/mupt-ai/dari-inference), installed at the CLI's version. Its README covers context windows, weights, SSH forwarding, and development (`DARI_INFERENCE_SOURCE` points the CLI at a checkout).

## Manage Routers And Activity

These use the hosted Dari API. Sign in with `dari auth login`, or set `DARI_API_KEY` to a Management key for CI.

```bash
dari router list
dari router apply ./router.yaml
dari accounts provider add openrouter "OpenRouter" --value-stdin
dari activity overview --from 2026-07-01T00:00:00Z --to 2026-07-08T00:00:00Z
dari eval create --name "SWE-bench" --min-score 0 --max-score 100 --file scores.csv
dari api-keys create
```

Run `dari <command> --help` for every flag, and `dari --skill` for instructions a coding agent can follow. Full guides are at [docs.dari.dev](https://docs.dari.dev).

## Libraries And Development

Building your own integration? This repository also includes the [Dari Gateway](packages/gateway) and [router framework](packages/router), each with its own guide. You do not need either to use the CLI. All three ship at one version; see [RELEASING.md](RELEASING.md).

```bash
go test ./... && go build ./cmd/dari
bun install
(cd packages/router && bun run build && bun test)
(cd packages/gateway && bun test)
```

See [CONTRIBUTING.md](CONTRIBUTING.md). The local engine lives in [dari-inference](https://github.com/mupt-ai/dari-inference).

## License

[Apache-2.0](LICENSE) © 2026 Mupt AI.
