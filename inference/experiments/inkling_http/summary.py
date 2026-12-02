"""Show all warm buckets, including gate failures; don't time-filter the raw rows."""

import json
import sys
from pathlib import Path
from statistics import median


def main(path):
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    print("stack                 prompt    rows   pass    TTFT s    decode tok/s")
    for stack in dict.fromkeys(row["stack"] for row in rows):
        for n in (512, 2048, 8192):
            bucket = [
                x
                for x in rows
                if x["stack"] == stack and x["phase"] == "warm" and x["target"] == n
            ]
            valid = [
                x
                for x in bucket
                if x["p"] == n
                and x["n"] == 256
                and x["cached"] == 0
                and x["visible"] is not None
                and x["decode"] is not None
            ]
            times = (
                f"{median(x['visible'] for x in valid):8.3f}    {median(x['decode'] for x in valid):8.1f}"
                if len(valid) == len(bucket) == 3
                else "unmatched"
            )
            print(f"{stack:20} {n:6}    {len(bucket):4}   {len(valid):4}  {times}")


if __name__ == "__main__":
    main(
        Path(sys.argv[1])
        if len(sys.argv) > 1
        else Path(__file__).with_name("m5-exploratory.jsonl")
    )
