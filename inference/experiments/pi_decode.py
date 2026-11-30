"""Decode speed and round statistics on captured pi requests.

python experiments/pi_decode.py [--weights 4bit] BODY.json...
Prints per request: tokens, decode tok/s (after prefill), and per kind of round
(plain, draft, copy) its count, tokens proposed/accepted and milliseconds.
"""

import copy
import json
import os
import sys
import time
from pathlib import Path

from dari_engine.engines.inkling.runtime import Runtime
from dari_engine.protocol import prepare

args = sys.argv[1:]
weights = "official"
if args[0] == "--weights":
    weights, args = args[1], args[2:]
rt = Runtime(Path(os.environ["INKLING_ENGINE_SNAPSHOT"]), 50000, weights)
plan = rt.plan
log = []


def spy(cursor, token, budget, temperature, rounds, copy_):
    out = plan(cursor, token, budget, temperature, rounds, copy_)
    log.append((time.perf_counter(), rounds))
    return out


rt.plan = spy
total = {"tokens": 0, "seconds": 0.0}
kinds = {k: [0, 0, 0, 0.0] for k in ("plain", "draft", "copy")}
for path in args:
    request = json.loads(Path(path).read_text())
    messages, tools = prepare(copy.deepcopy(request))
    ids = rt.prompt(messages, tools)
    names = {t["function"]["name"] for t in tools}
    log.clear()
    first = None
    for _delta, _reason, count in rt.events(ids, 8192, 0, names):
        pass
    # Decode spans the first plan (right after the first token) to the end.
    end = time.perf_counter()
    if not log:
        continue
    rounds = log[-1][1]
    times = [t for t, _ in log] + [end]
    here = {k: [0, 0, 0, 0.0] for k in kinds}
    for (depth, accepted, copied), a, b in zip(rounds, times, times[1:]):
        k = "copy" if copied else "draft" if depth else "plain"
        for acc in (here[k], kinds[k]):
            acc[0] += 1
            acc[1] += depth
            acc[2] += accepted
            acc[3] += b - a
    seconds = end - times[0]
    total["tokens"] += count - 1
    total["seconds"] += seconds
    print(
        f"{Path(path).name} prompt {len(ids):5} gen {count:4} {(count - 1) / seconds:6.1f} tok/s  "
        + "  ".join(
            f"{k} n={v[0]} prop={v[1]} acc={v[2]} {1000 * v[3] / max(1, v[0]):.1f}ms/round"
            for k, v in here.items()
            if v[0]
        ),
        flush=True,
    )
print(f"TOTAL {total['tokens']} tokens {total['tokens'] / total['seconds']:.1f} tok/s")
for k, v in kinds.items():
    if v[0]:
        print(
            f"  {k}: rounds {v[0]} proposed {v[1]} accepted {v[2]} tokens {v[0] + v[2]} "
            f"time {v[3]:.1f}s  {1000 * v[3] / v[0]:.1f} ms/round  {(v[0] + v[2]) / v[3]:.1f} tok/s"
        )
