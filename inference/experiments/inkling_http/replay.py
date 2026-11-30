"""Replay independently verifiable input IDs against an already-running server."""

import argparse
import hashlib
import json
import random
import struct
import sys
import time
import urllib.request
from pathlib import Path

from tokenizers import Tokenizer

SUITE = Path(__file__).with_name("manifest.json")
WORDS = [
    "river",
    "coal",
    "tree",
    "cloud",
    "lamp",
    "road",
    "beam",
    "hall",
    "rail",
    "wave",
    "sand",
    "moss",
    "gate",
    "reed",
    "pine",
    "tile",
    "drum",
    "lace",
    "bell",
    "clay",
    "arch",
    "rope",
    "cup",
    "light",
    "book",
    "salt",
]
NAMES = [
    "Heron",
    "Osprey",
    "Raven",
    "Finch",
    "Crane",
    "Lark",
    "Robin",
    "Magpie",
    "Egret",
    "Wren",
]
SUFFIX = "\nWrite at least 80 numbered catalog entries based on these labels. Each entry must be a complete sentence describing a different object. Start immediately and continue until all 80 are written."


def encode(tok, system, user):
    text = (
        f"<|message_system|><|content_text|>{system}<|end_message|>"
        "<|message_system|><|content_text|>Thinking effort level: 0<|end_message|>"
        f"<|message_user|><|content_text|>{user}<|end_message|><|message_model|><|content_text|>"
    )
    return tok.encode(text, add_special_tokens=False).ids


def inputs(tok, i, row):
    if "messages" in row:
        msgs = row["messages"]
        system, user = [m["content"] for m in msgs]
    else:
        n = row["target"]
        rng = random.Random(519702 + i)
        system = NAMES[i] + " archive. You are a catalog writer."
        words = [rng.choice(WORDS) for _ in range(n)]

        def build(count):
            return "Labels: " + " ".join(words[:count]) + SUFFIX

        lo, hi = 0, n
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if len(encode(tok, system, build(mid))) <= n:
                lo = mid
            else:
                hi = mid - 1
        user = build(lo)
        while len(encode(tok, system, user)) < n:
            user = "Labels: red" + user[len("Labels:") :]
        msgs = [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ]
    ids = encode(tok, system, user)
    digest = hashlib.sha256(struct.pack(f"<{len(ids)}I", *ids)).hexdigest()
    if (
        digest != row["reference_ids_sha256_le32"]
        or len(ids) != row["reference_tokens"]
    ):
        raise ValueError(f"wrong tokenizer or altered fixture: {row['id']}")
    return msgs, ids


def replay(args, row, msgs, ids):
    raw = args.endpoint == "completions"
    body = {
        "model": args.model,
        "temperature": 0,
        "max_tokens": 256,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if raw:
        body["prompt"] = ids
    else:
        body.update(messages=msgs, reasoning_effort="none")
    request = urllib.request.Request(
        args.base.rstrip("/") + "/" + args.endpoint,
        json.dumps(body).encode(),
        {"Content-Type": "application/json"},
    )
    start = time.perf_counter()
    first = visible = last = usage = finish = None
    done = False
    with urllib.request.urlopen(request, timeout=600) as response:
        for line in response:
            if not line.startswith(b"data:"):
                continue
            stamp = time.perf_counter() - start
            data = line[5:].strip()
            if data == b"[DONE]":
                done = True
                break
            e = json.loads(data)
            if "error" in e:
                raise RuntimeError(e["error"])
            usage = e.get("usage") or usage
            for c in e.get("choices", []):
                d = c.get("delta", {})
                answer = c.get("text") if raw else d.get("content")
                reason = d.get("reasoning_content") or d.get("reasoning")
                if answer and visible is None:
                    visible = stamp
                if answer or reason:
                    if first is None:
                        first = stamp
                    last = stamp
                finish = c.get("finish_reason") or finish
    if not done or not usage:
        raise ValueError("Incomplete stream or missing usage")
    n = usage["completion_tokens"]
    cached = usage.get("prompt_tokens_details", {}).get("cached_tokens")
    return {
        "id": row["id"],
        "phase": row["phase"],
        "target": row["target"],
        "ids_sha256": row["reference_ids_sha256_le32"],
        "visible": visible,
        "first": first,
        "wall": time.perf_counter() - start,
        "decode": (n - 1) / (last - first)
        if first is not None and last > first
        else None,
        "n": n,
        "usage": usage,
        "finish": finish,
        "matched": (
            visible is not None
            and n == 256
            and usage["prompt_tokens"] == len(ids)
            and cached == 0
        ),
    }


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--snapshot", type=Path, required=True)
    p.add_argument("--base", default="http://127.0.0.1:8000/v1")
    p.add_argument("--model", default="inkling-2-mini")
    p.add_argument(
        "--endpoint",
        choices=["completions", "chat/completions"],
        default="chat/completions",
    )
    p.add_argument("--verify-only", action="store_true")
    args = p.parse_args()
    tok = Tokenizer.from_file(str(args.snapshot / "tokenizer.json"))
    ok = True
    for i, row in enumerate(json.loads(SUITE.read_text())):
        msgs, ids = inputs(tok, i, row)
        if args.verify_only:
            continue
        result = replay(args, row, msgs, ids)
        print(json.dumps(result), flush=True)
        ok &= result["matched"]
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
