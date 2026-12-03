"""Real-tokenizer protocol tests (set INKLING_SNAPSHOT to a local snapshot)."""

import json
import os
import unittest
from pathlib import Path

from dari_engine.protocol import InvalidGeneration, prepare
from dari_engine.engines.inkling.chat_protocol import assistant_events


@unittest.skipUnless(
    os.environ.get("INKLING_SNAPSHOT"), "requires local Inkling tokenizer"
)
class ToolFrames(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from mlx_lm.utils import load_tokenizer

        path = Path(os.environ["INKLING_SNAPSHOT"])
        eos = json.loads((path / "config.json").read_text())["eos_token_id"]
        cls.tokenizer = load_tokenizer(path, eos_token_ids=[eos])

    def events(self, native, *, limit=None):
        ids = self.tokenizer.encode(native, add_special_tokens=False)
        return list(assistant_events(self.tokenizer, ids, {"read"}, limit or len(ids)))

    def test_thinking_then_multiple_complete_calls(self):
        native = "<|content_thinking|>private<|end_message|>"
        for path in ["one.py", "two.py"]:
            native += (
                "<|message_model|>read<|content_invoke_tool_json|>"
                + json.dumps({"name": "read", "args": {"path": path}})
                + "<|end_message|>"
            )
        events = self.events(native + "<|content_model_end_sampling|>")
        self.assertEqual(events[-1][1], "tool_calls")
        self.assertFalse(any("content" in delta for delta, _, _ in events))
        self.assertEqual(events[0][0], {"reasoning_content": "private"})
        calls = events[1][0]["tool_calls"]
        self.assertEqual(
            [json.loads(call["function"]["arguments"]) for call in calls],
            [{"path": "one.py"}, {"path": "two.py"}],
        )
        self.assertNotEqual(calls[0]["id"], calls[1]["id"])
        history = [
            {"role": "assistant", "content": None, "tool_calls": calls},
            {"role": "tool", "tool_call_id": calls[1]["id"], "content": "a result"},
        ]
        normalized, _ = prepare({"messages": history})
        self.assertEqual(normalized[-1]["name"], "read")

    def test_never_dispatch_partial_or_undeclared_call(self):
        prefix = "read<|content_invoke_tool_json|>"
        closed = self.events(prefix + '{"name":"read","args":{}}<|end_message|>')
        self.assertEqual(closed[-1][1], "tool_calls")
        self.assertEqual(closed[0][0]["tool_calls"][0]["function"]["name"], "read")
        for body in ["{", '{"name":"read","args":{}}']:
            events = self.events(prefix + body)
            self.assertEqual(events[-1][1], "length")
            self.assertFalse(any("tool_calls" in delta for delta, _, _ in events))
        for body in ["{", '{"name":"bash","args":{}}']:
            with self.assertRaises(InvalidGeneration):
                self.events(prefix + body + "<|end_message|>")

    def test_replayed_turn_renders_the_decoded_tokens(self):
        # A client that sends back the thinking and the call renders exactly the
        # tokens the model decoded, so the next request resumes that decode.
        tools = [{"type": "function", "function": {"name": "read", "parameters": {}}}]
        history = [{"role": "user", "content": "Read one.py"}]

        def render(messages):
            return self.tokenizer.apply_chat_template(
                prepare({"messages": messages})[0],
                tools=tools,
                tokenize=True,
                add_generation_prompt=False,
                reasoning_effort="low",
            )

        decoded = (
            "<|content_thinking|>I will read it first.<|end_message|>"
            '<|message_model|>read<|content_invoke_tool_json|>{"name":"read","args":{"path":"one.py"}}<|end_message|>'
        )
        tokens = self.tokenizer.encode(decoded, add_special_tokens=False)
        message, calls = {"role": "assistant", "content": None}, []
        for delta, _, _ in assistant_events(
            self.tokenizer, tokens, {"read"}, len(tokens)
        ):
            message["reasoning_content"] = message.get(
                "reasoning_content", ""
            ) + delta.get("reasoning_content", "")
            calls += delta.get("tool_calls", [])
        message["tool_calls"] = [
            {k: v for k, v in c.items() if k != "index"} for c in calls
        ]
        prompt = render(history) + self.tokenizer.encode(
            "<|message_model|>", add_special_tokens=False
        )
        replay = render(
            history
            + [
                message,
                {"role": "tool", "tool_call_id": calls[0]["id"], "content": "x"},
            ]
        )
        self.assertEqual(replay[: len(prompt) + len(tokens)], prompt + tokens)

    def test_request_effort_reaches_the_template(self):
        from types import SimpleNamespace

        from dari_engine.engines.inkling.runtime import Runtime

        def level(*args):
            ids = Runtime.template(
                SimpleNamespace(tokenizer=self.tokenizer),
                [{"role": "user", "content": "hi"}],
                *args,
            )
            text = self.tokenizer.decode(ids)
            return text.split("Thinking effort level: ")[1].split("<")[0]

        tools = [{"type": "function", "function": {"name": "read"}}]
        self.assertEqual(level([]), "0")
        self.assertEqual(level(tools), "0.2")
        self.assertEqual(level([], "high"), "0.9")
        self.assertEqual(level(tools, "none"), "0")
        self.assertEqual(level([], 0.5), "0.5")
        with self.assertRaises(ValueError):
            level([], "extreme")
