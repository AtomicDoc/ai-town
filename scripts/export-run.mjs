// Export one benchmark run, page by page, before the next run wipes the world.
//
//   node scripts/export-run.mjs <runId> <outDir>
//
// Writes to <outDir>:
//   llmCalls.jsonl, decisions.jsonl   metrics for this run (by runId)
//   messages.jsonl                    every line of dialogue, with speaker names
//   conversations.jsonl               who talked with whom, when, how long
//   memories.jsonl                    NPCs' own memories: conversation summaries
//                                     and reflections (what they were thinking)
//   agents.json                       each NPC's final state: job, money, items,
//                                     hunger, opinions, beliefs, recent actions
//   transcripts.md                    readable conversations, in game time
//   thoughts.md                       per NPC: memories, decision reasons,
//                                     free-time choices, final state
//
// Calls internal queries over Convex's HTTP API (/api/function, the endpoint
// `npx convex run` uses) with the admin key from .env.local, which is only sent
// to your own deployment and never printed.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [runId, outDir] = process.argv.slice(2);
if (!runId || !outDir) {
  console.error('usage: node scripts/export-run.mjs <runId> <outDir>');
  process.exit(1);
}

// Keep in sync with GAME_DAY_LENGTH in convex/constants.ts.
const GAME_DAY_MS = 20 * 60 * 1000;
function gameTime(ms) {
  const minutes = Math.floor(((ms % GAME_DAY_MS) / GAME_DAY_MS) * 24 * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function readEnvFile(path) {
  const env = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}

const env = { ...readEnvFile('.env.local'), ...process.env };
const url = env.CONVEX_SELF_HOSTED_URL;
const adminKey = env.CONVEX_SELF_HOSTED_ADMIN_KEY;
if (!url || !adminKey) {
  console.error('CONVEX_SELF_HOSTED_URL / CONVEX_SELF_HOSTED_ADMIN_KEY not found in .env.local');
  process.exit(1);
}

async function callQuery(path, args) {
  const response = await fetch(`${url}/api/function`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Convex ${adminKey}` },
    body: JSON.stringify({ path, args, format: 'json' }),
  });
  const body = await response.json().catch(() => ({}));
  if (body.status === 'success') return body.value;
  throw new Error(
    `${path} failed (HTTP ${response.status}): ${body.errorMessage ?? JSON.stringify(body)}`,
  );
}

async function allPages(path, args) {
  const rows = [];
  let cursor = null;
  for (;;) {
    const page = await callQuery(path, { ...args, cursor });
    rows.push(...page.page);
    if (page.isDone) return rows;
    cursor = page.continueCursor;
  }
}

const writeJsonl = (name, rows) =>
  writeFileSync(
    join(outDir, name),
    rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''),
  );
const byTime = (key) => (a, b) => (a[key] ?? 0) - (b[key] ?? 0);

mkdirSync(outDir, { recursive: true });

// 1. Metrics for this run.
const metrics = {};
for (const table of ['llmCalls', 'decisions']) {
  const rows = await allPages('metrics:exportRunPage', { table, runId, numItems: 1000 });
  rows.sort((a, b) => (a.startedAt ?? a.at ?? 0) - (b.startedAt ?? b.at ?? 0));
  writeJsonl(`${table}.jsonl`, rows);
  metrics[table] = rows;
  console.log(`${table}: ${rows.length} rows`);
}

// 2. What happened in the world (the next run wipes it).
const snapshot = await callQuery('runExport:worldSnapshot', {});
const nameOf = (id) => snapshot.names.find((n) => n.playerId === id)?.name ?? id;

const messages = (await allPages('runExport:worldPage', { table: 'messages' }))
  .sort(byTime('at'))
  .map((m) => ({ ...m, speaker: nameOf(m.author) }));
writeJsonl('messages.jsonl', messages);

const finished = await allPages('runExport:worldPage', { table: 'archivedConversations' });
const conversations = [
  ...finished.map((c) => ({ ...c, finished: true })),
  ...snapshot.activeConversations.map((c) => ({ ...c, finished: false })),
]
  .map((c) => ({ ...c, participantNames: c.participants.map(nameOf) }))
  .sort(byTime('created'));
writeJsonl('conversations.jsonl', conversations);

const memories = (await allPages('runExport:worldPage', { table: 'memories' }))
  .sort(byTime('at'))
  .map((m) => ({ ...m, npc: nameOf(m.playerId), aboutNames: m.about.map(nameOf) }));
writeJsonl('memories.jsonl', memories);

writeFileSync(join(outDir, 'agents.json'), JSON.stringify(snapshot.npcs, null, 2) + '\n');

// 3. Readable transcripts.
const transcript = [`# Conversations: ${runId}`, ''];
for (const c of conversations) {
  const lines = messages.filter((m) => m.conversationId === c.id);
  if (lines.length === 0) continue;
  transcript.push(
    `## ${c.participantNames.join(' & ')}, ${gameTime(c.created)}${c.finished ? '' : ' (still talking at the end)'}`,
    '',
    ...lines.map((m) => `- **${m.speaker}** (${gameTime(m.at)}): ${m.text}`),
    '',
  );
}
if (transcript.length === 2) transcript.push('_No conversations in this run._');
writeFileSync(join(outDir, 'transcripts.md'), transcript.join('\n') + '\n');

// 4. Readable per-NPC thoughts: memories, decision reasons, free time, final state.
const decisions = metrics.decisions;
const thoughts = [`# What the NPCs were thinking and doing: ${runId}`, ''];
for (const npc of snapshot.npcs) {
  thoughts.push(`## ${npc.name}${npc.job ? `, ${npc.job}` : ''}`, '');
  const mine = memories.filter((m) => m.playerId === npc.playerId);
  if (mine.length) {
    thoughts.push('**Memories** (in their own words):', '');
    for (const m of mine) {
      thoughts.push(`- ${gameTime(m.at)} [${m.type}, importance ${m.importance}] ${m.description}`);
    }
    thoughts.push('');
  }
  const events = decisions.filter(
    (d) => d.playerId === npc.playerId && d.trigger.startsWith('event.'),
  );
  if (events.length) {
    thoughts.push('**Reactions to events:**', '');
    for (const d of events) {
      thoughts.push(
        `- ${gameTime(d.at)} ${d.trigger.slice('event.'.length)} → **${d.choice}** (${d.mode})${d.reason ? `: "${d.reason}"` : ''}`,
      );
    }
    thoughts.push('');
  }
  const idle = decisions.filter((d) => d.playerId === npc.playerId && d.trigger === 'routine.idle');
  if (idle.length) {
    thoughts.push('**Free-time choices:**', '');
    for (const d of idle) thoughts.push(`- ${gameTime(d.at)} ${d.choice}`);
    thoughts.push('');
  }
  thoughts.push(
    `**At the end:** ${npc.coins} coins, carrying ${
      Object.entries(npc.inventory)
        .map(([k, v]) => `${v} ${k}`)
        .join(', ') || 'nothing'
    }, hunger ${npc.hunger}/100.`,
  );
  if (npc.recentActions.length) {
    thoughts.push(
      `Recently: ${npc.recentActions.map((a) => `${a.description}${a.place ? ` at ${a.place}` : ''}`).join('; ')}.`,
    );
  }
  if (npc.beliefs.length) thoughts.push(`Believes: ${npc.beliefs.join(' ')}`);
  const opinions = Object.entries(npc.opinions).filter(([, s]) => Math.abs(s) >= 5);
  if (opinions.length) {
    thoughts.push(
      `Opinions: ${opinions.map(([n, s]) => `${n} ${s > 0 ? '+' : ''}${s}`).join(', ')}.`,
    );
  }
  thoughts.push('');
}
writeFileSync(join(outDir, 'thoughts.md'), thoughts.join('\n') + '\n');

console.log(
  `messages: ${messages.length}, conversations: ${conversations.length}, memories: ${memories.length}, npcs: ${snapshot.npcs.length}`,
);
