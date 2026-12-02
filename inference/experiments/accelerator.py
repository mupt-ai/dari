"""Where this Mac's GPU spends a prompt and a decode round, and what its matrix
accelerator (M5 and later) changes. Run it with nothing else on the GPU and
paste the output:

    uv run python experiments/accelerator.py

Prints the expert tile both ways (steel and register-fragment matmul2d), MLX's own
kernels beside ours, cold prefill with each tile, a prefill chunk by stage, and
the round costs the engine timed at start.
"""

import os
import time
from collections import defaultdict
from pathlib import Path

import mlx.core as mx

from dari_engine.engines.inkling import dense_rows, packed_message_gate
from dari_engine.engines.inkling import inkling_model as M
from dari_engine.engines.inkling.direct_routes import Direct
from dari_engine.engines.inkling.implicit_messages import MessageGroup
from dari_engine.engines.inkling.inkling_moe import InklingMoE
from dari_engine.engines.inkling.runtime import Runtime

SNAP = os.environ.get("INKLING_ENGINE_SNAPSHOT") or max(
    Path.home().glob(
        ".cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/*"
    ),
    key=lambda path: len(list(path.iterdir())),
)
print(mx.device_info(), "mlx", mx.__version__)
rt = Runtime(Path(SNAP), 50000, os.environ.get("WEIGHTS", "official"))
m = rt.model
chosen = Direct.matmul2d
print("expert tile chosen at start:", "matmul2d" if chosen else "steel")


def best(run, n=6):
    mx.eval(run())
    took = []
    for _ in range(n):
        start = time.perf_counter()
        mx.eval(run())
        took.append(time.perf_counter() - start)
    return 1000 * min(took)


print("\nExperts, one layer (ms; TFLOPS):")
moe = m.experts[3]
for rows in (64, 512, 2048):
    x = mx.random.normal((1, rows, 2304)).astype(mx.bfloat16)
    mx.eval(x)
    line = f"  {rows:5} rows"
    for name, flag in (("steel", False), ("matmul2d", True)):
        Direct.matmul2d = flag
        took = best(lambda x=x: moe(x))
        line += f"  {name} {took:7.2f} ({rows * 8 * 7.96e6 * 2e-9 / took:5.2f})"
    took = best(lambda x=x: InklingMoE.__call__(moe, x))
    print(
        line + f"  MLX gather_qmm {took:7.2f} ({rows * 8 * 7.96e6 * 2e-9 / took:5.2f})"
    )

print("\nDense BF16 projection, 8,600 x 2,304 (ms; TFLOPS):")
w = m.layers[3]["self_attn.all_proj.weight"]
for rows in (1, 2, 4, 8, 16, 32, 512, 2048):
    x = mx.random.normal((1, rows, 2304)).astype(mx.bfloat16)
    mx.eval(x)
    took = best(lambda x=x: x @ w.T)
    line = (
        f"  {rows:5} rows  MLX matmul {took:7.3f} ({rows * w.size * 2e-9 / took:5.2f})"
    )
    if 9 <= rows <= 32:
        took = best(lambda x=x: dense_rows.dense_rows(x, w))
        line += f"  dense_rows {took:7.3f} ({rows * w.size * 2e-9 / took:5.2f})"
    print(line)

print("\nCold prefill (tokens a second):")
for size in (512, 2048, 8192):
    ids = [1000 + (i * 7919) % 150000 for i in range(size)]
    line = f"  {size:5} tokens"
    for name, flag in (("steel", False), ("matmul2d", True)):
        Direct.matmul2d = flag
        took = []
        for _ in range(2):
            rt.cache.tip = rt.cache.prompt = rt.cache.block = rt.cache.preamble = None
            rt.previous = []
            start = time.perf_counter()
            list(rt.generate(ids, 1, 0.0))
            took.append(time.perf_counter() - start)
        line += f"  {name} {size / min(took):6.0f}"
    print(line, flush=True)

# A 2,048-token chunk after 2,048 tokens of context, each stage evaluated as it
# is built: slower in total than a real forward, but it says where the time is.
spent = defaultdict(float)


def arrays(value):
    if isinstance(value, mx.array):
        return [value]
    if isinstance(value, (list, tuple)):
        return [z for part in value for z in arrays(part)]
    return []


def staged(name, run):
    def wrapper(*args, **kwargs):
        mx.eval(arrays(args), arrays(list(kwargs.values())))
        start = time.perf_counter()
        out = run(*args, **kwargs)
        mx.eval(arrays(out))
        spent[name] += time.perf_counter() - start
        return out

    return wrapper


plain = dict(vars(m.prefill_mix))


class Mixing:
    local_input = staticmethod(staged("bank mixes", plain["local_input"]))
    post_attention = staticmethod(staged("bank mixes", plain["post_attention"]))


m.prefill_mix = Mixing
m.project_linear = staged("dense projections (MLX)", m.project_linear)
m.prefill_attention = staged("attention", m.prefill_attention)
m.local_prefill_heads = staged("key/value filters", m.local_prefill_heads)
if m.global_prefill_store is not None:
    m.global_prefill_store = staged("key/value filters", m.global_prefill_store)
M.expert_fir = staged("expert mix + filter", M.expert_fir)
packed_message_gate.fused = staged("message gates", packed_message_gate.fused)
for name in ("gate_input", "finish"):
    setattr(MessageGroup, name, staged("message gates", getattr(MessageGroup, name)))
steel_or_matmul2d = Direct.__call__
for name, flag in (("steel", False), ("matmul2d", True)):
    Direct.matmul2d = flag
    Direct.__call__ = staged("experts", steel_or_matmul2d)
    ids = [1000 + (i * 7919) % 150000 for i in range(4096)]
    for attempt in range(2):
        cache = [{} for _ in range(48)]
        mx.eval(m(mx.array([ids[:2048]]), cache))
        spent.clear()
        start = time.perf_counter()
        mx.eval(m(mx.array([ids[2048:]]), cache, taps=True))
        total = time.perf_counter() - start
    print(
        f"\nA 2,048-token chunk by stage, {name} tile ({total:.2f} s, {2048 / total:.0f} tok/s staged):"
    )
    for stage, seconds in sorted(spent.items(), key=lambda item: -item[1]):
        print(f"  {stage:26} {1000 * seconds:7.0f} ms  {100 * seconds / total:4.1f}%")
    rest = total - sum(spent.values())
    print(f"  {'everything else':26} {1000 * rest:7.0f} ms  {100 * rest / total:4.1f}%")

print("\nRound costs timed at start (ms):")
print("  verify rows 1-32, no draft:", " ".join(f"{c:.1f}" for c in rt.copy_costs))
print("  draft + verify, rows 1-8:  ", " ".join(f"{c:.1f}" for c in rt.depths.costs))
