"""Journaled verify logits against one-row-at-a-time decode logits for the same tokens."""

import json, os, sys
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.runtime import Runtime

rt = Runtime(
    Path(os.environ["INKLING_ENGINE_SNAPSHOT"]),
    50000,
    os.environ.get("WEIGHTS", "official"),
)
ids = json.load(
    open(os.environ.get("IDS", "experiments/engine_matrix/ids4k-prose.json"))
)
m = rt.model
for ctx in (300, 1500, len(ids) - 40):
    rt.cache = type(rt.cache)()
    gen = rt.generate(ids[:ctx], 1, 0.0)
    next(gen)
    list(gen)
    base = rt.cache.tip
    block = ids[ctx : ctx + 32]
    plain = base.checkpoint()
    want = mx.concatenate([m(mx.array([[t]]), plain.layers) for t in block], axis=1)
    mx.eval(want)
    for rows in (2, 4, 8, 16, 32):
        cur = base.checkpoint()
        journal = [{"fir": {}} for _ in range(48)]
        got, _ = m(mx.array([block[:rows]]), cur.layers, taps=True, journal=journal)
        a, b = got.astype(mx.float32), want[:, :rows].astype(mx.float32)
        d = mx.abs(a - b)
        gap = mx.sort(b, axis=-1)
        gap = (gap[..., -1] - gap[..., -2]).min().item()
        print(
            f"ctx {ctx:5} rows {rows:2}: max |diff| {d.max().item():.3f} mean {d.mean().item():.4f} argmax {(a.argmax(-1) == b.argmax(-1)).sum().item()}/{rows} (smallest top-2 gap {gap:.2f})",
            flush=True,
        )
