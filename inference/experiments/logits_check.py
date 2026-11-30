"""Do a change's forwards still produce the same numbers?

python experiments/logits_check.py save REF.npz    record logits, features and draft proposals
python experiments/logits_check.py check REF.npz   compare this checkout against them

Covers a one-row step and journaled 2-, 4-, 8- and 16-row verify forwards after
a 4K-token prompt (official weights, or WEIGHTS=4bit), each followed by a
rewind to half its rows and one more step, plus a draft proposal.
"""

import json
import os
import sys
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling.inkling_model import rewind
from dari_engine.engines.inkling.runtime import Runtime

mode, ref = sys.argv[1:]
rt = Runtime(
    Path(os.environ["INKLING_ENGINE_SNAPSHOT"]),
    50000,
    os.environ.get("WEIGHTS", "official"),
)
ids = json.load(open("experiments/engine_matrix/ids4k-prose.json"))
gen = rt.generate(ids, 1, 0.0)
next(gen)
list(gen)
base = rt.cache.tip
out = {"prompt_logits": base.logits}
for rows in (1, 2, 4, 8, 16):
    cur = base.checkpoint()
    block = mx.array([ids[2000 : 2000 + rows]])
    journal = [{"fir": {}} for _ in range(48)] if rows > 1 else None
    logits, features = rt.model(block, cur.layers, taps=True, journal=journal)
    out[f"logits{rows}"], out[f"features{rows}"] = logits, features
    keep = max(1, rows // 2)
    if journal is not None:
        rewind(cur.layers, journal, keep)
    rt.draft.extend(cur.draft, features[:, :keep])
    out[f"draft{rows}"] = rt.draft.propose(cur.draft, ids[2000 + keep], 7)[0]
    out[f"next{rows}"] = rt.model(mx.array([[ids[2000 + keep]]]), cur.layers)
mx.eval(out)
if mode == "save":
    mx.savez(ref, **out)
    sys.exit(print("saved", ref))
want, worst = mx.load(ref), 0.0
for name, got in out.items():
    a, b = got.astype(mx.float32), want[name].astype(mx.float32)
    diff = mx.abs(a - b).max().item()
    same = (
        "identical"
        if mx.array_equal(got, want[name]).item()
        else f"max |diff| {diff:.4f}"
    )
    if "logits" in name or "next" in name:
        same += f", argmax agrees on {(a.argmax(-1) == b.argmax(-1)).sum().item()}/{a.shape[1]} rows"
    worst = max(worst, diff)
    print(f"{name:14} {same}")
print("IDENTICAL" if worst == 0 else f"DIFFERENT (worst {worst:.4f})")
