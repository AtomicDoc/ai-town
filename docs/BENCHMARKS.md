# Benchmarks (M6)

How to run the configuration × NPC-count × model sweep on Molly and summarize it.

## Before a session

```
cd ~/npc-project && docker compose up -d
cd ai-town && git checkout -- convex/_generated && git pull && npx convex dev --once
```

**Don't run `npm run dev` during benchmarks.** Its `predev` step re-runs `init`, and its watcher redeploys code mid-run. Use a separate `tmux` window for the run itself:

```
tmux new -s bench
```

## One run

```
scripts/run-benchmark.sh --config D --npcs 20 --minutes 30
```

| Flag | Meaning |
|---|---|
| `--config A\|C\|D` | A = traditional (0 model calls), D = hybrid, C = llm-heavy |
| `--npcs N` | total NPCs: the 5 hand-written characters + generated villagers (up to 65) |
| `--minutes M` | how long the world runs after setup (1 game day = 20 min) |
| `--model NAME` | sets `OLLAMA_MODEL` first (otherwise uses the current one) |
| `--seed S` | which generated villagers (same seed → same population) |
| `--events N` | stage N unusual events (thefts, broke-and-hungry NPCs) at evenly spaced times |
| `--gpus 1\|2` | 2 = also run a second Ollama on GPU 1 and split the NPCs between the GPUs (needs `--model`); see below |
| `--run-id ID` | defaults to `<config>-<N>npc-<model>-s<seed>-<timestamp>` |

Each run **wipes and re-creates the world** (the `llmCalls` and `decisions` tables are kept), so every run starts identically: 50 coins each, empty inventories, nobody hungry, no memories, beliefs, or opinions. It warms the model up with one untraced call, samples the GPUs every second, and writes:

```
experiments/<runId>/
  meta.json           settings, start/end times, git commit
  llmCalls.jsonl      every LLM/embedding call (purpose, latency, tokens)
  decisions.jsonl     every decision (routine/event, scripted/llm, choice,
                      and for LLM event decisions a one-sentence reason)
  gpu.csv             per-GPU utilization, memory, power, temperature
  messages.jsonl      every line of dialogue, with speaker names
  conversations.jsonl who talked with whom, when, for how many messages
  memories.jsonl      the NPCs' own memories: conversation summaries and
                      reflections (none in config A, which makes no model calls)
  agents.json         each NPC's final state: job, coins, items, hunger,
                      opinions, beliefs, recent actions
  transcripts.md      readable conversations, in game time
  thoughts.md         per NPC: memories, reasons for reactions to events,
                      free-time choices, and final state
```

`experiments/` is gitignored: **copy it off Molly after each session** (it's thesis data).

If a run's export ever fails, the data is still in Convex. Re-export it into the same folder without re-running:

```
node scripts/export-run.mjs <runId> experiments/<runId>
```

## Dual-GPU mode (`--gpus 2`)

The system Ollama only uses GPU 0; at 50 NPCs it saturates while GPU 1 sits idle. With `--gpus 2` the script:

1. **Starts a second Ollama** as your user (no sudo) with `scripts/second-ollama.sh`, pinned to GPU 1 (`CUDA_VISIBLE_DEVICES=1`) on port 11435. It listens only on the Docker bridge (`docker0`), so the Convex container can reach it but the network can't.
2. **Gets the models.** It reuses the system's downloaded models if your user can read `/usr/share/ollama/.ollama/models`; otherwise it pulls its own copy of the model and `mxbai-embed-large` into `~/.ollama` (one time, a few GB).
3. **Sets `OLLAMA_HOSTS`** to both URLs. Each NPC is assigned to one GPU by a hash of its player ID, so its conversations, memories, and embeddings always run on the same GPU. A conversation runs on the GPU of whoever is speaking.
4. **Checks** from inside the backend (`testing:pingOllamas`) that both Ollamas are reachable and have both models, and aborts if not. It also loads the model on both GPUs before the clock starts.
5. **Cleans up** when the run ends (or on Ctrl+C): stops the second Ollama and removes `OLLAMA_HOSTS`.

```
scripts/run-benchmark.sh --config C --npcs 50 --minutes 20 --events 4 --model llama3.1:8b --gpus 2
```

- **Results:** `meta.json` records `gpus` and the two URLs. Every LLM call records which Ollama served it (`endpoint`), and `summary.csv` gains `llmCallsGpu0/1` and `chatP50MsGpu0/1` next to the per-GPU utilization.
- **By hand:** `scripts/second-ollama.sh start llama3.1:8b`, `status`, and `stop`. The log is at `~/.npc-ollama-gpu1/ollama.log`.
- **If no `ollama` binary is found,** the script prints a one-line user install (`~/bin/ollama`, no sudo).
- **For the thesis:** report 1-GPU and 2-GPU runs as separate conditions. They're two separate Ollama servers, not one model split across both cards.

## Summarize

```
node scripts/analyze-runs.mjs
```

This writes `experiments/summary.csv` / `summary.md` (one row per run: LLM calls per NPC-hour, chat p50/p95 latency, tokens per NPC-hour, LLM share of decisions, GPU utilization) and `experiments/<runId>/purposes.csv` (latency and tokens per call purpose).

## Suggested sweep

Trim this to the GPU time you're allotted. Run A first: it needs no GPU, so it can go any time.

```
for npcs in 5 20 50; do for config in A D C; do for seed in 1 2 3; do
  scripts/run-benchmark.sh --config $config --npcs $npcs --minutes 20 --events 4 --seed $seed
done; done; done
node scripts/analyze-runs.mjs
```

- **20 minutes = one full game day,** so every run covers the same shifts (10-minute runs cover only half a day, and which half depends on when they start).
- **`--events 4`** stages 2 thefts and 2 broke-and-hungry NPCs at 1/5, 2/5, 3/5 and 4/5 of the run, chosen from the seed. Without it, unusual events almost never happen, and configs D and C barely exercise their event decisions.
- **Repeats:** 3 seeds (`--seed 1/2/3`) per cell for variance. The same seed gives the same villagers and the same event picks.
- **Model tiers:** repeat D and C with the 13–14B and ~30B models at the NPC count each can sustain.
- **Scaling:** repeat the 50-NPC D and C cells with `--gpus 2 --model <name>` to show what the second GPU buys.

A full 3 × 3 × 3-seed pass at 20 minutes is about 9 hours of run time per model, plus about 2 minutes of setup per run.
