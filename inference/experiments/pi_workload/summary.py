"""python3 summary.py RESULTS_DIR: per-engine pi workload table."""

import json
import statistics as st
import sys
from pathlib import Path

R = Path(sys.argv[1])
runs = [json.loads(l) for l in open(R / "runs.jsonl")]
engines = list(dict.fromkeys(r["engine"] for r in runs))
for e in engines:
    reqs, phase = [], None
    for line in open(R / f"{e}-requests.jsonl"):
        if line.startswith("{"):
            if phase:
                reqs.append((phase, json.loads(line)))
        else:
            phase = line.strip() if line.startswith("trial") else None
    ttft = [r["first"] - r["start"] for _, r in reqs if r.get("first")]
    gen = [r for _, r in reqs if r.get("first") and r.get("usage")]
    toks = sum(r["usage"]["completion_tokens"] for r in gen)
    prompt = [r["usage"]["prompt_tokens"] for r in gen]
    dec = sum(r["end"] - r["first"] for r in gen)
    busy = sum(r["end"] - r["start"] for _, r in reqs)
    er = [r for r in runs if r["engine"] == e]
    wall = {t: [r["end"] - r["start"] for r in er if r["task"] == t] for t in (1, 2)}
    ok = {t: sum(r["tests_ok"] for r in er if r["task"] == t) for t in (1, 2)}
    acct = sum(
        "-$35.05" in r["account"] and "2026-01" not in r["account"]
        for r in er
        if r["task"] == 2
    )
    n = len(wall[1])
    print(f"== {e}  ({n} trials)")
    print(
        f"  wall task1 {[round(x) for x in wall[1]]}s  task2 {[round(x) for x in wall[2]]}s  total median {round(st.median([a + b for a, b in zip(wall[1], wall[2])]))}s"
    )
    print(
        f"  success task1 {ok[1]}/{n}  task2 tests {ok[2]}/{n}  --account correct {acct}/{n}"
    )
    print(
        f"  requests {len(reqs)}  prompt tokens median {st.median(prompt) if prompt else 0:.0f} max {max(prompt, default=0)}  generated {toks}"
    )
    print(
        f"  TTFT median {st.median(ttft):.2f}s p90 {sorted(ttft)[int(0.9 * len(ttft))]:.2f}s sum {sum(ttft):.0f}s"
    )
    print(f"  decode {toks / dec:.1f} tok/s over {dec:.0f}s; engine busy {busy:.0f}s")

# Engine speed independent of trajectory: request time ~ new prompt tokens,
# generated tokens and a fixed overhead, fit by least squares.
import numpy as np

for e in engines:
    rows = []
    for line in open(R / f"{e}-requests.jsonl"):
        if line.startswith("{"):
            r = json.loads(line)
            u = r["usage"]
            rows.append(
                (
                    u["prompt_tokens"] - u["prompt_tokens_details"]["cached_tokens"],
                    u["completion_tokens"],
                    r["end"] - r["start"],
                )
            )
    a = np.array(rows, float)
    (p, g, c), *_ = np.linalg.lstsq(
        np.c_[a[:, 0], a[:, 1], np.ones(len(a))], a[:, 2], rcond=None
    )
    hit = 1 - a[:, 0].sum() / sum(
        json.loads(l)["usage"]["prompt_tokens"]
        for l in open(R / f"{e}-requests.jsonl")
        if l.startswith("{")
    )
    print(
        f"{e:14} cache hit {hit:5.1%}  uncached prompt {a[:, 0].sum():7.0f}  prefill {1 / p:5.0f} tok/s  decode {1 / g:5.1f} tok/s  overhead {c:5.2f}s"
    )

# Each engine's own decode clock: first sampled token to last, no client in between.
# Ours from timed_server.py, Splash's from the metrics it streams, mlx-serve's from its log.
import re


def clocks(e):
    """(tokens, decode seconds, rounds, verified rows or None) per request."""
    if (R / f"{e}-engine.jsonl").exists():
        for r in map(json.loads, open(R / f"{e}-engine.jsonl")):
            yield (
                r["gen"],
                r["decode"],
                len(r["rounds"]),
                sum(1 + d for d, _, _ in r["rounds"]),
            )
        return
    rows = [json.loads(l) for l in open(R / f"{e}-requests.jsonl") if l.startswith("{")]
    if any("metrics" in r for r in rows):
        for r in rows:
            m = r.get("metrics")
            if m:
                done = m["request_latency"]["first_token_to_done_ms"] / 1000
                yield m["decode"]["tokens"], done, m["speculation"]["cycles"], None
        return
    pending = None
    for line in open(R / f"{e}-server.log", errors="replace"):
        if m := re.search(r"rows_hist=(\S+)", line):
            pairs = [pair.split(":") for pair in m[1].split(",")]
            pending = (
                sum(int(v) for _, v in pairs),
                sum(int(k) * int(v) for k, v in pairs),
            )
        if m := re.search(r"<- \d+\+(\d+) tokens .*decode: ([\d.]+) tok/s", line):
            yield int(m[1]), int(m[1]) / float(m[2]), *(pending or (0, None))
            pending = None


for e in engines:
    rows = [r for r in clocks(e) if r[0] > 1]
    if not rows:
        continue
    toks, secs, rounds = (sum(r[i] for r in rows) for i in range(3))
    width = (
        "" if rows[0][3] is None else f"{sum(r[3] for r in rows) / rounds:.2f} rows, "
    )
    bands = []
    for lo, hi in ((0, 100), (100, 200), (200, 400), (400, 10**9)):
        band = [r for r in rows if lo <= r[0] < hi]
        if band:
            bands.append(
                f"{lo}+ {sum(r[0] for r in band) / sum(r[1] for r in band):.0f} (n={len(band)})"
            )
    print(
        f"{e:14} engine clock: {toks} tokens in {secs:5.0f}s = {toks / secs:5.1f} tok/s; {rounds} rounds, {width}{toks / rounds:.2f} tokens and {1000 * secs / rounds:.1f} ms a round; by response length: {', '.join(bands)}"
    )
