#!/bin/sh
# usage: suite.sh API URL MODEL LABEL  — copy + prose workloads, 3 runs each
# B holds this directory's scripts and the prompt file source.go.txt (kept from the Go build by its name), and takes the results.
B=${BENCH:-$(cd "$(dirname "$0")" && pwd)}
python3 -I $B/raw.py $1 $2 $3 $B/copy-$4.jsonl $4 $B/source.go.txt ${RUNS:-3} ${MAXTOK:-256} > /dev/null
BENCH_QUESTION="Explain in detail, in plain English prose and without quoting any code, what this file does, how its pieces fit together, and what could go wrong." \
python3 -I $B/raw.py $1 $2 $3 $B/prose-$4.jsonl $4 $B/source.go.txt ${RUNS:-3} ${MAXTOK:-256} > /dev/null
python3 $B/summary.py $B/copy-$4.jsonl $B/prose-$4.jsonl
