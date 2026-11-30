"""Replay captured pi requests against one engine: python3 replay.py URL MODEL OUT [BODIES...]

Each request is sent twice; the second finds its whole prompt cached, so its
time is decode alone.
"""

import json
import sys
import time
import urllib.request

url, model, out, *bodies = sys.argv[1:]
rows = []
for path in bodies:
    body = json.loads(open(path).read())
    body.update(model=model, stream=False, reasoning_effort="low", temperature=0)
    body.pop("stream_options", None)
    data = json.dumps(body).encode()
    row = {"body": path.rsplit("/", 1)[-1]}
    for attempt in ("first", "second"):
        start = time.time()
        req = urllib.request.Request(url + "/v1/chat/completions", data, {"Content-Type": "application/json"})
        reply = json.loads(urllib.request.urlopen(req, timeout=3600).read())
        u, m = reply["usage"], reply["choices"][0]["message"]
        row[attempt] = time.time() - start
        row.update(prompt=u["prompt_tokens"], gen=u["completion_tokens"], cached=(u.get("prompt_tokens_details") or {}).get("cached_tokens"))
        row["text"] = (m.get("reasoning_content") or "") + "|" + (m.get("content") or "") + "|" + json.dumps([c["function"] for c in m.get("tool_calls") or []])
    rows.append(row)
    print(f"{row['body']} prompt {row['prompt']:5} gen {row['gen']:5} first {row['first']:6.2f}s second {row['second']:6.2f}s  {row['gen'] / row['second']:6.1f} tok/s", flush=True)
json.dump(rows, open(out, "w"))
gen, secs = sum(r["gen"] for r in rows), sum(r["second"] for r in rows)
print(f"TOTAL gen {gen} in {secs:.1f}s = {gen / secs:.1f} tok/s")
