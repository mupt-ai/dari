"""Draft acceptance at a fixed depth (no copying), greedy, for draft variants.

Each argv statement runs before a generation; Draft variants that change
weights rebuild the draft head with `redraft()`.
"""

import json, os, sys
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling import draft as D
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000, os.environ.get("DARI_INFERENCE_WEIGHTS", "official"))


def redraft():
    rt.draft = D.Draft(SNAP, rt.model)


depth = int(os.environ.get("DEPTH", "3"))
rt.depth = depth
for v in sys.argv[1:]:
    exec(v)
    for name in os.environ.get("PROMPTS", "ids4k-prose.json").split(","):
        ids = json.load(open(f"experiments/engine_matrix/{name}"))
        rt.drafted = rt.accepted = 0
        rt.cache = type(rt.cache)()
        out = list(rt.generate(ids, 384, 0.0))
        n = len(out)
        print(
            "   text:",
            repr(rt.tokenizer.decode(out[:12])),
            "... hash",
            hash(tuple(out)) % 10**6,
            flush=True,
        )
        rounds = rt.drafted // depth
        print(
            f"{v[:60]:60s} {name:18s} accepted {rt.accepted / rt.drafted:.3f}  tokens/round {(rt.accepted + rounds) / rounds:.2f}",
            flush=True,
        )
