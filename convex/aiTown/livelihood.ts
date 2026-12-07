// Live context about an agent's working life, added to conversation prompts so
// the LLM knows what the character does and what they're up to right now:
// time of day, job and shift, whether they're working, what they carry, how
// much money they have, and how hungry they are. Kept short: every line is
// resent with every conversation turn (prompt tokens dominate LLM cost).
//
// Pure; keep it free of server-only imports.

import { dayPhase, formatGameTime, gameHour } from './clock';
import { JOB_DEFINITIONS, SerializedJob, describeShift, isOnShift } from './jobs';
import { ITEM_INFO, ITEM_KINDS, countItem, parseInventory } from './inventory';
import { parseCoins } from './economy';
import { SerializedNeeds, describeHunger, hungerLevel } from './needs';
import { RecentAction, recentActionsPrompt } from './idle';

type AgentState = { job?: SerializedJob; needs?: SerializedNeeds; recentActions?: RecentAction[] };
type PlayerState = {
  name: string;
  inventory?: Record<string, number>;
  coins?: number;
  activity?: { description: string; until: number };
};

/** "3 wheat and 1 bread" (no emoji: this goes to the LLM). */
export function plainInventory(raw: Record<string, number> | undefined): string | undefined {
  const inv = parseInventory(raw);
  const parts = ITEM_KINDS.filter((k) => countItem(inv, k) > 0).map(
    (k) => `${countItem(inv, k)} ${ITEM_INFO[k].name}`,
  );
  if (parts.length === 0) {
    return undefined;
  }
  return parts.length === 1
    ? parts[0]
    : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/**
 * Who actually lives in the village, grouped by job, plus an instruction not to
 * invent anyone (M6: without it, NPCs made up villagers like "Elara" and
 * "Emily and Victor" and passed invented gossip around). Excludes `selfId`.
 */
export function villageRoster(
  agents: { playerId: string; job?: SerializedJob }[],
  players: { id: string; human?: string }[],
  names: { playerId: string; name: string }[],
  selfId: string,
): string {
  const nameOf = (id: string) => names.find((n) => n.playerId === id)?.name;
  const groups = new Map<string, string[]>();
  const add = (label: string, name: string | undefined) => {
    if (!name) return;
    groups.set(label, [...(groups.get(label) ?? []), name]);
  };
  for (const kind of Object.keys(JOB_DEFINITIONS) as (keyof typeof JOB_DEFINITIONS)[]) {
    for (const a of agents) {
      if (a.playerId !== selfId && a.job?.kind === kind) add(kind, nameOf(a.playerId));
    }
  }
  for (const a of agents) {
    if (a.playerId !== selfId && !a.job) add('no job', nameOf(a.playerId));
  }
  for (const p of players) {
    if (p.human && p.id !== selfId) add('visiting', nameOf(p.id));
  }
  const parts = [...groups.entries()].map(([label, people]) => {
    const plural = people.length > 1 && label !== 'no job' && label !== 'visiting';
    return `${plural ? `${label}s` : label} ${people.join(', ')}`;
  });
  return (
    `Everyone else in the village: ${parts.join('; ')}. ` +
    `Only mention people on this list, and don't make up news or events you haven't heard about.`
  );
}

/** One-line role description for anyone, e.g. "Bob is the village farmer at the wheat field." */
export function describeRole(name: string, agent: AgentState | null): string | undefined {
  if (!agent?.job) {
    return undefined;
  }
  const def = JOB_DEFINITIONS[agent.job.kind];
  return `${name} is the village ${def.title} at ${def.place}.`;
}

export function livelihoodPrompts(
  player: PlayerState,
  agent: AgentState | null,
  otherPlayer: { name: string },
  otherAgent: AgentState | null,
  now: number,
): string[] {
  const hour = gameHour(now);
  const lines = [`It is ${formatGameTime(hour)} (${dayPhase(hour).toLowerCase()}) in the village.`];

  if (agent?.job) {
    const def = JOB_DEFINITIONS[agent.job.kind];
    lines.push(
      `You work as the village ${def.title} at ${def.place}, ${describeShift(agent.job)}.`,
    );
    if (isOnShift(agent.job, hour)) {
      const doing =
        player.activity && player.activity.until > now ? `, ${player.activity.description}` : '';
      lines.push(`You are on your shift right now${doing}.`);
    } else {
      lines.push(`You are off work right now.`);
    }
  } else if (agent) {
    lines.push(`You don't have a job.`);
  }

  const carrying = plainInventory(player.inventory);
  lines.push(
    `You have ${parseCoins(player.coins)} coins${carrying ? ` and are carrying ${carrying}` : ''}.`,
  );

  const hunger = describeHunger(hungerLevel(agent?.needs?.lastAteAt, now));
  if (hunger) {
    lines.push(`You are ${hunger}.`);
  }

  const recent = agent ? recentActionsPrompt(agent) : undefined;
  if (recent) {
    lines.push(recent);
  }

  const otherRole = describeRole(otherPlayer.name, otherAgent);
  if (otherRole) {
    lines.push(otherRole);
  }
  return lines;
}
