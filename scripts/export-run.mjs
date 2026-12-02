// Export one benchmark run's llmCalls and decisions to JSONL, page by page.
//
//   node scripts/export-run.mjs <runId> <outDir>
//
// Calls the internal query metrics:exportRunPage over Convex's HTTP API (the
// same endpoint `npx convex run` uses), authenticated with the admin key from
// .env.local. The key is only sent to your own deployment and never printed.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [runId, outDir] = process.argv.slice(2);
if (!runId || !outDir) {
  console.error('usage: node scripts/export-run.mjs <runId> <outDir>');
  process.exit(1);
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

mkdirSync(outDir, { recursive: true });
for (const table of ['llmCalls', 'decisions']) {
  const rows = [];
  let cursor = null;
  for (;;) {
    const page = await callQuery('metrics:exportRunPage', { table, runId, cursor, numItems: 1000 });
    rows.push(...page.page);
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  rows.sort((a, b) => (a.startedAt ?? a.at ?? 0) - (b.startedAt ?? b.at ?? 0));
  writeFileSync(
    join(outDir, `${table}.jsonl`),
    rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''),
  );
  console.log(`${table}: ${rows.length} rows`);
}
