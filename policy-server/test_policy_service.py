import asyncio
import json
import unittest

from policy_service import create_app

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


if __name__ == "__main__":
    unittest.main()
