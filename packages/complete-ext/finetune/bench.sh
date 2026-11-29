#!/usr/bin/env bash
# The typing-suggestion bench (Ümit #14949, #14950): each week, after weekly.sh has retrained LFM3, the other small
# models are fine-tuned on the same export and every model is tested against the live one on the same cut points.
# Nothing here goes live; it only measures. Called by weekly.sh with the live units stopped, on the same booking.
#
# Models: LFM3 1.7B untrained; Qwen3.5-2B, MiniCPM5-2B and Granite 4.2 3B (Ümit #18984) untrained and fine-tuned
# (train.py --base, our LoRA settings; Qwen and Granite with 1,024-token windows: 2,048 does not fit the 9.3 GiB cap).
# Besides the scores, each row gives the median ms per suggestion, the GPU memory its server held, and how long its
# fine-tuning took: the models run on our own GPU, so these are their cost (Ümit #18984).
# Outputs: <week>/bench/ (eval-<model>/ with table.md, results.jsonl, summary.json; train-<model>/ with the LoRA and
# train-log.json); one line per model per week in $HUB_HOME/finetune/suggest-bench.jsonl; table.md for the post.
# A fine-tuned GGUF is deleted after its test (rebuilt next week); the untrained ones stay in $HUB_HOME/models.
#
# Usage: bench.sh WEEK_DIR LIVE_GGUF   (QUICK=1: 5 training steps, 60 cut points, no history line: checks the wiring.)
# BENCH_GPU / BENCH_BOOKING: another booked GPU than the weekly one (GPU 3, r_9e07e06d2fab), e.g. for a rerun.
set -Eeuo pipefail

WEEK=$1 LIVE=$2
QUICK=${QUICK:-0}
HERE=$(cd "$(dirname "$0")" && pwd)
# The Hub's folder, as hubHome() (packages/protocol/src/home.ts): ~/.agent-bus wherever it exists, else ~/.agent-hub.
HUB_HOME=$HOME/.agent-bus
[[ -e $HUB_HOME ]] || HUB_HOME=$HOME/.agent-hub
PY=$HUB_HOME/ask-eval/glide-venv/bin/python
LLAMA=$HUB_HOME/ask-eval/llama.cpp-cuda
SERVER=$LLAMA/build/bin/llama-server
# agent-bus: the command's name before 1.0.1, still installed where agent-hub is not.
AGENT_HUB=$HOME/.local/bin/agent-hub
[[ -x $AGENT_HUB ]] || AGENT_HUB=$HOME/.local/bin/agent-bus
# The timer's PATH lacks ~/.bun/bin, where Bun usually is: the 2026-11-29 run failed every test with "bun: command not found".
BUN=$(command -v bun || echo "$HOME/.bun/bin/bun")
BOOKING=${BENCH_BOOKING:-r_9e07e06d2fab}
GPU=${BENCH_GPU:-3}
MODELS=$HUB_HOME/models
DB=$HUB_HOME/message-bus.sqlite
HISTORY=$HUB_HOME/finetune/suggest-bench.jsonl
HF=$HOME/.cache/huggingface/hub
OUT=$WEEK/bench$([[ $QUICK == 1 ]] && echo -quick || true)
SAMPLES=$([[ $QUICK == 1 ]] && echo 60 || echo 3000)

# name | Hugging Face folder | window tokens
TUNE=(
  "Qwen3.5-2B|$HF/models--Qwen--Qwen3.5-2B/snapshots/15852e8c16360a2fea060d615a32b45270f8a8fc|1024"
  "MiniCPM5-2B|$HF/models--openbmb--MiniCPM5-2B/snapshots/42433e90dad95123ab87729fd7011e7110629556|2048"
  "Granite-4.2-3B|$HF/models--ibm-granite--granite-4.2-3b/snapshots/4e9c275e232f10211ec88644d106a1f6a1b60e06|1024"
)
# label | GGUF (fine-tuned ones are added as they are made)
TEST=(
  "LFM3-1.7B|$MODELS/LFM3-1.7B-BF16.gguf"
  "Qwen3.5-2B|$MODELS/Qwen3.5-2B-BF16.gguf"
  "MiniCPM5-2B|$MODELS/MiniCPM5-2B-BF16.gguf"
  "Granite-4.2-3B|$MODELS/Granite-4.2-3B-BF16.gguf"
)

