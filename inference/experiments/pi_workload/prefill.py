"""Cold prefill speed of one engine: python3 prefill.py URL MODEL [WORDS...]

Each prompt opens with a number no earlier prompt had, so nothing is cached,
and asks for one token: the request's time is its prefill. Reports the
client's clock and the engine's own where the reply carries one (Splash).
"""

import json
import random
import sys
import time
import urllib.request

url, model, *sizes = sys.argv[1:]
random.seed(7)
words = "def return value if else for in range self print import class None True list dict append index error path file open read write line token cache model layer round draft verify".split()
for size in [int(s) for s in sizes] or [1500, 3000, 6000, 12000]:
    lines = [
        " ".join(random.choice(words) for _ in range(12)) for _ in range(size // 12)
    ]
    text = (
        f"Run {random.randrange(10**9)}. Summarize this file in one word.\n"
        + "\n".join(lines)
    )
    body = dict(
        model=model,
        messages=[{"role": "user", "content": text}],
        max_tokens=1,
        temperature=0,
        reasoning_effort="low",
    )
    data = json.dumps(body).encode()
    start = time.time()
    request = urllib.request.Request(
        url + "/v1/chat/completions", data, {"Content-Type": "application/json"}
    )
    reply = json.loads(urllib.request.urlopen(request, timeout=3600).read())
    took = time.time() - start
    tokens = reply["usage"]["prompt_tokens"]
    own = (
        (reply.get("metrics") or {})
        .get("request_latency", {})
        .get("start_to_first_token_ms")
    )
    extra = f"; engine's own clock {tokens / own * 1000:6.0f} tok/s" if own else ""
    print(
        f"{tokens:6} prompt tokens in {took:6.2f}s = {tokens / took:6.0f} tok/s{extra}",
        flush=True,
    )
