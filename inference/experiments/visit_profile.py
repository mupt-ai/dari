"""Marginal latency of each stage of chosen visits inside a verify forward.

For stage j, time evaluating everything up to and including it; consecutive
differences are what the stage adds in place, with the GPU as busy as in a real
forward (evaluating a stage alone lets the GPU clock down and misleads).

python experiments/visit_profile.py [ROWS] [VISIT...]
"""

import json
import os
import sys
import time
from collections import defaultdict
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
VISITS = [int(v) for v in sys.argv[2:]] or [3, 5, 20, 23, 44]
block = m.block


def marked(*a, **k):
    records.append(("__visit__", []))
    return block(*a, **k)


m.block = marked
records = []


def arrays(out):
    if isinstance(out, mx.array):
        return [out]
    if isinstance(out, (list, tuple)):
        return [a for o in out for a in arrays(o)]
    return []


def rec(name, fn):
    def wrapper(*a, **k):
        out = fn(*a, **k)
        records.append((name, arrays(out)))
        return out

    return wrapper


for name in (
    "rms",
    "dynamic_fir",
    "static_fir",
    "normalize",
    "gate_input",
    "rms_cast",
    "mix",
    "attention_gate",
):
    setattr(M, name, rec(name, getattr(M, name)))
linear = m.project_linear


def named_linear(w, p, x):
    out = linear(w, p, x)
    records.append(("linear " + p.split(".")[-1].replace("_proj", ""), [out]))
    return out


m.project_linear = named_linear
mixing = m.prefill_mix


class Mixing:
    local_input = staticmethod(rec("mix local_input", mixing.local_input))
    post_attention = staticmethod(rec("mix post_attention", mixing.post_attention))


m.prefill_mix = Mixing
m.decode_message_mix = rec("message gate pair", m.decode_message_mix)
m.long_rows_attention = rec("rows attention", m.long_rows_attention)
R.route = rec("router matmul + route", R.route)
project = R.project
state = {"n": 0}


def named_project(**k):
    out = project(**k)
    state["n"] += 1
    records.append(
        ("experts expand" if state["n"] % 2 else "experts contract", arrays(out))
    )
    return out


R.project = named_project
R._fir = rec("experts mix + fir", R._fir)

ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip


def prefix(j):
    """Seconds to evaluate the first *j* recorded stages; also the stage names."""
    cur = base.checkpoint()
    mx.eval(
        [z for layer in cur.layers for z in layer.values() if isinstance(z, mx.array)]
    )
    records.clear()
    journal = [{"fir": {}} for _ in range(48)] if ROWS > 1 else None
    out = m(mx.array([ids[2000 : 2000 + ROWS]]), cur.layers, taps=True, journal=journal)
    outs = [a for _, o in records[:j] for a in o] if j is not None else arrays(out)
    start = time.perf_counter()
    mx.eval(outs)
    return time.perf_counter() - start


prefix(None)
names = [n for n, _ in records]
starts = [j for j, n in enumerate(names) if n == "__visit__"] + [len(names)]
points = sorted({j for v in VISITS for j in range(starts[v], starts[v + 1] + 1)})
best = {j: 1.0 for j in points}
for rep in range(int(os.environ.get("REPS", "7"))):
    for j in points:
        best[j] = min(best[j], prefix(j))
full = min(prefix(None) for _ in range(5))
print(f"rows {ROWS}: whole forward {1000 * full:.2f} ms, {len(names) - 48} stages")
for v in VISITS:
    print(f"visit {v}: {1e6 * (best[starts[v + 1]] - best[starts[v]]):.0f} us")
    for j in range(starts[v] + 1, starts[v + 1]):
        print(f"    {names[j]:26} {1e6 * (best[j + 1] - best[j]):7.0f} us")