log() { echo "$(date '+%F %T') bench: $*"; }
umask 077
mkdir -p "$OUT"
CUTOFF=$(jq -r '.cutoff_ms / 1000 | strftime("%Y-%m-%dT%H:%M:%SZ")' "$WEEK/data/stats.json")
# One copy of the messages for every test (codex #19072): the live Hub gains messages during the hours this runs, so
# reading it live gave each pairing a slightly different set of cut points (2,938 of 3,000 in common on 2026-11-29).
SNAP=$OUT/messages-snapshot.sqlite
rm -f "$SNAP"
"$BUN" -e 'import { Database } from "bun:sqlite"; const [src, dst] = process.argv.slice(-2); new Database(src, { readonly: true }).run("VACUUM INTO ?", [dst]);' "$DB" "$SNAP"

stop_servers() { pkill -f -- "--port 998[12] " 2>/dev/null || true; sleep 2; }
trap stop_servers EXIT

healthy() { # port seconds
  local start=$SECONDS
  until curl -sf "http://127.0.0.1:$1/health" >/dev/null; do ((SECONDS - start < $2)) || return 1; sleep 1; done
}

gpu_mib() { # port: GPU memory (MiB) of the llama-server on it (its wrapper process holds none)
  local pids
  pids=$(pgrep -f -- "--port $1 " | paste -sd'|' -) || return 0
  nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits |
    awk -F', *' -v re="^($pids)\$" '$1 ~ re { s += $2 } END { if (s) print s }'
}

for entry in "${TUNE[@]}"; do
  IFS='|' read -r name base tokens <<<"$entry"
  work=$OUT/train-$name
  mkdir -p "$work"
  free=$(nvidia-smi -i "$GPU" --query-gpu=memory.free --format=csv,noheader,nounits)
  if ((free < 10000)); then log "$name: GPU $GPU has only $free MiB free; not trained this week"; continue; fi
  log "$name: training (${tokens}-token windows)"
  quick=()
  [[ $QUICK == 1 ]] && quick=(--max-steps 5 --max-windows 24)
  if ! (cd "$HERE" && PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True PYTHONUNBUFFERED=1 "$AGENT_HUB" run "$BOOKING" -- "$PY" train.py \
    --base "$base" --data "$WEEK/data" --out "$work" --people can,umit --device cuda --micro-batch 1 --checkpointing \
    --max-gib 9.3 --max-tokens "$tokens" "${quick[@]}" >"$work/train.log" 2>&1); then
    log "$name: training failed (tail of $work/train.log below)"; tail -5 "$work/train.log"; continue
  fi
  if ! PYTHONPATH=$HUB_HOME/finetune/suggest-candidates/pydeps "$PY" "$LLAMA/convert_hf_to_gguf.py" "$work/merged" \
    --outtype bf16 --outfile "$OUT/$name-tuned-BF16.gguf" >"$work/convert.log" 2>&1; then
    log "$name: conversion failed ($work/convert.log)"; continue
  fi
  rm -rf "$work/merged"
  TEST+=("$name-tuned|$OUT/$name-tuned-BF16.gguf")
done

# Each model alone on the GPU (codex #19043, Ümit #19036): the paired tests share the GPU and run eight cut points at a
# time, so their times are not a model's own. solo.ts replays the first 200 cut points one at a time against one
# server: median latency and GPU cost per 1,000 suggestions at $2.49/GPU-hour. Every checkpoint is timed itself, the
# tuned ones before their GGUF is deleted (codex #19072: a tuned model can answer longer or shorter than its base).
mkdir -p "$OUT/solo"
solo_time() { # label gguf
  local replay=$OUT/eval-LFM3-1.7B/results.jsonl
  [[ -f $2 && -f $replay ]] || return 0
  pkill -f -- "--port 9983 " 2>/dev/null || true
  "$AGENT_HUB" run "$BOOKING" -- "$SERVER" -m "$2" --host 127.0.0.1 --port 9983 -ngl 99 -c 8192 -np 1 --no-webui >"$OUT/solo/$1.server.log" 2>&1 &
  if healthy 9983 300; then
    (cd "$HERE" && "$BUN" run solo.ts http://127.0.0.1:9983 --results "$replay" --db "$SNAP" --n "$([[ $QUICK == 1 ]] && echo 20 || echo 200)" \
      --out "$OUT/solo/$1.json" >"$OUT/solo/$1.log" 2>&1) || log "$1: solo timing failed ($OUT/solo/$1.log)"
  else
    log "$1: solo server did not come up"
  fi
  pkill -f -- "--port 9983 " 2>/dev/null || true
  sleep 2
}

