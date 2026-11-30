"""In-place cost of each stage: run it twice in series and time the forward."""

import json, os, sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling import inkling_model as M
from dari_engine.engines.inkling import routed_experts as R
from dari_engine.engines.inkling import shared_decode as SD
from dari_engine.engines.inkling.runtime import Runtime

rt = Runtime(Path(os.environ["INKLING_ENGINE_SNAPSHOT"]), 50000, "official")
m = rt.model
ROWS = int(sys.argv[1]) if len(sys.argv) > 1 else 8
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
ids = (ids * 4)[: int(os.environ.get("CONTEXT", len(ids)))]
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip
active = [None]
calls = {}


@mx.compile
def tie(a, first):
    return a + (first.reshape(-1)[:1] * 0).astype(a.dtype)


def first_array(o):
    if isinstance(o, mx.array):
        return o
    for p in o:
        f = first_array(p)
        if f is not None:
            return f


def double(name, fn, pick=None, null=False):
    """pick: index of the positional arg to tie (default first array)."""

    def wrapper(*a, **k):
        out = fn(*a, **k)
        key = "null:" + name if null else name
        if active[0] not in (name, "null:" + name):
            return out
        calls[name] = calls.get(name, 0) + 1
        a = list(a)
        i = (
            pick
            if pick is not None
            else next(j for j, x in enumerate(a) if isinstance(x, mx.array))
        )
        a[i] = tie(a[i], first_array(out))
        if active[0].startswith("null:"):
            # Only the tie: return original outputs but make them wait for it.
            a0 = a[i]

            def swap(o):
                if isinstance(o, mx.array):
                    return tie(o, a0)
                return type(o)(swap(p) for p in o)

            return swap(out) if False else fn(*a, **k) if False else out_tied(out, a0)
        return fn(*a, **k)

    return wrapper


def out_tied(out, a0):
    if isinstance(out, mx.array):
        return tie(out, a0)
    return type(out)(out_tied(p, a0) for p in out)


def run(name):
    active[0] = name
    times = []
    for _ in range(14):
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
    times.sort()
    return sum(times[:7]) / 7


names = []


def reg(name, obj, attr, pick=None, static=False):
    fn = getattr(obj, attr)
    w = double(name, fn, pick)
    setattr(obj, attr, staticmethod(w) if static else w)
    names.append(name)


reg("rows attention", m, "long_rows_attention")
reg("dense projections", m, "project_linear", pick=2)
reg("lm_head etc (linear)", M, "linear", pick=2)
reg("experts", R, "experts", pick=1)
reg("experts fir", R, "_fir")  # kwargs only -> handled below
reg("route", R, "route")
for n in (
    "normalize",
    "static_fir",
    "dynamic_fir",
    "attention_gate",
    "rms_cast",
    "gate_input",
    "mix",
    "rms",
):
    reg(n, M, n)
mixing = m.prefill_mix


class Mixing:
    local_input = staticmethod(double("mix local_input", mixing.local_input))
    post_attention = staticmethod(double("mix post_attention", mixing.post_attention))


names += ["mix local_input", "mix post_attention"]
m.prefill_mix = Mixing
m.decode_message_mix = double("message gate pair", m.decode_message_mix)
names.append("message gate pair")

full = run("__full__")
print(f"rows {ROWS} context {len(ids)}: full {full:.2f} ms")
for name in names:
    try:
        t = run(name)
        n = calls.get(name, 0)
        t0 = run("null:" + name)
        print(
            f"  {name:22} x{n:4}: +{t - full:6.2f} ms doubled, tie alone +{t0 - full:5.2f} -> {t - t0:6.2f} ms",
            flush=True,
        )
    except Exception as e:
        print(f"  {name}: failed {type(e).__name__} {e}", flush=True)
print(f"full again {run('__full__'):.2f} ms")
