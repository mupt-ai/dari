"""Split one decode forward into Python graph build time and GPU time.

Run from inference/: .venv/bin/python -m experiments.profile_step PROMPT_IDS.json
"""

import json
import sys
import time
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling.backend import load

SNAP = Path.home() / (
    ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/"
    "snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)


def main():
    ids = json.loads(Path(sys.argv[1]).read_text())
    rt = load(
        SNAP, 50000, __import__("os").environ.get("DARI_INFERENCE_WEIGHTS", "official")
    )
    gen = rt.generate(ids, 1, 0.0)
    first = next(gen)
    list(gen)
    cur = rt.cache.tip
    token = first
    builds, totals = [], []
    for step in range(40):
        t0 = time.perf_counter()
        logits = rt.model(mx.array([[token]]), cur.layers)
        t1 = time.perf_counter()
        token = mx.argmax(logits[0, -1]).item()
        t2 = time.perf_counter()
        if step >= 5:
            builds.append(t1 - t0)
            totals.append(t2 - t0)
    n = len(builds)
    print(
        f"build {1000 * sum(builds) / n:.2f} ms, total {1000 * sum(totals) / n:.2f} ms"
    )
    # GPU-only: rebuild the same graph, then time eval separately.
    gpu = []
    for step in range(20):
        logits = rt.model(mx.array([[token]]), cur.layers)
        t = time.perf_counter()
        mx.eval(logits)
        gpu.append(time.perf_counter() - t)
        token = mx.argmax(logits[0, -1]).item()
    print(f"eval after build {1000 * sum(gpu[5:]) / 15:.2f} ms")
    if len(sys.argv) > 2:
        mx.metal.start_capture(sys.argv[2])
        logits = rt.model(mx.array([[token]]), cur.layers)
        mx.eval(logits)
        mx.metal.stop_capture()


main()
