"""Save real expert inputs (normalized MLP rows) from a prompt prefill, per layer, for kernel benchmarks."""

import json, sys
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000)
m = rt.model
cls = type(m.experts[0])
idx = {id(e): i for i, e in enumerate(m.experts)}
rec = {}
orig = cls.__call__


def spy(self, x, **kw):
    if x.shape[1] >= 64 and idx[id(self)] not in rec:
        rec[idx[id(self)]] = mx.array(x[0, 1000:1064])
    return orig(self, x, **kw)


cls.__call__ = spy
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
for _ in rt.generate(ids, 1, 0.0):
    pass
mx.save_safetensors(sys.argv[1], {str(i): v for i, v in rec.items()})
print(sorted(rec))
