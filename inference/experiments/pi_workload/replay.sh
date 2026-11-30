#!/bin/sh
# sh replay.sh LABEL ENGINE...   (ours-official, ours-4bit, mlx-serve)
# BODIES are chat requests captured by proxy.py (BENCH_BODIES=DIR); P takes the results.
HERE=$(cd "$(dirname "$0")" && pwd)
P=${RESULTS:-${TMPDIR:-/tmp}/pi_workload}
INF=$(cd "$HERE/../.." && pwd)
SNAP=${SNAP:-$(ls -d $HOME/.cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/* | head -1)}
L=$1; shift; mkdir -p $P/replay
wait_up() { for i in $(seq 1 200); do curl -s -m 2 "$1" | grep -q '"data"' && return; sleep 3; done; echo "never came up"; }
for e in "$@"; do
  pkill -f dari_engine.cli; pkill -f "mlx-serve --model"; sleep 8
  case $e in
  ours-*) (cd $INF && ./dari-inference --port 8081 --context-window 50000 --weights ${e#ours-} > $P/replay/$L-$e.log 2>&1 &)
    up=http://127.0.0.1:8081; m=inkling-2-mini ;;
  mlx-serve) (mlx-serve --model $SNAP --serve --port 11234 --host 127.0.0.1 --ctx-size 50000 --os-reserve-gib 0 > $P/replay/$L-$e.log 2>&1 &)
    up=http://127.0.0.1:11234; m=c9d028302cd0f035fdf8e7e91f089a4ce94d2195 ;;
  esac
  wait_up $up/v1/models
  echo "== $e"
  python3 $HERE/replay.py $up $m $P/replay/$L-$e.json ${BODIES:-$P/bodies/00[1-9].json}
  pkill -f dari_engine.cli; pkill -f "mlx-serve --model"
done
