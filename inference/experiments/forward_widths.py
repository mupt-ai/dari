"""Forward time by verify width at a 4K context; variants toggled through argv."""

import json, os, sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.backend import load
from dari_engine.engines.inkling import routed_experts as R

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000)
m = rt.model
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip
toks = ids[2000:2032]
WIDTHS = [int(v) for v in os.environ.get("WIDTHS", "1,2,4,8").split(",")]


def run(L):
    ts = []
    for rep in range(12):
        cur = base.checkpoint()
        mx.eval([z for l in cur.layers for z in l.values() if isinstance(z, mx.array)])
        t = time.perf_counter()
        j = [{"fir": {}} for _ in range(48)] if L > 1 else None
        mx.eval(m(mx.array([toks[:L]]), cur.layers, taps=L > 1, journal=j))
        ts.append(1000 * (time.perf_counter() - t))
    ts.sort()
    return sum(ts[:6]) / 6


def report(name):
    print(
        f"{name:20s} " + "  ".join(f"L={L} {run(L):6.2f}" for L in WIDTHS), flush=True
    )


for arg in sys.argv[1:]:
    exec(arg)
    report(arg[:20])
