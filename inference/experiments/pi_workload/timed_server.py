"""The engine's server, logging each request's own prefill and decode times as JSONL.

python experiments/pi_workload/timed_server.py LOG [dari-inference arguments]

Decode runs from the first sampled token to the last, as mlx-serve's log
reports it, so the two engines compare without a client in between.
"""

import json
import sys
import time

from dari_engine import cli
from dari_engine.engines.inkling.runtime import Runtime

log = open(sys.argv.pop(1), "a")
generate, plan = Runtime.generate, Runtime.plan


def timed(self, ids, limit, temperature):
    start = time.perf_counter()
    first, count, self.rounds_seen = None, 0, []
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
        log.write(json.dumps(row) + "\n")
        log.flush()


def planned(self, cursor, token, budget, temperature, rounds, copy):
    self.rounds_seen = rounds
    return plan(self, cursor, token, budget, temperature, rounds, copy)


Runtime.generate, Runtime.plan = timed, planned
cli.main()
