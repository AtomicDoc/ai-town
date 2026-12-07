import { Id, TableNames } from './_generated/dataModel';
import { internal } from './_generated/api';
import {
  DatabaseReader,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from './_generated/server';
import { v } from 'convex/values';
import schema from './schema';
import { DELETE_BATCH_SIZE } from './constants';
import { kickEngine, startEngine, stopEngine } from './aiTown/main';
import { insertInput } from './aiTown/insertInput';
import { fetchEmbedding } from './util/llm';
import { chatCompletion, getLLMConfig, ollamaUrls } from './util/llm';
import { startConversationMessage } from './agent/conversation';
import { GameId } from './aiTown/ids';
import { JobKind, jobKind } from './aiTown/jobs';
import { generateVillagers } from './aiTown/villagers';
import { pickScriptedEvent } from './aiTown/scriptedEvents';
import { formatGameTime, gameHour } from './aiTown/clock';
import { itemKind } from './aiTown/inventory';
import { parseCoins } from './aiTown/economy';
import { hungerLevel } from './aiTown/needs';
import { playerActionKind } from './aiTown/actions';
import { describeBelief } from './aiTown/relationships';
import { eventKind } from './aiTown/decisionPolicy';

// Clear all of the tables except for the embeddings cache and the experiment
// metrics (llmCalls, decisions): those are thesis data and must survive the
// per-run world wipe done by scripts/run-benchmark.sh.
const excludedTables: Array<TableNames> = ['embeddingsCache', 'llmCalls', 'decisions'];

// How many wipeable tables still have rows (0 = wipe finished).
//   npx convex run testing:wipeRemaining
export const wipeRemaining = internalQuery({
  handler: async (ctx) => {
    let remaining = 0;
    for (const tableName of Object.keys(schema.tables)) {
      if (excludedTables.includes(tableName as TableNames)) continue;
      if (await ctx.db.query(tableName as TableNames).first()) remaining++;
    }
    return remaining;
  },
});

// Number of agents in the default world (0 if there is none yet).
//   npx convex run testing:agentCount
export const agentCount = internalQuery({
  handler: async (ctx) => {
    const worldStatus = await ctx.db
      .query('worldStatus')
      .filter((q) => q.eq(q.field('isDefault'), true))
      .first();
    if (!worldStatus) return 0;
    const world = await ctx.db.get(worldStatus.worldId);
    return world?.agents.length ?? 0;
  },
});

// M6: add generated villagers (deterministic for a given count and seed).
//   npx convex run testing:addVillagers '{"count": 15, "seed": 1}'
export const addVillagers = internalMutation({
  args: { count: v.number(), seed: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    const world = await ctx.db.get(worldStatus.worldId);
    const descriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldStatus.worldId))
      .collect();
    const jobCounts: Partial<Record<JobKind, number>> = {};
    for (const a of world?.agents ?? []) {
      if (a.job) jobCounts[a.job.kind] = (jobCounts[a.job.kind] ?? 0) + 1;
    }
    const villagers = generateVillagers(
      args.count,
      args.seed ?? 1,
      descriptions.map((d) => d.name),
      jobCounts,
    );
    for (const villager of villagers) {
      await insertInput(ctx, worldStatus.worldId, 'addVillager', villager);
    }
    return villagers.map((v) => `${v.name}: ${v.job}`);
  },
});

export const wipeAllTables = internalMutation({
  handler: async (ctx) => {
    for (const tableName of Object.keys(schema.tables)) {
      if (excludedTables.includes(tableName as TableNames)) {
        continue;
      }
      await ctx.scheduler.runAfter(0, internal.testing.deletePage, { tableName, cursor: null });
    }
  },
});

export const deletePage = internalMutation({
  args: {
    tableName: v.string(),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const results = await ctx.db
      .query(args.tableName as TableNames)
      .paginate({ cursor: args.cursor, numItems: DELETE_BATCH_SIZE });
    for (const row of results.page) {
      await ctx.db.delete(row._id);
    }
    if (!results.isDone) {
      await ctx.scheduler.runAfter(0, internal.testing.deletePage, {
        tableName: args.tableName,
        cursor: results.continueCursor,
      });
    }
  },
});

export const kick = internalMutation({
  handler: async (ctx) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    await kickEngine(ctx, worldStatus.worldId);
  },
});

export const stopAllowed = query({
  handler: async () => {
    return !process.env.STOP_NOT_ALLOWED;
  },
});

