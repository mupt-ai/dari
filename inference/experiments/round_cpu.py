"""CPU time per speculative round by step, during real greedy generation.

verify waits for the GPU (its time includes the forward); the others only
build graphs, which is GPU idle time unless the GPU has queued work.
"""

import json, os, time, collections
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.backend import load
from dari_engine.engines.inkling.runtime import Runtime

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000, os.environ.get("DARI_INFERENCE_WEIGHTS", "official"))
spent = collections.defaultdict(float)
calls = collections.Counter()


def timed(obj, name, label):
    f = getattr(obj, name)

    def g(*a, **k):
        t = time.perf_counter()
        try:
            return f(*a, **k)
        finally:
            spent[label] += time.perf_counter() - t
            calls[label] += 1

    setattr(obj, name, g)


timed(rt, "verify", "verify (waits for forward)")
timed(rt, "settle", "settle")
timed(rt, "plan", "plan (incl. propose build)")
timed(rt.draft, "propose", "  propose build")
timed(rt.model, "__call__", "forward build")
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
list(rt.generate(ids, 8, 0.0))
spent.clear()
calls.clear()
t = time.perf_counter()
n = sum(1 for _ in rt.generate(ids, 512, 0.0))
wall = time.perf_counter() - t
rounds = calls["verify (waits for forward)"]
print(
    f"{n} tokens, {rounds} rounds, {1000 * wall / rounds:.1f} ms/round, {n / wall:.1f} tok/s"
)
for k, v in spent.items():
    print(f"{k:28s} {1000 * v / rounds:6.2f} ms/round ({calls[k]} calls)")