for entry in "${TEST[@]}"; do
  IFS='|' read -r label gguf <<<"$entry"
  eval_out=$OUT/eval-$label
  mkdir -p "$eval_out"
  [[ -f $gguf ]] || { log "$label: no $gguf; skipped"; continue; }
  stop_servers
  "$AGENT_HUB" run "$BOOKING" -- "$SERVER" -m "$LIVE" --host 127.0.0.1 --port 9981 -ngl 99 -c 8192 -np 2 --no-webui >"$eval_out/server-live.log" 2>&1 &
  "$AGENT_HUB" run "$BOOKING" -- "$SERVER" -m "$gguf" --host 127.0.0.1 --port 9982 -ngl 99 -c 8192 -np 2 --no-webui >"$eval_out/server.log" 2>&1 &
  if ! healthy 9981 300 || ! healthy 9982 300; then log "$label: a test server did not come up ($eval_out)"; continue; fi
  log "$label: testing on $SAMPLES cut points after $CUTOFF"
  if ! (cd "$HERE" && "$BUN" run eval.ts http://127.0.0.1:9981 http://127.0.0.1:9982 --db "$SNAP" --people can,umit --cutoff "$CUTOFF" \
    --out "$eval_out" --samples "$SAMPLES" --labels "live LFM3,$label" >"$eval_out/eval.log" 2>&1); then
    log "$label: test failed ($eval_out/eval.log)"; continue
  fi
  gpu_mib 9982 >"$eval_out/gpu-mib.txt"
  [[ -s $OUT/live-gpu-mib.txt ]] || gpu_mib 9981 >"$OUT/live-gpu-mib.txt"
  stop_servers
  solo_time "$label" "$gguf"
  if [[ $gguf == "$OUT"/* ]]; then rm -f "$gguf"; fi
done
stop_servers
solo_time live "$LIVE"
rm -f "$SNAP"

# One row per model, "all" cut points: the live model once (from the first test), then each tested model.
# table.md columns: cut points, model, n, next-word top-1, shown, right of shown, shown & right, words saved per shown,
# words saved per cut, median ms. Then where only one of the two was right, how often each (vs live), the model alone
# (median ms, $ per 1,000), the server's GPU memory and the fine-tuning's minutes ("–": not fine-tuned).
gib() { [[ -s $1 ]] && awk '{ printf "%.1f GB", $1 / 1024 }' "$1" || echo "?"; }
minutes() { [[ -f $1 ]] && jq -r "$2 / 60 | round | tostring + \" min\"" "$1" || echo "–"; }
solo() { [[ -f $OUT/solo/$1.json ]] && jq -r '"\(.medianMs) ms | $\(.costPer1000)"' "$OUT/solo/$1.json" || echo "? | ?"; }
row() { # eval dir, model label in its table, row label, vs live, solo, GPU memory, fine-tuning
  grep -m1 -F "| all | $2 |" "$1/table.md" | awk -F'|' -v m="$3" -v v="$4" -v s="$5" -v g="$6" -v t="$7" \
    '{printf "| %s |%s|%s|%s| %s | %s | %s | %s |\n", m, $8, $5, $10, v, s, g, t}'
}
{
  echo "| model | suggested & right | next word right | words saved per place | only this / only live right | ms alone | \$ per 1,000 | GPU memory | fine-tuning |"
  echo "|---|---|---|---|---|---|---|---|---|"
  first=1
  for entry in "${TEST[@]}"; do
    IFS='|' read -r label _ <<<"$entry"
    d=$OUT/eval-$label
    [[ -f $d/table.md ]] || { echo "| $label | not tested this week | | | | | | | |"; continue; }
    ((first)) && row "$d" "live LFM3" "LFM3-1.7B fine-tuned (live)" "–" "$(solo live)" "$(gib "$OUT/live-gpu-mib.txt")" \
      "$(minutes "$WEEK/train-log.json" .train_seconds)" && first=0
    tuned=–
    [[ $label == *-tuned ]] && tuned=$(minutes "$OUT/train-${label%-tuned}/train-log.json" .total_seconds)
    vs=$(jq -r '"\(.rightWins) / \(.rightLosses)"' "$d/summary.json")
    row "$d" "$label" "$label" "$vs" "$(solo "$label")" "$(gib "$d/gpu-mib.txt")" "$tuned"
  done
} >"$OUT/table.md"

if [[ $QUICK != 1 ]]; then
  for entry in "${TEST[@]}"; do
    IFS='|' read -r label _ <<<"$entry"
    s=$OUT/eval-$label/summary.json
    [[ -f $s ]] || continue
    jq -c --arg week "$(basename "$WEEK")" --arg model "$label" \
      '{week: $week, model: $model, cutoff, cuts, shownRight: .shownRight.tuned, top1: .top1.tuned,
        liveShownRight: .shownRight.base, liveTop1: .top1.base, rightWins, rightLosses}' "$s" >>"$HISTORY"
  done
fi
log "done: $OUT/table.md"
