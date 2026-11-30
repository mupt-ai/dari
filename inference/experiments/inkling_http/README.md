# Matched Inkling HTTP replay

Start one server, use official target weights at `c9d028302cd0f035fdf8e7e91f089a4ce94d2195`, then run:

```sh
python experiments/inkling_http/replay.py --snapshot "$INKLING_ENGINE_SNAPSHOT" --verify-only
python experiments/inkling_http/replay.py --snapshot "$INKLING_ENGINE_SNAPSHOT" \
  --base http://127.0.0.1:8000/v1 --model inkling-2-mini > run.jsonl
```

Use a fresh process per run and keep other GPU jobs stopped. The manifest fixes the input token hashes, test order, random seeds and five synthetic engineering tasks. The first request is after readiness; the next nine measure warmed process performance on uncached prompts, at 512/2048/8192 tokens, followed by the five tasks. First **visible** text excludes reasoning-only events. Decode is `(output tokens - 1) / (last text event - first text event)`, not a server clock. SSE batching can affect this estimate. Preserve failures and early stops; do not rank incomplete/mismatched buckets as if they met the gate.

For chat comparisons verify the server's template offline: official Inkling chat template, `reasoning_effort=none`, then `<|message_model|><|content_text|>` exactly once. A matching token count does **not** prove the ID hash. For a server with token-ID `/v1/completions`, use `--endpoint completions` instead; the replay posts the checked IDs directly. Do not assume an external drafter is active because its command-line flag was accepted. Record actual server initialization, model/drafter revisions, KV and weight precision, engine commit, cache hits, process warm-up, GPU and OS with each result. A failed full-run gate exits 1 **after** printing all completed rows.

## Exploratory M5 rows

`m5-exploratory.jsonl` contains all 15 timing rows from each pre-integration run (six configurations; one fresh-process request per configuration). It contains no generated text. Times are seconds, `decode` is estimated tokens/s, and `p`, `n`, and `cached` are prompt, completion, and cache-hit token counts. Report warm medians by `target`; don't average the five unrelated task prompts into a reported throughput win. `cooperative` has one 248-token natural stop. Do not exclude or pad it to get a favorable fixed-length comparison. These rows cover **prototypes, not the final merge candidate**. `register+attention` used accelerator attention at short lengths too. The external draft was not active in `mlx-serve-mtp`.
