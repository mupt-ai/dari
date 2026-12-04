#!/bin/sh
# Pi coding workload, one engine at a time, on this Mac.
#   ENGINES="ours-official splash mlx-serve" TRIALS=5 LABEL=m5 BENCH_EFFORT=low sh run.sh
# Requests sample at each engine's default temperature; BENCH_TEMPERATURE=0 makes them greedy.
#   python3 summary.py $RESULTS/m5        (RESULTS defaults to $TMPDIR/pi_workload)
# Needs pi on PATH, the engines installed (./dari-inference install; brew install
# incoai/tap/splash; brew install ddalcu/mlx-serve/mlx-serve) and the official
# checkpoint in the Hugging Face cache (hf download thinkingmachines/Inkling-2-Mini).
HERE=$(cd "$(dirname "$0")" && pwd)
P=$HERE
INF=$(cd "$HERE/../.." && pwd)
SNAP=${SNAP:-$(ls -d $HOME/.cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/* | head -1)}
L=${LABEL:-p1}; R=${RESULTS:-${TMPDIR:-/tmp}/pi_workload}/$L; mkdir -p $R
# pi writes its own files beside its configuration: give it a copy.
rm -rf $R/agent; cp -R $P/agent $R/agent; export PI_CODING_AGENT_DIR=$R/agent
T1='The tests fail. Run `python3 -m unittest` to see the failures, fix the bugs in the ledger package (do not change the tests), and rerun the tests until they all pass.'
T2='Add an `--account NAME` option to `python3 -m ledger.cli` that limits the report to transactions in that account. Add a test for it in tests/test_ledger.py and make sure every test passes.'
wait_up() { for i in $(seq 1 200); do curl -s -m 2 "$1" | grep -q '"data"' && return; sleep 3; done; echo "server at $1 never came up"; }
clean() { pkill -f dari_engine.cli; pkill -f "timed_serve[r].py"; pkill -f "serve-nativ[e]"; pkill -f "server\\.serve[r] "; pkill -f "mlx-serve --model"; pkill -f proxy.py; sleep 10; }
pi_run() { # dir log message [extra]
  (cd $1 && perl -e 'alarm shift; exec @ARGV' 1200 pi --offline -p --mode json --model bench/inkling-2-mini \
    -nc -ne -ns -np --no-mcp --session-dir $1/.sessions $4 "$3" > $2 2>&1)
}
for e in ${ENGINES:-ours-official mlx-serve}; do
  echo "== $e $(date +%H:%M)"; clean
  case $e in
  ours-*) (cd $INF && PYTHONPATH=$INF .venv/bin/python -P experiments/pi_workload/timed_server.py $R/$e-engine.jsonl --port 8081 --context-window 50000 --weights ${e#ours-} > $R/$e-server.log 2>&1 &)
    up=http://127.0.0.1:8081; m=inkling-2-mini ;;
  splash*) (splash serve --model thinkingmachines/Inkling-2-Mini --language-only --port 18000 --max-context 50K $SPLASH_FLAGS > $R/$e-server.log 2>&1 &)
    up=http://127.0.0.1:18000; m=thinkingmachines/Inkling-2-Mini ;;
  mlx-serve*) (mlx-serve --model $SNAP --serve --port 11234 --host 127.0.0.1 --ctx-size ${MLX_CTX:-50000} $MLX_FLAGS > $R/$e-server.log 2>&1 &)
    up=http://127.0.0.1:11234; m=c9d028302cd0f035fdf8e7e91f089a4ce94d2195 ;;
  esac
  wait_up $up/v1/models
  (python3 $P/proxy.py 9100 $up $R/$e-requests.jsonl $m &) ; sleep 2
  w=$R/$e-warm; rm -rf $w; cp -R $P/fixture $w; pi_run $w $R/$e-warm.jsonl 'Reply with the word ready.'
  echo warm >> $R/$e-requests.jsonl
  for t in $(seq 1 ${TRIALS:-3}); do
    d=$R/$e-$t; rm -rf $d; cp -R $P/fixture $d
    for task in 1 2; do
      echo "trial $t task $task" >> $R/$e-requests.jsonl
      s=$(python3 -c 'import time;print(time.time())')
      if [ $task = 1 ]; then pi_run $d $R/$e-$t-t1.jsonl "$T1"; else pi_run $d $R/$e-$t-t2.jsonl "$T2" -c; fi
      rc=$?
      f=$(python3 -c 'import time;print(time.time())')
      (cd $d && python3 -m unittest > $R/$e-$t-t$task-tests.txt 2>&1); ok=$?
      acct=$(cd $d && python3 -m ledger.cli sample.csv --account card 2>&1 | tr '\n' '|')
      echo "{\"engine\":\"$e\",\"trial\":$t,\"task\":$task,\"start\":$s,\"end\":$f,\"pi_rc\":$rc,\"tests_ok\":$((ok==0)),\"account\":\"$(echo $acct | sed 's/"/\\"/g')\"}" >> $R/runs.jsonl
      echo "  $e trial $t task $task: $(python3 -c "print(round($f-$s,1))")s pi=$rc tests_ok=$((ok==0))"
    done
  done
  pkill -f proxy.py; pkill -f dari_engine.cli; pkill -f "timed_serve[r].py"; pkill -f "serve-nativ[e]"; pkill -f "server\\.serve[r] "; pkill -f "mlx-serve --model"; sleep 15
done
echo DONE
