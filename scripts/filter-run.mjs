// Keep only the JSONL rows (from `npx convex data <table> --format jsonl`)
// whose runId matches. Usage: ... | node scripts/filter-run.mjs <runId> > out.jsonl
import { createInterface } from 'node:readline';

const runId = process.argv[2];
if (!runId) {
  console.error('usage: node scripts/filter-run.mjs <runId>');
  process.exit(1);
}
const rows = [];
for await (const line of createInterface({ input: process.stdin })) {
  const text = line.trim();
  if (!text.startsWith('{')) continue; // skip notices or blank lines
  try {
    const row = JSON.parse(text);
    if (row.runId === runId) rows.push(row);
  } catch {
    // not a data row
  }
}
// `convex data` lists newest first; write oldest first.
rows.sort((a, b) => (a.startedAt ?? a.at ?? 0) - (b.startedAt ?? b.at ?? 0));
for (const row of rows) process.stdout.write(JSON.stringify(row) + '\n');
