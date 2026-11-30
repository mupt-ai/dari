"""decode_rows against plain float32 attention on random inputs."""

import sys, time
import mlx.core as mx
from dari_engine.engines.inkling.shared_decode import decode_rows

mx.random.seed(0)


def reference(q, k, v, rel, sinks, positions, local, full):
    # q (1,L,24,128); k,v (1,8,N,128) chronological keys 0..N-1; rel (1,24,L,1024); sinks (1,L,24)
    L, n = q.shape[1], k.shape[2]
    qf = q.astype(mx.float32).transpose(0, 2, 1, 3).reshape(1, 8, 3, L, 128)
    s = (
        qf @ k.astype(mx.float32)[:, :, None].swapaxes(-1, -2)
    ) * 128**-0.5  # (1,8,3,L,N)
    idx = mx.arange(n)[None]
    pos = mx.array(positions)[:, None]
    d = pos - idx
    live = d >= 0
    if local:
        live = live & (d < 1024)
    if full:
        live = mx.ones_like(live)
    else:
        bias = mx.take_along_axis(
            rel.astype(mx.float32), mx.clip(d, 0, 1023)[None, None], axis=-1
        )
        bias = mx.where(d < 1024, bias, 0).reshape(1, 8, 3, L, n)
        s = s + bias
    s = mx.where(live, s, -mx.inf)
    sink = sinks.astype(mx.float32).transpose(0, 2, 1).reshape(1, 8, 3, L, 1)
    s = mx.concatenate([s, sink], axis=-1)
    p = mx.softmax(s, axis=-1)[..., :n]
    out = p @ v.astype(mx.float32)[:, :, None]
    return out.reshape(1, 24, L, 128).transpose(0, 2, 1, 3).reshape(1, L, 3072)


def rnd(*shape, scale=1.0):
    return (mx.random.normal(shape) * scale).astype(mx.bfloat16)


worst = 0
for L in (1, 2, 5, 8, 9, 16, 31, 32):
    for ctx in (3, 40, 700, 1024, 1500, 4107, 9000):
        q = rnd(1, L, 24, 128, scale=1.5)
        rel = rnd(1, L, 24, 1024, scale=1.0).transpose(0, 2, 1, 3)
        sinks = rnd(1, L, 24)
        # global: cache holds ctx + L keys, block included
        n = ctx + L
        kg, vg = rnd(1, 8, n + 37, 128), rnd(1, 8, n + 37, 128)
        got = decode_rows(q, kg[:, :, :n], vg[:, :, :n], rel, sinks)
        want = reference(
            q,
            kg[:, :, :n],
            vg[:, :, :n],
            rel,
            sinks,
            [ctx + r for r in range(L)],
            False,
            False,
        )
        e1 = mx.abs(got.astype(mx.float32) - want).max().item()
        # full (draft): every row sees all keys
        got = decode_rows(
            q,
            kg[:, :, :n],
            vg[:, :, :n],
            mx.zeros((1, 24, 1, 1), mx.bfloat16),
            mx.full((1, L, 24), -mx.inf, mx.bfloat16),
            full=True,
        )
        want = reference(
            q,
            kg[:, :, :n],
            vg[:, :, :n],
            rel,
            mx.full((1, L, 24), -mx.inf),
            [n - 1] * L,
            False,
            True,
        )
        e3 = mx.abs(got.astype(mx.float32) - want).max().item()
        # local: ring of earlier keys by slot, new rows separate
        hist_k, hist_v = rnd(1, 8, ctx, 128), rnd(1, 8, ctx, 128)
        nk, nv = rnd(1, 8, L, 128), rnd(1, 8, L, 128)
        ring_k, ring_v = (
            mx.zeros((1, 8, 1024, 128), mx.bfloat16),
            mx.zeros((1, 8, 1024, 128), mx.bfloat16),
        )
        keep = min(ctx, 1024)
        slots = mx.arange(ctx - keep, ctx) % 1024
        ring_k[:, :, slots] = hist_k[:, :, ctx - keep :]
        ring_v[:, :, slots] = hist_v[:, :, ctx - keep :]
        got = decode_rows(q, ring_k, ring_v, rel, sinks, (nk, nv), ctx + L)
        allk, allv = (
            mx.concatenate([hist_k, nk], axis=2),
            mx.concatenate([hist_v, nv], axis=2),
        )
        want = reference(
            q, allk, allv, rel, sinks, [ctx + r for r in range(L)], True, False
        )
        e2 = mx.abs(got.astype(mx.float32) - want).max().item()
        worst = max(worst, e1, e2, e3)
        flag = "  <<<" if max(e1, e2, e3) > 0.05 else ""
        print(
            f"L {L:2} ctx {ctx:5}: global {e1:.4f} local {e2:.4f} full {e3:.4f}{flag}",
            flush=True,
        )
print("worst", worst)
