"""Wide journaled blocks: rewind to a prefix matches a plain forward of that prefix; time them."""

import time
from pathlib import Path
import mlx.core as mx
from dari_engine.engines.inkling.backend import load
from dari_engine.engines.inkling.inkling_model import rewind
from dari_engine.engines.inkling.prefix_cache import Cursor

SNAP = (
    Path.home()
    / ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195"
)
rt = load(
    SNAP, 50000, __import__("os").environ.get("DARI_INFERENCE_WEIGHTS", "official")
)
model = rt.model
prompt = rt.tokenizer.encode("Count: " + " one" * 1100)
cursor = Cursor([], [{} for _ in range(48)])
for start in range(0, len(prompt), 1024):
    mx.eval(model(mx.array([prompt[start : start + 1024]]), cursor.layers))
J = lambda: [{"fir": {}} for _ in range(48)]
for width in (8, 12, 16, 24, 32):
    block = mx.array([list(range(1000, 1000 + width))])
    for keep in (1, width // 2, width):
        spec = cursor.checkpoint()
        rec = J()
        model(block, spec.layers, journal=rec)
        rewind(spec.layers, rec, keep)
        plain = cursor.checkpoint()
        for i in range(keep):  # one row at a time: the decode path
            model(block[:, i : i + 1], plain.layers)
        probe = mx.array([[77]])
        got, want = model(probe, spec.layers), model(probe, plain.layers)
        print(
            width,
            keep,
            got.argmax().item() == want.argmax().item(),
            round(mx.abs(got - want).max().item(), 3),
            flush=True,
        )
    ts = []
    for rep in range(4):
        st = cursor.checkpoint()
        mx.eval([z for l in st.layers for z in l.values() if isinstance(z, mx.array)])
        t = time.perf_counter()
        mx.eval(model(block, st.layers, journal=J(), taps=True))
        ts.append(1000 * (time.perf_counter() - t))
    print("width", width, "ms", round(min(ts[1:]), 1), flush=True)
