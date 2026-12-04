"""The engine's server, logging each request's own prefill and decode times as JSONL.

python experiments/pi_workload/timed_server.py LOG [dari-inference arguments]

DRAFT=<DFlash 2 snapshot directory> drafts with that model instead of the
checkpoint's own head.

Decode runs from the first sampled token to the last, as mlx-serve's log
reports it, so the two engines compare without a client in between.
"""

import json
import os
import sys
import time
from functools import partialmethod

from dari_engine import cli
from dari_engine.engines.inkling import backend

log = open(sys.argv.pop(1), "a")


def timed(self, ids, limit, temperature):
    generate = timed.__wrapped__
    start = time.perf_counter()
    first, count, self.rounds_seen, self.planned_at = None, 0, [], []
    try:
        for token in generate(self, ids, limit, temperature):
            first = first or time.perf_counter()
            count += 1
            yield token
    finally:
        end = time.perf_counter()
        row = dict(prompt=len(ids), cached=self.cached_tokens, gen=count)
        row.update(prefill=(first or end) - start, decode=end - (first or end))
        row["rounds"] = self.rounds_seen
        # When each round was planned, in ms from the request's start.
        row["planned"] = [round(1000 * (t - start), 1) for t in self.planned_at]
        log.write(json.dumps(row) + "\n")
        log.flush()


def planned(self, cursor, token, budget, temperature, rounds, *rest):
    self.rounds_seen = rounds
    self.planned_at.append(time.perf_counter())
    plan = planned.__wrapped__
    return plan(self, cursor, token, budget, temperature, rounds, *rest)


load = backend.load


def hooked(*args):
    # The engine loads, and so imports its modules, on its own thread: MLX
    # streams belong to the thread that made them.
    from dari_engine.engines.inkling.runtime import Runtime

    if not hasattr(Runtime.generate, "__wrapped__"):
        timed.__wrapped__, planned.__wrapped__ = Runtime.generate, Runtime.plan
        Runtime.generate, Runtime.plan = timed, planned
        if os.environ.get("DRAFT"):
            Runtime.__init__ = partialmethod(Runtime.__init__, draft=os.environ["DRAFT"])
    return load(*args)


backend.load = hooked
cli.main()
