"""Loopback HTTP transports for the selected Dari model."""

import fcntl
import json
import os
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from types import GeneratorType
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from dari_engine.protocol import InvalidGeneration, prepare

# Requests carry images as base64; a few full-resolution screenshots fit.
LARGEST_REQUEST = 64_000_000


class ChatHandler(BaseHTTPRequestHandler):
    def reply(self, status, body):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_HEAD(self):
        self.send_response(200 if self.path == "/" else 404)
        self.end_headers()

    def do_GET(self):
        if self.path != "/v1/models":
            return self.send_error(404)
        server = self.server
        entry = {
            "id": server.model_name,
            "object": "model",
            "owned_by": server.model.repository.split("/", 1)[0],
            "context_window": server.context_window,
            "status": "failed"
            if server.load_error
            else "ready"
            if server.loaded.is_set()
            else "loading",
        }
        if server.load_error:
            entry["error"] = server.load_error
        self.reply(200, {"object": "list", "data": [entry]})

    def do_POST(self):
        native = self.path in ("/api/chat", "/api/generate", "/api/show")
        if not native and self.path != "/v1/chat/completions":
            return self.send_error(404)
        if not native and self.headers.get_content_type() != "application/json":
            return self.send_error(415, "Expected application/json")
        if self.headers.get("Origin") or self.headers.get("Host", "").split(":")[
            0
        ] not in ("localhost", "127.0.0.1"):
            return self.send_error(403, "Local chat clients only")
        self.server.loaded.wait()
        if self.server.load_error:
            # Drain the body first: closing on unread data resets the connection
            # and the client would never see why.
            self.rfile.read(min(int(self.headers.get("Content-Length", 0)), LARGEST_REQUEST))
            error = self.server.load_error
            return self.reply(
                503,
                {"error": error if native else {"message": error, "type": "server_error"}},
            )
        # One model serves every session: requests take turns, while
        # /v1/models still answers a session that is starting.
        with self.server.busy:
            self.answer(native)

    def answer(self, native):
        name = self.server.model_name
        backend = self.server.model.backend
        runtime = self.server.runtime
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= LARGEST_REQUEST:
                raise ValueError("Invalid request size")
            request = json.loads(self.rfile.read(size))
            if self.path == "/api/show":
                model = request.get("model") or request.get("name")
                if model not in (name, name + ":latest"):
                    return self.reply(404, {"error": f"model {model!r} not found"})
                return self.reply(
                    200,
                    {
                        "capabilities": ["completion"],
                        "details": {
                            "family": backend.FAMILY,
                            "format": backend.WEIGHT_FORMAT,
                        },
                        "model_info": {
                            "general.architecture": backend.FAMILY,
                            f"{backend.FAMILY}.context_length": runtime.model_max_length,
                        },
                    },
                )
            if native:
                from dari_engine.ollama import generate

                return generate(self, request)
            if request["model"] != name:
                raise ValueError(f"Expected model {name}")
            messages, tools = prepare(request)
            stream_options = request.get("stream_options") or {}
            if not isinstance(stream_options, dict):
                raise TypeError("Expected stream_options object")
            limit = int(
                request.get("max_completion_tokens", request.get("max_tokens", 512))
            )
            temperature = float(request.get("temperature", runtime.temperature))
            ids = runtime.prompt(messages, tools, request.get("reasoning_effort"))
            if limit < 1 or not 0 <= temperature <= 2:
                raise ValueError(
                    "Expected positive output token budget and temperature between 0 and 2"
                )
            if len(ids) + limit > runtime.context_window:
                raise ValueError(
                    f"{len(ids)} prompt + {limit} requested output tokens exceed "
                    f"the {runtime.context_window:,}-token context window"
                )
        except (TypeError, ValueError, KeyError) as error:
            return self.reply(
                400,
                {
                    "error": str(error)
                    if native
                    else {"message": str(error), "type": "invalid_request_error"}
                },
            )

        meta = {
            "id": "chatcmpl-" + uuid.uuid4().hex,
            "model": name,
            "created": int(time.time()),
        }
        output = runtime.events(
            ids,
            limit,
            temperature,
            {t["function"]["name"] for t in tools},
        )

        def usage(count):
            return {
                "prompt_tokens": len(ids),
                "prompt_tokens_details": {"cached_tokens": runtime.cached_tokens},
                "completion_tokens": count,
                "total_tokens": len(ids) + count,
            }

        if not request.get("stream"):
            parts, thinking, calls = [], [], []
            try:
                for delta, reason, count in output:
                    if "content" in delta:
                        parts.append(delta["content"])
                    if "reasoning_content" in delta:
                        thinking.append(delta["reasoning_content"])
                    for call in delta.get("tool_calls", []):
                        calls.append({k: v for k, v in call.items() if k != "index"})
            except InvalidGeneration as error:
                return self.reply(
                    502,
                    {"error": {"message": str(error), "type": "invalid_model_output"}},
                )
            message = {
                "role": "assistant",
                "content": "".join(parts) if parts or not calls else None,
            }
            if thinking:
                message["reasoning_content"] = "".join(thinking)
            if calls:
                message["tool_calls"] = calls
            self.reply(
                200,
                dict(
                    **meta,
                    object="chat.completion",
                    choices=[{"index": 0, "message": message, "finish_reason": reason}],
                    usage=usage(count),
                ),
            )
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def emit(delta, finish=None):
            chunk = dict(
                **meta,
                object="chat.completion.chunk",
                choices=[{"index": 0, "delta": delta, "finish_reason": finish}],
            )
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())

        try:
            emit({"role": "assistant"})
            for delta, reason, count in output:
                if delta:
                    emit(delta)
                if reason:
                    emit({}, reason)
            if stream_options.get("include_usage"):
                chunk = dict(
                    **meta,
                    object="chat.completion.chunk",
                    choices=[],
                    usage=usage(count),
                )
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")
        except InvalidGeneration as error:
            body = json.dumps(
                {"error": {"message": str(error), "type": "invalid_model_output"}}
            )
            self.wfile.write(f"data: {body}\n\ndata: [DONE]\n\n".encode())
        except (BrokenPipeError, ConnectionResetError):
            pass  # The last completed prefix remains reusable.


