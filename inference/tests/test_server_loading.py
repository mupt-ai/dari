"""A coding agent opens while the engine loads, so the engine answers at once."""

import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from types import SimpleNamespace

from dari_engine import server


class Backend:
    FAMILY = "fake"
    WEIGHT_FORMAT = "fake"

    def __init__(self, error=None):
        self.release = threading.Event()
        self.error = error

    def load(self, snapshot, context_window, weights):
        self.release.wait()
        if self.error:
            raise RuntimeError(self.error)
        return SimpleNamespace(
            context_window=context_window, model_max_length=context_window, rest=lambda: None
        )


def start(backend):
    port_file = os.path.join(tempfile.mkdtemp(), "port")
    os.environ["DARI_SESSION_PORT_FILE"] = port_file
    model = SimpleNamespace(repository="org/model", backend=backend)
    threading.Thread(
        target=server.serve, args=("m", model, None, 0, 4096), daemon=True
    ).start()
    for _ in range(100):
        if os.path.exists(port_file) and open(port_file).read():
            return f"http://127.0.0.1:{open(port_file).read()}"
        time.sleep(0.05)
    raise AssertionError("engine never published its port")


def models(base):
    with urllib.request.urlopen(base + "/v1/models", timeout=2) as response:
        return json.load(response)["data"][0]


def show(base):
    request = urllib.request.Request(
        base + "/api/show", data=json.dumps({"model": "m"}).encode(), method="POST"
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


class Loading(unittest.TestCase):
    def test_reports_loading_and_holds_requests_until_ready(self):
        backend = Backend()
        base = start(backend)
        entry = models(base)
        self.assertEqual((entry["status"], entry["context_window"]), ("loading", 4096))

        result = []
        waiting = threading.Thread(target=lambda: result.append(show(base)))
        waiting.start()
        time.sleep(0.3)
        self.assertEqual(result, [], "a request during load must wait, not fail")
        backend.release.set()
        waiting.join(5)
        self.assertEqual(result[0][0], 200)
        self.assertEqual(models(base)["status"], "ready")

    def test_a_failed_load_is_reported_and_refuses_requests(self):
        backend = Backend(error="out of memory")
        base = start(backend)
        backend.release.set()
        time.sleep(0.2)
        entry = models(base)
        self.assertEqual(entry["status"], "failed")
        self.assertIn("out of memory", entry["error"])
        status, body = show(base)
        self.assertEqual(status, 503)
        self.assertIn("out of memory", body["error"])


if __name__ == "__main__":
    unittest.main()
