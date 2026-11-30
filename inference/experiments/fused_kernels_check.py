"""Fused kernels against the op chains they replace, on random inputs."""

import mlx.core as mx
from dari_engine.engines.inkling.inkling_conv import static_fir
from dari_engine.engines.inkling.inkling_heads import normalize
from dari_engine.engines.inkling.local_head_fir import filtered
from dari_engine.engines.inkling.inkling_model import attention_gate
from dari_engine.engines.inkling.shared_decode import decode_rows

mx.random.seed(1)


def rnd(*shape, scale=1.0):
    return (mx.random.normal(shape) * scale).astype(mx.bfloat16)


for L in (3, 5, 8, 13, 32):
    proj = rnd(1, L, 8600)
    q0, r0, gate, sinks, k0, v0 = mx.split(
        proj, [3072, 3456, 6528, 6552, 7576], axis=-1
    )
    qs, rs = rnd(24, 128), rnd(24, 16)
    hk, hv = rnd(1, 3, 1024), rnd(1, 3, 1024)
    kw, vw = rnd(1024, 1, 4, scale=0.3), rnd(1024, 1, 4, scale=0.3)
    kc, hk2 = static_fir(k0, hk, kw)
    vc, hv2 = static_fir(v0, hv, vw)
    a = normalize(q0, r0, kc, vc, qs, rs)
    cache = {"self_attn.k_sconv": hk, "self_attn.v_sconv": hv}
    b = filtered(
        q0,
        r0,
        k0,
        v0,
        qs,
        rs,
        cache,
        {"self_attn.k_sconv.conv1d.weight": kw, "self_attn.v_sconv.conv1d.weight": vw},
    )
    same = [mx.array_equal(x, y).item() for x, y in zip(a, b)]
    hist = (
        mx.array_equal(cache["self_attn.k_sconv"], hk2).item()
        and mx.array_equal(cache["self_attn.v_sconv"], hv2).item()
    )
    q, r, k, v = b
    rel = rnd(1, L, 24, 1024).transpose(0, 2, 1, 3)
    ring_k, ring_v = rnd(1, 8, 1024, 128), rnd(1, 8, 1024, 128)
    plain = attention_gate(
        decode_rows(q, ring_k, ring_v, rel, sinks, (k, v), 5000 + L), gate
    )
    gated = decode_rows(q, ring_k, ring_v, rel, sinks, (k, v), 5000 + L, gate=gate)
    print(
        f"L {L:2}: fir+normalize outputs equal {same} histories {hist}; gated merge equal {mx.array_equal(plain, gated).item()} (max diff {mx.abs(plain.astype(mx.float32) - gated.astype(mx.float32)).max().item():.5f}) shapes {k.shape}"
    )
