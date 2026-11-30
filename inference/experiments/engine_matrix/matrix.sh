#!/bin/sh
# Every engine, same prompts (BENCH_EPOCH), one at a time.
# S holds the other engines' checkouts (mtplx, omlx-src); B the scripts and results.
HERE=$(cd "$(dirname "$0")" && pwd)
S=${ENGINES_DIR:-$HOME/engines}
B=${BENCH:-$HERE}
export MAXTOK=${MAXTOK:-512} RUNS=${RUNS:-3} BENCH_EPOCH=${BENCH_EPOCH:-r3}
T=${LABEL:-$BENCH_EPOCH}
wait_up() { for i in $(seq 1 200); do curl -s -m 2 "$1" | grep -q '"data"' && return; sleep 3; done; echo "server at $1 never came up"; }
clean() { # nothing else may hold the GPU or memory
  pkill -f dari_engine.cli; pkill -f "mtplx serve"; pkill -f mtplx.server.openai; pkill -f "mlx-serve --model"
  pkill -f "omlx serve"; pkill -f omlx-server; pkill -f llama-server; ollama stop inkling-2-mini:26b-a5b-nvfp4 2>/dev/null
  sleep 10
}
run() { # name
  clean
  case $1 in
  ours-official|ours-4bit)
    w=${1#ours-}
    (cd $HERE/../.. && ./dari-inference --port 8081 --context-window 50000 --weights $w > $B/$T-$1.log 2>&1 &)
    wait_up http://127.0.0.1:8081/v1/models
    $B/suite.sh ollama http://127.0.0.1:8081 inkling-2-mini $T-$1
    pkill -f dari_engine.cli ;;
  mtplx-quality|mtplx-bare-speed)
    pack=${1#mtplx-}
    ($S/mtplx/.venv/bin/mtplx serve --model ~/mtplx-packs/$pack --port 8000 --no-auth --ssd-session-cache off --context-window 50000 > $B/$T-$1.log 2>&1 &)
    wait_up http://127.0.0.1:8000/v1/models; sleep 10
    $B/suite.sh openai http://127.0.0.1:8000 $pack $T-$1
    pkill -f "mtplx serve"; pkill -f mtplx.server.openai ;;
  mlx-serve)
    (mlx-serve --model ~/.cache/huggingface/hub/models--thinkingmachines--Inkling-2-Mini/snapshots/c9d028302cd0f035fdf8e7e91f089a4ce94d2195 --serve --port 11234 --host 127.0.0.1 --ctx-size 50000 > $B/$T-$1.log 2>&1 &)
    wait_up http://127.0.0.1:11234/v1/models
    $B/suite.sh openai http://127.0.0.1:11234 c9d028302cd0f035fdf8e7e91f089a4ce94d2195 $T-$1
    pkill -f "mlx-serve --model" ;;
  omlx)
    ($S/omlx-src/.venv/bin/omlx serve --model-dir ~/omlx-models --port 8000 --no-cache > $B/$T-$1.log 2>&1 &)
    wait_up http://127.0.0.1:8000/v1/models
    $B/suite.sh openai http://127.0.0.1:8000 Inkling-2-Mini-oQ4e-mtp $T-$1
    pkill -f "omlx serve"; pkill -f omlx-server ;;
  llama.cpp)
    (llama-server -m ~/gguf-models/Inkling-2-Mini-NVFP4.gguf --port 8090 --host 127.0.0.1 -c 50000 -ngl 999 > $B/$T-$1.log 2>&1 &)
    wait_up http://127.0.0.1:8090/v1/models
    $B/suite.sh openai http://127.0.0.1:8090 x $T-$1
    pkill -f llama-server ;;
  ollama)
    $B/suite.sh ollama http://127.0.0.1:11435 inkling-2-mini:26b-a5b-nvfp4 $T-$1
    ollama stop inkling-2-mini:26b-a5b-nvfp4 ;;
  esac
  sleep 15
}
for e in ${ENGINES:-ours-official mtplx-quality ours-4bit mtplx-bare-speed mlx-serve omlx llama.cpp ollama}; do
  echo "== $e $(date +%H:%M)"; run $e
done
