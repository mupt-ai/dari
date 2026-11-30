import time, sys
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.draft import Draft

bits = int(sys.argv[1])
Draft.BITS = bits
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000)
ids = list(range(1000, 5000))
gen = rt.generate(ids, 1, 0.0)
tok = next(gen)
list(gen)
st = rt.cache.tip.draft
for depth in (1, 3, 7):
    ts = []
    for rep in range(30):
        t = time.perf_counter()
        d, _ = rt.draft.propose(dict(st, kv=list(st["kv"])), tok, depth)
        mx.eval(d)
        ts.append(1000 * (time.perf_counter() - t))
    ts.sort()
    print(f"bits {bits} depth {depth}: {sum(ts[:15]) / 15:.2f} ms", flush=True)
