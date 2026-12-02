import { generateVillagers, seededRandom } from './villagers';
import { Descriptions } from '../../data/characters';
import { JOB_DEFINITIONS } from './jobs';

const baseNames = Descriptions.map((d) => d.name);
const baseJobs = { farmer: 1, farmhand: 1, baker: 1, shopkeeper: 2 };

describe('generateVillagers', () => {
  test('deterministic for the same seed, different for another', () => {
    const a = generateVillagers(15, 1, baseNames, baseJobs);
    const b = generateVillagers(15, 1, baseNames, baseJobs);
    const c = generateVillagers(15, 2, baseNames, baseJobs);
    expect(a).toEqual(b);
    expect(a.map((v) => v.name)).not.toEqual(c.map((v) => v.name));
  });

  test('45 extra villagers for a 50-NPC run: unique names, none clash with the originals', () => {
    const villagers = generateVillagers(45, 1, baseNames, baseJobs);
    const names = villagers.map((v) => v.name);
    expect(new Set(names).size).toBe(45);
    expect(names.some((n) => baseNames.includes(n))).toBe(false);
  });

  test('job mix: 40% farm work, 40% shopkeepers, 20% bakers', () => {
    const villagers = generateVillagers(15, 1, baseNames, baseJobs);
    const count = (j: string) => villagers.filter((v) => v.job === j).length;
    expect(count('farmer') + count('farmhand')).toBe(6);
    expect(count('shopkeeper')).toBe(6);
    expect(count('baker')).toBe(3);
  });

  test('shopkeepers alternate morning and evening shifts', () => {
    // Two existing shopkeepers (Stella morning, Lucky evening) -> next is morning.
    const shops = generateVillagers(15, 1, baseNames, baseJobs).filter(
      (v) => v.job === 'shopkeeper',
    );
    expect(shops.map((s) => s.shift?.start ?? 6)).toEqual([6, 14, 6, 14, 6, 14]);
  });

  test('workers of one job get different spots around the workplace', () => {
    const bakers = generateVillagers(15, 1, baseNames, baseJobs).filter((v) => v.job === 'baker');
    const spots = bakers.map((b) => `${b.workplaceTarget.x},${b.workplaceTarget.y}`);
    expect(new Set(spots).size).toBe(bakers.length);
    const bakery = JOB_DEFINITIONS.baker.workplaceTarget;
    for (const b of bakers) {
      expect(Math.abs(b.workplaceTarget.x - bakery.x)).toBeLessThanOrEqual(4);
      expect(Math.abs(b.workplaceTarget.y - bakery.y)).toBeLessThanOrEqual(4);
    }
    // Slot 0 (the workplace itself) is taken by Alice, so new bakers start at slot 1.
    expect(spots).not.toContain(`${bakery.x},${bakery.y}`);
  });

  test('personas read like the originals', () => {
    const [v] = generateVillagers(1, 7, baseNames, baseJobs);
    expect(v.identity).toMatch(
      new RegExp(`^${v.name} is a farmhand at the wheat field\\. ${v.name} `),
    );
    expect(v.plan).toMatch(/^You want /);
    expect(v.character).toMatch(/^f[1-8]$/);
  });

  test('refuses to run out of names', () => {
    expect(() => generateVillagers(1000, 1)).toThrow('at most');
  });
});

test('seededRandom is reproducible and in [0, 1)', () => {
  const r1 = seededRandom(42);
  const r2 = seededRandom(42);
  for (let i = 0; i < 100; i++) {
    const x = r1();
    expect(x).toBe(r2());
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x).toBeLessThan(1);
  }
});
