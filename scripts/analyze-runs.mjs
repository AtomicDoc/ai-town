// Summarize benchmark runs (M6). Reads every experiments/<runId>/ folder made by
// scripts/run-benchmark.sh (meta.json, llmCalls.jsonl, decisions.jsonl, gpu.csv)
// and writes:
//   experiments/summary.csv          one row per run (for spreadsheets / plotting)
//   experiments/summary.md           the same as a Markdown table
//   experiments/<runId>/purposes.csv per-purpose LLM latency and tokens
//
// Usage: node scripts/analyze-runs.mjs [experiments-dir]
// No dependencies; runs anywhere with Node 18+.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1];
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round = (x, digits = 1) => (x === null || x === undefined ? '' : Number(x.toFixed(digits)));

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().startsWith('{'))
    .map((l) => JSON.parse(l));
}

function readGpuCsv(path) {
  if (!existsSync(path)) return [];
  const [header, ...lines] = readFileSync(path, 'utf8').trim().split('\n');
  const cols = header.split(',');
  return lines
    .map((l) => l.split(','))
    .filter((parts) => parts.length === cols.length)
    .map((parts) => Object.fromEntries(cols.map((c, i) => [c, Number(parts[i])])));
}

/** Per-purpose LLM stats for one run. */
export function purposeStats(calls) {
  const groups = new Map();
  for (const c of calls) {
    const key = `${c.kind}:${c.purpose}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  return [...groups.values()]
    .map((g) => {
      const ms = g.map((c) => c.durationMs);
      return {
        kind: g[0].kind,
        purpose: g[0].purpose,
        calls: g.length,
        failed: g.filter((c) => !c.ok).length,
        p50Ms: percentile(ms, 50),
        p95Ms: percentile(ms, 95),
        meanMs: round(mean(ms), 0),
        promptTokens: g.reduce((a, c) => a + (c.promptTokens ?? 0), 0),
        completionTokens: g.reduce((a, c) => a + (c.completionTokens ?? 0), 0),
      };
    })
    .sort((a, b) => b.calls - a.calls);
}

/** One summary row for a run. */
export function summarizeRun(meta, calls, decisions, gpu) {
  const minutes = (meta.endedAt - meta.startedAt) / 60_000;
  const npcHours = (meta.npcs * minutes) / 60;
  const inWindow = (t) => t >= meta.startedAt && t <= meta.endedAt;
  const runCalls = calls.filter((c) => inWindow(c.startedAt));
  const chat = runCalls.filter((c) => c.kind === 'chat');
  const chatMs = chat.map((c) => c.durationMs);
  const runDecisions = decisions.filter((d) => inWindow(d.at));
  const llmDecisions = runDecisions.filter((d) => d.mode !== 'scripted');
  const routine = runDecisions.filter((d) => d.trigger.startsWith('routine.'));
  const events = runDecisions.filter((d) => d.trigger.startsWith('event.'));
  const eventLatency = events.filter((d) => d.latencyMs !== undefined).map((d) => d.latencyMs);
  const idle = runDecisions.filter((d) => d.trigger === 'routine.idle');
  const perHour = (n) => (npcHours > 0 ? n / npcHours : null);

  const row = {
    runId: meta.runId,
    config: meta.config,
    npcs: meta.npcs,
    model: meta.model,
    seed: meta.seed,
    events: meta.events ?? 0,
    gpus: meta.gpus ?? 1,
    minutes: round(minutes, 1),
    llmCalls: runCalls.length,
    llmCallsPerNpcHour: round(perHour(runCalls.length)),
    llmFailed: runCalls.filter((c) => !c.ok).length,
    chatP50Ms: percentile(chatMs, 50) ?? '',
    chatP95Ms: percentile(chatMs, 95) ?? '',
    promptTokensPerNpcHour: round(perHour(chat.reduce((a, c) => a + (c.promptTokens ?? 0), 0)), 0),
    completionTokensPerNpcHour: round(
      perHour(chat.reduce((a, c) => a + (c.completionTokens ?? 0), 0)),
      0,
    ),
    decisions: runDecisions.length,
    routineDecisions: routine.length,
    eventDecisions: events.length,
    llmDecisions: llmDecisions.length,
    llmDecisionShare: runDecisions.length
      ? round(llmDecisions.length / runDecisions.length, 3)
      : '',
    llmFallbacks: runDecisions.filter((d) => d.mode === 'llm-fallback').length,
    eventDecisionP50Ms: percentile(eventLatency, 50) ?? '',
    // Config C free time: how often talking was possible, and how often chosen.
    idleDecisions: idle.length,
    idleTalkOffered: idle.filter((d) => (d.options ?? []).some((o) => o.startsWith('talk:')))
      .length,
    idleTalkChosen: idle.filter((d) => d.choice.startsWith('talk:')).length,
  };

  // Dual-GPU runs: how many calls each Ollama served (meta.ollamaHosts lists
  // them in GPU order) and its chat latency.
  const hosts = (meta.ollamaHosts ?? []).map((h) => h.replace(/\/+$/, ''));
  if (hosts.length > 1) {
    hosts.forEach((host, i) => {
      const mine = runCalls.filter((c) => c.endpoint === host);
      row[`llmCallsGpu${i}`] = mine.length;
      const ms = mine.filter((c) => c.kind === 'chat').map((c) => c.durationMs);
      row[`chatP50MsGpu${i}`] = percentile(ms, 50) ?? '';
    });
  }

  // GPU: mean/max utilization and mean memory per GPU during the run.
  const samples = gpu.filter((s) => inWindow(s.epoch_ms));
  for (const index of [...new Set(samples.map((s) => s.gpu_index))].sort()) {
    const mine = samples.filter((s) => s.gpu_index === index);
    row[`gpu${index}UtilMean`] = round(mean(mine.map((s) => s.util_gpu_pct)));
    row[`gpu${index}UtilMax`] = Math.max(...mine.map((s) => s.util_gpu_pct));
    row[`gpu${index}MemMeanMiB`] = round(mean(mine.map((s) => s.mem_used_mib)), 0);
  }
  return row;
}

function toCsv(rows) {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v) => {
    const s = v === undefined || v === null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return (
    [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n'
  );
}

function toMarkdown(rows, cols) {
  return [
    `| ${cols.join(' | ')} |`,
    `| ${cols.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${cols.map((c) => r[c] ?? '').join(' | ')} |`),
  ].join('\n');
}

export function analyze(dir) {
  const rows = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (!name.isDirectory()) continue;
    const runDir = join(dir, name.name);
    const metaPath = join(runDir, 'meta.json');
    if (!existsSync(metaPath)) continue;
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    const calls = readJsonl(join(runDir, 'llmCalls.jsonl'));
    const decisions = readJsonl(join(runDir, 'decisions.jsonl'));
    const gpu = readGpuCsv(join(runDir, 'gpu.csv'));
    const inRun = calls.filter((c) => c.startedAt >= meta.startedAt && c.startedAt <= meta.endedAt);
    writeFileSync(join(runDir, 'purposes.csv'), toCsv(purposeStats(inRun)));
    rows.push(summarizeRun(meta, calls, decisions, gpu));
  }
  rows.sort(
    (a, b) => `${a.config}${a.npcs}`.localeCompare(`${b.config}${b.npcs}`) || a.npcs - b.npcs,
  );
  writeFileSync(join(dir, 'summary.csv'), toCsv(rows));
  const mdCols = [
    'runId',
    'config',
    'npcs',
    'gpus',
    'model',
    'minutes',
    'llmCalls',
    'llmCallsPerNpcHour',
    'chatP50Ms',
    'chatP95Ms',
    'llmDecisionShare',
    'routineDecisions',
    'eventDecisions',
    'gpu0UtilMean',
    'gpu1UtilMean',
  ];
  writeFileSync(
    join(dir, 'summary.md'),
    `# Benchmark runs\n\nGenerated by scripts/analyze-runs.mjs. Full columns in summary.csv.\n\n${toMarkdown(rows, mdCols)}\n`,
  );
  return rows;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] ?? 'experiments';
  if (!existsSync(dir)) {
    console.error(`No ${dir}/ folder yet. Run scripts/run-benchmark.sh first.`);
    process.exit(1);
  }
  const rows = analyze(dir);
  console.log(
    `Summarized ${rows.length} run(s) -> ${join(dir, 'summary.csv')}, ${join(dir, 'summary.md')}`,
  );
}
