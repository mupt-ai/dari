"""Nine to 32 rows times BF16 weights, reading the weights once.

MLX's matmul runs at memory bandwidth up to eight rows. Past that it costs
about half again as much, and from sixteen rows more than twice as much: its
tiles are sized for many rows. Eight-row matrix tiles keep one pass over the
weights for every width a verification block has. A GPU with the matrix
accelerator runs MLX's product there, as fast at sixteen rows and twice as
fast at 32, so it keeps MLX's.
"""

import mlx.core as mx

from .matrix_device import matrix_accelerator
from .shaders import load_shader

SPLIT = 2  # Simdgroups splitting the inputs of each eight channels.

_kernel = mx.fast.metal_kernel(
    name="inkling_dense_rows",
    input_names=["a", "w"],
    output_names=["out"],
    source=load_shader("dense_rows.metal"),
)


def fits(x, w):
    """Whether this kernel beats MLX's product, which the accelerator runs."""
    rows = x.size // x.shape[-1]
    return (
        not matrix_accelerator()
        and 9 <= rows <= 32
        and x.dtype == w.dtype == mx.bfloat16
        and w.shape[0] >= 1024
        and w.shape[1] % 32 == 0
    )


def dense_rows(x, w):
    """``x @ w.T`` for nine to 32 rows of *x*."""
    *lead, k = x.shape
    n = w.shape[0]
    x = x.reshape(-1, k)
    return _kernel(
        inputs=[x, w],
        template=[("M", x.shape[0]), ("K", k), ("N", n), ("SPLIT", SPLIT)],
        grid=(32 * SPLIT * ((n + 7) // 8), 1, 1),
        threadgroup=(32 * SPLIT, 1, 1),
        output_shapes=[(x.shape[0], n)],
        output_dtypes=[mx.bfloat16],
    )[0].reshape(*lead, n)


_live = mx.fast.metal_kernel(
    name="inkling_live_rows",
    input_names=["x", "w", "live"],
    output_names=["out"],
    source=load_shader("live_rows.metal"),
)


def gated(x, w):
    """Whether ``live_rows`` computes this product. It does for every width
    a drafted block has, with the same arithmetic at each: a row's bits then
    do not depend on how many rows its block has."""
    return (
        x.ndim == 3
        and 2 <= x.shape[1] <= 10
        and x.dtype == w.dtype == mx.bfloat16
        and w.shape[1] % 4 == 0
        and w.shape[0] > 64
    )


def live_rows(x, w, live):
    """``x @ w.T`` for a verification block's rows, as MLX computes it for
    eight (so the same bits there), with the rows past ``live[0]`` left zero
    and never computed."""
    _, m, k = x.shape
    n = w.shape[0]
    vecs = (m + 1) // 2
    # MLX's layout for eight rows: sixteen lanes a row, two chunks of rows
    # side by side, or one after the other on a matrix as tall as the head.
    return _live(
        inputs=[x, w, live],
        template=[("M", m), ("K", k), ("N", n), ("VECS", vecs), ("LANES", 16)],
        grid=(32 * (1 if n >= 65536 else -(-m // vecs)), 2 * ((n + 3) // 4), 1),
        threadgroup=(32, 2, 1),
        output_shapes=[(1, m, n)],
        output_dtypes=[mx.bfloat16],
    )[0]
