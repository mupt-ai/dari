"""Where do extra verify rows cost time? Ablate pieces at L=1 and L=4 (4K context)."""

import time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000)
m = rt.model
ids = list(range(1000, 5000))
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip


def run(L):
    ts = []
    for rep in range(10):
        cur = base.checkpoint()
        mx.eval([z for l in cur.layers for z in l.values() if isinstance(z, mx.array)])
        t = time.perf_counter()
        j = [{"fir": {}} for _ in range(48)] if L > 1 else None
        mx.eval(
            m(
                mx.array([list(range(3000, 3000 + L))]),
                cur.layers,
                taps=L > 1,
                journal=j,
            )
        )
        ts.append(1000 * (time.perf_counter() - t))
    ts.sort()
    return sum(ts[:5]) / 5


def report(name):
    print(
        f"{name:28s} L=1 {run(1):6.2f}  L=2 {run(2):6.2f}  L=4 {run(4):6.2f}",
        flush=True,
    )


report("full")
experts = m.experts


class Zero:
    def __init__(self, e):
        self.e = e
        self.mode = "none"

    def __call__(self, x, return_routed=False):
        if return_routed:
            n = x.shape[1] * 8
            return (
                mx.zeros((n, x.shape[-1]), x.dtype),
                mx.arange(n, dtype=mx.uint32),
                mx.zeros((1, x.shape[1], 8), mx.float32),
            )
        return x * 0


m.experts = [Zero(e) for e in experts]
report("no experts")
lra, lda = m.long_rows_attention, m.long_decode_attention
m.long_rows_attention = staticmethod(
    lambda q, k, v, rel, sinks, rows, n: mx.zeros((1, q.shape[1], 3072), q.dtype)
)
report("no experts, no rows attn")
