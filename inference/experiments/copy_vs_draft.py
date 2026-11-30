"""Teacher-forced: where a copy candidate exists, who is right, it or the draft head?

Per position with a candidate prints nothing; per request prints the joint
counts of (draft matched, proposals agree for, copy matched), bucketed.

python experiments/copy_vs_draft.py OUT.json BODY.json...
"""

import copy
import json
import os
import sys
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling.copy import Copy
from dari_engine.engines.inkling.runtime import Runtime
from dari_engine.protocol import prepare

rt = Runtime(Path(os.environ["INKLING_ENGINE_SNAPSHOT"]), 50000)
out = {}
for path in sys.argv[2:]:
    request = json.loads(Path(path).read_text())
    ids = rt.prompt(*prepare(copy.deepcopy(request)))
    rt.depth = 0
    rt.cache = type(rt.cache)()
    ref = []
    for token in rt.generate(ids, 2000, 0.0):
        ref.append(token)
        if token in rt.tokenizer.eos_token_ids:
            break
    rt.cache = type(rt.cache)()
    gen = rt.generate(ids, 1, 0.0)
    next(gen)
    list(gen)
    cur = rt.cache.tip
    c = Copy(rt.invoke, rt.escaped)
    rows = []
    for p in range(len(ref) - 8):
        got = c.propose(ids + ref[:p], ref[p], 31)
        state = dict(cur.draft, kv=list(cur.draft["kv"]))
        draft = rt.draft.propose(state, ref[p], 7)[0].tolist()
        want = ref[p + 1 :]

        def prefix(a, b):
            k = 0
            while k < min(len(a), len(b)) and a[k] == b[k]:
                k += 1
            return k

        rows.append([prefix(draft, want), prefix(draft, got) if got else -1, prefix(got, want) if got else -1, len(got)])
        logits, features = rt.model(mx.array([[ref[p]]]), cur.layers, taps=True)
        rt.draft.extend(cur.draft, features)
        mx.eval(cur.draft["kv"], logits)
    out[Path(path).name] = rows
    have = [r for r in rows if r[3]]
    print(f"{Path(path).name}: {len(rows)} positions, {len(have)} with a copy candidate")
    for name, pick in (
        ("agree on all 7", lambda r: r[1] == 7),
        ("disagree, draft right further", lambda r: r[1] < 7 and r[0] > r[1]),
        ("disagree, copy right further", lambda r: r[1] < 7 and r[2] > r[1]),
        ("disagree, both wrong there", lambda r: r[1] < 7 and r[0] <= r[1] and r[2] <= r[1]),
    ):
        group = [r for r in have if pick(r)]
        if group:
            print(f"   {name:30} {len(group):4}  copy matched mean {sum(r[2] for r in group) / len(group):5.1f}  draft matched mean {sum(r[0] for r in group) / len(group):.1f}")
Path(sys.argv[1]).write_text(json.dumps(out))
