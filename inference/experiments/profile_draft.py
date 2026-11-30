"""Time the pieces of one draft proposal at a 4K context (synchronizing between pieces)."""

import json, os, sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling import draft as D
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000, os.environ.get("DARI_INFERENCE_WEIGHTS", "official"))
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
gen = rt.generate(ids, 1, 0.0)
tok = next(gen)
list(gen)
st = rt.cache.tip.draft
d = rt.draft
marks = {}
orig_apply = D.apply


def staged(state, token, depth):
    """Draft.propose with a sync after the layers, the head and the chain."""
    t = time.perf_counter()
    position = state["offset"]
    x = mx.concatenate(
        [
            d.target.embed(mx.array([[token]])),
            mx.broadcast_to(d.mask, (1, d.BLOCK - 1, D.WIDTH)),
        ],
        axis=1,
    )
    for i, layer in enumerate(d.layers):
        h = D.norm(x, layer["input"])
        q, k, v = mx.split(
            D.apply(h, layer["qkv"]), [D.HEADS * D.HEAD_DIM, 4096], axis=-1
        )
        q = D.rope(D.heads(q, D.HEADS, layer["q_norm"]), position)
        k = D.rope(D.heads(k, D.KV_HEADS, layer["k_norm"]), position)
        v = D.heads(v, D.KV_HEADS)
        if i in d.local:
            ck, cv = state["kv"][i]
            k, v = mx.concatenate([ck, k], axis=2), mx.concatenate([cv, v], axis=2)
            a = mx.fast.scaled_dot_product_attention(q, k, v, scale=D.HEAD_DIM**-0.5)
            a = a.transpose(0, 2, 1, 3).reshape(1, d.BLOCK, D.HEADS * D.HEAD_DIM)
        else:
            at = position - state["base"]
            k, v, state["kv"][i] = D.append(state["kv"][i], k, v, at)
            a = D.decode_rows(
                q.transpose(0, 2, 1, 3), k, v, D.NO_BIAS, D.NO_SINK, full=True
            )
        x = D.residual(x, D.apply(a, layer["o"]))
        g, u = mx.split(D.apply(D.norm(x, layer["post"]), layer["gate_up"]), 2, axis=-1)
        x = D.residual(x, D.apply(g * mx.sigmoid(g) * u, layer["down"]))
        if os.environ.get("PER_LAYER"):
            mx.eval(x)
            marks[f"layer{i}"] = time.perf_counter()
    mx.eval(x)
    marks["layers"] = time.perf_counter()
    rows = D.norm(x[:, 1 : depth + 1], d.norm)[0]
    base = D.apply(rows, d.vocabulary) + d.folded_bias
    mx.eval(base)
    marks["head"] = time.perf_counter()
    candidates = D.top(base, d.CANDIDATES)
    base = mx.take_along_axis(base, candidates, axis=-1).astype(mx.float32)
    mx.eval(base, candidates)
    marks["argpartition"] = time.perf_counter()
    weight, bias = d.static
    context = mx.concatenate(
        [rows, mx.broadcast_to(state["feature"], rows.shape)], axis=-1
    )
    context = context.astype(mx.float32) @ weight + bias
    out = d.greedy(mx.array([token]), context, base, candidates)[0]
    mx.eval(out)
    marks["chain"] = time.perf_counter()
    prev, res = t, {}
    for k, v in marks.items():
        res[k] = 1000 * (v - prev)
        prev = v
    res["total"] = 1000 * (prev - t)
    return res


for depth in (1, 3, 7):
    rows = []
    for rep in range(20):
        rows.append(staged(dict(st, kv=list(st["kv"])), tok, depth))
    rows = rows[5:]
    print(
        depth,
        {k: round(sorted(r[k] for r in rows)[len(rows) // 2], 2) for k in rows[0]},
        flush=True,
    )
    ts = []
    for rep in range(20):
        t = time.perf_counter()
        o, _ = d.propose(dict(st, kv=list(st["kv"])), tok, depth)
        mx.eval(o)
        ts.append(1000 * (time.perf_counter() - t))
    print("   unsynced propose", round(sorted(ts)[10], 2), flush=True)
