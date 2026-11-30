"""Where a drafted round's wall time goes on a captured pi request.

python experiments/pi_round_timeline.py BODY.json
"""

import copy
import json
import os
import sys
import time
from collections import defaultdict
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling.runtime import Runtime
from dari_engine.protocol import prepare

rt = Runtime(
    Path(os.environ["INKLING_ENGINE_SNAPSHOT"]),
    50000,
    os.environ.get("WEIGHTS", "official"),
)
spent = defaultdict(float)
calls = defaultdict(int)


def timed(name, fn):
    def wrapper(*a, **k):
        start = time.perf_counter()
        out = fn(*a, **k)
        spent[name] += time.perf_counter() - start
        calls[name] += 1
        return out

    return wrapper


rows = defaultdict(lambda: [0, 0.0])
model, verify = rt.model, rt.verify
state = {}


def build(ids, *a, **k):
    state["rows"] = ids.shape[1]
    state["start"] = time.perf_counter()
    return model(ids, *a, **k)


def checked(logits, drafted, q, temperature):
    mx.eval(drafted)
    spent["wait draft"] += time.perf_counter() - state["start"]
    start = time.perf_counter()
    mx.eval(logits)
    took = time.perf_counter() - start
    spent["verify eval"] += took
    rows[state["rows"]][0] += 1
    rows[state["rows"]][1] += took
    if os.environ.get("EACH"):
        print(f"    rows {state['rows']} verify {1000 * took:.1f} ms", flush=True)
    return verify(logits, drafted, q, temperature)


rt.model = timed("build graph", build)
rt.verify = timed("verify (incl eval)", checked)
rt.settle = timed("settle", rt.settle)
rt.plan = timed("plan", rt.plan)
for path in sys.argv[1:]:
    request = json.loads(Path(path).read_text())
    messages, tools = prepare(copy.deepcopy(request))
    ids = rt.prompt(messages, tools)
    gen = rt.generate(ids, 8192, 0)
    next(gen)
    spent.clear()
    calls.clear()
    start = time.perf_counter()
    count = 1
    for token in gen:
        count += 1
        if token in rt.tokenizer.eos_token_ids:
            break
    total = time.perf_counter() - start
    print(
        f"{Path(path).name}: {count} tokens {total:.2f}s {count / total:.1f} tok/s, context {len(ids)}"
    )
    for name, s in spent.items():
        print(
            f"  {name:20} {1000 * s / max(1, calls[name] or calls['verify (incl eval)']):6.2f} ms/call x{calls[name] or calls['verify (incl eval)']}  {s / total:5.1%}"
        )
    for n in sorted(rows):
        c, s = rows[n]
        print(f"  verify eval at {n} rows: {1000 * s / c:6.1f} ms x{c}")
    rows.clear()
