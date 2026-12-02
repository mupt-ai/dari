"""Decode speed on captured pi requests along a fixed token path.

Speculative greedy text drifts between runs (verify width changes near-ties),
which hides small speed changes. Here every run is forced along the plain
greedy continuation recorded once in REFS.json: a proposal is accepted where it
matches that path, and the next token comes from it. The forwards, proposals
and policies run for real, so the timing is the engine's.

python experiments/pi_forced.py REFS.json [--weights 4bit] BODY.json...
BODY is a chat request or a list of prompt token ids. COSTS=timed prices rounds
as the engine does, by timing them at startup; the default fixed prices make
two runs take the same rounds.
"""

import json
import os
import sys
import time
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling.runtime import Runtime
from dari_engine.protocol import prepare

refs_path, *args = sys.argv[1:]
weights = "official"
if args[0] == "--weights":
    weights, args = args[1], args[2:]
# DRAFT=<DFlash 2 snapshot directory> drafts with that model.
rt = Runtime(
    Path(os.environ["INKLING_ENGINE_SNAPSHOT"]),
    50000,
    weights,
    draft=os.environ.get("DRAFT"),
)
refs = json.loads(Path(refs_path).read_text()) if Path(refs_path).exists() else {}
# Round costs are timed at startup and steer the depth policy; fixed ones make
# every run take the same rounds, so runs differ only in speed.
if os.environ.get("COSTS", "fixed") == "fixed":
    from dari_engine.engines.inkling.speculation import Depth

    rt.depths = Depth([33.9, 40.2, 43.1, 46.0, 49.7, 52.4, 56.0, 59.4])
    rt.copy_costs = [33.3, 36.7, 39.8, 42.6, 46.0, 48.5, 51.7, 55.0, 62.6, 66.6, 74.4]
    rt.copy_costs += [
        74.2,
        80.7,
        83.6,
        86.6,
        104.6,
        114.6,
        118.4,
        122.6,
        127.4,
        128.1,
        132.4,
    ]
    rt.copy_costs += [
        135.2,
        138.6,
        145.9,
        151.1,
        149.9,
        152.8,
        155.4,
        156.5,
        158.4,
        163.2,
    ]
    rt.graded()
plan, sample = rt.plan, rt.sample
log, at = [], [0]
ref = []


def spy(cursor, token, budget, temperature, rounds, copy_):
    out = plan(cursor, token, budget, temperature, rounds, copy_)
    log.append((time.perf_counter(), rounds))
    return out


def forced_sample(logits, temperature):
    mx.eval(sample(logits, temperature)[0])
    at[0] += 1
    return mx.array(ref[at[0]]), None


def forced_verify(logits, drafted, q, temperature):
    mx.eval(sample(logits, temperature)[0])
    drafted, p = drafted.tolist(), at[0]
    accepted = 0
    while accepted < len(drafted) and drafted[accepted] == ref[p + 1 + accepted]:
        accepted += 1
    at[0] = p + accepted + 1
    return accepted, ref[at[0]]


if (
    os.environ.get("VARIANT") == "raw"
):  # Copies from the context as is, not its JSON form.
    rt.escaped = None
total = {"tokens": 0, "seconds": 0.0}
kinds = {k: [0, 0, 0, 0.0] for k in ("plain", "draft", "copy")}
for path in args:
    name = Path(path).name
    request = json.loads(Path(path).read_text())
    # A chat request, or a prompt's token ids.
    ids = request if isinstance(request, list) else rt.prompt(*prepare(request))
    if name not in refs:
        rt.depth, rt.plan, rt.sample = 0, plan, sample
        rt.cache = type(rt.cache)()
        refs[name] = []
        for token in rt.generate(ids, int(os.environ.get("N", "1500")), 0):
            refs[name].append(token)
            if token in rt.tokenizer.eos_token_ids:
                break
        Path(refs_path).write_text(json.dumps(refs))
        rt.depth = None
    # Sixteen spare tokens keep every proposal inside the path.
    ref = refs[name]
    n = len(ref) - 16
    rt.cache = type(rt.cache)()
    list(rt.generate(ids, 1, 0))
    rt.plan, rt.sample, rt.verify = spy, forced_sample, forced_verify
    at[0] = -1
    log.clear()
    gen = rt.generate(ids, n, 0)
    count = sum(1 for _ in gen)
    end = time.perf_counter()
    del rt.sample, rt.verify
    rt.plan = plan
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
        f"{name} prompt {len(ids):5} gen {count:4} {(count - 1) / seconds:6.1f} tok/s  "
        + "  ".join(
            f"{k} n={v[0]} prop={v[1]} acc={v[2]} {1000 * v[3] / max(1, v[0]):.1f}ms"
            for k, v in here.items()
            if v[0]
        ),
        flush=True,
    )
print(f"TOTAL {total['tokens']} tokens {total['tokens'] / total['seconds']:.1f} tok/s")
for k, v in kinds.items():
    if v[0]:
        print(
            f"  {k}: rounds {v[0]} proposed {v[1]} accepted {v[2]} tokens {v[0] + v[2]} time {v[3]:.1f}s  {1000 * v[3] / v[0]:.1f} ms/round  {(v[0] + v[2]) / v[3]:.1f} tok/s"
        )
