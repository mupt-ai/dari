"""Pass OpenAI requests to an upstream engine, logging per-request timing as JSONL.

python3 proxy.py LISTEN_PORT UPSTREAM_URL LOG MODEL
MODEL replaces the request's model name, so one pi config drives every engine.
"""

import http.client
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

port, upstream, log, model = int(sys.argv[1]), urlparse(sys.argv[2]), sys.argv[3], sys.argv[4]


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.forward(None)

    def do_POST(self):
        self.forward(self.rfile.read(int(self.headers["Content-Length"])))

    def forward(self, body):
        record = {"path": self.path, "start": time.time()}
        if body:
            request = json.loads(body)
            request["model"] = model
            if os.environ.get("BENCH_TEMPERATURE"):  # else each engine's own default
                request["temperature"] = float(os.environ["BENCH_TEMPERATURE"])
            if os.environ.get("BENCH_EFFORT"):  # the same thinking effort for every engine
                request["reasoning_effort"] = os.environ["BENCH_EFFORT"]
            record["max_tokens"] = request.get("max_tokens", request.get("max_completion_tokens"))
            request.setdefault("stream_options", {})["include_usage"] = True
            record["messages"] = len(request.get("messages", []))
            body = json.dumps(request).encode()
            if os.environ.get("BENCH_BODIES"):  # keep each request for replay.py
                n = len(os.listdir(os.environ["BENCH_BODIES"]))
                with open(f"{os.environ['BENCH_BODIES']}/{n:03}.json", "wb") as f:
                    f.write(body)
        conn = http.client.HTTPConnection(upstream.hostname, upstream.port, timeout=3600)
        conn.request(self.command, self.path, body, {"Content-Type": "application/json"})
        resp = conn.getresponse()
        self.send_response(resp.status)
        for k, v in resp.getheaders():
            if k.lower() not in ("transfer-encoding", "connection", "content-length"):
                self.send_header(k, v)
        self.send_header("Connection", "close")
        self.end_headers()
        buf, first, chunks = b"", None, 0
        while True:
            line = resp.readline()
            if not line:
                break
            self.wfile.write(line)
            self.wfile.flush()
            buf += line
            if line.startswith(b"data: {"):
                chunk = json.loads(line[6:])
                for c in chunk.get("choices", []):
                    d = c.get("delta", {})
                    if d.get("content") or d.get("tool_calls") or d.get("reasoning_content") or d.get("reasoning"):
                        chunks += 1
                        if first is None:
                            first = time.time()
                if chunk.get("usage"):
                    record["usage"] = chunk["usage"]
                if chunk.get("metrics"):  # An engine's own clocks, where it reports them.
                    record["metrics"] = chunk["metrics"]
        record.update(end=time.time(), first=first, chunks=chunks, status=resp.status)
        if body and not request.get("stream"):
            try:
                record["usage"] = json.loads(buf).get("usage")
            except ValueError:
                pass
        if body:
            with open(log, "a") as f:
                f.write(json.dumps(record) + "\n")

    def log_message(self, *a):
        pass


ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
