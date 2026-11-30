"""A/B greedy decode tok/s in one process, alternating variants so both see the same noise.

Variants are argv statements run before each generation; the first is A, the second B.
"""

import json, os, sys, time, statistics
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling import draft as D, affine_rows as A  # noqa: F401 (for argv)
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000, os.environ.get("DARI_INFERENCE_WEIGHTS", "official"))
TOP = D.top
variants = sys.argv[1:]
for name in os.environ.get("PROMPTS", "ids4k-prose.json").split(","):
    ids = json.load(open(f"experiments/engine_matrix/{name}"))
    list(rt.generate(ids, 8, 0.0))
    speeds = {v: [] for v in variants}
    for rep in range(int(os.environ.get("REPS", "4"))):
        for v in variants:
            exec(v)
            gen = rt.generate(ids, 512, 0.0)
            next(gen)
            t = time.perf_counter()
            n = sum(1 for _ in gen)
            speeds[v].append(n / (time.perf_counter() - t))
    for v in variants:
        print(
            f"{name} {v[:50]:50s} median {statistics.median(speeds[v]):6.1f}  {' '.join(f'{s:.1f}' for s in speeds[v])}",
            flush=True,
        )
