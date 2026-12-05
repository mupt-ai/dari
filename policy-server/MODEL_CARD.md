---
base_model: Qwen/Qwen3.8-27B
library_name: peft
pipeline_tag: text-generation
license: apache-2.0
tags:
  - peft
  - lora
  - router
  - structured-output
---

# Dari Router 1.1

Dari's model router: a post-trained Qwen3.8 27B Thinking model, released as a LoRA adapter. At each routing decision it sees anonymized candidate models, their eval scores and costs, and the coding-agent conversation, and it picks a model and a **lease**, how many turns to keep it before choosing again: `{"action":"B","turns":12}`. Read how it works and how it compares to other routers in [Auto Routing Models](https://dari.dev/blog/auto-routing-models).

This is not a general-purpose chat model. It needs the Dari selector prompt, anonymized candidates, and constrained decoding over the exact action and lease-length completions; unconstrained `generate()` is not a supported interface.

## Run it

The serving code is [`policy-server`](https://github.com/mupt-ai/dari/tree/main/policy-server) in the public Dari repository. It merges this adapter into the base, checks the merged weights against the SHA-256 below, and serves them with vLLM on every GPU in the machine.

```bash
git clone https://github.com/mupt-ai/dari && cd dari/policy-server
cp .env.example .env     # set POLICY_API_KEY (openssl rand -hex 32)
docker compose up -d --build
```

The first start takes 20 to 30 minutes (about 55 GB of downloads and a CPU merge). It needs Docker with the NVIDIA container toolkit and a GPU; more GPUs are used automatically. The [README](https://github.com/mupt-ai/dari/blob/main/policy-server/README.md) covers HTTPS, moving between machines, and new versions.

## Put your evals in

Evals are the most important input to the router: it decides on each action's scores, costs, and cold-start cost alone, never on a model's name. Each eval is a card with a name, a description, a score range, and one raw score per candidate:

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

- Scores are raw, and benchmark scores can only be compared within the same benchmark.
- `cost_per_task_usd` is the model's API spend for one task of that benchmark. It tells the router how token-efficient a model is, since a cheaper model per turn may take many more turns.
- A candidate with no score for a benchmark is shown without one. A missing score means unmeasured, not zero.
- Pick evals that are predictive of the work your agents do. Dari filters its catalog down to the evals that match the work at each decision.

Each candidate also carries a cold-start cost (what switching to it costs before its cache is warm) and a per-turn cost. This is what the router sees for one turn (made-up numbers):

```text
<candidates>
## Action A:low
- Cold start cost: $0.12
- Per turn cost: $0.011
- Terminal-Bench 2.1 (Codex): Score 66, $0.97/task

## Action B
- Cold start cost: $0.018
- Per turn cost: $0.0014
- Terminal-Bench 2.1 (Codex): Score 55, $0.21/task
</candidates>
```

Models that share a prompt cache across thinking levels share a letter (`A:low`, `A:high`), so changing the thinking level doesn't bust the cache.

The [example](https://github.com/mupt-ai/dari/blob/main/packages/router/examples/policy_model.ts) builds the whole prompt from your candidates, evals, and conversation with the same code Dari's routing uses, sends it to your server, and decodes the answer. Run it without a server to print the prompt.

## Versions

Pin the revision, not `main`.

```
revision 6d0f6e721408f9b8cda0c7484738febf01022fa3 (checkpoint v85)
base Qwen/Qwen3.8-27B @ 1d4bf0f2ff6012fd82039f2fa52739d0dd7c60c0
adapter sha256 7bdfac018ea0967d526a37e1f7820cda36bd4da0626abf79f715ff64f213c029
merged weights sha256 3cfd9fe287345bbc0a8b28bfde7c7a8b40df7b1185d7ce1745f5ca182bcda601
```

The merged hash is over the weights `policy-server` builds with the multimodal merge, which keeps the base's vision tower.

## License

Adapter weights are Apache-2.0, like the base. Comply with the pinned Qwen base model's terms. The surrounding router remains responsible for candidate eligibility, lease bookkeeping, and rejection of invalid policy output.
