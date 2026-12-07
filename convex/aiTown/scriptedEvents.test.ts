import { pickScriptedEvent } from './scriptedEvents';
import { agentInputs } from './agentInputs';
import { hungerLevel, EAT_AT } from './needs';
import type { Game } from './game';

const npcs = [
  { playerId: 'p:10', holdsItems: false },
  { playerId: 'p:2', holdsItems: true },
  { playerId: 'p:4', holdsItems: false },
  { playerId: 'p:6', holdsItems: true },
];

describe('pickScriptedEvent', () => {
  test('odd events are thefts, even events are broke-and-hungry', () => {
    expect(pickScriptedEvent(1, 1, npcs)?.kind).toBe('theft');
    expect(pickScriptedEvent(1, 2, npcs)?.kind).toBe('brokeAndHungry');
    expect(pickScriptedEvent(1, 3, npcs)?.kind).toBe('theft');
  });

  test('deterministic, and independent of the order NPCs are listed in', () => {
    const a = pickScriptedEvent(7, 1, npcs);
    expect(pickScriptedEvent(7, 1, [...npcs].reverse())).toEqual(a);
  });

  test('thefts pick a victim who holds something, and a different thief', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const e = pickScriptedEvent(seed, 1, npcs);
      if (e?.kind !== 'theft') throw new Error('expected a theft');
      expect(['p:2', 'p:6']).toContain(e.victimId);
      expect(e.thiefId).not.toBe(e.victimId);
    }
  });

  test('not enough NPCs: no theft', () => {
    expect(pickScriptedEvent(1, 1, [npcs[0]])).toBeUndefined();
    expect(pickScriptedEvent(1, 1, [])).toBeUndefined();
  });
});

describe('staging inputs', () => {
  function fakeGame() {
    const players = new Map<string, any>([
      ['p:2', { id: 'p:2', position: { x: 10, y: 10 }, inventory: { bread: 3 }, coins: 40 }],
      ['p:4', { id: 'p:4', position: { x: 40, y: 40 }, inventory: {}, coins: 50 }],
      ['p:6', { id: 'p:6', position: { x: 12, y: 11 }, inventory: {}, coins: 50 }],
    ]);
    const agents = new Map<string, any>([
      ['a:2', { id: 'a:2', playerId: 'p:2' }],
      ['a:4', { id: 'a:4', playerId: 'p:4' }],
      ['a:6', { id: 'a:6', playerId: 'p:6' }],
    ]);
    const playerDescriptions = new Map([
      ['p:2', { name: 'Alice' }],
      ['p:4', { name: 'Bob' }],
      ['p:6', { name: 'Lucky' }],
    ]);
    return {
      game: { world: { players, agents }, playerDescriptions } as unknown as Game,
      players,
      agents,
    };
  }

  test('stageTheft: item moves, witnesses near the victim react, thief remembers', () => {
    const { game, players, agents } = fakeGame();
    // Bob (far away) steals from Alice; Lucky stands next to Alice.
    const result = agentInputs.stageTheft.handler(game, 1000, {
      thiefId: 'p:4',
      victimId: 'p:2',
    } as any);
    expect(result).toEqual({ item: 'bread', took: true, witnesses: ['p:6'] });
    expect(players.get('p:2').inventory).toEqual({ bread: 2 });
    expect(players.get('p:4').inventory).toEqual({ bread: 1 });
    expect(agents.get('a:2').pendingEvents).toEqual([
      expect.objectContaining({ kind: 'robbed', subject: 'p:4' }),
    ]);
    expect(agents.get('a:6').pendingEvents).toEqual([
      expect.objectContaining({ kind: 'witnessedTheft', subject: 'p:4', victim: 'p:2' }),
    ]);
    expect(agents.get('a:4').recentActions[0].description).toBe('stole bread from Alice');
  });

  test('stageBrokeAndHungry: no coins, no bread, hungry enough to trigger the event', () => {
    const { game, players, agents } = fakeGame();
    agentInputs.stageBrokeAndHungry.handler(game, 5_000_000, { playerId: 'p:2' } as any);
    expect(players.get('p:2').coins).toBe(0);
    expect(players.get('p:2').inventory).toEqual({});
    expect(hungerLevel(agents.get('a:2').needs.lastAteAt, 5_000_000)).toBeGreaterThanOrEqual(
      EAT_AT,
    );
  });
});
