"""Teacher-forced: does the draft head know which of its rows will be accepted?

For each position of a plain greedy continuation of captured pi requests,
record how many drafts match (0..7) and each row's probability of its chosen
token. Writes OUT.json for experiments/depth_policy.py.

python experiments/draft_confidence.py OUT.json BODY.json...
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
N = int(os.environ.get("N", "400"))
draft = rt.draft
out = {}
for path in sys.argv[2:]:
    request = json.loads(Path(path).read_text())
    ids = rt.prompt(*prepare(copy.deepcopy(request)))
    rt.depth = 0
    rt.cache = type(rt.cache)()
    ref = []
    for token in rt.generate(ids, N + 8, 0.0):
        ref.append(token)
        if token in rt.tokenizer.eos_token_ids:
            break
    rt.cache = type(rt.cache)()
    gen = rt.generate(ids, 1, 0.0)
    next(gen)
    list(gen)
    cur = rt.cache.tip
    rows = []
    for p in range(len(ref) - 8):
        state = dict(cur.draft, kv=list(cur.draft["kv"]))
        got, sure = draft.propose(state, ref[p], 7)
        got, k = got.tolist(), 0
        while k < 7 and got[k] == ref[p + 1 + k]:
            k += 1
        rows.append([k, [round(c, 4) for c in sure.tolist()]])
        logits, features = rt.model(mx.array([[ref[p]]]), cur.layers, taps=True)
        draft.extend(cur.draft, features)
        mx.eval(cur.draft["kv"], logits)
    out[Path(path).name] = rows
    print(
        Path(path).name,
        len(rows),
        "positions, mean prefix",
        sum(r[0] for r in rows) / len(rows),
        flush=True,
    )
Path(sys.argv[1]).write_text(json.dumps(out))
