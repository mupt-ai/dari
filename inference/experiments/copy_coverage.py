"""Teacher-forced: how much of a pi response would copies propose correctly?

python experiments/copy_coverage.py BODY.json...
"""

import copy
import json
import os
import sys
from pathlib import Path

from dari_engine.engines.inkling.copy import Copy
from dari_engine.engines.inkling.runtime import Runtime
from dari_engine.protocol import prepare

rt = Runtime(Path(os.environ["INKLING_ENGINE_SNAPSHOT"]), 50000)
for path in sys.argv[1:]:
    request = json.loads(Path(path).read_text())
    ids = rt.prompt(*prepare(copy.deepcopy(request)))
    rt.depth = 0
    rt.cache = type(rt.cache)()
    ref = []
    for token in rt.generate(ids, 2000, 0.0):
        ref.append(token)
        if token in rt.tokenizer.eos_token_ids:
            break
    for label, args in (("raw", ()), ("raw+escaped", (rt.invoke, rt.escaped))):
        c = Copy(*args)
        p = rounds = covered = wasted = 0
        while p < len(ref) - 1:
            got = c.propose(ids + ref[:p], ref[p], 31)
            k = 0
            while k < len(got) and p + 1 + k < len(ref) and got[k] == ref[p + 1 + k]:
                k += 1
            if got:
                rounds += 1
                covered += k
                wasted += len(got) - k
            p += k + 1
        print(
            f"{Path(path).name} {label:12} {len(ref)} tokens: {rounds} copy rounds accept {covered} tokens ({covered / len(ref):.0%}), reject {wasted} rows"
        )