export const stop = mutation({
  handler: async (ctx) => {
    if (process.env.STOP_NOT_ALLOWED) throw new Error('Stop not allowed');
    const { worldStatus, engine } = await getDefaultWorld(ctx.db);
    if (worldStatus.status === 'inactive' || worldStatus.status === 'stoppedByDeveloper') {
      if (engine.running) {
        throw new Error(`Engine ${engine._id} isn't stopped?`);
      }
      console.debug(`World ${worldStatus.worldId} is already inactive`);
      return;
    }
    console.log(`Stopping engine ${engine._id}...`);
    await ctx.db.patch(worldStatus._id, { status: 'stoppedByDeveloper' });
    await stopEngine(ctx, worldStatus.worldId);
  },
});

export const resume = mutation({
  handler: async (ctx) => {
    const { worldStatus, engine } = await getDefaultWorld(ctx.db);
    if (worldStatus.status === 'running') {
      if (!engine.running) {
        throw new Error(`Engine ${engine._id} isn't running?`);
      }
      console.debug(`World ${worldStatus.worldId} is already running`);
      return;
    }
    console.log(
      `Resuming engine ${engine._id} for world ${worldStatus.worldId} (state: ${worldStatus.status})...`,
    );
    await ctx.db.patch(worldStatus._id, { status: 'running' });
    await startEngine(ctx, worldStatus.worldId);
  },
});

export const archive = internalMutation({
  handler: async (ctx) => {
    const { worldStatus, engine } = await getDefaultWorld(ctx.db);
    if (engine.running) {
      throw new Error(`Engine ${engine._id} is still running!`);
    }
    console.log(`Archiving world ${worldStatus.worldId}...`);
    await ctx.db.patch(worldStatus._id, { isDefault: false });
  },
});

async function getDefaultWorld(db: DatabaseReader) {
  const worldStatus = await db
    .query('worldStatus')
    .filter((q) => q.eq(q.field('isDefault'), true))
    .first();
  if (!worldStatus) {
    throw new Error('No default world found');
  }
  const engine = await db.get(worldStatus.engineId);
  if (!engine) {
    throw new Error(`Engine ${worldStatus.engineId} not found`);
  }
  return { worldStatus, engine };
}

// Assign or remove a scripted job by NPC name on the default world.
//   npx convex run testing:assignJob '{"name":"Bob","job":"farmer"}'
//   npx convex run testing:assignJob '{"name":"Bob","job":null}'
export const assignJob = internalMutation({
  args: {
    name: v.string(),
    job: v.union(jobKind, v.null()),
  },
  handler: async (ctx, args) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    const world = await ctx.db.get(worldStatus.worldId);
    if (!world) {
      throw new Error(`World ${worldStatus.worldId} not found`);
    }
    const descriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldStatus.worldId))
      .collect();
    const playerIds = descriptions.filter((d) => d.name === args.name).map((d) => d.playerId);
    const agent = world.agents.find((a) => playerIds.includes(a.playerId));
    if (!agent) {
      throw new Error(`No agent named ${args.name} in the default world`);
    }
    return await insertInput(ctx, worldStatus.worldId, 'assignJob', {
      agentId: agent.id,
      job: args.job,
    });
  },
});

// Snapshot of every agent's job state plus the current game hour.
//   npx convex run testing:jobStatus
export const jobStatus = internalQuery({
  handler: async (ctx) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    const world = await ctx.db.get(worldStatus.worldId);
    if (!world) {
      throw new Error(`World ${worldStatus.worldId} not found`);
    }
    const descriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldStatus.worldId))
      .collect();
    const now = Date.now();
    return {
      worldStatus: worldStatus.status,
      gameHour: Number(gameHour(now).toFixed(2)),
      gameTime: formatGameTime(gameHour(now)),
      agents: world.agents.map((a) => {
        const player = world.players.find((p) => p.id === a.playerId);
        return {
          name: descriptions.find((d) => d.playerId === a.playerId)?.name,
          job: a.job ?? null,
          position: player && {
            x: Number(player.position.x.toFixed(1)),
            y: Number(player.position.y.toFixed(1)),
          },
          activity:
            player?.activity && player.activity.until > now ? player.activity.description : null,
          inventory: player?.inventory ?? {},
          coins: parseCoins(player?.coins),
          hunger: hungerLevel(a.needs?.lastAteAt, now),
          operation: a.inProgressOperation?.name ?? null,
        };
      }),
    };
  },
});

