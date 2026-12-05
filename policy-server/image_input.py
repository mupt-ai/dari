"""Request images for the policy service: validation, sizing, and decoding.

The routing backend attaches request images as OpenAI ``image_url`` parts
carrying base64 data URLs. This module turns those messages into the shape
the Qwen chat template renders (``{"type": "image"}`` entries produce the
``Picture N: <|vision_start|><|image_pad|><|vision_end|>`` markers) and
returns the image payloads in the same order, so vLLM's multimodal input
lines up with the placeholders. Everything here is pure Python so the
gateway and the GPU class validate identically and the module is unit
testable without Modal.
"""

from __future__ import annotations

import base64
import binascii
import io
import math
import re
from typing import Any

DATA_URL = re.compile(
    r"^data:(?P<media>image/(?:png|jpeg|jpg|webp|gif));base64,(?P<payload>[A-Za-z0-9+/=]+)$"
)
# Decoded bytes per image. PDF page renders at a few thousand pixels are
# well under this; anything larger is not a routing signal worth carrying.
MAX_IMAGE_BYTES = 16 * 1024 * 1024
# Qwen3.5 vision: 16px patches merged 2x2, so one token per 32px block.
IMAGE_TOKEN_PIXELS = 32
# vision_start and vision_end frame every image.
IMAGE_FRAME_TOKENS = 2


def image_token_budget(max_image_edge: int) -> int:
    """Worst-case prompt tokens one image adds at the configured max edge."""
    blocks = math.ceil(max_image_edge / IMAGE_TOKEN_PIXELS)
    return blocks * blocks + IMAGE_FRAME_TOKENS


def prompt_messages(
    messages: Any,
    image_input: dict[str, Any] | None,
) -> tuple[list[dict[str, Any]], list[bytes]]:
    """Chat-template messages and ordered image payloads for a request.

    Without ``image_input`` every message must carry string content, which is
    the text-only contract. With it, ``user`` messages may carry a part list of
    ``text`` and base64 data-URL ``image_url`` parts; images are decoded and
    returned in order, bounded by ``max_images``.
    """
    if not isinstance(messages, list) or not messages:
        raise ValueError("messages must contain string content")
    template_messages: list[dict[str, Any]] = []
    images: list[bytes] = []
    for message in messages:
        if not isinstance(message, dict) or message.get("role") not in {
            "system",
            "user",
            "assistant",
        }:
            raise ValueError("messages must contain string content")
        content = message.get("content")
        if isinstance(content, str):
            template_messages.append({"role": message["role"], "content": content})
            continue
        if image_input is None or message["role"] != "user" or not isinstance(content, list):
            raise ValueError("messages must contain string content")
        parts: list[dict[str, Any]] = []
        for part in content:
            if not isinstance(part, dict):
                raise ValueError("message content parts must be objects")
            if part.get("type") == "text" and isinstance(part.get("text"), str):
                parts.append({"type": "text", "text": part["text"]})
                continue
            if part.get("type") == "image_url":
                images.append(decode_data_url(part.get("image_url")))
                if len(images) > image_input["max_images"]:
                    raise ValueError(
                        f"at most {image_input['max_images']} images are supported"
                    )
                parts.append({"type": "image"})
                continue
            raise ValueError("unsupported message content part")
        template_messages.append({"role": "user", "content": parts})
    return template_messages, images


def decode_data_url(image_url: Any) -> bytes:
    url = image_url.get("url") if isinstance(image_url, dict) else None
    match = DATA_URL.match(url) if isinstance(url, str) else None
    if match is None:
        raise ValueError("image_url must be a base64 image data URL")
    try:
        payload = base64.b64decode(match.group("payload"), validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("image_url data URL is not valid base64") from None
    if not payload:
        raise ValueError("image_url data URL is empty")
    if len(payload) > MAX_IMAGE_BYTES:
        raise ValueError(f"images must be at most {MAX_IMAGE_BYTES} bytes")
    return payload


def decode_images(payloads: list[bytes], max_image_edge: int) -> list[Any]:
    """PIL images for vLLM, downscaled so the longest edge fits the budget.

    Bounding the edge here bounds the vision tokens per image, which is what
    the engine's max_model_len was sized for.
    """
    from PIL import Image

    images = []
    for payload in payloads:
        image = Image.open(io.BytesIO(payload))
        image.load()
        image = image.convert("RGB")
        if max(image.size) > max_image_edge:
            image.thumbnail((max_image_edge, max_image_edge), Image.Resampling.LANCZOS)
        images.append(image)
    return images
