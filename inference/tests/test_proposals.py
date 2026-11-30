"""Copy proposals and draft-depth choice, without model weights."""

import unittest

from dari_engine.engines.inkling.copy import Copy
from dari_engine.engines.inkling.speculation import Depth


class CopyProposals(unittest.TestCase):
    def test_copies_what_followed_a_long_match(self):
        source = list(range(100, 140))
        tokens = [1, 2, *source, 3, 4, *source[:20]]
        copy = Copy()
        self.assertEqual(copy.propose(tokens, source[20], 5), source[21:26])

    def test_ignores_short_matches(self):
        tokens = [1, 2, 3, 9, 9, 9, 9, 9, 9, 9, 9, 1, 2]
        self.assertEqual(Copy().propose(tokens, 3, 4), [])


class DepthChoice(unittest.TestCase):
    def test_deepens_when_drafts_are_accepted_and_backs_off_when_not(self):
        # Each extra row costs a fifth of a one-row round.
        depths = Depth([10 + 2 * d for d in range(8)])
        for _ in range(30):
            depths.observe(7, 7)
        self.assertGreaterEqual(depths.next(), 6)
        for _ in range(60):
            depths.observe(7, 0)
        self.assertLessEqual(depths.next(), 1)


if __name__ == "__main__":
    unittest.main()