// Apply data/characters.ts (descriptions, goals, jobs, shifts) to the default world.
//   npx convex run testing:syncCharacters
export const syncCharacters = internalMutation({
  handler: async (ctx) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    return await insertInput(ctx, worldStatus.worldId, 'syncCharacters', {});
  },
});

// Perform a player action between two characters by name (works NPC -> NPC,
// so the theft/witness/gossip scenario can be run without a human player).
//   npx convex run testing:act '{"actor":"Stella","target":"Alice","action":"steal"}'
//   npx convex run testing:act '{"actor":"Me","target":"Lucky","action":"buy","item":"bread"}'
export const act = internalMutation({
  args: {
    actor: v.string(),
    target: v.string(),
    action: playerActionKind,
    item: v.optional(itemKind),
  },
  handler: async (ctx, args) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    const descriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldStatus.worldId))
      .collect();
    const world = await ctx.db.get(worldStatus.worldId);
    const active = new Set(world?.players.map((p) => p.id));
    const find = (name: string) => {
      const d = descriptions.find((d) => d.name === name && active.has(d.playerId));
      if (!d) throw new Error(`No active player named ${name}`);
      return d.playerId;
    };
    return await insertInput(ctx, worldStatus.worldId, 'playerAction', {
      playerId: find(args.actor),
      targetId: find(args.target),
      action: args.action,
      item: args.item,
    });
  },
});

// M6: stage the index-th scripted event of a run (see aiTown/scriptedEvents.ts).
//   npx convex run testing:injectEvent '{"seed": 1, "index": 1}'
export const injectEvent = internalMutation({
  args: { seed: v.number(), index: v.number() },
  handler: async (ctx, args) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    const world = await ctx.db.get(worldStatus.worldId);
    const npcs = (world?.agents ?? []).map((a) => {
      const inventory = world?.players.find((p) => p.id === a.playerId)?.inventory ?? {};
      return {
        playerId: a.playerId,
        holdsItems: Object.values(inventory).some((n) => n > 0),
      };
    });
    const event = pickScriptedEvent(args.seed, args.index, npcs);
    if (!event) return 'no event (not enough NPCs)';
    if (event.kind === 'theft') {
      await insertInput(ctx, worldStatus.worldId, 'stageTheft', {
        thiefId: event.thiefId as GameId<'players'>,
        victimId: event.victimId as GameId<'players'>,
      });
      return `theft: ${event.thiefId} from ${event.victimId}`;
    }
    await insertInput(ctx, worldStatus.worldId, 'stageBrokeAndHungry', {
      playerId: event.playerId as GameId<'players'>,
    });
    return `brokeAndHungry: ${event.playerId}`;
  },
});

// Queue an unusual event on an NPC to exercise the decision policy (M3).
//   npx convex run testing:event '{"name":"Alice","kind":"robbed","subject":"Stella","item":"bread"}'
//   npx convex run testing:event '{"name":"Pete","kind":"brokeAndHungry"}'
export const event = internalMutation({
  args: {
    name: v.string(),
    kind: eventKind,
    subject: v.optional(v.string()),
    victim: v.optional(v.string()),
    item: v.optional(itemKind),
  },
  handler: async (ctx, args) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    const world = await ctx.db.get(worldStatus.worldId);
    const active = new Set(world?.players.map((p) => p.id));
    const descriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldStatus.worldId))
      .collect();
    const find = (name: string) => {
      const d = descriptions.find((d) => d.name === name && active.has(d.playerId));
      if (!d) throw new Error(`No active player named ${name}`);
      return d.playerId;
    };
    return await insertInput(ctx, worldStatus.worldId, 'debugEvent', {
      playerId: find(args.name),
      event: {
        kind: args.kind,
        at: Date.now(),
        subject: args.subject ? find(args.subject) : undefined,
        victim: args.victim ? find(args.victim) : undefined,
        item: args.item,
      },
    });
  },
});

// Everyone's opinions and beliefs, in plain language.
//   npx convex run testing:social
export const social = internalQuery({
  handler: async (ctx) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    const world = await ctx.db.get(worldStatus.worldId);
    if (!world) {
      throw new Error(`World ${worldStatus.worldId} not found`);
    }
    const descriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldStatus.worldId))
      .collect();
    const nameOf = (id: string) => descriptions.find((d) => d.playerId === id)?.name ?? id;
    return world.agents.map((a) => ({
      name: nameOf(a.playerId),
      opinions: Object.fromEntries((a.opinions ?? []).map((o) => [nameOf(o.playerId), o.score])),
      beliefs: (a.beliefs ?? []).map((b) => describeBelief(b, a.playerId, nameOf)),
    }));
  },
});

