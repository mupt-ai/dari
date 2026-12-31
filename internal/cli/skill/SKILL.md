---
name: dari
description: Use when the user wants to create, configure, inspect, or call a Dari managed router; work with router specs (`dari router apply`), the Dari CLI/API, provider keys, evals, or routing API keys.
---

# Dari Managed Routers

Dari's managed path lets you define a router in a YAML spec and apply it with the public CLI. The self-hosted framework path is `@mupt-ai/dari-router`; see its [public documentation](https://docs.dari.dev/framework/overview) for framework usage.

## Router Specs

A router spec is a whole router in one file, with no credentials and no plans. `dari router get <id> --yaml` prints one; `dari router apply <file>` creates the router, or updates your router with the spec's name (`--router <id>` picks another), replacing its whole spec. The same document runs on hosted Dari and on this computer's gateway.

```yaml
name: Claude, Then OpenAI, Then Local
reset_min_hours: 24
main:
  - models:
      - anthropic/claude-opus-5-5
      - anthropic/claude-sonnet-5-5
    sources:
      - plan
  - route: ordered
    models:
      - openai/gpt-6.2-sol
      - id: deepseek-ai/DeepSeek-V4.1-Flash-1017
        thinking:
          - high
        provider: opencode-go   # only when not the catalog's default
  - reset:
      - claude
  - models:
      - local/qwen4-35b-a3b
subagents:
  - models:
      - anthropic/claude-sonnet-5-5
    prompt: Be brief.
session_pinning: false
retries: 1
hosted:
  speculative_routing: true   # settings only hosted Dari has
```

Top-level fields are `name`, `main`, `subagents`, `reset_min_hours`, `session_pinning`, `retries`, `native_compaction`, `private` and `hosted`; anything else is rejected. Every request starts at the top tier of `main`; the first tier with a model something can pay for now serves, and a conversation moves back up as soon as a higher tier is live again. `subagents` tiers (subagent and workflow-agent requests) are walked first, then `main`. A tier's `route` is `auto` (default, Dari's auto router chooses), `ordered` (first live model) or `rules`. A tier's `sources` (default `plan`; `plan`, `reset`, `key`, `managed`, with `reset` only right after `plan`) apply to each model without its own. `- reset: [claude, chatgpt]` spends a banked reset when nothing above is live. A model listed in several tiers must have the same `thinking`, `provider` and `fast` everywhere. Plans are never named in a router: their order is set on the computer with `dari accounts order`.

## Create A Router

Install the CLI and authenticate:

```bash
curl -fsSL https://dari.dev/install.sh | bash
dari auth login
dari router models
```

Write a spec to `router.yaml` and apply it:

```bash
dari router apply ./router.yaml
```

`apply` accepts a file or a directory containing `router.yml` or `router.yaml`; the API parses and validates the spec. Models default to the provider shown by `dari router models`; set a model's `provider` only to serve it elsewhere (a gateway, Bedrock, Azure).

## Provider Keys

A spec carries no credentials. Save provider keys with `dari accounts provider add <provider> <name> --value-stdin`; a tier or model uses them when its `sources` include `key`. Never commit provider keys or `.env` files.

## Subagents And Prompts

Give subagents (including Claude Code workflow agents) their own tiers with `subagents:`; their requests walk those tiers first, then `main`. A tier's `prompt` (at most 4000 characters) is appended to the system prompt whenever that tier serves.

```yaml
main:
  - models:
      - anthropic/claude-sonnet-5-5
    prompt: Delegate codebase exploration to subagents.
subagents:
  - models:
      - deepseek-ai/DeepSeek-V4.1-Flash-1017
```

## Routing Instructions

Dari already routes with each model's evals. A tier with `route: rules` and natural-language `rules` (1 to 20; `use` must be one of the tier's models) steers it; a request no rule matches is routed among the tier's models as usual. Rules run on hosted Dari only.

```yaml
main:
  - route: rules
    models:
      - openai/gpt-6.2-sol
      - anthropic/claude-haiku-5-5
    rules:
      - when: planning and architecture
        use: openai/gpt-6.2-sol
        thinking_level: high
```

