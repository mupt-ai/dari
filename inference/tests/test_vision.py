"""Opt-in model regressions: the engine sees the images a chat sends it."""

import base64
import io
import os
import unittest
from pathlib import Path

import numpy as np

SNAPSHOT = os.getenv("INKLING_ENGINE_SNAPSHOT")


def data_url(png):
    return "data:image/png;base64," + base64.b64encode(png).decode()


def solid(color, size=(120, 80)):
    from PIL import Image

    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, "PNG")
    return out.getvalue()


class Budget(unittest.TestCase):
    def test_an_image_shrinks_to_the_cells_its_context_affords(self):
        from dari_engine.engines.inkling.vision import Vision, decode

        url = data_url(solid((10, 20, 30), (3000, 2000)))
        self.assertEqual(Vision.grid(decode(url)), (50, 75))
        rows, columns = Vision.grid(decode(url, 1000))
        self.assertLessEqual(rows * columns, 1000)
        self.assertGreater(rows * columns, 800)
        self.assertEqual(Vision.grid(decode(data_url(solid((1, 2, 3))), 1000)), (2, 3))
        # Its area fits one cell, but its sides span two.
        self.assertEqual(
            Vision.grid(decode(data_url(solid((1, 2, 3), (41, 39))), 1)), (1, 1)
        )


@unittest.skipUnless(SNAPSHOT, "requires local model weights")
class Tower(unittest.TestCase):
    def test_matches_the_publishers_reference(self):
        """vision_reference.npz holds a translucent 85x47 PNG and its features
        from transformers 5.24.1 (Inkling2ImageProcessor, then
        Inkling2VisionModel in float32) on the pinned checkpoint."""
        import mlx.core as mx

        from dari_engine.engines.inkling.vision import Vision, decode

        reference = np.load(Path(__file__).with_name("vision_reference.npz"))
        pixels = decode(data_url(reference["png"].tobytes()))
        ours = np.array(Vision(Path(SNAPSHOT))(pixels).astype(mx.float32))
        theirs = reference["features"]
        self.assertEqual(ours.shape, theirs.shape)
        error = np.linalg.norm(ours - theirs) / np.linalg.norm(theirs)
        self.assertLess(error, 2e-3)


@unittest.skipUnless(SNAPSHOT, "requires local model weights")
class Answers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import mlx.core as mx

        from dari_engine.engines.inkling.runtime import Runtime

        mx.set_cache_limit(512 * 1024**2)
        cls.runtime = Runtime(Path(SNAPSHOT), context_window=8192)

    @classmethod
    def tearDownClass(cls):
        import mlx.core as mx

        del cls.runtime
        mx.clear_cache()

    def ask(self, png):
        return [
            {
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": "What color fills this image? Answer with one word.",
                    },
                    {"type": "image_url", "image_url": {"url": data_url(png)}},
                ],
            }
        ]

    def answer(self, messages):
        ids = self.runtime.prompt(messages, [])
        tokens = list(self.runtime.generate(ids, 8, 0))
        return len(ids), self.runtime.tokenizer.decode(tokens)

    def test_each_image_is_seen_and_a_resent_one_resumes_from_cache(self):
        _, red = self.answer(self.ask(solid((220, 20, 20))))
        self.assertIn("red", red.lower())
        # Same text, another image: a cache keyed on the placeholder token
        # would resume the red prompt and answer red again.
        blue = self.ask(solid((20, 40, 220)))
        asked, said = self.answer(blue)
        self.assertIn("blue", said.lower())
        # The next turn resends the image and resumes past it.
        blue += [
            {"role": "assistant", "content": said},
            {"role": "user", "content": "Repeat that color, one word."},
        ]
        _, again = self.answer(blue)
        self.assertIn("blue", again.lower())
        self.assertGreaterEqual(self.runtime.cached_tokens, asked)

    def test_an_image_sent_twice_in_one_message_is_read_twice(self):
        png = data_url(solid((20, 160, 40)))
        part = {"type": "image_url", "image_url": {"url": png}}
        question = "Both images are filled with one color. Which? One word."
        messages = [
            {
                "role": "user",
                "content": [part, {"type": "text", "text": "and"}, part]
                + [{"type": "text", "text": question}],
            }
        ]
        _, said = self.answer(messages)
        self.assertIn("green", said.lower())


if __name__ == "__main__":
    unittest.main()
