"""Rows times affine-quantized weights: MLX's quantized matmul against affine_rows, 48 chained calls.

python experiments/affine_rows_bench.py N K [BITS]
"""

import sys
import time

import mlx.core as mx

from dari_engine.engines.inkling.affine_rows import affine_rows

N, K = int(sys.argv[1]), int(sys.argv[2])
BITS = int(sys.argv[3]) if len(sys.argv) > 3 else 4
ws = [mx.quantize(mx.random.normal((N, K)) * 0.02, group_size=64, bits=BITS) for _ in range(12)]
mx.eval(ws)


def chain(rows, f):
    x = (mx.random.normal((1, rows, K)) * 0.1).astype(mx.bfloat16)
    mx.eval(x)
    best = 1e9
    for _ in range(6):
        y, start = x, time.perf_counter()
        outs = []
        for i in range(48):
            out = f(y, *ws[i % 12])
            outs.append(out)
            y = x + out[..., :1] * 0
        mx.eval(outs)
        best = min(best, time.perf_counter() - start)
    return 1000 * best


def qmm(x, w, s, b):
    return mx.quantized_matmul(x, w, s, b, transpose=True, group_size=64, bits=BITS)


def rows8(x, w, s, b):
    parts = [affine_rows(x[:, i : i + 8], w, s, b, BITS) for i in range(0, x.shape[1], 8)]
    return parts[0] if len(parts) == 1 else mx.concatenate(parts, axis=1)


gb = 48 * N * K * BITS / 8 / 1e9
for rows in (1, 2, 3, 4, 8, 16, 24):
    a, b = chain(rows, qmm), chain(rows, rows8)
    print(f"rows {rows:2}: quantized_matmul {a:6.1f} ms ({gb / a * 1000:5.0f} GB/s)   affine_rows {b:6.1f} ms ({gb * ((rows + 7) // 8) / b * 1000:5.0f} GB/s)")
