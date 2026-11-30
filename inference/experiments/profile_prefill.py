import json, os, sys, time
from pathlib import Path
from dari_engine.engines.inkling.backend import load
from dari_engine.engines.inkling.runtime import Runtime

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
Runtime.DRAFT_CONTEXT = int(os.environ.get("DRAFT_CONTEXT", 4096))
rt = load(
    SNAP, 50000, __import__("os").environ.get("DARI_INFERENCE_WEIGHTS", "official")
)
for path in sys.argv[1:]:
    ids = json.loads(Path(path).read_text())
    for rep in range(2):
        rt.cache.tip = rt.cache.prompt = rt.cache.block = None
        t = time.perf_counter()
        list(rt.generate(ids, 1, 0.0))
        dt = time.perf_counter() - t
        print(
            path.split("/")[-1],
            len(ids),
            f"{dt:.2f}s {len(ids) / dt:.0f} tok/s",
            flush=True,
        )
