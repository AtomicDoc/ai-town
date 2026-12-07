#!/usr/bin/env bash
# A second Ollama on GPU 1 for the dual-GPU benchmark (run-benchmark.sh --gpus 2),
# run as a Docker container next to the Convex backend (no sudo). The system
# Ollama keeps serving GPU 0 on port 11434; this one serves GPU 1.
#
#   scripts/second-ollama.sh start <model> [port]   # prints the URL for Convex on its last line
#   scripts/second-ollama.sh stop                   # stops it (and saves its log)
#   scripts/second-ollama.sh status
#
# Details:
#   - Joins the Convex backend container's Docker network, so the backend reaches
#     it by name (http://npc-ollama-gpu1:11434). That traffic stays between
#     containers, so the host firewall doesn't get in the way (a plain process
#     on the host was unreachable from the backend on Molly for that reason).
#   - Also published on 127.0.0.1:<port> (default 11435) for this script's own
#     checks; nothing outside the machine can reach it.
#   - Uses the same Ollama version as the system Ollama when that image exists,
#     so both GPUs run the same server code.
#   - Models live in ~/.ollama/models (pulled once: the chat model plus
#     mxbai-embed-large). Runs as your user, so the files stay yours.
#   - Log (saved on stop): ~/.npc-ollama-gpu1/ollama.log
set -euo pipefail

ACTION="${1:-}"
NAME=npc-ollama-gpu1
STATE="$HOME/.npc-ollama-gpu1"
LOG="$STATE/ollama.log"
mkdir -p "$STATE"

running() { [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2> /dev/null)" = true ]; }
save_log() { docker logs "$NAME" > "$LOG" 2>&1 || true; }

case "$ACTION" in
  stop)
    if docker inspect "$NAME" > /dev/null 2>&1; then
      save_log
      docker rm -f "$NAME" > /dev/null && echo "Stopped second Ollama (log: $LOG)"
    else
      echo "Second Ollama not running"
    fi
    exit 0
    ;;
  status)
    if running; then echo "running (container $NAME)"; else echo "not running"; fi
    exit 0
    ;;
  start) ;;
  *)
    sed -n '2,8p' "$0"
    exit 1
    ;;
esac

MODEL="${2:?usage: second-ollama.sh start <model> [port]}"
PORT="${3:-11435}"
EMBED_MODEL="${OLLAMA_EMBEDDING_MODEL:-mxbai-embed-large}"
LOCAL="http://127.0.0.1:$PORT"
URL="http://$NAME:11434"

fail() {
  echo "$1" >&2
  docker inspect "$NAME" > /dev/null 2>&1 && save_log && docker rm -f "$NAME" > /dev/null
  exit 1
}

# The Convex backend's network: the container must join it to be reachable by name.
BACKEND="$(docker ps --format '{{.Names}} {{.Image}}' | awk '/convex-backend/{print $1; exit}')"
[ -z "$BACKEND" ] && fail "No running Convex backend container found (docker ps shows no convex-backend image)."
NETWORK="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$BACKEND" | awk '{print $1}')"

if ! running; then
  docker rm -f "$NAME" > /dev/null 2>&1 || true # a stopped leftover from an earlier run

  # Same server version as the system Ollama on GPU 0, if Docker Hub has it.
  VERSION="$(curl -sf http://127.0.0.1:11434/api/version | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"
  IMAGE="ollama/ollama:${VERSION:-latest}"
  if ! docker image inspect "$IMAGE" > /dev/null 2>&1 && ! docker pull -q "$IMAGE" > /dev/null 2>&1; then
    echo "Warning: no image $IMAGE; using ollama/ollama:latest (GPU 0 runs ${VERSION:-an unknown version})" >&2
    IMAGE=ollama/ollama:latest
    docker pull -q "$IMAGE" > /dev/null
  fi

  mkdir -p "$HOME/.ollama/models"
  echo "Starting second Ollama ($IMAGE) on GPU 1 as container $NAME on network $NETWORK" >&2
  if ! docker run -d --name "$NAME" --gpus device=1 --network "$NETWORK" \
    -p "127.0.0.1:$PORT:11434" --user "$(id -u):$(id -g)" \
    -e HOME=/tmp -e OLLAMA_MODELS=/models -e OLLAMA_KEEP_ALIVE=30m \
    -v "$HOME/.ollama/models:/models" "$IMAGE" > /dev/null; then
    fail "Docker couldn't start a container with GPU 1. If the error mentions a GPU or device driver, Docker on this machine can't hand GPUs to containers (that needs nvidia-container-toolkit). Ask an admin to install it, or to allow TCP 11435 from Docker networks (172.16.0.0/12) through the host firewall."
  fi
fi

for _ in $(seq 1 60); do
  curl -sf "$LOCAL/api/tags" > /dev/null && break
  sleep 1
done
curl -sf "$LOCAL/api/tags" > /dev/null || fail "Second Ollama didn't start; see $LOG"

for m in "$MODEL" "$EMBED_MODEL"; do
  TAGS="$(curl -sf "$LOCAL/api/tags" || true)"
  if ! grep -q "\"name\":\"$m" <<< "$TAGS"; then
    echo "Pulling $m into ~/.ollama/models (one time)..." >&2
    docker exec "$NAME" ollama pull "$m" >&2 || fail "Pulling $m failed"
  fi
done

# Load the chat model onto GPU 1 now, so the first real call isn't a 30 s load.
curl -sf "$LOCAL/api/generate" \
  -d "{\"model\": \"$MODEL\", \"prompt\": \"hi\", \"stream\": false, \"options\": {\"num_predict\": 1}}" \
  > /dev/null || fail "Warm-up call failed; see $LOG"

# A GPU run needs the model in GPU memory; size_vram 0 means it fell back to the CPU.
PS="$(curl -sf "$LOCAL/api/ps" || true)"
if ! grep -qE '"size_vram":[1-9]' <<< "$PS"; then
  fail "The second Ollama loaded $MODEL on the CPU, not GPU 1 (the container can't see the GPU); see $LOG"
fi

echo "$URL"
