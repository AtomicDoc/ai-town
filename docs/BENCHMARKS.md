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

A full 3 × 3 × 3-seed pass at 20 minutes is about 9 hours of run time per model, plus about 2 minutes of setup per run.
