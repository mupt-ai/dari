"""Draft-head acceptance and speed at fixed depths, without copy proposals.

Run from inference/: .venv/bin/python -m experiments.profile_accept IDS.json BITS VOCAB_BITS CANDIDATES
"""

import json
import sys
import time
from pathlib import Path

from dari_engine.engines.inkling import copy as copy_module
from dari_engine.engines.inkling.backend import load
from dari_engine.engines.inkling.draft import Draft

SNAP = Path.home() / (
    ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/"
    "snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
from dari_engine.engines.inkling.runtime import Runtime
import os

ids = json.loads(Path(sys.argv[1]).read_text())
Draft.BITS, Draft.VOCAB_BITS, Draft.CANDIDATES = map(int, sys.argv[2:5])
if not os.environ.get("COPY"):
    copy_module.Copy.propose = lambda self, tokens, token, depth: []
rt = load(
    SNAP, 50000, __import__("os").environ.get("DARI_INFERENCE_WEIGHTS", "official")
)
gen = rt.generate(ids, 1, 0.0)
first = next(gen)
list(gen)
base = rt.cache.tip.checkpoint()
captured = {}
plan = rt.plan


def spy(cursor, token, budget, temperature, rounds, copy):
    captured["rounds"] = rounds
    return plan(cursor, token, budget, temperature, rounds, copy)


rt.plan = spy
FORWARD = {1: 24.3, 2: 35.3, 3: 41.5, 4: 48.2, 5: 57, 6: 66, 7: 75, 8: 83.9}


def modeled(rounds, n):
    ms = 0.0
    for depth, accepted, copied in rounds:
        ms += rt.copy_costs[depth] if copied else rt.depths.costs[depth]
    return 1000 * n / ms


for depth in [
    int(d) if d != "None" else None
    for d in os.environ.get("DEPTHS", "0 1 2 3 4 7 None").split()
]:
    rt.depth = depth
    rt.depths = type(rt.depths)(rt.depths.costs)
    if os.environ.get("COPYDEPTH"):
        fixed = None
        fixed.next = lambda: int(os.environ["COPYDEPTH"])
        rt.depths.fork = lambda: fixed
    rt.drafted = rt.accepted = 0
    rt.cache.tip = base.checkpoint()
    t = time.perf_counter()
    out = list(rt.generate(ids + [first], int(os.environ.get("NTOK", 200)), 0.0))
    dt = time.perf_counter() - t
    if depth == 0 and os.environ.get("SHOW"):
        print(repr(rt.tokenizer.decode(out)))
    rounds = captured.pop("rounds", [])
    model = modeled(rounds, len(out)) if rounds else 1000 / rt.depths.costs[0]
    copies = sum(r[2] for r in rounds)
    if os.environ.get("SHOWROUNDS"):
        print([(d, a, "c" if c else "d") for d, a, c in rounds])
    print(
        f"depth {depth}: {len(out) / dt:.1f} tok/s measured, {model:.1f} modeled, rounds {len(rounds)} (copy {copies}), accepted/drafted {rt.accepted}/{rt.drafted}",
        flush=True,
    )