Limit a model's reasoning levels with its `thinking` list (omitted offers every level).

## Evals

Dari automatically picks the relevant evals for each request from your organization's evals and Public Evals. Evals are not selected on a router.

Create an organization scorecard from a CSV whose first two columns are `model_id,score`. Optional columns are `thinking_level`, `notes`, and `metadata_json`:

```bash
dari eval create --name "SWE-bench Verified" --file scores.csv
```

Each `(model_id, thinking_level)` pair must be unique. Use `--file -` to read the CSV from standard input.

`model_id` values must be the exact provider-prefixed IDs from the router model catalog — run `dari router models` first and copy IDs from its output. Do not invent aliases, bare provider names, or IDs the catalog does not list:

```csv
model_id,score,thinking_level,notes
openai/gpt-5.6-sol,87,high,Strong public run
anthropic/claude-fable-5,81,,Generic score
```

List scorecards with:

```bash
dari eval list
```

## Call A Router

Create a routing API key and use the endpoint returned by `dari router get`:

```bash
dari api-keys create --name app --type routing
export DARI_ROUTING_API_KEY=dari_...

curl https://routing.dari.dev/rtr_.../chat/completions \
  -H "Authorization: Bearer $DARI_ROUTING_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "dari/routing",
    "messages": [{"role": "user", "content": "Hello"}]
  }'
```

The response is OpenAI-compatible and includes `dari_routing` metadata with the selected model and reasoning effort.

## Launch A Coding Agent

Use an installed local coding agent through Dari:

```bash
dari claude
dari codex
dari opencode
dari pi
dari openclaw
dari hermes
dari agy
```

`dari accounts` is the interactive page for subscriptions (plan, usage, renewal, buying another, rename, reconnect, disconnect), API keys, and auto-routing. Without a terminal, every action on that page has a command that prints JSON:

