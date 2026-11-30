"""How many of a drafted block's tokens are worth verifying."""

import unittest

from dari_engine.engines.inkling.speculation import Sure

# A round's milliseconds by the drafts it verifies.
COSTS = [39, 40, 43, 46, 50, 53, 56, 59]


class Gauge(unittest.TestCase):
    def test_a_confident_block_is_verified_whole(self):
        self.assertEqual(Sure().depth([0.99] * 7, COSTS), 7)

    def test_verification_stops_where_the_head_turns_unsure(self):
        self.assertEqual(
            Sure().depth([0.99, 0.99, 0.99, 0.2, 0.99, 0.99, 0.99], COSTS), 3
        )
        # One more row costs little once the draft is paid for.
        self.assertEqual(Sure().depth([0.2] * 7, COSTS), 1)
        self.assertEqual(Sure().depth([0.01] * 7, COSTS), 0)

    def test_probabilities_that_overpromise_are_discounted(self):
        sure = Sure()
        self.assertEqual(sure.depth([0.9] * 7, COSTS), 7)
        for _ in range(30):  # Drafts the head gave 0.9 keep failing.
            sure.observe([0.9], 0)
        self.assertLess(sure.depth([0.9] * 7, COSTS), 3)
        # Other confidence levels keep their own record.
        self.assertEqual(sure.depth([0.999] * 7, COSTS), 7)

    def test_only_drafts_up_to_the_first_rejection_count(self):
        sure = Sure()
        sure.observe([0.9, 0.99, 0.5, 0.5], 2)
        self.assertEqual(sum(sure.seen), 3)
        self.assertEqual(sum(sure.held), 2)
