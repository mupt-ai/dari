"""A few rows times MLX affine-quantized weights, reading the weights once.

MLX's quantized matmul reads the weights once per row for a few rows, then
switches to tiles sized for many rows; from five rows up either runs at well
under the memory bandwidth of one row. Eight-row matrix tiles fit these rows,
and up to three of them still beat MLX's wide tiles.
"""

import mlx.core as mx

from .shaders import load_shader

SPLIT = 2  # Simdgroups splitting the inputs of each eight channels.


def fits(rows, w):
    """Whether eight-row tiles beat MLX inside a forward: a few rows run well
    there, as do many; a narrow matrix has too few channels to fill the GPU."""
    return 5 <= rows <= 24 and w.shape[0] >= 1024


_kernel = mx.fast.metal_kernel(
    name="inkling_affine_rows",
    input_names=["a", "w", "scales", "biases"],
    output_names=["out"],
    source=load_shader("affine_rows.metal"),
)


def affine_rows(x, w, scales, biases, bits):
    """``x @ dequantize(w).T`` for a few rows of *x*, group size 64."""
    *lead, k = x.shape
    n = w.shape[0]
    x = x.reshape(-1, k).astype(mx.bfloat16)
    assert k % (512 // bits) == 0

    def tile(rows):
        m = rows.shape[0]
        return _kernel(
            inputs=[rows, w, scales, biases],
            template=[("M", m), ("K", k), ("N", n), ("BITS", bits), ("SPLIT", SPLIT)],
            grid=(32 * SPLIT * ((n + 7) // 8), 1, 1),
            threadgroup=(32 * SPLIT, 1, 1),
            output_shapes=[(m, n)],
            output_dtypes=[mx.bfloat16],
        )[0]

    out = [tile(x[i : i + 8]) for i in range(0, x.shape[0], 8)]
    return (out[0] if len(out) == 1 else mx.concatenate(out)).reshape(*lead, n)
