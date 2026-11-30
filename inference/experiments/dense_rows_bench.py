import time, sys
import mlx.core as mx
from dari_engine.engines.inkling.dense_rows import dense_rows, fits

mx.random.seed(0)
for n, k in ((8600, 2304), (2304, 3072), (1024, 2304), (20058, 2304)):
    w = (mx.random.normal((n, k)) * 0.02).astype(mx.bfloat16)
    mx.eval(w)
    for rows in (9, 12, 16, 17, 24, 31, 32):
        x = mx.random.normal((1, rows, k)).astype(mx.bfloat16)
        assert fits(x, w)
        got = dense_rows(x, w).astype(mx.float32)
        want = x.astype(mx.float32) @ w.astype(mx.float32).T
        ref = (x @ w.T).astype(mx.float32)
        e, e2 = mx.abs(got - want).max().item(), mx.abs(ref - want).max().item()
        print(
            f"N {n} K {k} rows {rows}: max err {e:.5f} (mlx bf16 matmul err {e2:.5f})"
        )
# speed, chained
ws = [(mx.random.normal((8600, 2304)) * 0.02).astype(mx.bfloat16) for _ in range(12)]
mx.eval(ws)


def chain(rows, f):
    x = (mx.random.normal((1, rows, 2304)) * 0.1).astype(mx.bfloat16)
    mx.eval(x)
    best = 1e9
    for _ in range(6):
        y, start, outs = x, time.perf_counter(), []
        for i in range(48):
            out = f(y, ws[i % 12])
            outs.append(out)
            y = x + out[..., :1] * 0
        mx.eval(outs)
        best = min(best, time.perf_counter() - start)
    return 1000 * best


gb = 48 * 8600 * 2304 * 2 / 1e9
for rows in (8, 9, 12, 16, 24, 32):
    a = chain(rows, lambda x, w: x @ w.T)
    b = chain(rows, dense_rows) if rows > 8 else float("nan")
    print(
        f"rows {rows:2}: mlx {a:6.1f} ms ({gb / a * 1000:4.0f} GB/s)  dense_rows {b:6.1f} ms ({gb / b * 1000:4.0f} GB/s)"
    )
