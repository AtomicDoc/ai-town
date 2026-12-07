#!/usr/bin/env bash
# A second Ollama pinned to GPU 1, run as your own user (no sudo), for the
# dual-GPU benchmark (run-benchmark.sh --gpus 2). The system Ollama keeps
# serving GPU 0 on port 11434; this one serves GPU 1.
#
#   scripts/second-ollama.sh start <model> [port]   # prints the URL for Convex on its last line
#   scripts/second-ollama.sh stop                   # stops it
#   scripts/second-ollama.sh status
#
# Details:
#   - Binds to the Docker bridge address (docker0), so the Convex container can
#     reach it as host.docker.internal but the rest of the network can't.
#   - Reuses the system's downloaded models if your user can read them
#     (/usr/share/ollama/.ollama/models); otherwise pulls its own copy into
#     ~/.ollama/models once (the chat model plus mxbai-embed-large).
#   - Log: ~/.npc-ollama-gpu1/ollama.log
set -euo pipefail

ACTION="${1:-}"
STATE="$HOME/.npc-ollama-gpu1"
PIDFILE="$STATE/ollama.pid"
LOG="$STATE/ollama.log"
mkdir -p "$STATE"

running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2> /dev/null; }

case "$ACTION" in
  stop)
    if running; then
      kill "$(cat "$PIDFILE")" && echo "Stopped second Ollama (pid $(cat "$PIDFILE"))"
    else
      echo "Second Ollama not running"
    fi
    rm -f "$PIDFILE"
    exit 0
    ;;
  status)
    if running; then echo "running (pid $(cat "$PIDFILE"))"; else echo "not running"; fi
    exit 0
    ;;
  start) ;;
  *)
    sed -n '2,9p' "$0"
    exit 1
    ;;
esac

MODEL="${2:?usage: second-ollama.sh start <model> [port]}"
PORT="${3:-11435}"
EMBED_MODEL="${OLLAMA_EMBEDDING_MODEL:-mxbai-embed-large}"

OLLAMA_BIN="$(command -v ollama || true)"
[ -z "$OLLAMA_BIN" ] && [ -x "$HOME/bin/ollama" ] && OLLAMA_BIN="$HOME/bin/ollama"
if [ -z "$OLLAMA_BIN" ]; then
  echo "No ollama binary found. Install a user copy (no sudo needed):" >&2
  echo "  curl -L https://ollama.com/download/ollama-linux-amd64.tgz | tar -xz -C ~/   # gives ~/bin/ollama" >&2
  exit 1
fi

BIND="$(ip -4 -o addr show docker0 2> /dev/null | awk '{print $4}' | cut -d/ -f1 | head -1)"
if [ -z "$BIND" ]; then
  echo "Warning: no docker0 address found; binding to 0.0.0.0 (reachable from the network)" >&2
  BIND="0.0.0.0"
fi
LOCAL="http://$([ "$BIND" = 0.0.0.0 ] && echo 127.0.0.1 || echo "$BIND"):$PORT"

SYSTEM_MODELS=/usr/share/ollama/.ollama/models
if [ -r "$SYSTEM_MODELS/manifests" ] && [ -r "$SYSTEM_MODELS/blobs" ]; then
  export OLLAMA_MODELS="$SYSTEM_MODELS"
  export OLLAMA_NOPRUNE=1 # never touch the shared model store
  SHARED_MODELS=1
else
  SHARED_MODELS=0
fi

if ! running; then
  echo "Starting second Ollama on GPU 1 at $BIND:$PORT (models: ${OLLAMA_MODELS:-~/.ollama/models})" >&2
  CUDA_VISIBLE_DEVICES=1 OLLAMA_HOST="$BIND:$PORT" OLLAMA_KEEP_ALIVE=30m \
    nohup "$OLLAMA_BIN" serve > "$LOG" 2>&1 &
  echo $! > "$PIDFILE"
fi
for _ in $(seq 1 60); do
  curl -sf "$LOCAL/api/tags" > /dev/null && break
  sleep 1
done
if ! curl -sf "$LOCAL/api/tags" > /dev/null; then
  echo "Second Ollama didn't start; see $LOG" >&2
  exit 1
fi

for m in "$MODEL" "$EMBED_MODEL"; do
  if ! curl -sf "$LOCAL/api/tags" | grep -q "\"name\":\"$m"; then
    if [ "$SHARED_MODELS" = 1 ]; then
      echo "Model $m isn't in the shared model store; ask for it to be pulled into the system Ollama" >&2
      exit 1
    fi
    echo "Pulling $m into ~/.ollama/models (one time)..." >&2
    OLLAMA_HOST="$LOCAL" "$OLLAMA_BIN" pull "$m" >&2
  fi
done

# Load the chat model onto GPU 1 now, so the first real call isn't a 30 s load.
curl -sf "$LOCAL/api/generate" \
  -d "{\"model\": \"$MODEL\", \"prompt\": \"hi\", \"stream\": false, \"options\": {\"num_predict\": 1}}" \
  > /dev/null || echo "Warning: warm-up call failed; see $LOG" >&2

echo "http://host.docker.internal:$PORT"