// Give (or with negative numbers, take) items and coins, by player name.
//   npx convex run testing:give '{"name":"Alice","item":"wheat","quantity":6}'
//   npx convex run testing:give '{"name":"Alice","coins":100}'
export const give = internalMutation({
  args: {
    name: v.string(),
    item: v.optional(itemKind),
    quantity: v.optional(v.number()),
    coins: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    const descriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldStatus.worldId))
      .collect();
    const description = descriptions.find((d) => d.name === args.name);
    if (!description) {
      throw new Error(`No player named ${args.name} in the default world`);
    }
    return await insertInput(ctx, worldStatus.worldId, 'debugGive', {
      playerId: description.playerId,
      item: args.item,
      quantity: args.quantity,
      coins: args.coins,
    });
  },
});

export const debugCreatePlayers = internalMutation({
  args: {
    numPlayers: v.number(),
  },
  handler: async (ctx, args) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    for (let i = 0; i < args.numPlayers; i++) {
      const inputId = await insertInput(ctx, worldStatus.worldId, 'join', {
        name: `Robot${i}`,
        description: `This player is a robot.`,
        character: `f${1 + (i % 8)}`,
      });
    }
  },
});

export const randomPositions = internalMutation({
  handler: async (ctx) => {
    const { worldStatus } = await getDefaultWorld(ctx.db);
    const map = await ctx.db
      .query('maps')
      .withIndex('worldId', (q) => q.eq('worldId', worldStatus.worldId))
      .unique();
    if (!map) {
      throw new Error(`No map for world ${worldStatus.worldId}`);
    }
    const world = await ctx.db.get(worldStatus.worldId);
    if (!world) {
      throw new Error(`No world for world ${worldStatus.worldId}`);
    }
    for (const player of world.players) {
      await insertInput(ctx, world._id, 'moveTo', {
        playerId: player.id,
        destination: {
          x: 1 + Math.floor(Math.random() * (map.width - 2)),
          y: 1 + Math.floor(Math.random() * (map.height - 2)),
        },
      });
    }
  },
});

export const testEmbedding = internalAction({
  args: { input: v.string() },
  handler: async (_ctx, args) => {
    return await fetchEmbedding(args.input);
  },
});

export const testCompletion = internalAction({
  args: {},
  handler: async (ctx, args) => {
    return await chatCompletion({
      messages: [
        { content: 'You are helpful', role: 'system' },
        { content: 'Where is pizza?', role: 'user' },
      ],
    });
  },
});

// Dual-GPU check (M6): can the backend reach every Ollama in OLLAMA_HOSTS, and
// does each have the chat and embedding models? run-benchmark.sh --gpus 2 aborts
// if any line says UNREACHABLE or MISSING.
//   npx convex run testing:pingOllamas
export const pingOllamas = internalAction({
  args: {},
  handler: async () => {
    const { chatModel, embeddingModel } = getLLMConfig();
    const lines: string[] = [];
    for (const url of ollamaUrls()) {
      try {
        const resp = await fetch(url + '/api/tags', { signal: AbortSignal.timeout(5000) });
        const { models } = (await resp.json()) as { models: { name: string }[] };
        const names = models.map((m) => m.name);
        const has = (m: string) => names.some((n) => n === m || n === `${m}:latest`);
        const missing = [chatModel, embeddingModel].filter((m) => !has(m));
        lines.push(missing.length ? `MISSING ${missing.join(', ')} at ${url}` : `ok ${url}`);
      } catch (e: any) {
        lines.push(`UNREACHABLE ${url} (${e?.message ?? e})`);
      }
    }
    return lines.join('; ');
  },
});

export const testConvo = internalAction({
  args: {},
  handler: async (ctx, args) => {
    const a: any = (await startConversationMessage(
      ctx,
      'm1707m46wmefpejw1k50rqz7856qw3ew' as Id<'worlds'>,
      'c:115' as GameId<'conversations'>,
      'p:0' as GameId<'players'>,
      'p:6' as GameId<'players'>,
    )) as any;
    return await a.readAll();
  },
});
