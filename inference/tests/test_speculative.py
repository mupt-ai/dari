"""Opt-in model regression: speculative decoding keeps the target's state and output."""

import os
import unittest
from pathlib import Path


@unittest.skipUnless(
    os.getenv("INKLING_ENGINE_SNAPSHOT"), "requires local model weights"
)
class Speculative(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import mlx.core as mx

        from dari_engine.engines.inkling.runtime import Runtime

        mx.set_cache_limit(512 * 1024**2)
        cls.runtime = Runtime(
            Path(os.environ["INKLING_ENGINE_SNAPSHOT"]), context_window=50_000
        )

    def cold(self):
        from dari_engine.engines.inkling.prefix_cache import PrefixCache

        self.runtime.cache = PrefixCache()

    def test_rewind_matches_a_shorter_forward(self):
        import mlx.core as mx

        from dari_engine.engines.inkling.inkling_model import rewind
        from dari_engine.engines.inkling.prefix_cache import Cursor

        model = self.runtime.model
        # Cross the 1024-token local window so the ring has wrapped.
        prompt = self.runtime.tokenizer.encode("Count: " + " one" * 1100)
        cursor = Cursor([], [{} for _ in range(48)])
        for start in range(0, len(prompt), 1024):
            model(mx.array([prompt[start : start + 1024]]), cursor.layers)
        block = mx.array([[11, 22, 33, 44, 55, 66]])
        # Compare with a batched forward of the kept rows. Batches of different
        # lengths round differently, so bound the difference by how much one
        # row's logits move between the long and the short batch.

        def journal():
            return [{"fir": {}} for _ in range(48)]

        for keep in (2, 4, 6):
            long = model(block, cursor.checkpoint().layers, journal=journal())
            short = model(
                block[:, :keep], cursor.checkpoint().layers, journal=journal()
            )
            noise = mx.abs(long[0, keep - 1] - short[0, keep - 1]).max().item()
            spec = cursor.checkpoint()
            record = journal()
            model(block, spec.layers, journal=record)
            # A client that stops mid-block rewinds twice, to fewer rows.
            rewind(spec.layers, record, block.shape[1])
            rewind(spec.layers, record, keep)
            plain = cursor.checkpoint()
            record = journal()
            model(block[:, :keep], plain.layers, journal=record)
            rewind(plain.layers, record, keep)
            self.assertEqual(spec.layers[0]["offset"], len(prompt) + keep)
            probe = mx.array([[77, 88]])
            got = model(probe, spec.layers)[0, -1]
            want = model(probe, plain.layers)[0, -1]
            self.assertLessEqual(mx.abs(got - want).max().item(), noise + 0.05, keep)
            # The same prediction, up to that noise: near-ties may swap.
            gap = (got.max() - got[want.argmax()]).item()
            self.assertLessEqual(gap, noise + 0.05, keep)

    def test_compiled_verification_matches_the_forward_it_replays(self):
        import mlx.core as mx

        from dari_engine.engines.inkling.inkling_model import rewind
        from dari_engine.engines.inkling.prefix_cache import Cursor

        model = self.runtime.model
        prompt = self.runtime.tokenizer.encode("Count: " + " one" * 1100)
        cursor = Cursor([], [{} for _ in range(48)])
        for start in range(0, len(prompt), 1024):
            model(mx.array([prompt[start : start + 1024]]), cursor.layers)
        block, probe = mx.array([[11, 22, 33, 44, 55]]), mx.array([[77, 88]])

        def arrays(layers):
            return [
                z for layer in layers for z in layer.values() if type(z) is mx.array
            ]

        plain = cursor.checkpoint()
        record = [{"fir": {}} for _ in range(48)]
        want = model(block, plain.layers, taps=True, journal=record)
        rewind(plain.layers, record, 3)
        record = [{"fir": {}} for _ in range(48)]
        after = model(probe, plain.layers, taps=True, journal=record)[0]

        spec = cursor.checkpoint()
        before = arrays(spec.layers)
        # Building verifications changes nothing until one is committed.
        dropped = model.verify(block[:, :2], spec.layers)
        logits, features, commit = model.verify(block, spec.layers)
        self.assertTrue(all(a is b for a, b in zip(before, arrays(spec.layers))))
        del dropped
        rewind(spec.layers, commit(), 3)
        self.assertEqual(spec.layers[0]["offset"], len(prompt) + 3)
        self.assertTrue(mx.array_equal(logits, want[0]).item())
        self.assertTrue(mx.array_equal(features, want[1]).item())
        # The kept rows decode on exactly as the plain forward's do, and the
        # same graph serves the next position.
        again, _, commit = model.verify(probe, spec.layers)
        commit()
        self.assertTrue(mx.array_equal(again, after).item())

    def test_greedy_output_matches_plain_decoding(self):
        runtime = self.runtime
        ids = runtime.prompt(
            [{"role": "user", "content": "List the first twenty prime numbers."}], []
        )

        def generate(depth):
            runtime.depth = depth
            self.cold()
            return list(runtime.generate(ids, 96, 0))

        plain = generate(0)
        runtime.drafted = runtime.accepted = 0
        speculative = generate(7)
        self.assertGreater(runtime.accepted, 0)
        # Batched verification and single-token decode round differently, so
        # allow a late near-tie; the prefix must agree.
        same = next(
            (i for i, (a, b) in enumerate(zip(plain, speculative)) if a != b), 96
        )
        self.assertGreaterEqual(same, 64)

    def test_stopping_mid_block_publishes_a_consistent_tip(self):
        runtime = self.runtime
        runtime.depth = 7
        ids = runtime.prompt([{"role": "user", "content": "Count to forty."}], [])
        self.cold()
        stream = runtime.generate(ids, 64, 0)
        out = [next(stream) for _ in range(5)]
        stream.close()
        tip = runtime.cache.tip
        consumed = ids + out[:-1]
        self.assertEqual(tip.tokens, consumed)
        self.assertEqual(tip.draft["offset"], len(consumed))
        self.assertEqual(tip.layers[0]["offset"], len(consumed))
        # Resuming from the tip continues exactly like a cold request.
        follow = ids + out
        warm = list(runtime.generate(follow, 8, 0))
        self.assertEqual(runtime.cached_tokens, len(consumed))
        self.cold()
        cold = list(runtime.generate(follow, 8, 0))
        self.assertEqual(warm[:4], cold[:4])

    def test_exact_cache_hit_skips_prefill(self):
        runtime = self.runtime
        runtime.depth = 0
        ids = runtime.tokenizer.encode("Count: " + " one" * 1500)
        self.cold()
        cold = list(runtime.generate(ids, 8, 0))
        retry = list(runtime.generate(ids, 8, 0))
        self.assertEqual(runtime.cached_tokens, len(ids))
        self.assertEqual(runtime.cache.prompt.layers[0]["offset"], len(ids))
        self.assertEqual(retry, cold)

    def test_new_conversation_resumes_the_shared_preamble(self):
        runtime = self.runtime
        runtime.depth = 0
        system = {"role": "system", "content": "You answer tersely. " * 200}

        def ids(question):
            return runtime.prompt([system, {"role": "user", "content": question}], [])

        self.cold()
        list(runtime.generate(ids("Name a color."), 4, 0))
        second = ids("Name a fruit.")
        warm = list(runtime.generate(second, 8, 0))
        self.assertEqual(runtime.cached_tokens, second.index(runtime.user))
        # A system prompt that differs near its end shares what precedes that.
        system["content"] += "Today is Monday."
        third = ids("Name a fruit.")
        list(runtime.generate(third, 4, 0))
        system["content"] = system["content"].replace("Monday", "Friday")
        list(runtime.generate(ids("Name a fruit."), 4, 0))
        self.assertGreater(runtime.cached_tokens, 0.9 * third.index(runtime.user))
        self.cold()
        self.assertEqual(warm, list(runtime.generate(second, 8, 0)))

    def test_long_prompt_drafts_from_all_of_it(self):
        runtime = self.runtime
        runtime.depth = 7
        ids = runtime.tokenizer.encode("Count: " + " one two three" * 3000)
        self.assertGreater(len(ids), 2 * runtime.CHUNK)
        self.cold()
        runtime.drafted = runtime.accepted = 0
        list(runtime.generate(ids, 32, 0))
        tip = runtime.cache.tip
        self.assertEqual(tip.tokens[: len(ids)], ids)
        self.assertEqual(tip.draft["offset"], len(tip.tokens))
        self.assertEqual(tip.draft["base"], 0)
        self.assertGreater(runtime.accepted, 0)

    def test_copied_rounds_match_plain_decoding(self):
        runtime = self.runtime
        text = "\n".join(f"line {i}: the quick brown fox number {i}" for i in range(60))
        ids = runtime.prompt(
            [{"role": "user", "content": f"Repeat this exactly:\n{text}"}], []
        )

        def generate(depth):
            runtime.depth = depth
            self.cold()
            return list(runtime.generate(ids, 160, 0))

        plain = generate(0)
        runtime.drafted = runtime.accepted = 0
        copied = generate(None)
        # Copies verify many rows at once; most of a verbatim repeat is accepted.
        self.assertGreater(runtime.accepted, 100)
        same = next((i for i, (a, b) in enumerate(zip(plain, copied)) if a != b), 160)
        self.assertGreaterEqual(same, 128)


if __name__ == "__main__":
    unittest.main()
