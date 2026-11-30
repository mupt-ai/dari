import json, sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.backend import load
from dari_engine.engines.inkling.prefix_cache import Cursor

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(
    SNAP, 50000, __import__("os").environ.get("DARI_INFERENCE_WEIGHTS", "official")
)
ids = json.loads(Path(sys.argv[1]).read_text())[:2048]
for rep in range(3):
    for taps in (False, True):
        cur = Cursor([], [{} for _ in range(48)])
        t = time.perf_counter()
        out = rt.model(mx.array([ids]), cur.layers, taps=taps)
        mx.eval(out)
        a = time.perf_counter() - t
        if taps:
            t = time.perf_counter()
            rt.draft.extend(cur.draft, out[1])
            mx.eval(cur.draft["kv"], cur.draft["feature"])
            b = time.perf_counter() - t
        else:
            b = 0
        print(
            f"taps={taps} forward {1000 * a:.0f} ms extend {1000 * b:.0f} ms",
            flush=True,
        )
