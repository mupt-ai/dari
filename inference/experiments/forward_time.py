"""Verify-forward milliseconds by row count after a prompt (4K tokens, or CONTEXT).

python experiments/forward_time.py [ROWS...]
"""

import json
import os
import sys
import time
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling.runtime import Runtime

rt = Runtime(
    Path(os.environ["INKLING_ENGINE_SNAPSHOT"]),
    50000,
    os.environ.get("WEIGHTS", "official"),
)
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
ids = (ids * 4)[: int(os.environ.get("CONTEXT", len(ids)))]  # Prompt tokens before the block.
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip
for rows in [int(a) for a in sys.argv[1:]] or [1, 2, 4, 8, 16]:
    times = []
    for _ in range(14):
        cur = base.checkpoint()
        mx.eval(
            [
                z
                for layer in cur.layers
                for z in layer.values()
                if isinstance(z, mx.array)
            ]
        )
        start = time.perf_counter()
        journal = [{"fir": {}} for _ in range(48)] if rows > 1 else None
        out = rt.model(
            mx.array([ids[40 : 40 + rows]]), cur.layers, taps=True, journal=journal
        )
        built = time.perf_counter()
        mx.eval(out)
        times.append((time.perf_counter() - built, built - start))
    times.sort()
    print(
        f"rows {rows:2}: eval {1000 * sum(t for t, _ in times[:7]) / 7:6.2f} ms  build {1000 * sum(b for _, b in times[:7]) / 7:5.2f} ms",
        flush=True,
    )
