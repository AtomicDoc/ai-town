import {
  DEFAULT_IDLE_EMOJI,
  MAX_RECENT_ACTIONS,
  PLACES,
  RecentAction,
  idlePrompt,
  nearestPlace,
  parseIdlePlan,
  recentActionsPrompt,
  recordAction,
} from './idle';
import { GAME_DAY_LENGTH } from '../constants';
import { freeToTalk } from './idle';
import { newJob } from './jobs';

const square = PLACES.find((p) => p.name === 'the village square')!;
const grove = PLACES.find((p) => p.name === 'the west grove')!;

describe('places', () => {
  test('include the workplaces once each', () => {
    const names = PLACES.map((p) => p.name);
    expect(names).toContain('the wheat field');
    expect(names).toContain('the bakery');
    expect(names).toContain('the village shop');
    expect(new Set(names).size).toBe(names.length);
  });

  test('nearestPlace', () => {
    expect(nearestPlace({ x: 9, y: 14 }).name).toBe('the west grove');
  });
});

describe('parseIdlePlan', () => {
  test('well-formed reply', () => {
    expect(parseIdlePlan('the west grove | reading a book under a tree | 📖', square)).toEqual({
      place: grove,
      description: 'reading a book under a tree',
      emoji: '📖',
    });
  });

  test('tolerates chatter, casing, quotes, and a missing "the"', () => {
    const plan = parseIdlePlan(
      'Here is my plan:\nWest Grove | "Kicking rocks along the path." | 🪨',
      square,
    );
    expect(plan).toEqual({
      place: grove,
      description: 'kicking rocks along the path',
      emoji: '🪨',
    });
  });

  test('unknown place falls back; missing emoji gets the default', () => {
    expect(parseIdlePlan('the moon | stargazing |', square)).toEqual({
      place: square,
      description: 'stargazing',
      emoji: DEFAULT_IDLE_EMOJI,
    });
  });

  test('no usable activity: undefined (caller uses a stock activity)', () => {
    expect(parseIdlePlan('I am not sure.', square)).toBeUndefined();
    expect(parseIdlePlan('the bakery | | 🍞', square)).toBeUndefined();
  });

  test('long activities are trimmed', () => {
    const plan = parseIdlePlan(`the bakery | ${'smelling bread '.repeat(10)} | 🍞`, square)!;
    expect(plan.description.length).toBeLessThanOrEqual(48);
  });
});

describe('recent actions', () => {
  test('keeps the last few and phrases them for prompts with game times', () => {
    const agent: { recentActions?: RecentAction[] } = {};
    const at = (hour: number) => 1000 * GAME_DAY_LENGTH + (hour / 24) * GAME_DAY_LENGTH;
    recordAction(agent, at(8), 'reading a book', 'the west grove');
    recordAction(agent, at(9.5), 'confronted Traveler');
    recordAction(agent, at(11), 'kicking rocks', 'the village square');
    expect(recentActionsPrompt(agent)).toBe(
      'Recently you: reading a book at the west grove (08:00); confronted Traveler (09:30); kicking rocks at the village square (11:00).',
    );
    for (let i = 0; i < 10; i++) recordAction(agent, at(12), `thing ${i}`);
    expect(agent.recentActions).toHaveLength(MAX_RECENT_ACTIONS);
    expect(recentActionsPrompt({})).toBeUndefined();
  });
});

test('idlePrompt lists the places and the reply format', () => {
  const [system] = idlePrompt({ name: 'Lucky', identity: 'Lucky runs the shop.', context: [] });
  expect(system.content).toContain('the west grove');
  expect(system.content).toContain('place | what you do');
});

