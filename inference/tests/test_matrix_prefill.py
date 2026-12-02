"""M5 matrix kernels: routed expert tails and query-specific relative attention."""

import unittest
from unittest.mock import patch

import mlx.core as mx

from dari_engine.engines.inkling.matrix_device import matrix_accelerator


class Architecture(unittest.TestCase):
    def test_unknown_architecture_keeps_the_fallback(self):
        for arch, expected in [
            (None, False),
            ("", False),
            ("applegpu_g16s", False),
            ("applegpu_g17s", True),
        ]:
            with (
                self.subTest(arch=arch),
                patch.object(mx, "device_info", return_value={"architecture": arch}),
            ):
                self.assertEqual(matrix_accelerator.__wrapped__(), expected)


@unittest.skipUnless(
    mx.metal.is_available() and matrix_accelerator(), "requires matrix accelerator"
)
class MatrixPrefill(unittest.TestCase):
    def test_partial_tiles_keep_route_order(self):
        from dari_engine.engines.inkling.direct_routes import Direct

        mx.random.seed(7231)
        e = object.__new__(Direct)
        e.hoist_addresses = True
        e.router = mx.random.normal((128, 64))
        e.bias = mx.zeros((128,))
        for mode, group in [("nvfp4", 16), ("mxfp8", 32)]:
            e.mode = mode

            def weights(n, k, mode=mode, group=group):
                w = (0.1 * mx.random.normal((128, n, k))).astype(mx.bfloat16)
                scale = mx.full((128,), 448.0 * 6.0) if mode == "nvfp4" else None
                packed, scales = mx.quantize(
                    w, group_size=group, bits=4 if mode == "nvfp4" else 8, mode=mode
                )
                return packed, scales, scale

            e.expand, e.contract = weights(128, 64), weights(64, 64)
            for n in (65, 513):
                with self.subTest(mode=mode, n=n):
                    x = mx.random.normal((1, n, 64)).astype(mx.bfloat16)
                    e.matmul2d = False
                    expected = e(x, return_routed=True)[0].astype(mx.float32)
                    e.matmul2d = True
                    got = e(x, return_routed=True)[0].astype(mx.float32)
                    diff = mx.abs(expected - got)
                    self.assertLessEqual(diff.max().item(), 0.03125)
                    self.assertLess(diff.mean().item(), 0.001)

    def test_sinks_and_relative_window_across_prefix(self):
        from dari_engine.engines.inkling.inkling_prefill import striped
        from dari_engine.engines.inkling.nax_attention import attention

        mx.random.seed(827)
        n, past = 35, 1020  # An unaligned tile crosses the 1,024-lag boundary.
        q, k, v, rel, sinks = [
            mx.random.normal(shape).astype(mx.bfloat16)
            for shape in (
                (1, n, 24, 128),
                (1, 8, n + past, 128),
                (1, 8, n + past, 128),
                (1, n, 24, 1024),
                (1, n, 24),
            )
        ]
        # Make a subset of query/head sinks dominate the real keys. A constant
        # per-head sink would silently produce the wrong attention on these rows.
        sinks = mx.where(sinks > 0, 10, -10).astype(mx.bfloat16)
        for local in (True, False):
            args = q, k, v, rel.transpose(0, 2, 1, 3), sinks, local
            got = attention(*args).astype(mx.float32)
            expected = striped(*args).astype(mx.float32)
            diff = mx.abs(got - expected)
            self.assertLess(diff.max().item(), 0.008)
            self.assertLess(diff.mean().item(), 0.0001)
