import asyncio
import json
import unittest

from policy_service import (
    create_app,
    forced_thinking_suffix_ids,
    is_inkling_tokenizer,
    thinking_end_token_id,
    validated_prompt_token_ids,
)

CONFIG = {"artifact": {}, "service": {}}


async def call(app, receive) -> list[dict]:
    """One authenticated decision request, sent straight to the ASGI app."""
    sent: list[dict] = []

    async def send(message: dict) -> None:
        sent.append(message)

    await app(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/v1/chat/completions",
            "raw_path": b"/v1/chat/completions",
            "root_path": "",
            "query_string": b"",
            "headers": [(b"authorization", b"Bearer key")],
            "client": ("127.0.0.1", 1),
            "server": ("127.0.0.1", 8000),
        },
        receive,
        send,
    )
    return sent


def connection(left: asyncio.Event):
    """The request body, then nothing until the caller disconnects."""
    messages = [{"type": "http.request", "body": b"{}", "more_body": False}]

    async def receive() -> dict:
        if messages:
            return messages.pop(0)
        await left.wait()
        return {"type": "http.disconnect"}

    return receive


class ChatCompletionsTest(unittest.IsolatedAsyncioTestCase):
    async def test_answers_a_caller_that_waits(self) -> None:
        async def complete(body: dict) -> dict:
            return {"choice": "A"}

        sent = await call(create_app(CONFIG, "key", complete), connection(asyncio.Event()))

        self.assertEqual(sent[0]["status"], 200)
        self.assertEqual(json.loads(sent[1]["body"]), {"choice": "A"})

    async def test_stops_a_decision_whose_caller_disconnected(self) -> None:
        started = asyncio.Event()
        stopped = asyncio.Event()

        async def complete(body: dict) -> dict:
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()
            return {}

        left = asyncio.Event()
        request = asyncio.ensure_future(
            call(create_app(CONFIG, "key", complete), connection(left))
        )
        await asyncio.wait_for(started.wait(), 5)
        self.assertFalse(stopped.is_set())

        left.set()

        await asyncio.wait_for(stopped.wait(), 5)
        await asyncio.wait_for(request, 5)

    async def test_health_reports_unmerged_lora_runtime(self) -> None:
        async def complete(body: dict) -> dict:
            return {}

        cfg = {
            "artifact": {
                "adapter_mode": "unmerged_lora",
                "base_model": "thinkingmachines/Inkling-2-Mini",
                "base_revision": "abc123",
                "expected_adapter_sha256": "0" * 64,
            },
            "service": {"served_model": "dari-router-1.2"},
            "resolved": {"hf_revision": "def456"},
        }
        sent: list[dict] = []

        async def send(message: dict) -> None:
            sent.append(message)

        await create_app(cfg, "key", complete)(
            {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "GET",
                "scheme": "http",
                "path": "/health",
                "raw_path": b"/health",
                "root_path": "",
                "query_string": b"",
                "headers": [(b"authorization", b"Bearer key")],
                "client": ("127.0.0.1", 1),
                "server": ("127.0.0.1", 8000),
            },
            connection(asyncio.Event()),
            send,
        )
        self.assertEqual(sent[0]["status"], 200)
        body = json.loads(sent[1]["body"])
        self.assertEqual(body["runtime"], "vllm-inkling2-unmerged-lora")
        self.assertEqual(body["model"], "dari-router-1.2")


class _FakeInklingTokenizer:
    unk_token_id = 0
    _vocab = {
        "<|message_model|>": 10,
        "<|content_thinking|>": 11,
        "<|content_text|>": 12,
        "<|end_message|>": 13,
    }

    def __init__(self) -> None:
        self.last_kwargs: dict = {}

    def convert_tokens_to_ids(self, token: str):
        return self._vocab.get(token)

    def apply_chat_template(self, messages, **kwargs):
        self.last_kwargs = kwargs
        return [1, 2, 3]


class InklingProtocolTest(unittest.TestCase):
    def test_inkling_prompt_and_thinking_suffix_match_training_protocol(self) -> None:
        tok = _FakeInklingTokenizer()
        self.assertTrue(is_inkling_tokenizer(tok))
        self.assertEqual(thinking_end_token_id(tok), 13)
        self.assertEqual(forced_thinking_suffix_ids(tok), [13, 10, 12])

        prompt = validated_prompt_token_ids(
            {"max_thinking_tokens": 4096, "reasoning_strength": "low", "max_prompt_tokens": 64},
            tok,
            [{"role": "user", "content": "hi"}],
        )
        self.assertEqual(prompt, [1, 2, 3, 10, 11])
        self.assertEqual(tok.last_kwargs["reasoning_effort"], "low")
        self.assertNotIn("enable_thinking", tok.last_kwargs)

        no_think = validated_prompt_token_ids(
            {"max_thinking_tokens": 0, "reasoning_strength": "low", "max_prompt_tokens": 64},
            tok,
            [{"role": "user", "content": "hi"}],
        )
        self.assertEqual(no_think, [1, 2, 3, 10, 12])
        self.assertEqual(tok.last_kwargs["reasoning_effort"], "none")


if __name__ == "__main__":
    unittest.main()
