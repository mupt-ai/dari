"""Where does a re-rendered agent turn stop matching the cached decode?

python experiments/tip_reuse.py REQUEST.json WORKDIR "task": runs a few pi-style
turns (bash tool executed for real) and prints the first mismatching tokens.
"""

import copy
import json
import os
import subprocess
import sys
from pathlib import Path

from dari_engine.engines.inkling.runtime import Runtime
from dari_engine.protocol import prepare

request = json.loads(Path(sys.argv[1]).read_text())
os.chdir(sys.argv[2])
request["messages"][-1] = {"role": "user", "content": sys.argv[3]}
snap = Path(os.environ["INKLING_ENGINE_SNAPSHOT"])
rt = Runtime(snap, 50000)
names = {t["function"]["name"] for t in request["tools"]}
tok = rt.tokenizer
for turn in range(6):
    messages, tools = prepare(copy.deepcopy(request))
    ids = rt.prompt(messages, tools)
    tip = rt.cache.tip.tokens if rt.cache.tip else []
    n = next(
        (i for i, (a, b) in enumerate(zip(ids, tip)) if a != b), min(len(ids), len(tip))
    )
    print(f"turn {turn}: prompt {len(ids)} tip {len(tip)} common {n}")
    if tip and n < len(tip):
        print("   cached :", repr(tok.decode(tip[max(0, n - 20) : n + 40])))
        print("   render :", repr(tok.decode(ids[max(0, n - 20) : n + 40])))
    parts, thinking, calls = [], [], []
    for delta, reason, count in rt.events(ids, 2048, 0, names):
        parts.append(delta.get("content", ""))
        thinking.append(delta.get("reasoning_content", ""))
        calls += [
            {k: v for k, v in c.items() if k != "index"}
            for c in delta.get("tool_calls", [])
        ]
    msg = {
        "role": "assistant",
        "content": "".join(parts) if parts or not calls else None,
    }
    if "".join(thinking):
        msg["reasoning_content"] = "".join(thinking)
    if calls:
        msg["tool_calls"] = calls
    request["messages"].append(msg)
    if not calls:
        break
    for c in calls:
        args = json.loads(c["function"]["arguments"])
        if c["function"]["name"] == "bash":
            out = subprocess.run(
                args["command"],
                shell=True,
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            result = out.stdout + out.stderr
        elif c["function"]["name"] == "read":
            result = (
                Path(args.get("path", "")).read_text()
                if Path(args.get("path", "")).is_file()
                else "not found"
            )
        else:
            result = "ok"
        request["messages"].append(
            {"role": "tool", "tool_call_id": c["id"], "content": result}
        )