describe('talking as a free-time choice (config C)', () => {
  const people = [
    { playerId: 'p:4', name: 'Bob', role: 'farmer' },
    { playerId: 'p:1', name: 'Traveler' },
  ];

  test('the prompt is neutral: both options named, formatted, and exemplified', () => {
    const [system] = idlePrompt({ name: 'Lucky', identity: '', context: [], people });
    const text = system.content;
    expect(text).toContain(
      'decide how to spend it: go somewhere and do something, or find someone to talk to.',
    );
    expect(text).toContain('People free to talk right now: Bob (farmer), Traveler.');
    expect(text).toContain('Reply on one line, in one of these formats:');
    expect(text).toContain('talk to <name> | what you want to talk about | one emoji');
    expect(text).toContain('talk to Bob | asking how their day is going | 🗣️');
    expect(text).toContain('the west grove | reading a book under a tree | 📖');
    // No leftover wording that privileges the place option.
    expect(text).not.toMatch(/exactly this format|if you'd rather/);
  });

  test('talkFirst puts the talk option first everywhere', () => {
    const lines = idlePrompt({
      name: 'Lucky',
      identity: '',
      context: [],
      people,
      talkFirst: true,
    })[0].content.split('\n');
    const index = (s: string) => lines.findIndex((l) => l.startsWith(s));
    expect(lines.some((l) => l.includes('find someone to talk to, or go somewhere'))).toBe(true);
    expect(index('People free to talk')).toBeLessThan(index('Places you can go'));
    expect(index('talk to <name>')).toBeLessThan(index('place | what you do'));
    expect(index('talk to Bob')).toBeLessThan(index('the west grove |'));
  });

  test('with nobody free, only the place option is shown and the prompt says so', () => {
    const text = idlePrompt({ name: 'Lucky', identity: '', context: [] })[0].content;
    expect(text).toContain('Nobody is free to talk right now.');
    expect(text).toContain('Reply on one line, in this format:');
    expect(text).not.toContain('talk to');
  });

  test('parses "talk to <name>" into a talk plan', () => {
    expect(parseIdlePlan('talk to Bob | asking about the harvest | 🌾', square, people)).toEqual({
      place: square,
      description: 'asking about the harvest',
      emoji: '🌾',
      talkTo: 'p:4',
    });
    expect(
      parseIdlePlan('Talking with traveler | stories from the road |', square, people),
    ).toEqual({
      place: square,
      description: 'stories from the road',
      emoji: '🗣️',
      talkTo: 'p:1',
    });
  });

  test('someone not on offer is not a talk plan', () => {
    expect(parseIdlePlan('talk to Zed | gossip | 🗣️', square, people)?.talkTo).toBeUndefined();
  });
});

describe('freeToTalk', () => {
  const at = (hour: number) => 1000 * GAME_DAY_LENGTH + (hour / 24) * GAME_DAY_LENGTH;
  const names = [
    { playerId: 'p:1', name: 'Traveler' },
    { playerId: 'p:2', name: 'Alice' },
    { playerId: 'p:3', name: 'Lucky' },
    { playerId: 'p:4', name: 'Bob' },
    { playerId: 'p:5', name: 'Pete' },
  ];
  const world = {
    players: [
      { id: 'p:3', position: { x: 0, y: 0 } },
      { id: 'p:1', human: 'Me', position: { x: 9, y: 0 } },
      { id: 'p:2', position: { x: 1, y: 0 } },
      { id: 'p:4', position: { x: 3, y: 0 } },
      { id: 'p:5', position: { x: 2, y: 0 } },
    ],
    agents: [
      { playerId: 'p:2', job: newJob('baker') }, // 04-12
      { playerId: 'p:3', job: newJob('shopkeeper', { start: 14, end: 22 }) },
      { playerId: 'p:4', job: newJob('farmer') }, // 06-16
      { playerId: 'p:5', job: newJob('farmhand') }, // 10-18
    ],
    conversations: [{ participants: [{ playerId: 'p:5' }] }],
  };

  test('excludes self, people in a conversation, and workers on shift; nearest first', () => {
    // 08:00: Alice (baker) and Bob (farmer) are working; Pete is chatting.
    expect(freeToTalk(world, 'p:3', names, at(8)).map((p) => p.name)).toEqual(['Traveler']);
    // 20:00: everyone's off work; Pete is still chatting.
    expect(freeToTalk(world, 'p:3', names, at(20))).toEqual([
      { playerId: 'p:2', name: 'Alice', role: 'baker' },
      { playerId: 'p:4', name: 'Bob', role: 'farmer' },
      { playerId: 'p:1', name: 'Traveler' },
    ]);
  });
});
