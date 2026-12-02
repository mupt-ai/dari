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

    @classmethod
    def tearDownClass(cls):
        # One engine in memory at a time: the weights are 19 GiB, and the
        # other model test builds its own.
        import mlx.core as mx

        del cls.runtime
        mx.clear_cache()

    def cold(self):
        from dari_engine.engines.inkling.prefix_cache import PrefixCache

        self.runtime.cache = PrefixCache()

    def drafts_only(self):
        """No copied rounds: their blocks are wider and round differently."""
        runtime = type(self.runtime)
        self.addCleanup(setattr, runtime, "COPY", runtime.COPY)
        runtime.COPY = 0

    def test_a_proven_pick_is_the_whole_head_argmax(self):
        import mlx.core as mx

        from dari_engine.engines.inkling.inkling_model import VOCABULARY

        model = self.runtime.model
        ids = self.runtime.tokenizer.encode("The quick brown fox. " * 30)[:96]
        _, features = model(mx.array([ids]), [{} for _ in range(48)], taps=True)
        head = model.w["lm_head.weight"][:VOCABULARY]
        # A row that scores every token alike rules none of them out.
        level = mx.zeros((1, 2304), mx.bfloat16)
        h = mx.concatenate([features[0, :, -2304:], level])
        choice, proven = model.pick(h)
        scores = [
            h.astype(mx.float32) @ head[at : at + 16384].astype(mx.float32).T
            for at in range(0, VOCABULARY, 16384)
        ]
        largest = mx.argmax(mx.concatenate(scores, axis=1), axis=1)
        choice, proven, largest = choice.tolist(), proven.tolist(), largest.tolist()
        for row, sure in enumerate(proven):
            if sure:
                self.assertEqual(choice[row], largest[row])
        self.assertGreater(sum(proven[:-1]), 0.9 * len(ids))
        self.assertFalse(proven[-1])
        self.assertEqual(model.largest(h[5]), largest[5])

    def test_rewind_leaves_only_the_kept_rows(self):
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

        def journal():
            return [{"fir": {}} for _ in range(48)]

        probe = mx.array([[77, 88]])
        for keep in (2, 4, 6):
            spec = cursor.checkpoint()
            record = journal()
            model(block, spec.layers, journal=record)
            # A client that stops mid-block rewinds twice, to fewer rows.
            rewind(spec.layers, record, block.shape[1])
            rewind(spec.layers, record, keep)
            self.assertEqual(spec.layers[0]["offset"], len(prompt) + keep)
            got = model(probe, spec.layers)[0, -1]
            # The same block with only the kept rows verified: the others
            # read no expert and attend to nothing, and must leave no trace.
            only = cursor.checkpoint()
            record = journal()
            model(block, only.layers, journal=record, live=mx.array([keep], mx.uint32))
            rewind(only.layers, record, keep)
            want = model(probe, only.layers)[0, -1]
            self.assertTrue(mx.array_equal(got, want).item(), keep)

    def test_a_row_keeps_its_bits_however_rounds_split(self):
        import mlx.core as mx

        from dari_engine.engines.inkling.inkling_model import rewind
        from dari_engine.engines.inkling.prefix_cache import Cursor

        model = self.runtime.model
        # Past the 1024-token local window: a round's rows then read a
        # window that starts somewhere else for every round.
        prompt = self.runtime.tokenizer.encode("Count: " + " one" * 1100)
        cursor = Cursor([], [{} for _ in range(48)])
        for start in range(0, len(prompt), 1024):
            model(mx.array([prompt[start : start + 1024]]), cursor.layers)
        tokens = [11, 22, 33, 44, 55, 66, 77, 88]

        def verified(rounds):
            """Every token's logits when rounds verify that many each."""
            spec = cursor.checkpoint()
            rows, at = [], 0
            for live in rounds:
                block = tokens[at : at + live] + [0] * (len(tokens) - live)
                logits, _, commit = model.verify(
                    mx.array([block]), spec.layers, mx.array([live])
                )
                rewind(spec.layers, commit(), live)
                rows.append(logits[0, :live])
                at += live
            return mx.concatenate(rows)

        # One block, or the same tokens one at a time, or anything between:
        # which rounds verified the rows before a row changes none of its bits.
        whole = verified([8])
        for rounds in ([1] * 8, [3, 5], [2, 2, 4]):
            self.assertTrue(mx.array_equal(verified(rounds), whole).item(), rounds)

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

    def test_greedy_output_is_one_token_at_a_time_decoding(self):
        runtime = self.runtime
        ids = runtime.prompt(
            [{"role": "user", "content": "List the first twenty prime numbers."}], []
        )
        self.drafts_only()

        def generate(depth):
            runtime.depth = depth
            self.cold()
            return list(runtime.generate(ids, 96, 0))

        plain = generate(0)
        runtime.drafted = runtime.accepted = 0
        speculative = generate(None)
        self.assertGreater(runtime.accepted, 0)
        # Not close: the same tokens, past the end of the answer too. Whatever
        # a round drafts and however much of it the round verifies, a row is
        # computed the same way.
        self.assertEqual(speculative, plain)

    @unittest.skipUnless(
        os.getenv("INKLING_DFLASH_SNAPSHOT"), "requires the DFlash 2 draft model"
    )
    def test_dflash_drafts_keep_the_target_output(self):
        import mlx.core as mx

        from dari_engine.engines.inkling.dflash import DFlash

        runtime = self.runtime
        bundled = runtime.draft
        runtime.draft = DFlash(os.environ["INKLING_DFLASH_SNAPSHOT"], runtime.model)
        self.addCleanup(setattr, runtime, "draft", bundled)
        # Past the draft's window, so its context has dropped the oldest rows.
        text = "\n".join(f"{i} squared is {i * i}." for i in range(1, 400))
        ids = runtime.prompt(
            [{"role": "user", "content": text + "\nContinue the list to 420."}], []
        )
        self.assertGreater(len(ids), runtime.draft.context)

        def generate(depth, temperature=0):
            runtime.depth = depth
            self.cold()
            return list(runtime.generate(ids, 96, temperature))

        self.drafts_only()
        plain = generate(0)
        runtime.drafted = runtime.accepted = 0
        speculative = generate(None)
        # A draft wired wrongly (its context, its embedding) is accepted
        # almost never; a working one about half the time on this text.
        self.assertGreater(runtime.accepted, runtime.drafted // 4)
        self.assertEqual(speculative, plain)
        tip = runtime.cache.tip
        self.assertEqual(tip.draft["offset"], len(tip.tokens))
        ring = runtime.draft.context + runtime.draft.BLOCK
        self.assertEqual(tip.draft["kv"][0][0].shape[2], ring)
        # Sampling verifies against the distribution the selector drew from.
        mx.random.seed(0)
        self.assertEqual(len(generate(7, 0.7)), 96)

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
