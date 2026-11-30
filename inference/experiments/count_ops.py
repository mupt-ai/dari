import io, re, collections, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000)
ids = list(range(1000, 5000))
gen = rt.generate(ids, 1, 0.0)
token = next(gen)
list(gen)
base = rt.cache.tip
counts = {}
for L in (1, 2, 4):
    cur = base.checkpoint()
    journal = [{"fir": {}} for _ in range(48)] if L > 1 else None
    logits = rt.model(
        mx.array([list(range(3000, 3000 + L))]), cur.layers, taps=L > 1, journal=journal
    )
    f = io.StringIO()
    mx.export_to_dot(f, logits)
    ops = collections.Counter(re.findall(r'label ="([A-Za-z_0-9]+)', f.getvalue()))
    counts[L] = ops
    print(
        L,
        sum(ops.values()),
        "nodes,",
        ops["CustomKernel"],
        "custom kernels",
        flush=True,
    )
    # time eval of L rows (fresh checkpoint each rep)
    ts = []
    for rep in range(8):
        cur = base.checkpoint()
        mx.eval([z for l in cur.layers for z in l.values() if isinstance(z, mx.array)])
        t = time.perf_counter()
        out = rt.model(
            mx.array([list(range(3000, 3000 + L))]),
            cur.layers,
            taps=L > 1,
            journal=[{"fir": {}} for _ in range(48)] if L > 1 else None,
        )
        tb = time.perf_counter()
        mx.eval(out)
        ts.append((1000 * (tb - t), 1000 * (time.perf_counter() - t)))
    ts = ts[3:]
    print(
        f"   build {sum(a for a, _ in ts) / len(ts):.2f} ms total {sum(b for _, b in ts) / len(ts):.2f} ms",
        flush=True,
    )
d = counts[4] - counts[1]
print("more at L=4:", d.most_common(15))