class Server(ThreadingHTTPServer):
    daemon_threads = True
    served = False  # Whether a request was handled since the last poll.

    def process_request(self, request, client_address):
        super().process_request(request, client_address)
        self.served = True

    def service_actions(self):
        # serve_forever calls this after every request and every half second
        # without one: only then is the engine resting.
        if not self.served and self.runtime is not None and not self.busy.locked():
            self.runtime.rest()
        self.served = False


class EngineThread:
    """Runs a runtime's calls on the one thread that loaded it.

    MLX streams belong to the thread that made them, so loading, generation
    and rest all happen on this thread while HTTP answers on its own."""

    def __init__(self):
        self.thread = ThreadPoolExecutor(1, thread_name_prefix="engine")
        self.runtime = None

    def call(self, function, *args):
        return self.thread.submit(function, *args).result()

    def steps(self, generator):
        try:
            while True:
                try:
                    yield self.call(next, generator)
                except StopIteration:
                    return
        finally:
            # A client that stops early closes the generator, and the runtime
            # settles its cache on close: that is MLX work too.
            self.call(generator.close)

    def __getattr__(self, name):
        value = getattr(self.runtime, name)
        if not callable(value):
            return value

        def run(*args):
            result = self.call(value, *args)
            return self.steps(result) if isinstance(result, GeneratorType) else result

        return run


def serve(name, model, snapshot, port, context_window, weights="official"):
    with Server(("127.0.0.1", port), ChatHandler) as server:
        server.model_name = name
        server.model = model
        server.context_window = context_window
        server.runtime = None
        server.load_error = None
        server.loaded = threading.Event()
        server.busy = threading.Lock()
        engine = EngineThread()

        # Answer while the weights load, so a coding agent can open at once:
        # /v1/models reports progress and chat requests wait for the model.
        def load():
            try:
                engine.runtime = model.backend.load(snapshot, context_window, weights)
                server.runtime = engine
                print(
                    f"{name} ready on port {server.server_port}; context: {context_window:,} tokens; weights: {snapshot}",
                    flush=True,
                )
            # The runtime rejects a bad window with SystemExit; report it too.
            except (Exception, SystemExit) as error:
                server.load_error = f"{name} failed to load: {error}"
                print(server.load_error, flush=True)
            finally:
                server.loaded.set()

        engine.thread.submit(load)
        if sessions := os.environ.get("DARI_ENGINE_SESSIONS"):
            # Coding sessions that started this engine each hold the file
            # shared; once the last one exits, so does the engine, at once,
            # even mid-load. The port, the weights and this lock go together,
            # so a new session waits for all three and starts a fresh engine.
            held = open(sessions, "a")

            def watch():
                fcntl.flock(held, fcntl.LOCK_EX)
                print(f"{name} stopping: no session is using it", flush=True)
                os._exit(0)

            threading.Thread(target=watch, daemon=True).start()
        print(f"{name} loading on port {server.server_port}", flush=True)
        if port_file := os.environ.get("DARI_SESSION_PORT_FILE"):
            with open(port_file, "w", encoding="ascii") as listening:
                listening.write(str(server.server_port))
        server.serve_forever()
