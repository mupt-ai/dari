"""Compiled verify against the eager journaled forward: outputs, rewound state, build time."""

import json, os, sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.inkling_model import rewind
from dari_engine.engines.inkling.runtime import Runtime

rt = Runtime(
    Path(os.environ["INKLING_ENGINE_SNAPSHOT"]),
    50000,
    os.environ.get("WEIGHTS", "official"),
)
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
ids = (ids * 4)[: int(os.environ.get("CONTEXT", 6000))]
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip
m = rt.model


def state(cur):
    return [
        z for layer in cur.layers for z in layer.values() if isinstance(z, mx.array)
    ]


for rows in (2, 5, 8, 13, 32):
    block = mx.array([ids[40 : 40 + rows]])
    keep = max(1, rows // 2)
    a = base.checkpoint()
    journal = [{"fir": {}} for _ in range(48)]
    want = m(block, a.layers, taps=True, journal=journal)
    rewind(a.layers, journal, keep)
    wn = m(
        mx.array([[77, 78, 79]]),
        a.layers,
        taps=True,
        journal=[{"fir": {}} for _ in range(48)],
    )
    b = base.checkpoint()
    logits, features, commit = m.verify(block, b.layers)
    rewind(b.layers, commit(), keep)
    logits2, features2, commit2 = m.verify(mx.array([[77, 78, 79]]), b.layers)
    commit2()
    mx.eval(want, wn, logits, features, logits2, features2)
    same = [
        mx.array_equal(x, y).item()
        for x, y in zip((*want, *wn), (logits, features, logits2, features2))
    ]
    diff = max(
        mx.abs(x.astype(mx.float32) - y.astype(mx.float32)).max().item()
        for x, y in zip((*want, *wn), (logits, features, logits2, features2))
    )
    # timing: build and eval
    tb, te, tb0 = [], [], []
    for _ in range(10):
        c = base.checkpoint()
        mx.eval(state(c))
        t = time.perf_counter()
        out = m.verify(block, c.layers)
        out[2]()
        tb.append(time.perf_counter() - t)
        t = time.perf_counter()
        mx.eval(out[0], out[1])
        te.append(time.perf_counter() - t)
        c = base.checkpoint()
        mx.eval(state(c))
        t = time.perf_counter()
        m(block, c.layers, taps=True, journal=[{"fir": {}} for _ in range(48)])
        tb0.append(time.perf_counter() - t)
    med = lambda v: 1000 * sorted(v)[len(v) // 2]
    print(
        f"rows {rows:2}: identical {same} (max diff {diff:.4f}); build compiled {med(tb):.2f} ms vs eager {med(tb0):.2f} ms; eval {med(te):.1f} ms",
        flush=True,
    )
