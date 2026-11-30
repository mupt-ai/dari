"""Teacher-forced next-token agreement between weight modes on fixed text.

Run once per mode (DARI_INFERENCE_WEIGHTS=official|4bit) with an output path, then
compare: python -m experiments.weights_agreement compare A.npz B.npz
"""

import json, os, sys
from pathlib import Path
import numpy as np
import mlx.core as mx

if sys.argv[1] == "compare":
    a, b = np.load(sys.argv[2]), np.load(sys.argv[3])
    top = (a["top"] == b["top"]).mean()
    print(
        f"positions {len(a['top'])}, top-1 agreement {top:.4f}, "
        f"target NLL {-a['target'].mean():.4f} vs {-b['target'].mean():.4f}"
    )
    raise SystemExit

from dari_engine.engines.inkling.backend import load
from dari_engine.engines.inkling.prefix_cache import Cursor

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(SNAP, 50000, os.environ.get("DARI_INFERENCE_WEIGHTS", "official"))
texts = [Path(p).read_text() for p in sys.argv[2:]]
tops, targets = [], []
for text in texts:
    ids = rt.tokenizer.encode(text, add_special_tokens=False)[:2048]
    cur = Cursor([], [{} for _ in range(48)])
    rt.model(mx.array([ids[:1024]]), cur.layers)
    for start in range(1024, len(ids) - 1, 32):
        block = ids[start : start + 32]
        logits = rt.model(
            mx.array([block]), cur.layers, journal=[{"fir": {}} for _ in range(48)]
        )[0]
        scores = mx.tanh(logits.astype(mx.float32) / rt.softcap) * rt.softcap
        lp = scores - mx.logsumexp(scores, axis=-1, keepdims=True)
        nxt = ids[start + 1 : start + 1 + len(block)]
        lp = lp[: len(nxt)]
        mx.eval(lp)
        tops.append(np.array(mx.argmax(lp, axis=-1)))
        targets.append(
            np.array(mx.take_along_axis(lp, mx.array(nxt)[:, None], axis=-1)[:, 0])
        )
np.savez(sys.argv[1], top=np.concatenate(tops), target=np.concatenate(targets))
print("saved", sum(len(t) for t in tops))
