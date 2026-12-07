// Free time (M5): named places, LLM-chosen idle activities for the
// "llm-heavy" policy (config C), and a short memory of recent actions.
//
// In llm-heavy mode, whenever an NPC is free, the LLM answers "where do you go
// and what do you do?" in its own words (e.g. "the west grove | reading a book
// under a tree | 📖"). The engine walks the NPC there and shows the activity
// for a minute. Activities have no game effect, but every NPC (in every mode)
// remembers its last few actions, and those go into its prompts.
//
// Pure helpers plus small engine helpers. Keep free of server-only imports.

import { Infer, v } from 'convex/values';
import { Point, point } from '../util/types';
import { distance } from '../util/geometry';
import { formatGameTime, gameHour } from './clock';
import { PLACES, Place } from './places';
import { playerId } from './ids';
import { JOB_DEFINITIONS, SerializedJob, isOnShift } from './jobs';

export { PLACES };
export type { Place };

/** The named place closest to `position` (for recording where something happened). */
export function nearestPlace(position: Point): Place {
  return PLACES.reduce((best, p) =>
    distance(p.target, position) < distance(best.target, position) ? p : best,
  );
}

/** Tiles within which someone counts as being "at" a named place. */
export const AT_PLACE_RADIUS = 6;

/**
 * The named place `position` is actually at, or undefined if it's not near any
 * (so a random activity in the open isn't labeled "gardening at the bakery").
 */
export function placeAt(position: Point): string | undefined {
  const place = nearestPlace(position);
  return distance(place.target, position) <= AT_PLACE_RADIUS ? place.name : undefined;
}

// ---------------------------------------------------------------------------
// Recent actions (all modes)
// ---------------------------------------------------------------------------

export const MAX_RECENT_ACTIONS = 5;
/** How many recent actions go into prompts. */
export const RECENT_ACTIONS_IN_PROMPT = 3;

export const serializedRecentAction = v.object({
  at: v.number(),
  description: v.string(),
  place: v.optional(v.string()),
});
export type RecentAction = Infer<typeof serializedRecentAction>;

type HasRecent = { recentActions?: RecentAction[] };

export function recordAction(agent: HasRecent, at: number, description: string, place?: string) {
  const entry: RecentAction = place ? { at, description, place } : { at, description };
  agent.recentActions = [...(agent.recentActions ?? []), entry].slice(-MAX_RECENT_ACTIONS);
}

/** "Recently you: read a book at the west grove (09:40); confronted Traveler (10:05)." */
export function recentActionsPrompt(agent: HasRecent): string | undefined {
  const recent = (agent.recentActions ?? []).slice(-RECENT_ACTIONS_IN_PROMPT);
  if (recent.length === 0) {
    return undefined;
  }
  const parts = recent.map(
    (a) => `${a.description}${a.place ? ` at ${a.place}` : ''} (${formatGameTime(gameHour(a.at))})`,
  );
  return `Recently you: ${parts.join('; ')}.`;
}

// ---------------------------------------------------------------------------
// LLM idle plan (config C)
// ---------------------------------------------------------------------------

/** How long a chosen idle activity lasts once the NPC gets there. */
export const IDLE_ACTIVITY_DURATION = 60_000;
export const MAX_ACTIVITY_LENGTH = 48;
export const DEFAULT_IDLE_EMOJI = '💭';

export const serializedIdlePlan = v.object({
  destination: point,
  place: v.string(),
  description: v.string(),
  emoji: v.string(),
  mode: v.union(v.literal('llm'), v.literal('llm-fallback')),
  latencyMs: v.number(),
  /** Set when the LLM chose to spend the time talking with someone. */
  talkTo: v.optional(playerId),
  /** Names of the people offered as talk options (empty: talking wasn't possible). */
  offered: v.optional(v.array(v.string())),
});
export type IdlePlan = Infer<typeof serializedIdlePlan>;

/** Someone the NPC could go and talk to right now. */
export type IdlePerson = { playerId: string; name: string; role?: string };

/** At most this many people are offered, nearest first (keeps the prompt short). */
export const MAX_PEOPLE_OFFERED = 6;

/**
 * The free-time prompt. Neutral between going somewhere alone and talking to
 * someone: both are named in the task, both formats and one example of each
 * are shown, and their order is set by `talkFirst` (randomized per call by the
 * caller, since small models favor whichever option comes first). When nobody
 * is free, only the place option is shown and the prompt says so.
 */
