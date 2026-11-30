import time
import mlx.core as mx
from dari_engine.engines.inkling.shared_decode import decode_rows, decode

mx.random.seed(0)


def t(fn, n=200):
    for rep in range(3):
        outs = []
        s = time.perf_counter()
        for _ in range(n):
            outs.append(fn())
        mx.eval(outs)
        d = (time.perf_counter() - s) / n
    return 1000 * d


for ctx in (4096, 16384):
    for L in (1, 2, 4, 8):
        q = mx.random.normal((1, L, 24, 128)).astype(mx.bfloat16)
        rel = (mx.random.normal((1, 24, L, 1024)) * 0.1).astype(mx.bfloat16)
        sinks = mx.zeros((1, L, 24), mx.bfloat16)
        kg = mx.random.normal((1, 8, ctx, 128)).astype(mx.bfloat16)
        vg = mx.random.normal((1, 8, ctx, 128)).astype(mx.bfloat16)
        kl = mx.random.normal((1, 8, 1024, 128)).astype(mx.bfloat16)
        vl = mx.random.normal((1, 8, 1024, 128)).astype(mx.bfloat16)
        new = (
            mx.random.normal((1, 8, L, 128)).astype(mx.bfloat16),
            mx.random.normal((1, 8, L, 128)).astype(mx.bfloat16),
        )
        mx.eval(q, rel, kg, vg, kl, vl, new)
        g = t(lambda: decode_rows(q, kg, vg, rel, sinks))
        l = t(lambda: decode_rows(q, kl, vl, rel, sinks, new, ctx + L))
        sdpa = t(
            lambda: mx.fast.scaled_dot_product_attention(
                q.transpose(0, 2, 1, 3), kl, vl, scale=128**-0.5
            )
        )
        print(
            f"ctx {ctx} L={L}: rows global {g:.3f} ms, rows local {l:.3f} ms, sdpa local {sdpa:.3f} ms",
            flush=True,
        )
