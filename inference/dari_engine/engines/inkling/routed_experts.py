"""Experts for a few tokens, reading each selected expert once.

Neighbouring tokens share many experts: an eight-token verification block
routes 64 picks to about 32 distinct experts. Per-route matvecs read a shared
expert once per token; the steel tiles pay for 8-row MMA tiles mostly empty.
"""

import mlx.core as mx

from .inkling_partial_steel import headers
from .shaders import load_shader

RPL, SIMDGROUPS = 2, 2  # Rows per lane group, simdgroups per threadgroup.
WALKED = 32  # Grid rows walking the list of selected experts.
LANES = None
ONE = mx.ones((128,), mx.float32)

score = mx.fast.metal_kernel(
    name="inkling_route_scores",
    input_names=["x", "router"],
    output_names=["logits"],
    source=load_shader("route_scores.metal"),
)

route = mx.fast.metal_kernel(
    name="inkling_route_plan",
    input_names=["logits", "bias", "live"],
    output_names=["coeff", "slots", "counts", "experts"],
    source=load_shader("route_plan.metal"),
)

project = mx.fast.metal_kernel(
    name="inkling_routed_lanes",
    input_names=["a", "w", "sc", "gs", "slots", "counts", "experts"],
    output_names=["out"],
    header=headers + load_shader("routed_lanes_rows.metal"),
    source=load_shader("routed_lanes.metal"),
)

_fir = mx.fast.metal_kernel(
    name="inkling_rows_expert_fir",
    input_names=["expert", "coeff", "prior", "w", "res", "live"],
    output_names=["out", "history", "mixed"],
    source=load_shader("rows_expert_fir.metal"),
)


EVERY = mx.array([1 << 16], mx.uint32)


def experts(moe, x, live=EVERY):
    """Each route's expert output, rows ordered token * 8 + rank, and coefficients.

    Only the first ``live[0]`` rows read their experts; the rest come back
    unwritten, for a block whose later rows nobody will read.
    """
    l = x.shape[1]
    assert 1 <= l <= 32 and moe.mode in ("nvfp4", "mxfp8")
    # Selected experts are listed first; at most 8 * l of them are distinct,
    # and seldom more than WALKED: the grid has that many rows to walk them.
    s = min(128, 8 * l)
    walked = min(s, WALKED)
    logits = score(
        inputs=[x, moe.router],
        template=[("T", x.dtype), ("WIDE", x.dtype == mx.bfloat16)],
        grid=(128 * 32, l, 1),
        threadgroup=(256, 1, 1),
        output_shapes=[(l, 128)],
        output_dtypes=[mx.float32],
    )[0]
    coeff, slots, counts, selected = route(
        inputs=[logits, moe.bias, live],
        template=[("L", l), ("S", s)],
        grid=(256, 1, 1),
        threadgroup=(256, 1, 1),
        output_shapes=[(1, l, 8), (128, l), (128,), (s,)],
        output_dtypes=[mx.float32, mx.uint32, mx.uint32, mx.uint32],
    )

    def proj(v, params, act):
        w, sc, g = params
        n, k = w.shape[1], v.shape[-1]
        fp8 = moe.mode == "mxfp8"
        row_bytes = k if fp8 else k // 2
        # Lanes per row: each reads 16 bytes a step, and none idles at the row's end.
        lanes = LANES or (8 if row_bytes % 128 == 0 else 4)
        rows = SIMDGROUPS * (32 // lanes) * RPL
        assert n % rows == 0 and row_bytes % 16 == 0
        return project(
            inputs=[v, w, sc, ONE if g is None else g, slots, counts, selected],
            template=[
                ("K", k),
                ("N", n),
                ("L", l),
                ("ACT", act),
                ("LANES", lanes),
                ("RPL", RPL),
                ("SIMDGROUPS", SIMDGROUPS),
                ("FP8", fp8),
                ("S", s),
                ("ROWS", walked),
            ],
            grid=(32 * SIMDGROUPS * (n // rows), walked, 1),
            threadgroup=(32 * SIMDGROUPS, 1, 1),
            output_shapes=[(l * 8, n // 2 if act else n)],
            output_dtypes=[mx.bfloat16],
        )[0]

    v = proj(proj(x.reshape(l, -1), moe.expand, True), moe.contract, False)
    return v, coeff


def routed(moe, x, *, return_routed=False):
    v, coeff = experts(moe, x)
    l = x.shape[1]
    if return_routed:
        return v, mx.arange(l * 8, dtype=mx.uint32), coeff
    return (
        (v.reshape(*coeff.shape, x.shape[-1]).astype(mx.float32) * coeff[..., None])
        .sum(axis=-2)
        .astype(x.dtype)
    )


def routed_fir(moe, x, prior, weight, res, live=EVERY):
    """Experts, their mixture, the causal FIR after them and the residual.

    Returns the block's output, the FIR's next history and the mixture (the
    FIR's input, which a journal keeps to rewind the history).
    """
    v, coeff = experts(moe, x, live)
    _, l, d = res.shape
    if prior is None:
        prior = mx.zeros((1, 3, d), mx.bfloat16)
    assert d % 4 == 0 and res.dtype == mx.float32
    return _fir(
        inputs=[v, coeff, prior, weight, res, live],
        template=[("DV", d // 4), ("L", l)],
        grid=(d // 4, 1, 1),
        threadgroup=(64, 1, 1),
        output_shapes=[res.shape, prior.shape, (1, l, d)],
        output_dtypes=[mx.bfloat16] * 3,
    )
