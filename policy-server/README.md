# Dari Router Policy Server

Serves the open-weight routing policy, [`dari-ai/dari-router-1.1`](https://huggingface.co/dari-ai/dari-router-1.1), on your own GPUs. Given your candidate models, your benchmark scores for them, what each costs, and a coding agent's conversation, it answers `{"action": "B", "turns": 12}`: which candidate to use and for how many agent turns. The model card explains what it is and how it was trained.

One Docker Compose project, no other setup:

- `merge` downloads the base model and adapter, prepares the serving artifact (CPU weight merge for `dari-router-1.1`, or lossless Tinker-to-vLLM unmerged LoRA conversion for `dari-router-1.2`), and stops unless the SHA-256 matches what the config pins.
- `policy` serves the policy with vLLM on every GPU it can see, behind the OpenAI-style API the router calls. Each GPU holds a full copy, so one H100 and an 8-GPU box run the same files. There is no GPU setting.
- `caddy` (optional, `--profile https`) puts it on `https://<your domain>` and gets the certificate itself.

## Run it

You need a machine with NVIDIA GPUs (tested on one 80 GB H100), Docker with the NVIDIA container toolkit, about 200 GB of disk, and about 80 GB of RAM for the one-time merge.

```bash
cd dari/policy-server
cp .env.example .env        # set POLICY_API_KEY (openssl rand -hex 32)
docker compose up -d --build
```

The first start downloads about 55 GB and merges on CPU before vLLM loads, so it takes 20 to 30 minutes. Later starts take about 4 minutes. `docker compose ps` shows `policy` as healthy once it is serving. Check it:

```bash
curl -s 127.0.0.1:8000/v1/models -H "Authorization: Bearer $POLICY_API_KEY"
```

It lists `dari-router-1.1` with the lease menu it was trained on (`lease_turns`, 5 to 200) and `image_input` (up to 8 pictures per decision).

### Over HTTPS

Point a DNS A record at the machine, open ports 80 and 443, set `POLICY_DOMAIN` in `.env`, and run `docker compose --profile https up -d`. Caddy has a certificate within a minute of the record resolving. Your router then calls `https://<POLICY_DOMAIN>/v1` with `POLICY_API_KEY` as the bearer token. `./up.sh user@gpu-host` does the copy and the compose command over SSH for a remote machine.

### Moving to another machine

Bring the new machine up with the same `.env` and check it on the machine. Point the A record at it. Keep the old one serving until the record's TTL has passed, then run `docker compose down` there. The model identity is pinned by SHA-256, so every machine serves identical weights.

### New versions

A release is one config file: the adapter's immutable Hugging Face revision, its SHA-256, and the SHA-256 of the merged weights. To serve a newer policy, put its config next to `dari-router-1.1.json`, set `POLICY_CONFIG` to it, and run `docker compose up -d --build`. The merge step refuses to continue if either SHA-256 differs from what the config pins.

## Ask it

[`dari/packages/router/examples/policy_model.ts`](../packages/router/examples/policy_model.ts) builds the prompt from your own candidates and evals with the same code Dari's routing uses, sends it here, and decodes the answer:

```bash
cd dari/packages/router
POLICY_ENDPOINT=http://127.0.0.1:8000/v1 POLICY_API_KEY=... bun run example:policy-model
```

Without `POLICY_ENDPOINT` it prints the prompt and exits, which is the quickest way to see exactly what the policy reads.

### Your evals

The policy chooses between candidates mostly on the benchmark evidence you give it. Evidence is a list of eval cards in the router's `RouterEval` format ([`policy_model_evals.json`](../packages/router/examples/policy_model_evals.json) is a made-up example):

```json
{
  "id": "eval_my_coding_benchmark",
  "name": "My Coding Benchmark",
  "description": "Percent of tasks an agent resolves; higher is better.",
  "min_score": 0,
  "max_score": 100,
  "scores": [
    { "model_id": "provider/model", "thinking_level": "high", "score": 71.2, "cost_per_task_usd": 1.9 }
  ]
}
```

- A score is for a `model_id` (`<provider>/<model>`) and optionally one `thinking_level`. A row without a level applies to every level of that model.
- Scores are shown raw, on the card's own scale, and are only ever compared within one benchmark. Do not normalize them.
- `cost_per_task_usd` is what one task of that benchmark costs in API spend at that setting. The policy is told it matters, because a cheap model that needs many more turns is not cheaper.
- A candidate with no row for a card is shown without a score, and the policy is told that means unmeasured, not zero. Leave scores out rather than guess them.
- Every card you give is shown on every decision, so pick a small set that predicts the work your agents do.

Each candidate also carries a cold-start cost and a steady per-turn cost, which you derive from your own pricing and prompt size; the example shows the shape.

### Prompt version

`dari-router-1.1` was trained on the prompt that `@mupt-ai/dari-router` 0.2.4 builds. Later versions of the package changed how costs are shown (cold start and per turn instead of one per-turn figure) and added a rule about escalating when a user is unhappy. To reproduce training exactly, install that version and copy the example next to it, changing its import to `@mupt-ai/dari-router/policy-engine`:

```bash
bun add @mupt-ai/dari-router@0.2.4
```

How the policy behaves on the newer prompt has not been measured.

## API

`GET /v1/models` and `POST /v1/chat/completions`, with bearer authentication. It is not a general chat server: chat requests must carry `response_format` of type `json_schema` whose `properties.action.enum` lists the actions and, optionally, `properties.turns.enum` lists the lease lengths, at temperature 0 with `n=1`. The server then thinks briefly under a token budget and decodes the answer token by token, constrained to exactly those `{"action": ..., "turns": ...}` completions, so a reply is always one of them. Streaming, tools, and other schemas are rejected with an explicit error.

## Files

| File | What it is |
| --- | --- |
| `dari-router-1.2.json` | Inkling-2-Mini unmerged LoRA release: base and adapter pins, SHA-256s, serving limits, runtime versions. |
| `dari-router-1.1.json` | Qwen3.8-27B merged release: base and adapter pins, SHA-256s, serving limits, runtime versions. |
| `requirements.txt` | Every package in the server image, pinned. |
| `policy_service.py` | The server: constrained decoding, request validation, the API. |
| `inkling2_lora.py`, `sitecustomize.py` | Tinker-to-vLLM Inkling2 LoRA conversion and Hopper SM90 (`HummingExperts`) runtime MoE + attention LoRA hooks. |
| `serve.py`, `merge.py` | The two container entrypoints. |
| `merge_weights.py` | The adapter merge, shared with Dari's own deployment so both produce identical bytes. |
| `openai_contract.py`, `image_input.py`, `config.py` | Request contract, picture handling, config loading. |

## Tests

```bash
uv run --with pillow --with fastapi python -m unittest discover -s . -p 'test_*.py'
```

They need no GPU and download nothing.
