"""How many of a drafted block's tokens are worth verifying."""

import unittest

import mlx.core as mx

from dari_engine.engines.inkling.speculation import Sure

# A round's milliseconds by the drafts it verifies.
COSTS = [39, 40, 43, 46, 50, 53, 56, 59]


def depth(sure, probabilities):
    """The drafts a round verifies of a block the head gave *probabilities*."""
    return sure.live(mx.array(probabilities), COSTS).item() - 1


class Gauge(unittest.TestCase):
    def test_a_confident_block_is_verified_whole(self):
        self.assertEqual(depth(Sure(), [0.99] * 7), 7)

    def test_verification_stops_where_the_head_turns_unsure(self):
        self.assertEqual(depth(Sure(), [0.99, 0.99, 0.99, 0.2, 0.99, 0.99, 0.99]), 3)
        # One more row costs little once the draft is paid for.
        self.assertEqual(depth(Sure(), [0.2] * 7), 1)
        self.assertEqual(depth(Sure(), [0.01] * 7), 0)

    def test_probabilities_that_overpromise_are_discounted(self):
        sure = Sure()
        self.assertEqual(depth(sure, [0.92] * 7), 7)
        for _ in range(30):  # Drafts the head gave 0.92 keep failing.
            sure.observe([0.92], 0)
        self.assertLess(depth(sure, [0.92] * 7), 3)
        # Other confidence levels keep their own record.
        self.assertEqual(depth(sure, [0.999] * 7), 7)

    def test_a_sampled_draft_is_tested_by_the_drafts_before_it(self):
        def sampled(probabilities, costs=COSTS):
            return Sure().live(mx.array(probabilities), costs, True).item() - 1

        self.assertEqual(sampled([0.99] * 7), 7)
        self.assertEqual(sampled([0.01] * 7), 0)
        # Whether the fourth draft is tested follows from the drafts up to
        # it: what the drafts after it say, which depend on its draw, changes
        # nothing.
        for fourth in (0.2, 0.4):
            tested = {
                sampled([0.99, 0.99, 0.99, fourth, *[later] * 3]) >= 4
                for later in (0.99, 0.01)
            }
            self.assertEqual(len(tested), 1, fourth)
        # A first row dearer than the ones after it does not stop a block
        # that pays further on.
        steep = [39, 80, 81, 82, 83, 84, 85, 86]
        self.assertGreater(sampled([0.9] * 7, steep), 3)

    def test_only_drafts_up_to_the_first_rejection_count(self):
        sure = Sure()
        sure.observe([0.9, 0.99, 0.5, 0.5], 2)
        self.assertEqual(sum(sure.seen), 3)
        self.assertEqual(sum(sure.held), 2)
