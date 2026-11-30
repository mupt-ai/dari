"""Simulate draft-depth policies on experiments/draft_confidence.py's records.

python experiments/depth_policy.py CONF.json
"""

import json
import sys

from dari_engine.engines.inkling.speculation import Depth

VERIFY = [0, 36.0, 38.5, 43.0, 47.0, 50.0, 55.0, 61.0, 64.0]  # ms by rows, 6K context
PROPOSE, CPU, BUILD = 4.9, 1.7, 3.6


def cost(d, gated=False):
    if d == 0:
        return VERIFY[1] + CPU + (PROPOSE if gated else 0)
    return PROPOSE + VERIFY[1 + d] + CPU + (BUILD if gated else 0)


def simulate(rows, choose, gated=False, observe=None):
    p = tokens = 0
    ms = 0.0
    while p < len(rows):
        k, conf = rows[p]
        d = choose(conf)
        accepted = min(k, d)
        if observe:
            observe(d, accepted)
        ms += cost(d, gated)
        tokens += accepted + 1
        p += accepted + 1
    return 1000 * tokens / ms


def confident(tau, floor=0):
    def choose(conf):
        d, running = 0, 1.0
        for c in conf:
            running *= c
            if running < tau:
                break
            d += 1
        return max(d, floor)

    return choose


data = json.load(open(sys.argv[1]))
names = list(data) + ["ALL"]
data["ALL"] = [r for rows in data.values() for r in rows]
policies = {}
for d in (3, 5, 7):
    policies[f"fixed {d}"] = lambda rows, d=d: simulate(rows, lambda conf: d)


def adaptive(rows):
    depths = Depth([cost(d) for d in range(8)])
    last = []

    def choose(conf):
        if last:
            depths.observe(*last[-1])
        return depths.next()

    return simulate(rows, choose, observe=lambda d, a: last.append((d, a)))


policies["adaptive (now)"] = adaptive
policies["oracle"] = lambda rows: simulate(rows, lambda conf: 0)  # replaced below
for tau in (0.2, 0.3, 0.4, 0.5):
    for floor in (0, 1):
        policies[f"conf>={tau} floor {floor}"] = lambda rows, t=tau, f=floor: simulate(
            rows, confident(t, f), gated=True
        )
        policies[f"conf>={tau} floor {floor} free"] = lambda rows, t=tau, f=floor: (
            simulate(rows, confident(t, f))
        )


def oracle(rows):
    p = tokens = 0
    ms = 0.0
    while p < len(rows):
        k = rows[p][0]
        ms += cost(k)
        tokens += k + 1
        p += k + 1
    return 1000 * tokens / ms


policies["oracle"] = oracle
print(f"{'policy':28}" + "".join(f"{n[:7]:>8}" for n in names))
for name, run in policies.items():
    print(f"{name:28}" + "".join(f"{run(data[n]):8.1f}" for n in names))
