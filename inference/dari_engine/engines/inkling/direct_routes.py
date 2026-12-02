"""Read routed input tiles from original tokens and scatter contracted rows on store.

This avoids materializing eight copies of the normalized input and restores
logical route order before FIR. No routes change. Input rows remain in token order until loaded into threadgroup memory.
"""

import time
from functools import lru_cache

import mlx.core as mx

from .inkling_adaptive_tiles import adaptive
from .inkling_group_routes import _hist, _scatter
from .inkling_partial_steel import prefix, tile_body
from .inkling_prefill_moe import PrefillMoE
from .inkling_top8 import top8
from .matrix_device import matrix_accelerator
from .mlx_headers import expert_headers
from .shaders import load_shader


@lru_cache(None)
def program(mode, hoist=False):
    src = tile_body(mode, direct=True, hoist=hoist)
    layout = prefix + load_shader("expert_split_tail.metal")
    return adaptive(
        src,
        name=f"inkling_route_io_{mode}_{int(hoist)}",
        tile_prefix=layout,
        simds=4,
    )


@lru_cache(None)
def sparse_program(mode):
    # A SIMD group consumes packed weights directly; no expanded weight cache.
    body = (
        load_shader("expert_sparse_groups.metal")
        .replace("SPARSE_FP8", "true" if mode == "mxfp8" else "false")
        .replace("SPARSE_STORE", load_shader("expert_nax_store.metal"))
    )
    return mx.fast.metal_kernel(
        name=f"inkling_sparse_io_{mode}",
        input_names=["a", "b", "sc", "gs", "starts", "base", "experts", "hot"],
        output_names=["y"],
        header=expert_headers(nax=True),
        source=prefix + body,
    )


class Direct(PrefillMoE):
    hoist_addresses = False
    # Runtime.warm benchmarks the matrix accelerator against the steel fallback.
    matmul2d = False

    def calibrate(self, rows=1024):
        """Keep whichever tile this GPU runs faster, for every layer's prefill.

        Only GPUs with the accelerator (generation 17, the M5's, and later)
        have two to choose from; the others keep the steel tile untimed.
        """
        if not matrix_accelerator():
            return
        x = mx.sin(mx.arange(rows * self.router.shape[1])).astype(mx.bfloat16)
        x = x.reshape(1, rows, -1)

        def seconds(matmul2d):
            Direct.matmul2d = matmul2d
            mx.eval(self(x))  # Compiled before it is timed.
            start = time.perf_counter()
            mx.eval(self(x))
            return time.perf_counter() - start

        Direct.matmul2d = min(seconds(True) for _ in range(3)) < min(
            seconds(False) for _ in range(3)
        )

    @staticmethod
    def plan(ids):
        n = ids.size
        b = (n + 255) // 256
        kw = {"threadgroup": (256, 1, 1)}
        counts = _hist(
            inputs=[ids],
            grid=(256 * b, 1, 1),
            output_shapes=[(128 * b,)],
            output_dtypes=[mx.uint32],
            **kw,
        )[0]
        ends = mx.cumsum(counts)
        order, _, _ = _scatter(
            inputs=[ids, ends, counts],
            grid=(256 * b, 128, 1),
            output_shapes=[(n,)] * 3,
            output_dtypes=[mx.uint32] * 3,
            **kw,
        )
        starts = mx.concatenate([mx.zeros((1,), ends.dtype), ends[b - 1 :: b]])
        return starts, order

    def __call__(self, x, *, return_routed=False):
        # On the matrix accelerator every prompt chunk (they are at most 2,048
        # rows) takes the tiles that feed its fragments straight from the
        # packed weights: 32 rows with 16-row tails, where the staged tile's
        # smallest is 32 and a tool result leaves most experts a dozen rows.
        # Measured on an M5 Pro, same logits: a cold 512-token prompt 360 ->
        # 304 ms, 2,048 tokens 1,135 -> 1,053, 420 new tokens of a coding
        # agent's turn 392 -> 333. Decode, other GPUs and anything longer keep
        # the steel tile.
        sparse = self.matmul2d and 33 <= x.shape[1] <= 2048
        if x.shape[1] < 64 and not sparse:
            return super().__call__(x, return_routed=return_routed)
        ids, coeff = top8(x.astype(mx.float32) @ self.router.T, self.bias)
        n = ids.size
        starts, order = self.plan(ids)
        count = starts[1:] - starts[:-1]
        if sparse:
            bm = 32
            tiles = (count + bm - 1) // bm
            # Sum of 128 rounded-up tile counts, bounded without a host wait.
            nt = (n + bm - 1) // bm + 127
        else:
            bm = 64
            tail = count % 64
            tiles = (count + 63) // 64 + (
                ((tail > 32) & (tail <= 48)) | ((tail > 16) & (tail <= 24))
            ).astype(count.dtype)
            nt = (n + 63) // 64 + 255
        stop = mx.cumsum(tiles)
        expert = mx.searchsorted(stop, mx.arange(nt, dtype=stop.dtype), side="right")

        def project(a, params, act):
            bn, bk, wm, wn = 64, 32, 2, 2
            w, s, g = params
            width = w.shape[1]
            k = a.shape[-1]
            if sparse:
                wm, wn = 1, 2
                kernel = sparse_program(self.mode)
            else:
                kernel = program(self.mode, self.hoist_addresses)
            return kernel(
                inputs=[
                    a,
                    w,
                    s,
                    g if g is not None else mx.ones((128,), mx.float32),
                    starts,
                    stop - tiles,
                    expert,
                    order,
                ],
                template=[
                    ("K", k),
                    ("N", width),
                    ("E", 128),
                    ("BM", bm),
                    ("BN", bn),
                    ("BK", bk),
                    ("WM", wm),
                    ("WN", wn),
                    ("ACT", act),
                    ("CAP", 0),
                    ("HOT", 0),
                ],
                grid=(32 * wm * wn * width // bn, nt, 1),
                threadgroup=(32 * wm * wn, 1, 1),
                output_shapes=[(n, 1, width // 2 if act else width)],
                output_dtypes=[mx.bfloat16],
            )[0]

        out = project(project(x, self.expand, True), self.contract, False).squeeze(-2)
        if return_routed:
            return out, mx.arange(n, dtype=mx.uint32), coeff
        return (
            (out.reshape(*ids.shape, -1).astype(mx.float32) * coeff[..., None])
            .sum(axis=-2)
            .astype(x.dtype)
        )
