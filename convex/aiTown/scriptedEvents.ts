// Scripted unusual events for benchmark runs (M6). Unusual events (thefts,
// someone going broke and hungry) rarely happen on their own in a 20-minute
// run, but they are exactly where configs D and C call the LLM to decide. So
// run-benchmark.sh --events N stages N of them at evenly spaced times, chosen
// the same way for every config: from the seed and the event number.
//
// Event 1, 3, 5, ... is a theft (victims holding something are preferred);
// event 2, 4, 6, ... makes one NPC broke and hungry.
//
// Pure; keep free of server-only imports.

import { seededRandom } from './villagers';

export type ScriptedEvent =
  | { kind: 'theft'; thiefId: string; victimId: string }
  | { kind: 'brokeAndHungry'; playerId: string };

/** Numeric order of game ids like "p:12", so the pick doesn't depend on storage order. */
function byGameId(a: string, b: string): number {
  return Number(a.split(':')[1]) - Number(b.split(':')[1]);
}

export function pickScriptedEvent(
  seed: number,
  index: number,
  npcs: { playerId: string; holdsItems: boolean }[],
): ScriptedEvent | undefined {
  const sorted = [...npcs].sort((a, b) => byGameId(a.playerId, b.playerId));
  if (sorted.length === 0) return undefined;
  const rand = seededRandom(seed * 7919 + index);
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  if (index % 2 === 1) {
    if (sorted.length < 2) return undefined;
    const holders = sorted.filter((n) => n.holdsItems);
    const victim = pick(holders.length ? holders : sorted);
    const thief = pick(sorted.filter((n) => n.playerId !== victim.playerId));
    return { kind: 'theft', thiefId: thief.playerId, victimId: victim.playerId };
  }
  return { kind: 'brokeAndHungry', playerId: pick(sorted).playerId };
}
