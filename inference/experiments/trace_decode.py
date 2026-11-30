"""Decode steps for a Metal System Trace: load, prefill, wait, then 30 one-row steps."""

import json, sys, time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.backend import load

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(
    SNAP, 50000, __import__("os").environ.get("DARI_INFERENCE_WEIGHTS", "official")
)
ids = json.loads(Path(sys.argv[1]).read_text())[:1000]
gen = rt.generate(ids, 1, 0.0)
token = next(gen)
list(gen)
cur = rt.cache.tip
for _ in range(5):
    token = mx.argmax(rt.model(mx.array([[token]]), cur.layers)[0, -1]).item()
print("READY", flush=True)
pass
t = time.perf_counter()
for _ in range(30):
    token = mx.argmax(rt.model(mx.array([[token]]), cur.layers)[0, -1]).item()
print("step ms", 1000 * (time.perf_counter() - t) / 30, flush=True)
pass
