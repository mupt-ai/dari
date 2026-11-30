"""Forward time with one component's outputs replaced by the values it produced
in a recorded forward (its graph is built but unused, so MLX skips that work).
Downstream data, and so expert routing, stays real. The difference from the
full forward is that component's GPU cost, launches included minus one cheap op.
"""

import json, os, sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling import inkling_model as M
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000, os.environ.get("DARI_INFERENCE_WEIGHTS", "official"))
m = rt.model
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip
toks = ids[2000:2008]


RECORD = {}  # (function id, L, call index) -> evaluated outputs
calls = {}


def stub(fn):
    def g(*a, **k):
        out = fn(*a, **k)
        L = WIDTH[0]
        key = (id(fn), L)
        i = calls[key] = calls.get(key, -1) + 1
        if (key, i) not in RECORD:
            RECORD[key, i] = out
            return out
        # Depend on every input, so what produced them still runs.
        flat = [x for x in a if isinstance(x, mx.array)]
        flat += [
            y
            for x in a
            if isinstance(x, (list, tuple))
            for y in x
            if isinstance(y, mx.array)
        ]
        dep = sum(x.reshape(-1)[:1].astype(mx.float32) * 0 for x in flat)

        def z(o, r):
            if isinstance(o, mx.array):
                return r + dep.astype(o.dtype)
            if isinstance(o, (tuple, list)):
                return type(o)(z(p, q) for p, q in zip(o, r))
            return o

        return z(out, RECORD[key, i])

    return g


WIDTH = [1]


def run(L):
    WIDTH[0] = L
    ts = []
    for rep in range(12):
        calls.clear()
        cur = base.checkpoint()
        mx.eval([z for l in cur.layers for z in l.values() if isinstance(z, mx.array)])
        t = time.perf_counter()
        j = [{"fir": {}} for _ in range(48)] if L > 1 else None
        mx.eval(m(mx.array([toks[:L]]), cur.layers, taps=L > 1, journal=j))
        ts.append(1000 * (time.perf_counter() - t))
    ts.sort()
    return sum(ts[:6]) / 6


PARTS = {
    "dense projections": lambda: (
        setattr(M, "linear", stub(M.linear)),
        setattr(m, "project_linear", stub(m.project_linear)),
    ),
    "message gates": lambda: (
        setattr(M, "gate_input", stub(M.gate_input)),
        setattr(m, "decode_message_mix", stub(m.decode_message_mix)),
    ),
    "depth mixes": lambda: setattr(M, "mix", stub(M.mix)),
    "norm casts": lambda: setattr(M, "rms_cast", stub(M.rms_cast)),
    "head normalize": lambda: setattr(M, "normalize", stub(M.normalize)),
    "convs": lambda: (
        setattr(M, "static_fir", stub(M.static_fir)),
        setattr(M, "dynamic_fir", stub(M.dynamic_fir)),
    ),
    "attention": lambda: (
        setattr(m, "long_rows_attention", stub(m.long_rows_attention)),
        setattr(M, "decode_mask", stub(M.decode_mask)),
        setattr(
            mx.fast,
            "scaled_dot_product_attention",
            stub(mx.fast.scaled_dot_product_attention),
        ),
    ),
    "experts+fir": lambda: setattr(M, "routed_fir", stub(M.routed_fir)),
}
saved = {
    k: getattr(M, k)
    for k in (
        "linear",
        "gate_input",
        "mix",
        "rms_cast",
        "normalize",
        "static_fir",
        "dynamic_fir",
        "routed_fir",
        "decode_mask",
    )
}
saved_m = {
    k: getattr(m, k)
    for k in ("project_linear", "decode_message_mix", "long_rows_attention")
}
sdpa = mx.fast.scaled_dot_product_attention
for L in (1, 4):
    run(L)
full = {L: run(L) for L in (1, 4)}
print(f"{'full':20s} L=1 {full[1]:6.2f}  L=4 {full[4]:6.2f}", flush=True)
for name, apply in PARTS.items():
    apply()
    r = {L: run(L) for L in (1, 4)}
    RECORD.clear()
    print(
        f"{name:20s} L=1 {full[1] - r[1]:6.2f}  L=4 {full[4] - r[4]:6.2f}  (ms saved)",
        flush=True,
    )
    for k, v in saved.items():
        setattr(M, k, v)
    for k, v in saved_m.items():
        setattr(m, k, v)
    mx.fast.scaled_dot_product_attention = sdpa
