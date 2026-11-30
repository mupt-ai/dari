"""Time the pieces of one speculative decode round on a ~4k-token prompt.

Run from inference/: .venv/bin/python -m experiments.profile_spec PROMPT_IDS.json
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


def timed(fn, n=10):
    fn()
    t = time.perf_counter()
    for _ in range(n):
        fn()
    return 1000 * (time.perf_counter() - t) / n


def main():
    ids = json.loads(Path(sys.argv[1]).read_text())
    rt = load(
        SNAP, 50000, __import__("os").environ.get("DARI_INFERENCE_WEIGHTS", "official")
    )
    t = time.perf_counter()
    gen = rt.generate(ids, 1, 0.0)
    first = next(gen)
    print(f"prefill {len(ids)} tokens: {time.perf_counter() - t:.2f}s")
    list(gen)
    base = rt.cache.tip.checkpoint()

    def forward(rows):
        cur = base.checkpoint()
        journal = [{"fir": {}} for _ in cur.layers] if rows > 1 else None
        out = rt.model(
            mx.array([[first] * rows]), cur.layers, taps=True, journal=journal
        )
        mx.eval(out)

    for rows in (1, 2, 3, 4, 5, 6, 8):
        print(f"target forward {rows} rows: {timed(lambda: forward(rows)):.2f} ms")

    def draft(depth):
        cur = base.checkpoint()
        out = rt.draft.propose(cur.draft, first, depth)[0]
        mx.eval(out)

    for depth in (1, 3, 7):
        print(f"draft propose depth {depth}: {timed(lambda: draft(depth)):.2f} ms")

    # End-to-end greedy decode, fixed depths.
    for depth in (0, 2, 3, 4, 7, None):
        rt.depth = depth
        rt.depths = type(rt.depths)(7)
        rt.drafted = rt.accepted = 0
        rt.cache.tip = base.checkpoint()
        t = time.perf_counter()
        out = list(rt.generate(ids + [first], 256, 0.0))
        dt = time.perf_counter() - t
        rate = rt.accepted / max(rt.drafted, 1)
        print(f"depth {depth}: {len(out) / dt:.1f} tok/s, accept {rate:.2f}")


main()
