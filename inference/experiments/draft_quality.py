"""Teacher-forced draft quality: at each position of a fixed greedy continuation,
how many of a variant's drafts match it. Independent of verify numerics, which
make speculative greedy text drift between runs.
"""

import json, os, sys
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling import draft as D
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000, os.environ.get("DARI_INFERENCE_WEIGHTS", "official"))
DEPTH, N = int(os.environ.get("DEPTH", "7")), int(os.environ.get("N", "300"))
plain = lambda s, n: mx.argpartition(-s, n - 1, axis=-1)[:, :n]
every = lambda s, n: mx.broadcast_to(mx.arange(s.shape[1]), s.shape)
eight = None


def variant(name):
    """(draft, top, candidates) for a variant name."""
    global eight
    if name == "exact":
        return rt.draft, every, D.VOCAB
    if name.startswith("vocab8-"):
        if eight is None:
            D.Draft.VOCAB_BITS = 8
            eight = D.Draft(SNAP, rt.model)
            D.Draft.VOCAB_BITS = 4
        return eight, D.top, int(name.split("-")[1])
    return rt.draft, D.top, int(name)


names = sys.argv[1:] or ["64", "1024", "exact"]
for prompt in os.environ.get("PROMPTS", "ids4k-prose.json").split(","):
    ids = json.load(open(f"experiments/engine_matrix/{prompt}"))
    rt.depth = 0  # plain decoding: the reference continuation
    gen = rt.generate(ids, N + DEPTH + 1, 0.0)
    ref = list(gen)
    rt.depth = None
    rt.cache = type(rt.cache)()
    gen = rt.generate(ids, 1, 0.0)
    assert next(gen) == ref[0]
    list(gen)
    cur = rt.cache.tip
    hits = {n: [0] * (DEPTH + 1) for n in names}
    for p in range(N):
        token = ref[p]
        want = ref[p + 1 : p + 1 + DEPTH]
        for n in names:
            draft, top, c = variant(n)
            D.top, D.Draft.CANDIDATES = top, c
            got = draft.propose(
                dict(cur.draft, kv=list(cur.draft["kv"])), token, DEPTH
            )[0].tolist()
            k = 0
            while k < DEPTH and got[k] == want[k]:
                k += 1
            hits[n][k] += 1
        logits, features = rt.model(mx.array([[token]]), cur.layers, taps=True)
        rt.draft.extend(cur.draft, features)
        mx.eval(cur.draft["kv"], logits)
    for n in names:
        h = hits[n]
        # Expected accepted drafts at each depth d: positions whose matching prefix is at least d long.
        acc = [
            sum(min(k, d) * c for k, c in enumerate(h)) / N for d in range(1, DEPTH + 1)
        ]
        print(
            f"{prompt:18s} {n:12s} mean accepted at depth 1..{DEPTH}: {' '.join(f'{a:.2f}' for a in acc)}",
            flush=True,
        )
