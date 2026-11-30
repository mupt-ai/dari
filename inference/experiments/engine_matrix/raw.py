"""Identical-token head-to-head: every engine gets the same rendered prompt text.

The prompt is Inkling's chat template rendered with reasoning off, ending in
<|message_model|><|content_text|>, so every engine continues the same tokens.

Usage: python raw.py API URL MODEL OUT.jsonl LABEL SOURCE [RUNS] [MAX_TOKENS]
API: openai (POST /v1/completions) | ollama (POST /api/generate raw)
"""

import json
import random
import sys
import time
import urllib.request
from pathlib import Path

API, URL, MODEL, OUT, LABEL, SOURCE = sys.argv[1:7]
RUNS = int(sys.argv[7]) if len(sys.argv) > 7 else 3
MAX = int(sys.argv[8]) if len(sys.argv) > 8 else 256
CODE = Path(SOURCE).read_text()
import os

QUESTION = os.environ.get("BENCH_QUESTION") or (
    "Rewrite this whole Go file so every exported function has a doc comment "
    "and errors are wrapped with context. Output only the complete Go code."
)


def prompt(nonce):
    # Matches tokenizer.apply_chat_template(..., reasoning_effort="none"),
    # checked against the engine's own rendering in check_prompt.py.
    return (
        Path(sys.argv[0])
        .with_name("template.txt")
        .read_text()
        .replace(
            "@@SYSTEM@@", f"Session {nonce}. You are a careful senior Go engineer."
        )
        .replace("@@USER@@", f"```go\n{CODE}\n```\n\n{QUESTION}")
    )


def stream(text, max_tokens, temperature, seed):
    if API == "openai":
        path, body = (
            "/v1/completions",
            {
                "model": MODEL,
                "prompt": text,
                "max_tokens": max_tokens,
                "temperature": temperature,
                "top_p": 1.0,
                "seed": seed,
                "stream": True,
                "stream_options": {"include_usage": True},
            },
        )
    else:
        path, body = (
            "/api/generate",
            {
                "model": MODEL,
                "prompt": text,
                "raw": True,
                "stream": True,
                "options": {
                    "num_predict": max_tokens,
                    "temperature": temperature,
                    "num_ctx": 16384,
                },
            },
        )
    req = urllib.request.Request(
        URL + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    start = time.perf_counter()
    stamps, pieces, usage = [], [], {}
    with urllib.request.urlopen(req, timeout=3600) as resp:
        for raw in resp:
            line = raw.decode().strip()
            if API == "openai":
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                event = json.loads(data)
                if event.get("usage"):
                    usage = event["usage"]
                piece = "".join(c.get("text") or "" for c in event.get("choices") or [])
            else:
                if not line:
                    continue
                event = json.loads(line)
                if "error" in event:
                    raise RuntimeError(event["error"])
                if event.get("done"):
                    usage = {
                        "prompt_tokens": event["prompt_eval_count"],
                        "completion_tokens": event["eval_count"],
                    }
                piece = event.get("response") or ""
            if piece:
                stamps.append(time.perf_counter() - start)
                pieces.append(piece)
    n = usage.get("completion_tokens") or len(stamps)
    p = usage.get("prompt_tokens")
    cached = (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
    span = stamps[-1] - stamps[0] if stamps else 0
    return {
        "prompt_tokens": p,
        "cached_tokens": cached,
        "completion_tokens": n,
        "ttft_s": round(stamps[0], 3),
        "prefill_tps": round(p / stamps[0], 1) if p else None,
        "decode_tps": round((n - 1) / span, 2) if span > 0 else None,
        "total_s": round(stamps[-1], 3),
        "text": "".join(pieces),
    }


def log(kind, **row):
    row = {"label": LABEL, "kind": kind, **row}
    short = {k: v for k, v in row.items() if k != "text"}
    short["head"] = row["text"][:60]
    print(json.dumps(short), flush=True)
    with open(OUT, "a") as f:
        f.write(json.dumps(row) + "\n")


stream(prompt("warmup") + "", 16, 0.0, 1)  # first-use compiles
# Fixed nonces: every engine sees the same prompts, each new to its cache.
EPOCH = os.environ.get("BENCH_EPOCH", "0") + (
    "p" if os.environ.get("BENCH_QUESTION") else "c"
)
for run in range(RUNS):
    log("cold_ttft", run=run, **stream(prompt(f"{EPOCH}-{run}-ttft"), 8, 0.0, 1))
    text = prompt(f"{EPOCH}-{run}")
    log("cold_greedy", run=run, temperature=0.0, **stream(text, MAX, 0.0, 1))
    log("warm_greedy", run=run, temperature=0.0, **stream(text, MAX, 0.0, 1))
    log("warm_t1", run=run, temperature=1.0, **stream(text, MAX, 1.0, 29 + run))
