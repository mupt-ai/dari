"""Verify-forward time with one stage's outputs replaced by recorded values.

The stage's inputs are still computed and its outputs still wait for them, so
the difference from the full forward is the stage's own in-place cost.

python experiments/ablate8.py [ROWS]
"""

import json
import os
import sys
import time
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling import inkling_model as M
from dari_engine.engines.inkling import routed_experts as R
from dari_engine.engines.inkling.runtime import Runtime

rt = Runtime(
    Path(os.environ["INKLING_ENGINE_SNAPSHOT"]),
    50000,
    os.environ.get("WEIGHTS", "official"),
)
m = rt.model
ROWS = int(sys.argv[1]) if len(sys.argv) > 1 else 8
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip
recorded, calls, active = {}, {}, [None]


def flat(a):
    if isinstance(a, mx.array):
        return [a]
    if isinstance(a, (list, tuple)):
        return [x for y in a for x in flat(y)]
    return []  # Not dicts: a layer's weights are no input to wait for.


def stub(name, fn):
    def wrapper(*a, **k):
        out = fn(*a, **k)
        i = calls[name] = calls.get(name, -1) + 1
        if active[0] != name:
            if active[0] is None:
                recorded[name, i] = out
            return out
        ins = flat(a) + flat(list(k.values()))
        dep = sum(x.reshape(-1)[:1].astype(mx.float32) * 0 for x in ins)

        def swap(o, r):
            if isinstance(o, mx.array):
                return r + dep.astype(o.dtype).reshape([1] * r.ndim) if r.size else r
            if isinstance(o, (tuple, list)):
                return type(o)(swap(p, q) for p, q in zip(o, r))
            return o

        return swap(out, recorded[name, i])

    return wrapper


def run(name):
    active[0] = name
    times = []
    for _ in range(12 if name else 3):
        calls.clear()
        cur = base.checkpoint()
        mx.eval(
            [
                z
                for layer in cur.layers
                for z in layer.values()
                if isinstance(z, mx.array)
            ]
        )
        journal = [{"fir": {}} for _ in range(48)] if ROWS > 1 else None
        out = m(
            mx.array([ids[2000 : 2000 + ROWS]]), cur.layers, taps=True, journal=journal
        )
        start = time.perf_counter()
        mx.eval(out)
        times.append(1000 * (time.perf_counter() - start))
        if name is None:
            mx.eval(list(flat(list(recorded.values()))))
    times.sort()
    return sum(times[: len(times) // 2]) / (len(times) // 2)


m.long_rows_attention = stub("rows attention", m.long_rows_attention)
m.project_linear = stub("dense projections", m.project_linear)
R.experts = stub("experts", R.experts)
R._fir = stub("experts mix + fir", R._fir)
R.route = stub("route", R.route)
for name in (
    "normalize",
    "static_fir",
    "dynamic_fir",
    "attention_gate",
    "rms_cast",
    "gate_input",
    "mix",
    "rms",
):
    setattr(M, name, stub(name, getattr(M, name)))
mixing = m.prefill_mix


class Mixing:
    local_input = staticmethod(stub("mix local_input", mixing.local_input))
    post_attention = staticmethod(stub("mix post_attention", mixing.post_attention))


m.prefill_mix = Mixing
m.decode_message_mix = stub("message gate pair", m.decode_message_mix)
run(None)
names = sorted({n for n, _ in recorded})
full = min(run("__full__") for _ in range(2))
print(f"rows {ROWS}: full forward {full:.2f} ms")
for name in names:
    print(f"  without {name:22} {full - run(name):6.2f} ms saved", flush=True)
print(f"  full again {run('__full__'):.2f} ms")