export function idlePrompt(args: {
  name: string;
  identity: string;
  context: string[];
  people?: IdlePerson[];
  talkFirst?: boolean;
}): { role: 'system' | 'user'; content: string }[] {
  const people = args.people ?? [];
  const canTalk = people.length > 0;
  const placeOption = {
    format: `place | what you do there (a few words, starting with a verb ending in -ing) | one emoji`,
    example: `the west grove | reading a book under a tree | 📖`,
  };
  const talkOption = {
    format: `talk to <name> | what you want to talk about | one emoji`,
    example: `talk to ${people[0]?.name ?? 'someone'} | asking how their day is going | 🗣️`,
  };
  const options = !canTalk
    ? [placeOption]
    : args.talkFirst
      ? [talkOption, placeOption]
      : [placeOption, talkOption];
  const places = `Places you can go: ${PLACES.map((p) => p.name).join(', ')}.`;
  const who = canTalk
    ? `People free to talk right now: ${people
        .map((p) => (p.role ? `${p.name} (${p.role})` : p.name))
        .join(', ')}.`
    : `Nobody is free to talk right now.`;
  return [
    {
      role: 'system',
      content: [
        `You are ${args.name}. ${args.identity}`,
        ...args.context,
        canTalk
          ? `You have some free time right now. Staying true to your character and the time of day, decide how to spend it: ${
              args.talkFirst
                ? 'find someone to talk to, or go somewhere and do something'
                : 'go somewhere and do something, or find someone to talk to'
            }.`
          : `You have some free time right now. Staying true to your character and the time of day, decide where to go and what to do there.`,
        ...(args.talkFirst && canTalk ? [who, places] : [places, who]),
        options.length > 1
          ? `Reply on one line, in one of these formats:`
          : `Reply on one line, in this format:`,
        ...options.map((o) => o.format),
        options.length > 1 ? `Examples:` : `Example:`,
        ...options.map((o) => o.example),
      ].join('\n'),
    },
    { role: 'user', content: 'Your plan:' },
  ];
}

/**
 * Who `selfId` could go and talk to: other players not in a conversation and
 * (for NPCs) not working a shift, nearest first. Humans are included.
 */
export function freeToTalk(
  world: {
    players: { id: string; human?: string; position: Point }[];
    agents: { playerId: string; job?: SerializedJob }[];
    conversations: { participants: { playerId: string }[] }[];
  },
  selfId: string,
  names: { playerId: string; name: string }[],
  now: number,
): IdlePerson[] {
  const self = world.players.find((p) => p.id === selfId);
  if (!self) return [];
  const talking = new Set(
    world.conversations.flatMap((c) => c.participants.map((m) => m.playerId)),
  );
  return world.players
    .filter((p) => p.id !== selfId && !talking.has(p.id))
    .filter((p) => {
      const job = world.agents.find((a) => a.playerId === p.id)?.job;
      return !job || !isOnShift(job, gameHour(now));
    })
    .sort((a, b) => distance(a.position, self.position) - distance(b.position, self.position))
    .slice(0, MAX_PEOPLE_OFFERED)
    .map((p) => {
      const job = world.agents.find((a) => a.playerId === p.id)?.job;
      return {
        playerId: p.id,
        name: names.find((n) => n.playerId === p.id)?.name ?? 'someone',
        ...(job ? { role: JOB_DEFINITIONS[job.kind].title } : {}),
      };
    })
    .filter((p) => p.name !== 'someone');
}

const EMOJI = /\p{Extended_Pictographic}/u;

/**
 * Parse "place | activity | emoji", or "talk to <name> | topic | emoji" when
 * `people` were offered. Unknown places fall back to `fallbackPlace`; an
 * unusable activity returns undefined (caller uses a scripted activity).
 */
export function parseIdlePlan(
  reply: string,
  fallbackPlace: Place,
  people: IdlePerson[] = [],
): { place: Place; description: string; emoji: string; talkTo?: string } | undefined {
  const line = reply.split('\n').find((l) => l.includes('|')) ?? reply;
  const [rawPlace = '', rawActivity = '', rawEmoji = ''] = line.split('|').map((s) => s.trim());
  const talk = /^\W*talk(?:ing)?\s+(?:to|with)\s+(.+)$/i.exec(rawPlace);
  if (talk) {
    const wanted = talk[1]
      .replace(/[^A-Za-z ]/g, '')
      .trim()
      .toLowerCase();
    const person = people.find((p) => p.name.toLowerCase() === wanted);
    if (person) {
      const topic = cleanActivity(rawActivity) || 'catching up';
      const emoji = (rawEmoji.match(EMOJI) ?? line.match(EMOJI))?.[0] ?? '🗣️';
      return { place: fallbackPlace, description: topic, emoji, talkTo: person.playerId };
    }
  }
  const lowered = rawPlace.toLowerCase();
  const place =
    PLACES.find((p) => lowered.includes(p.name.replace(/^the /, ''))) ??
    PLACES.find((p) => line.toLowerCase().includes(p.name.replace(/^the /, ''))) ??
    fallbackPlace;
  const description = cleanActivity(rawActivity);
  if (description.length < 3) {
    return undefined;
  }
  const emoji = (rawEmoji.match(EMOJI) ?? line.match(EMOJI))?.[0] ?? DEFAULT_IDLE_EMOJI;
  return { place, description, emoji };
}

function cleanActivity(raw: string): string {
  return raw
    .replace(/^["'`*\s]+|["'`*.\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .slice(0, MAX_ACTIVITY_LENGTH)
    .trim();
}
