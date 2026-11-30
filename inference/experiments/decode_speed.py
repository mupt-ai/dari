"""Greedy decode tok/s on the engine-matrix prompts, straight through the runtime.

Each argv statement runs before loading (to toggle variants). The first run of
each prompt fills the prefix cache; the next runs time decode only.
"""

import json, os, sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling import routed_experts as R  # noqa: F401 (for argv toggles)

for arg in sys.argv[1:]:
    exec(arg)
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000, os.environ.get("DARI_INFERENCE_WEIGHTS", "official"))
print("costs", [round(c, 1) for c in rt.depths.costs], flush=True)
for name in ("ids4k.json", "ids4k-prose.json"):
    ids = json.load(open(f"experiments/engine_matrix/{name}"))
    speeds = []
    for rep in range(4):
        rt.drafted = rt.accepted = 0
        gen = rt.generate(ids, 512, 0.0)
        next(gen)
        t = time.perf_counter()
        n = 1 + sum(1 for _ in gen)
        dt = time.perf_counter() - t
        if rep:
            speeds.append((n - 1) / dt)
    print(
        f"{name:18s} {' '.join(f'{s:6.1f}' for s in speeds)} tok/s  accepted {rt.accepted}/{rt.drafted}",
        flush=True,
    )
