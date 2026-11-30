"""Nine to 32 rows times BF16 weights, reading the weights once.

MLX's matmul runs at memory bandwidth up to eight rows. Past that it costs
about half again as much, and from sixteen rows more than twice as much: its
tiles are sized for many rows. Eight-row matrix tiles keep one pass over the
weights for every width a verification block has.
"""

import mlx.core as mx

from .shaders import load_shader

SPLIT = 2  # Simdgroups splitting the inputs of each eight channels.

_kernel = mx.fast.metal_kernel(
    name="inkling_dense_rows",
    input_names=["a", "w"],
    output_names=["out"],
    source=load_shader("dense_rows.metal"),
)


def fits(x, w):
    rows = x.size // x.shape[-1]
    return (
        9 <= rows <= 32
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
