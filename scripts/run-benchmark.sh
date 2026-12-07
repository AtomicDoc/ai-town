#!/usr/bin/env bash
# One benchmark run (M6). Run on Molly from ~/npc-project/ai-town, with the
# Convex containers up. `npm run dev` should NOT be running (it re-runs init).
#
#   scripts/run-benchmark.sh --config D --npcs 20 --minutes 30
#   scripts/run-benchmark.sh --config C --npcs 50 --minutes 60 --model llama3.1:8b --seed 2
#   scripts/run-benchmark.sh --config D --npcs 20 --minutes 20 --events 4   # 4 scripted events
#
# Steps:
#   1. set DECISION_POLICY / EXPERIMENT_CONFIG / EXPERIMENT_RUN_ID / KEEP_WORLD_RUNNING
#      (and OLLAMA_MODEL if --model is given)
#   2. wipe the world (metrics tables are kept) and re-initialize it, so every
#      run starts identically: 50 coins each, empty inventories, nobody hungry,
#      no memories, beliefs, or opinions
#   3. add generated villagers up to --npcs (deterministic for --seed)
#   4. warm the model up (untraced), start the GPU sampler, run for --minutes
#   5. stop the world and export this run's llmCalls, decisions, GPU samples,
#      and settings to experiments/<run-id>/
#
# Summarize all runs afterwards with: node scripts/analyze-runs.mjs
set -euo pipefail
cd "$(dirname "$0")/.."

CONFIG=""
NPCS=5
MINUTES=30
MODEL=""
SEED=1
EVENTS=0
RUN_ID=""
usage() {
  sed -n '2,9p' "$0"
  exit 1
}
while [ $# -gt 0 ]; do
  case "$1" in
    --config) CONFIG="$2"; shift 2 ;;
    --npcs) NPCS="$2"; shift 2 ;;
    --minutes) MINUTES="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --seed) SEED="$2"; shift 2 ;;
    --events) EVENTS="$2"; shift 2 ;;
    --run-id) RUN_ID="$2"; shift 2 ;;
    *) usage ;;
  esac
done
case "$CONFIG" in
  A) POLICY=traditional ;;
  C) POLICY=llm-heavy ;;
  D) POLICY=hybrid ;;
  *) echo "--config must be A, C, or D"; usage ;;
esac

log() { echo "[$(date +%H:%M:%S)] $*"; }
# npx convex, without npm's update notices.
cx() { npx convex "$@" 2> >(grep -v '^npm notice' >&2); }
# Run a query that returns a number and print just the number.
num() { cx run "$@" | grep -E '^[0-9]+$' | tail -1; }
wait_for() { # wait_for <description> <tries> <check-function>: re-run the check until it passes
  local what="$1" tries="$2" check="$3"
  for _ in $(seq 1 "$tries"); do
    if "$check"; then return 0; fi
    sleep 2
  done
  log "Timed out waiting for: $what"
  exit 1
}
wipe_done() { [ "$(num testing:wipeRemaining)" = "0" ]; }
have_agents() { [ "$(num testing:agentCount)" -ge "$WANT_AGENTS" ] 2> /dev/null; }

if [ -n "$MODEL" ]; then
  cx env set OLLAMA_MODEL "$MODEL" > /dev/null
fi
MODEL_IN_USE="$(cx env get OLLAMA_MODEL 2> /dev/null || true)"
MODEL_IN_USE="${MODEL_IN_USE:-default}"
if [ -z "$RUN_ID" ]; then
  RUN_ID="${CONFIG}-${NPCS}npc-$(echo "$MODEL_IN_USE" | tr -c 'A-Za-z0-9.\n' '_')-s${SEED}-$(date +%Y%m%d-%H%M%S)"
fi
OUT="experiments/$RUN_ID"
mkdir -p "$OUT"
log "Run $RUN_ID: config $CONFIG ($POLICY), $NPCS NPCs, $MINUTES min, model $MODEL_IN_USE"

GPU_PID=""
cleanup() {
  [ -n "$GPU_PID" ] && kill "$GPU_PID" 2> /dev/null || true
  cx env remove EXPERIMENT_RUN_ID > /dev/null 2>&1 || true
}
trap cleanup EXIT

# 1. Settings (before the world starts, so every step is tagged).
cx env set DECISION_POLICY "$POLICY" > /dev/null
cx env set EXPERIMENT_CONFIG "$CONFIG" > /dev/null
cx env set EXPERIMENT_RUN_ID "$RUN_ID" > /dev/null
cx env set KEEP_WORLD_RUNNING true > /dev/null

# 2. Fresh world.
log "Wiping the world (metrics are kept)..."
cx run testing:wipeAllTables > /dev/null
wait_for "wipe to finish" 200 wipe_done
BASE=$((NPCS < 5 ? NPCS : 5))
log "Creating a new world with $BASE base characters..."
cx run init "{\"numAgents\": $BASE}" > /dev/null
WANT_AGENTS=$BASE
wait_for "base characters" 60 have_agents

# 3. Generated villagers.
EXTRA=$((NPCS - BASE))
if [ "$EXTRA" -gt 0 ]; then
  log "Adding $EXTRA generated villagers (seed $SEED)..."
  cx run testing:addVillagers "{\"count\": $EXTRA, \"seed\": $SEED}" > /dev/null
  WANT_AGENTS=$NPCS
  wait_for "villagers" 90 have_agents
fi

# 4. Warm-up, GPU sampler, run.
if [ "$POLICY" != traditional ]; then
  log "Warming up the model (untraced)..."
  cx run testing:testCompletion > /dev/null || log "Warm-up failed; continuing"
fi
if command -v nvidia-smi > /dev/null; then
  scripts/gpu-monitor.sh "$OUT/gpu.csv" 1000 > /dev/null &
  GPU_PID=$!
else
  log "nvidia-smi not found: no GPU samples for this run"
fi
START_MS=$(date +%s%3N)
log "Running for $MINUTES minutes with $EVENTS scripted events (unattended; Ctrl+C aborts and still cleans up)..."
# Scripted events at evenly spaced times: event i at i/(N+1) of the run.
TOTAL=$((MINUTES * 60))
ELAPSED=0
for i in $(seq 1 "$EVENTS"); do
  AT=$((TOTAL * i / (EVENTS + 1)))
  sleep $((AT - ELAPSED))
  ELAPSED=$AT
  log "Event $i/$EVENTS: $(cx run testing:injectEvent "{\"seed\": $SEED, \"index\": $i}" | tail -1)"
done
sleep $((TOTAL - ELAPSED))
END_MS=$(date +%s%3N)

# 5. Stop and export.
log "Stopping the world and exporting..."
cx run testing:stop > /dev/null || true
[ -n "$GPU_PID" ] && kill "$GPU_PID" 2> /dev/null || true
GPU_PID=""
cat > "$OUT/meta.json" << EOF
{
  "runId": "$RUN_ID",
  "config": "$CONFIG",
  "policy": "$POLICY",
  "npcs": $NPCS,
  "minutes": $MINUTES,
  "seed": $SEED,
  "events": $EVENTS,
  "model": "$MODEL_IN_USE",
  "startedAt": $START_MS,
  "endedAt": $END_MS,
  "gitCommit": "$(git rev-parse --short HEAD)"
}
EOF
# Page through this run's rows (meta.json is already written, so a failed
# export can be retried with: node scripts/export-run.mjs <runId> <dir>).
node scripts/export-run.mjs "$RUN_ID" "$OUT"
log "Done: $OUT ($(wc -l < "$OUT/llmCalls.jsonl") LLM calls, $(wc -l < "$OUT/decisions.jsonl") decisions)"
