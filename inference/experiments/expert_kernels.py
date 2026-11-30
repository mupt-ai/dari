"""Benchmark routed-expert kernels on real expert inputs (see record_expert_inputs.py).

Calls are chained so kernels run back to back as in a forward pass. Reports
milliseconds per 24 layers and the bandwidth over the distinct experts read.
"""

import sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.checkpoint import load_text_weights
from dari_engine.engines.inkling.inkling_prefill_moe import PrefillMoE
from dari_engine.engines.inkling.inkling_moe import InklingMoE
from dari_engine.engines.inkling.inkling_top8 import top8
from dari_engine.engines.inkling import routed_experts as R

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
w = load_text_weights(SNAP)
experts = [PrefillMoE(w, i) for i in range(24)]
inputs = mx.load(sys.argv[1])
WIDTHS = [int(v) for v in (sys.argv[2] if len(sys.argv) > 2 else "1,2,4,8").split(",")]


def nbytes(e, distinct):
    return distinct * sum(
        (p[0].nbytes + p[1].nbytes) / p[0].shape[0] for p in (e.expand, e.contract)
    )


read = mx.fast.metal_kernel(
    name="read_ceiling",
    input_names=["w", "experts"],
    output_names=["out"],
    source="""
    uint e = experts[threadgroup_position_in_grid.y];
    const device uint4 *p = (const device uint4 *)(w + e * BYTES);
    uint4 acc = 0;
    for (uint i = thread_position_in_grid.x; i < BYTES / 16; i += threads_per_grid.x)
        acc ^= p[i];
    out[thread_position_in_grid.y * threads_per_grid.x + thread_position_in_grid.x] = acc.x ^ acc.y ^ acc.z ^ acc.w;
    """,
)


def ceiling(e, x):
    sel, _ = top8(x.astype(mx.float32) @ e.router.T, e.bias)
    ex = mx.argsort(
        (mx.zeros((128,), mx.uint32).at[sel.reshape(-1)].add(1) == 0).astype(mx.uint32)
    ).astype(mx.uint32)
    n = len(set(sel.reshape(-1).tolist()))
    ex = ex[:n]
    outs = []
    for p in (e.expand, e.contract):
        for t in p[:2]:
            b = t.nbytes // t.shape[0]
            outs.append(
                read(
                    inputs=[t, ex],
                    template=[("BYTES", b)],
                    grid=(4096, n, 1),
                    threadgroup=(256, 1, 1),
                    output_shapes=[(4096 * n,)],
                    output_dtypes=[mx.uint32],
                )[0]
            )
    return (outs[0][:1] ^ outs[1][:1] ^ outs[2][:1] ^ outs[3][:1]).astype(mx.bfloat16)


def current(e, x):
    l = x.shape[1]
    if l == 1:
        return InklingMoE.__call__(e, x)
    return e(x)


def lanes(rpl, sg, n=None):
    def run(e, x):
        R.RPL, R.SIMDGROUPS, R.LANES = rpl, sg, n
        return R.routed(e, x)

    return run


VARIANTS = {"current": current, "ceiling": ceiling}
for n in (None, 4, 8, 16, 32):
    for rpl in (1, 2, 4):
        for sg in (1, 2, 4):
            VARIANTS[f"l{n}r{rpl}s{sg}"] = lanes(rpl, sg, n)
VARIANTS = {
    k: v
    for k, v in VARIANTS.items()
    if k in (sys.argv[3].split(",") if len(sys.argv) > 3 else VARIANTS)
}

for L in WIDTHS:
    calls = []
    for j in range(4):
        for i, e in enumerate(experts):
            calls.append((e, inputs[str(i)][j * 16 : j * 16 + L][None]))
    distinct = [
        len(
            set(top8(x.astype(mx.float32) @ e.router.T, e.bias)[0].reshape(-1).tolist())
        )
        for e, x in calls
    ]
    total = sum(nbytes(e, d) for (e, _), d in zip(calls, distinct))
    refs = None
    for name, fn in VARIANTS.items():

        def chain():
            outs, prev = [], None
            for e, x in calls:
                if prev is not None:
                    x = x + prev.reshape(-1)[:1].astype(x.dtype) * 0
                prev = fn(e, x)
                outs.append(prev)
            return outs

        ts = []
        for rep in range(6):
            t = time.perf_counter()
            outs = chain()
            mx.eval(outs)
            ts.append(time.perf_counter() - t)
        dt = sorted(ts)[1]
        err = ""
        if name != "ceiling":
            if refs is None:
                refs = outs
            else:
                err = f" maxerr {max(mx.abs(a.astype(mx.float32) - b.astype(mx.float32)).max().item() for a, b in zip(outs, refs)):.4f}"
        print(
            f"L={L} {name:10s} {1000 * dt / len(calls) * 24:6.2f} ms/24 layers  distinct {sum(distinct) / len(distinct):5.1f}  {total / dt / 1e9:4.0f} GB/s{err}",
            flush=True,
        )