- Subscriptions: `dari accounts subscription list` (plan, `workspace_name`, usage windows, holds, `sign_in_expires_at`, `manage_url`; status `needs_reconnect` means the sign-in expired and needs `connect <provider> --reconnect NAME`; each ChatGPT workspace or Claude organization is its own subscription, even on one email), `connect <provider>` (connects on this computer's gateway, or the one `DARI_GATEWAY_URL` names: Dari holds no subscription plans; an account already connected here is refused until it is disconnected; `--reconnect NAME` to reconnect; with no terminal it waits for the browser approval), `rename`, `mark-available`, `disconnect`. `dari private [on|off]` shows or sets private mode: on, none of this computer's requests reach Activity (signed in only).
- `dari accounts limits [--json]` refreshes this computer’s plan quotas (ignores `DARI_GATEWAY_URL`). Pace compares percent used with percent of the window elapsed at the reading; positive `pace_delta_pp` means faster spending. Stale or undated readings have no pace. Holds are separate.
- Banked limit resets: `dari accounts subscription resets <provider>`, `use-reset <provider> [RESET_ID]`. A `reset` source on a tier, or a `- reset:` step in a router spec, spends them.
- Plan order: `dari accounts order <claude|chatgpt|grok|muse-code|opencode-go|vercel-token-pass> NAME...` sets the order that kind of plan serves in, on this computer only; name every plan of the kind.
- API keys: signed in, `dari accounts list` and `dari accounts provider add|update|remove`; signed out, `dari accounts key` (list), `dari accounts key <provider> <api-key|off>`.
- Auto-routing: signed out, `dari accounts auto-routing <dari-api-key|off>`; signed in it needs the Autorouting plan, bought in the web app (`dari accounts list` reports `autorouting_allowed`).

Launchers use server-owned router configuration, not a machine-local setup marker. Every coding agent uses the router assigned to it (`dari router assign-agent`), else the organization's default router; only a router with no models opens the model picker. An agent that needs different models gets a different router. Model changes belong in the dashboard or `dari router apply`; moving to another computer must not replace models with launcher presets. Set `DARI_ROUTING_API_KEY` to supply the key explicitly. Set `DARI_GATEWAY_URL` and `DARI_GATEWAY_KEY` to launch through a gateway run elsewhere instead; the launch then makes no hosted API calls. Every launch otherwise goes through this computer's gateway, connected to Dari while signed in. Every following argument is forwarded to the selected agent, and Dari's provider/model settings take precedence:

```bash
dari claude --print "Review this diff"
dari codex exec "Fix the failing tests"
dari opencode run "Explain this repository"
dari pi -p "Review this repository"
```

All four launchers show the serving model, thinking level, routing lease turns (or `pinned` on session-pinned routers), and prompt-cache warmth (warm when the last response read cache within five minutes) using shared formatting. OpenCode and Pi can connect either a ChatGPT or Claude Code subscription. OpenCode gets session-local config through `OPENCODE_CONFIG_CONTENT` and a private `--standalone` server, so `--server` and `pair` are rejected; use `dari opencode serve` for other clients. Codex 0.162.1+ uses a session-local loopback bridge for interactive sessions: status changes only UI display state, never saved session names. Resume with `dari codex resume`, not the temporary remote URL Codex prints on exit. Set `DARI_CODEX_STATUS=0` to disable the bridge; explicit `--remote` or `--profile`/`-p` and non-interactive commands bypass it. OpenClaw and Hermes Agent run every session through a long-lived gateway, so they route through Dari only once `dari setup openclaw --cli` or `dari setup hermes --cli` has written Dari into the agent's own config; until then their launches are refused. Antigravity CLI (`dari agy`) has no config for a model gateway: the launch makes Dari its model gateway with `AGY_LLM_GATEWAY_URL` and `AGY_LLM_GATEWAY_API_KEY`, so it asks for no Google sign-in and `/model` lists the router's models and none of its own. Each model is listed once per thinking level it serves, as `dari/model/<id>-<level>`, which Antigravity CLI shows as one model with an effort gauge in `/model` and `/effort`; `--model dari/model/<id> --effort <level>` picks both for a launch, and it returns by itself to the model and level last picked. The gateway serves that list at `GET /v1beta/models`, so the same two variables work without the launcher, and in the Antigravity app: `dari setup agy --cli` or `--desktop` (one setup) saves them in `~/.gemini/dari-gateway.sh` and has the user's zsh or bash profile read it, which new terminals and the app's start pick up; other shells are refused with the two variables named. A launch's requests go through a launch-local proxy that names the agent to the router and keeps each conversation's routing status for a `statusLine` (`dari agent-status --antigravity <dir>`) passed in `--settings`, which it never saves, and drawn under Antigravity CLI's own; a user's own `--settings` are merged in. Its own subcommands (`dari agy models`, `dari agy acp`) get the gateway and no session flags. A Google AI plan can't serve it: Antigravity CLI sends a plan's requests only to Google. Launches never change any agent's config; `dari setup <agent> --remove` restores the previous default model.

## Inspect, Update, Delete

```bash
dari router list
dari router get <router-id-or-endpoint> --yaml > router.yaml
dari router apply ./router.yaml --router <router-id-or-endpoint>
dari router delete <router-id-or-endpoint>
```

Set `session_pinning: true` in a spec to route once per session and keep that model for the whole session; each subagent is routed once when it starts. It is off by default.

Set `native_compaction: true` in a spec to let Codex compact context server-side with the provider's native compaction; requests carrying compaction state are routed only to models that support it. It is off by default.

## Traces and Activity

`dari traces` finds and reads agent sessions; `dari activity` reads usage across the current org. Session and step pages hold at most 100; page with `--offset`.

```bash
dari traces search "stripe webhook" [--since 2026-11-01]   # sessions whose prompts or replies mention it
dari traces get <conversation_ref> --user-turns   # what the person typed
dari traces request rreq_... [--part client-response|selector-output]
dari traces list --from <rfc3339> --to <rfc3339> --user-id usr_...
dari activity people --from <rfc3339> --to <rfc3339>
```

## Examples

- Managed-router examples: https://github.com/mupt-ai/dari/tree/main/packages/router/examples/managed
- Router Framework documentation: https://docs.dari.dev/framework/overview
- Router Framework examples: https://github.com/mupt-ai/dari/tree/main/packages/router/examples
- Router spec: https://docs.dari.dev/routers/router-spec
