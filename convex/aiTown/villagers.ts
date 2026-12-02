// Generated villagers for scaling runs (M6): 20 / 50 NPCs on top of the five
// hand-written characters in data/characters.ts.
//
// Deterministic: the same (count, seed, existing names) gives the same
// villagers, so every configuration in a sweep gets an identical population.
// Personas are templated from a trait + goal so they read like the originals
// ("<name> is the village baker ..."), with varied personalities.
//
// Pure; keep free of server-only imports.

import { JOB_DEFINITIONS, JobKind } from './jobs';

export type VillagerSpec = {
  name: string;
  character: string;
  identity: string;
  plan: string;
  job: JobKind;
  shift?: { start: number; end: number };
  /** Spot near the job's workplace, so workers of one job don't share a tile. */
  workplaceTarget: { x: number; y: number };
};

const NAMES = [
  'Ada',
  'Bram',
  'Cora',
  'Dov',
  'Edda',
  'Finn',
  'Greta',
  'Hal',
  'Ines',
  'Jory',
  'Kai',
  'Lena',
  'Milo',
  'Nell',
  'Oskar',
  'Pia',
  'Quinn',
  'Rosa',
  'Sven',
  'Tilda',
  'Ulf',
  'Vera',
  'Wren',
  'Xavi',
  'Yara',
  'Zeke',
  'Abel',
  'Bea',
  'Cyril',
  'Dina',
  'Emil',
  'Fay',
  'Gus',
  'Hedy',
  'Ivo',
  'Juno',
  'Kip',
  'Lotte',
  'Mags',
  'Ned',
  'Olga',
  'Pim',
  'Rhea',
  'Sami',
  'Tobin',
  'Uma',
  'Vik',
  'Wilma',
  'Yuri',
  'Zelda',
  'Arlo',
  'Bess',
  'Cato',
  'Dora',
  'Elio',
  'Flora',
  'Gil',
  'Hana',
  'Iggy',
  'Jade',
];

const TRAITS = [
  'is cheerful and talks to anyone who will listen',
  'is quiet and suspicious of strangers',
  'is generous to a fault and hates to see anyone go hungry',
  'complains constantly about prices',
  'is superstitious and reads omens into everything',
  'is ambitious and competitive, always comparing themselves to others',
  'is kind but forgetful',
  'loves to gossip and always knows the latest news',
  'is honest to a fault and cannot stand liars',
  'is lazy but charming',
  'is nervous and easily startled',
  'is proud of their work and hates being interrupted',
  'is stingy and counts every coin twice',
  'is curious about travelers and their stories',
  'is grumpy in the mornings and cheerful by evening',
  'is a romantic dreamer who writes poems in their spare time',
];

const PLANS = [
  'You want to save up money.',
  'You want to make friends in the village.',
  'You want to hear the latest news.',
  'You want a quiet, peaceful life.',
  'You want to be respected in the village.',
  'You want to make sure nobody cheats you.',
];

/** Job mix, cycled: 40% farm work, 40% shopkeeping, 20% baking. */
const JOB_CYCLE: JobKind[] = ['farmhand', 'shopkeeper', 'baker', 'farmer', 'shopkeeper'];

const CHARACTERS = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8'];

/** Offsets around a workplace, nearest first (slot 0 is the workplace itself). */
const SLOT_OFFSETS: [number, number][] = [
  [0, 0],
  [2, 0],
  [-2, 0],
  [0, 2],
  [0, -2],
  [2, 2],
  [-2, 2],
  [2, -2],
  [-2, -2],
  [4, 0],
  [-4, 0],
  [0, 4],
  [0, -4],
  [4, 2],
  [-4, 2],
  [4, -2],
  [-4, -2],
  [2, 4],
  [-2, 4],
  [2, -4],
  [-2, -4],
  [4, 4],
  [-4, 4],
  [4, -4],
  [-4, -4],
];

/** Small seeded PRNG (mulberry32): same seed, same sequence. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)];
}

/**
 * Generate `count` villagers. `existingNames` are skipped; `existingJobCounts`
 * (workers already holding each job) decides workplace slots, so new workers
 * spread out around the shared workplaces.
 */
export function generateVillagers(
  count: number,
  seed: number,
  existingNames: string[] = [],
  existingJobCounts: Partial<Record<JobKind, number>> = {},
): VillagerSpec[] {
  const rand = seededRandom(seed);
  const available = NAMES.filter((n) => !existingNames.includes(n));
  if (count > available.length) {
    throw new Error(`Can generate at most ${available.length} more villagers (asked for ${count})`);
  }
  const jobCounts: Partial<Record<JobKind, number>> = { ...existingJobCounts };
  let shopkeepers = existingJobCounts.shopkeeper ?? 0;
  const villagers: VillagerSpec[] = [];
  for (let i = 0; i < count; i++) {
    const nameIndex = Math.floor(rand() * available.length);
    const name = available.splice(nameIndex, 1)[0];
    const job = JOB_CYCLE[i % JOB_CYCLE.length];
    const def = JOB_DEFINITIONS[job];
    const trait = pick(rand, TRAITS);
    const plan = pick(rand, PLANS);
    const character = pick(rand, CHARACTERS);

    // Alternate shopkeepers between the morning (default) and evening shifts.
    let shift: VillagerSpec['shift'];
    if (job === 'shopkeeper') {
      if (shopkeepers % 2 === 1) shift = { start: 14, end: 22 };
      shopkeepers++;
    }

    const slot = jobCounts[job] ?? 0;
    jobCounts[job] = slot + 1;
    const [dx, dy] = SLOT_OFFSETS[slot % SLOT_OFFSETS.length];
    const workplaceTarget = { x: def.workplaceTarget.x + dx, y: def.workplaceTarget.y + dy };

    villagers.push({
      name,
      character,
      identity: `${name} is a ${def.title} at ${def.place}. ${name} ${trait}.`,
      plan,
      job,
      ...(shift ? { shift } : {}),
      workplaceTarget,
    });
  }
  return villagers;
}
