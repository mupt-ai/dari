"""Teacher-forced: can a second draft block follow the first without the target?

At each position of a plain greedy continuation of a captured pi request, draft
block A (7 tokens). Where A matches the reference, draft block B anchored on
A's last token, with the context the target has committed so far (7 rows
short), and count how much of B matches. "ideal" is B drafted next round, with
the context complete.

python experiments/draft_chain.py BODY.json...
"""

import copy
import json
import os
import sys
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling.runtime import Runtime
from dari_engine.protocol import prepare

rt = Runtime(Path(os.environ["INKLING_ENGINE_SNAPSHOT"]), 50000)
N = int(os.environ.get("N", "300"))
for path in sys.argv[1:]:
    request = json.loads(Path(path).read_text())
    ids = rt.prompt(*prepare(copy.deepcopy(request)))
    rt.depth = 0
    rt.cache = type(rt.cache)()
    ref = []
    for token in rt.generate(ids, N + 16, 0.0):
        ref.append(token)
        if token in rt.tokenizer.eos_token_ids:
            break
    rt.cache = type(rt.cache)()
    gen = rt.generate(ids, 1, 0.0)
    next(gen)
    list(gen)
    cur = rt.cache.tip
    n = len(ref) - 15
    first = [0] * 8
    chained = [0] * 8
    ideal = [0] * 8
    states = {}
    for p in range(n):
        state = dict(cur.draft, kv=list(cur.draft["kv"]))
        a = rt.draft.propose(state, ref[p], 7)[0].tolist()
        k = 0
        while k < 7 and a[k] == ref[p + 1 + k]:
            k += 1
        first[k] += 1
        if p >= 7 and p - 7 in states:
            # Block B for the round that started 7 positions back, context complete.
            k2 = 0
            while k2 < 7 and a[k2] == ref[p + 1 + k2]:
                k2 += 1
            ideal[k2] += 1
        if k == 7:
            states[p] = True
            gap = dict(cur.draft, kv=list(cur.draft["kv"]))
            gap["offset"] += 7
            gap["base"] += 7
            b = rt.draft.propose(gap, ref[p + 7], 7)[0].tolist()
            k = 0
            while k < 7 and b[k] == ref[p + 8 + k]:
                k += 1
            chained[k] += 1
        logits, features = rt.model(mx.array([[ref[p]]]), cur.layers, taps=True)
        rt.draft.extend(cur.draft, features)
        mx.eval(cur.draft["kv"], logits)

    def mean(h):
        return sum(k * c for k, c in enumerate(h)) / max(1, sum(h))

    print(f"{Path(path).name} positions {n}")
    print(
        f"  block A prefix hist {first} mean {mean(first):.2f}; full {first[7] / n:.0%}"
    )
    print(
        f"  block B after a full A, gap context: hist {chained} mean {mean(chained):.2f}"
    )
    print(
        f"  block B after a full A, full context: hist {ideal} mean {mean(ideal):.2f}",
        flush=True,
    )
