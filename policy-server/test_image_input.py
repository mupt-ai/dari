import base64
import io
import unittest

from image_input import (
    IMAGE_FRAME_TOKENS,
    MAX_IMAGE_BYTES,
    decode_images,
    image_token_budget,
    prompt_messages,
)

IMAGE_INPUT = {"max_images": 2, "max_image_edge": 1024}


def data_url(payload: bytes, media: str = "image/png") -> str:
    return f"data:{media};base64,{base64.b64encode(payload).decode()}"


def png_bytes(width: int, height: int) -> bytes:
    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", (width, height), (200, 30, 30)).save(buffer, format="PNG")
    return buffer.getvalue()


class PromptMessagesTest(unittest.TestCase):
    def test_text_only_contract_passes_strings_through(self) -> None:
        messages = [
            {"role": "system", "content": "route"},
            {"role": "user", "content": "<task>...</task>"},
        ]

        template_messages, images = prompt_messages(messages, None)

        self.assertEqual(template_messages, messages)
        self.assertEqual(images, [])

    def test_text_only_contract_rejects_parts(self) -> None:
        messages = [{"role": "user", "content": [{"type": "text", "text": "hi"}]}]

        with self.assertRaisesRegex(ValueError, "string content"):
            prompt_messages(messages, None)

    def test_image_parts_become_template_images_in_order(self) -> None:
        first, second = b"first-image", b"second-image"
        messages = [
            {"role": "system", "content": "route"},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "<task>... <image 1> <image 2></task>"},
                    {"type": "image_url", "image_url": {"url": data_url(first)}},
                    {"type": "image_url", "image_url": {"url": data_url(second, "image/jpeg")}},
                ],
            },
        ]

        template_messages, images = prompt_messages(messages, IMAGE_INPUT)

        self.assertEqual(
            template_messages,
            [
                {"role": "system", "content": "route"},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "<task>... <image 1> <image 2></task>"},
                        {"type": "image"},
                        {"type": "image"},
                    ],
                },
            ],
        )
        self.assertEqual(images, [first, second])

    def test_rejects_more_images_than_configured(self) -> None:
        parts = [{"type": "text", "text": "t"}] + [
            {"type": "image_url", "image_url": {"url": data_url(b"x")}} for _ in range(3)
        ]

        with self.assertRaisesRegex(ValueError, "at most 2 images"):
            prompt_messages([{"role": "user", "content": parts}], IMAGE_INPUT)

    def test_rejects_non_data_urls_and_bad_base64(self) -> None:
        for url in ("https://example.com/page.png", "data:image/png;base64,@@@", "data:text/plain;base64,aGk="):
            with self.subTest(url=url), self.assertRaises(ValueError):
                prompt_messages(
                    [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}]}],
                    IMAGE_INPUT,
                )

    def test_rejects_oversized_images(self) -> None:
        url = data_url(b"\0" * (MAX_IMAGE_BYTES + 1))

        with self.assertRaisesRegex(ValueError, "at most"):
            prompt_messages(
                [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}]}],
                IMAGE_INPUT,
            )

    def test_only_user_messages_may_carry_images(self) -> None:
        messages = [
            {"role": "system", "content": [{"type": "image_url", "image_url": {"url": data_url(b"x")}}]}
        ]

        with self.assertRaisesRegex(ValueError, "string content"):
            prompt_messages(messages, IMAGE_INPUT)


class ImageBudgetTest(unittest.TestCase):
    def test_budget_counts_32px_blocks_plus_frame(self) -> None:
        self.assertEqual(image_token_budget(1024), 32 * 32 + IMAGE_FRAME_TOKENS)
        self.assertEqual(image_token_budget(1000), 32 * 32 + IMAGE_FRAME_TOKENS)
        self.assertEqual(image_token_budget(64), 4 + IMAGE_FRAME_TOKENS)


class DecodeImagesTest(unittest.TestCase):
    def test_downscales_to_the_configured_edge(self) -> None:
        images = decode_images([png_bytes(2048, 512), png_bytes(100, 100)], 1024)

        self.assertEqual([image.size for image in images], [(1024, 256), (100, 100)])
        self.assertEqual({image.mode for image in images}, {"RGB"})


if __name__ == "__main__":
    unittest.main()
