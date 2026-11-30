"""Time each piece of a speculative round (synchronizing between pieces)."""

import json
import os
import sys
import time
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling.backend import load
from dari_engine.engines.inkling.runtime import Runtime

SNAP = Path.home() / (
    ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/"
    "snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
Runtime.DRAFT_CONTEXT = 10**9
ids = json.loads(Path(sys.argv[1]).read_text())
rt = load(
    SNAP, 50000, __import__("os").environ.get("DARI_INFERENCE_WEIGHTS", "official")
)
gen = rt.generate(ids, 1, 0.0)
token = next(gen)
list(gen)
base = rt.cache.tip.checkpoint()


def ms(t):
    return round(1000 * (time.perf_counter() - t), 2)


for depth in (0, 1, 3, 7):
    rows = []
    cur = base.checkpoint()
    for rep in range(10):
        r = {}
        t = time.perf_counter()
        if depth:
            drafted, _ = rt.draft.propose(cur.draft, token, depth)
            mx.eval(drafted)
            r["propose"] = ms(t)
            block = mx.concatenate([mx.array([token]), drafted])
            journal = [{"fir": {}} for _ in cur.layers]
        else:
            block, journal = mx.array([token]), None
        t = time.perf_counter()
        logits, features = rt.model(block[None], cur.layers, taps=True, journal=journal)
        r["build"] = ms(t)
        mx.eval(logits, features)
        r["forward"] = ms(t)
        t = time.perf_counter()
        if depth:
            choice = mx.argmax(logits[0], axis=-1).tolist()
            r["argmax"] = ms(t)
            t = time.perf_counter()
            rt.settle(cur, journal, block.tolist(), logits, features, depth + 1)
        else:
            rt.draft.extend(cur.draft, features)
        mx.eval(
            cur.logits,
            cur.draft["kv"],
            [z for l in cur.layers for z in l.values() if isinstance(z, mx.array)],
        )
        r["settle"] = ms(t)
        rows.append(r)
    keys = rows[0].keys()
    print(
        depth, {k: round(sum(x[k] for x in rows[4:]) / 6, 2) for k in keys}, flush=True
    )
