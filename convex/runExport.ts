// Per-run export of what happened in the world (M6), used by
// scripts/export-run.mjs at the end of each benchmark run, before the next
// run wipes the world:
//   - worldPage: pages of conversation messages, memories (the NPCs' own
//     summaries and reflections), and finished conversations;
//   - worldSnapshot: each NPC's final state (job, money, items, hunger,
//     opinions, beliefs, recent actions) and the names of everyone.
// Every row belongs to the current run, because each run starts from a wipe.

import { v } from 'convex/values';
import { internalQuery } from './_generated/server';
import { describeBelief } from './aiTown/relationships';
import { hungerLevel } from './aiTown/needs';
import { parseCoins } from './aiTown/economy';
import { describeShift } from './aiTown/jobs';

const PAGE_MAX = 500;

export const worldPage = internalQuery({
  args: {
    table: v.union(
      v.literal('messages'),
      v.literal('memories'),
      v.literal('archivedConversations'),
    ),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const opts = { cursor: args.cursor, numItems: PAGE_MAX };
    if (args.table === 'messages') {
      const page = await ctx.db.query('messages').paginate(opts);
      return {
        ...page,
        page: page.page.map((m) => ({
          at: m._creationTime,
          conversationId: m.conversationId,
          author: m.author,
          text: m.text,
        })),
      };
    }
    if (args.table === 'memories') {
      const page = await ctx.db.query('memories').paginate(opts);
      return {
        ...page,
        page: page.page.map((m) => ({
          at: m._creationTime,
          playerId: m.playerId,
          type: m.data.type,
          description: m.description,
          importance: m.importance,
          about:
            m.data.type === 'conversation'
              ? m.data.playerIds
              : m.data.type === 'relationship'
                ? [m.data.playerId]
                : [],
        })),
      };
    }
    const page = await ctx.db.query('archivedConversations').paginate(opts);
    return {
      ...page,
      page: page.page.map((c) => ({
        id: c.id,
        creator: c.creator,
        created: c.created,
        ended: c.ended,
        numMessages: c.numMessages,
        participants: c.participants,
      })),
    };
  },
});

export const worldSnapshot = internalQuery({
  handler: async (ctx) => {
    const worldStatus = await ctx.db
      .query('worldStatus')
      .filter((q) => q.eq(q.field('isDefault'), true))
      .first();
    if (!worldStatus) {
      return { names: [], npcs: [], activeConversations: [] };
    }
    const world = await ctx.db.get(worldStatus.worldId);
    const descriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldStatus.worldId))
      .collect();
    const names = descriptions.map((d) => ({ playerId: d.playerId, name: d.name }));
    const nameOf = (id: string) => names.find((n) => n.playerId === id)?.name ?? id;
    const now = Date.now();
    const npcs = (world?.agents ?? []).map((a) => {
      const player = world?.players.find((p) => p.id === a.playerId);
      return {
        name: nameOf(a.playerId),
        playerId: a.playerId,
        job: a.job ? `${a.job.kind} (${describeShift(a.job)})` : null,
        produced: a.job?.produced ?? 0,
        coins: parseCoins(player?.coins),
        inventory: player?.inventory ?? {},
        hunger: hungerLevel(a.needs?.lastAteAt, now),
        opinions: Object.fromEntries((a.opinions ?? []).map((o) => [nameOf(o.playerId), o.score])),
        beliefs: (a.beliefs ?? []).map((b) => describeBelief(b, a.playerId, nameOf)),
        recentActions: a.recentActions ?? [],
      };
    });
    const activeConversations = (world?.conversations ?? []).map((c) => ({
      id: c.id,
      created: c.created,
      numMessages: c.numMessages,
      participants: c.participants.map((p) => p.playerId),
    }));
    return { names, npcs, activeConversations };
  },
});
