"""Speculative sampling keeps the target's distribution, whatever the draft."""

import unittest

import mlx.core as mx
import numpy as np

from dari_engine.engines.inkling.runtime import Runtime

SOFTCAP = 30.0
TRIALS = 6000


def target(logits, temperature):
    scores = np.tanh(logits / SOFTCAP) * SOFTCAP / temperature
    p = np.exp(scores - scores.max(-1, keepdims=True))
    return p / p.sum(-1, keepdims=True)


class Sampling(unittest.TestCase):
    def setUp(self):
        self.runtime = Runtime.__new__(Runtime)
        self.runtime.softcap = SOFTCAP
        rng = np.random.default_rng(7)
        # Two drafted rows and the row after them, over eight tokens.
        self.logits = rng.normal(0, 2, (3, 8)).astype(np.float32)
        # Each row's draft knows four candidates, and is often wrong.
        self.candidates = np.array([[0, 2, 5, 7], [1, 2, 3, 4]], np.int32)
        self.q = rng.dirichlet(np.ones(4) * 0.5, 2).astype(np.float32)
        self.rng = rng

    def first(self, temperature, live=None, copied=None):
        """The distribution of the first token a round yields: the first
        draft when it holds, else the token that replaces it."""
        counts = np.zeros(8)
        logits = mx.array(self.logits[None])
        for _ in range(TRIALS):
            if copied is None:
                picks = [self.rng.choice(4, p=row) for row in self.q]
                drafted = self.candidates[[0, 1], picks]
                chances = self.q[[0, 1], picks]
                q = (
                    mx.array(chances),
                    (mx.array(self.candidates), mx.array(self.q)),
                )
            else:
                drafted, q = np.array(copied, np.int32), None
            held, following = self.runtime.accept(
                logits, mx.array(drafted), q, temperature, live
            )
            counts[drafted[0] if held.item() else following.item()] += 1
        return counts / TRIALS

    def assertFollows(self, seen, expected):
        # Six thousand draws put each frequency within about 0.02 of its
        # probability at three standard deviations.
        self.assertLess(np.abs(seen - expected).max(), 0.025, (seen, expected))

    def test_drawn_drafts_keep_the_target_distribution(self):
        for temperature in (1.0, 0.7):
            expected = target(self.logits[0], temperature)
            self.assertFollows(self.first(temperature), expected)

    def test_copied_drafts_keep_the_target_distribution(self):
        expected = target(self.logits[0], 1.0)
        self.assertFollows(self.first(1.0, copied=[3, 6]), expected)

    def test_a_round_that_verifies_no_draft_samples_the_target(self):
        # One live row: the token that follows comes from p, the draft untested.
        logits = mx.array(self.logits[None])
        drafted = mx.array([5, 2], mx.int32)
        q = (mx.array([1.0, 1.0]), (mx.array(self.candidates), mx.array(self.q)))
        counts = np.zeros(8)
        for _ in range(TRIALS):
            held, following = self.runtime.accept(
                logits, drafted, q, 1.0, mx.array([1], mx.uint32)
            )
            self.assertEqual(held.item(), 0)
            counts[following.item()] += 1
        self.assertFollows(counts / TRIALS, target(self.logits[0], 1.0))


if __name__ == "__main__":
    unittest.main()
