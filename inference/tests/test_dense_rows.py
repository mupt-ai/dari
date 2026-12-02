"""Nine to 32 rows times BF16 weights against MLX's matmul."""

import unittest

import mlx.core as mx


@unittest.skipUnless(mx.metal.is_available(), "requires Metal")
class DenseRows(unittest.TestCase):
    def test_matches_the_matmul_at_every_width(self):
        from dari_engine.engines.inkling.dense_rows import dense_rows, fits
        from dari_engine.engines.inkling.matrix_device import matrix_accelerator

        mx.random.seed(0)
        # The second weight has a channel count no tile of eight divides.
        for n, k in ((1024, 2304), (2051, 96)):
            w = (mx.random.normal((n, k)) * 0.02).astype(mx.bfloat16)
            for rows in (9, 16, 17, 32):
                x = mx.random.normal((1, rows, k)).astype(mx.bfloat16)
                # A GPU with the matrix accelerator keeps MLX's product.
                self.assertEqual(fits(x, w), not matrix_accelerator())
                got = dense_rows(x, w).astype(mx.float32)
                exact = x.astype(mx.float32) @ w.astype(mx.float32).T
                # Both round a float sum to BF16: half a unit in the last place.
                bound = mx.abs(exact).max().item() / 256
                self.assertEqual(got.shape, (1, rows, n))
                self.assertLessEqual(mx.abs(got - exact).max().item(), bound)

    def test_other_shapes_stay_with_mlx(self):
        from dari_engine.engines.inkling.dense_rows import fits

        w = mx.zeros((1024, 2304), mx.bfloat16)
        self.assertFalse(fits(mx.zeros((1, 8, 2304), mx.bfloat16), w))
        self.assertFalse(fits(mx.zeros((1, 33, 2304), mx.bfloat16), w))
        self.assertFalse(fits(mx.zeros((1, 16, 2304), mx.float32), w))
        self.assertFalse(fits(mx.zeros((1, 16, 2304), mx.bfloat16), w[:64]))
