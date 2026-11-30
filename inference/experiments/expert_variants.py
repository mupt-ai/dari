"""Forward time with variants of the routed expert kernel (results are wrong; timing only)."""

import json, os, sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling import routed_experts as R
from dari_engine.engines.inkling.inkling_partial_steel import headers
from dari_engine.engines.inkling.shaders import load_shader
from dari_engine.engines.inkling.runtime import Runtime

rt = Runtime(Path(os.environ["INKLING_ENGINE_SNAPSHOT"]), 50000, "official")
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip
rows_src = load_shader("routed_lanes_rows.metal")
main_src = load_shader("routed_lanes.metal")


def sub(z, old, new):
    assert old in z, old
    return z.replace(old, new)


decode = """                    float2 p[4];
                    for (uint o = 0; o < 4; o++)
                        p[o] = fp4_pair(packed[j][c] >> (4 * o));
                    v0 = float4(p[0].x, p[1].x, p[2].x, p[3].x);
                    v1 = float4(p[0].y, p[1].y, p[2].y, p[3].y);"""
assert decode in rows_src
loop_head = """    for (uint b = q * 16; b < BYTES; b += STEP) {
        uint4 packed[RPL];
        float scale[RPL][2];
        for (uint j = 0; j < RPL; j++) {
            packed[j] = *(const device uint4 *)(weights + j * BYTES + b);
            if (FP8) {
                scale[j][0] = scale[j][1] =
                    256.f * dequantize_scale<float, 32>(group[j * (K / 32) + b / 32]);
            } else {
                ushort s = *(const device ushort *)(group + j * (K / 16) + b / 8);
                scale[j][0] = 16384.f * dequantize_scale<float, 16>(uchar(s));
                scale[j][1] = 16384.f * dequantize_scale<float, 16>(uchar(s >> 8));
            }
        }
"""
assert loop_head in rows_src
ahead = """    // Read each step's weights one step early, so they arrive while the last step computes.
    uint4 ahead[RPL];
    ushort ahead_scale[RPL];
    for (uint j = 0; j < RPL; j++) {
        ahead[j] = *(const device uint4 *)(weights + j * BYTES + q * 16);
        ahead_scale[j] = FP8 ? ushort(group[j * (K / 32) + q * 16 / 32])
                             : *(const device ushort *)(group + j * (K / 16) + q * 2);
    }
    for (uint b = q * 16; b < BYTES; b += STEP) {
        uint4 packed[RPL];
        float scale[RPL][2];
        uint next = min(b + STEP, BYTES - STEP + q * 16);
        for (uint j = 0; j < RPL; j++) {
            packed[j] = ahead[j];
            ushort s = ahead_scale[j];
            ahead[j] = *(const device uint4 *)(weights + j * BYTES + next);
            ahead_scale[j] = FP8 ? ushort(group[j * (K / 32) + next / 32])
                                 : *(const device ushort *)(group + j * (K / 16) + next / 8);
            if (FP8) {
                scale[j][0] = scale[j][1] = 256.f * dequantize_scale<float, 32>(uchar(s));
            } else {
                scale[j][0] = 16384.f * dequantize_scale<float, 16>(uchar(s));
                scale[j][1] = 16384.f * dequantize_scale<float, 16>(uchar(s >> 8));
            }
        }
"""
decode = """                    float2 p[4];
                    for (uint o = 0; o < 4; o++)
                        p[o] = fp4_pair(packed[j][c] >> (4 * o));
                    v0 = float4(p[0].x, p[1].x, p[2].x, p[3].x);
                    v1 = float4(p[0].y, p[1].y, p[2].y, p[3].y);"""
assert decode in rows_src


def dec(n):
    e, m = (n >> 1) & 3, n & 1
    v = m * 0.5 if e == 0 else (1 + m / 2) * 2 ** (e - 1)
    return (-v if n & 8 else v) / 16384


table = (
    "constant float2 FP4_BYTE[256] = {"
    + ", ".join(f"float2({dec(b & 15)!r}f, {dec(b >> 4)!r}f)" for b in range(256))
    + "};\n"
)
lut = """                    uint w = packed[j][c];
                    float2 b0 = FP4_BYTE[w & 0xff], b1 = FP4_BYTE[(w >> 8) & 0xff],
                           b2 = FP4_BYTE[(w >> 16) & 0xff], b3 = FP4_BYTE[w >> 24];
                    v0 = float4(b0, b1);
                    v1 = float4(b2, b3);"""
v = sub(rows_src, decode, lut)
v = sub(v, "template <uint R, uint LANES", table + "template <uint R, uint LANES")
variants = {
    "full": (rows_src, main_src),
    "float bit patterns": (v, main_src),
    "full again": (rows_src, main_src),
}
true_project = R.project
state = {"mode": "record", "rec": {}, "i": 0, "kernel": None}


@mx.compile
def tie(r, a):
    return r + (a.reshape(-1)[:1] * 0).astype(r.dtype)


def project(**kw):
    i = state["i"]
    state["i"] += 1
    if state["mode"] == "record":
        out = true_project(**kw)
        state["rec"][state["rows"], i] = out[0]
        return out
    out = state["kernel"](**kw)
    state.setdefault("got", {})[state["rows"], i] = out[0]
    return [tie(state["rec"][state["rows"], i], out[0])]


R.project = project


def run(rows):
    ts = []
    state["rows"] = rows
    for _ in range(12):
        cur = base.checkpoint()
        mx.eval(
            [
                z
                for layer in cur.layers
                for z in layer.values()
                if isinstance(z, mx.array)
            ]
        )
        journal = [{"fir": {}} for _ in range(48)]
        state["i"] = 0
        out = rt.model(
            mx.array([ids[40 : 40 + rows]]), cur.layers, taps=True, journal=journal
        )
        s = time.perf_counter()
        mx.eval(out)
        ts.append(time.perf_counter() - s)
    ts.sort()
    return 1000 * sum(ts[:6]) / 6


ROWS = (1, 8, 16)
for r in ROWS:
    run(r)
    mx.eval(list(state["rec"].values()))
state["mode"] = "variant"
for name, (rs, ms) in variants.items():
    state["kernel"] = mx.fast.metal_kernel(
        name="rl_" + "".join(c if c.isalnum() else "_" for c in name),
        input_names=["a", "w", "sc", "gs", "slots", "counts", "experts"],
        output_names=["out"],
        header=headers + rs,
        source=ms,
    )
    run(8)
    print(
        f"{name:16}: " + "  ".join(f"{r} rows {run(r):6.2f} ms" for r in ROWS),
        flush=True,
    )

    if name == "float bit patterns":
        keys = [k for k in state["got"] if k[0] == 8][:96]
        same = all(
            mx.array_equal(state["got"][k], state["rec"][k]).item() for k in keys
        )
        worst = max(
            mx.abs(
                state["got"][k].astype(mx.float32) - state["rec"][k].astype(mx.float32)
            )
            .max()
            .item()
            for k in keys
        )
        print(
            f"   outputs identical to the shipped decode: {same} (worst diff {worst})",
            flush=True,
        )
