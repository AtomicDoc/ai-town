import { v } from 'convex/values';
import { ActionCtx, internalAction, internalQuery } from '../_generated/server';
import { Id } from '../_generated/dataModel';
import { IdlePerson, IdlePlan, PLACES, freeToTalk, idlePrompt, parseIdlePlan } from './idle';
import {
  DecisionChoice,
  EVENT_OPTIONS,
  decisionChoice,
  decisionPrompt,
  describeEvent,
  parseDecisionReply,
  serializedEvent,
  policyMode,
} from './decisionPolicy';
import { chatCompletion } from '../util/llm';
import { llmTrace } from '../util/llmTrace';
import { livelihoodPrompts, villageRoster } from './livelihood';
import { socialPrompts } from './relationships';
import { WorldMap, serializedWorldMap } from './worldMap';
import { rememberConversation } from '../agent/memory';
import { GameId, agentId, conversationId, playerId } from './ids';
import {
  continueConversationMessage,
  leaveConversationMessage,
  startConversationMessage,
} from '../agent/conversation';
import { assertNever } from '../util/assertNever';
import { serializedAgent } from './agent';
import { ACTIVITIES, ACTIVITY_COOLDOWN, CONVERSATION_COOLDOWN } from '../constants';
import { api, internal } from '../_generated/api';
import { sleep } from '../util/sleep';
import { serializedPlayer } from './player';

export const agentRememberConversation = internalAction({
  args: {
    worldId: v.id('worlds'),
    playerId,
    agentId,
    conversationId,
    operationId: v.string(),
  },
  handler: async (ctx, args) => {
    await rememberConversation(
      ctx,
      args.worldId,
      args.agentId as GameId<'agents'>,
      args.playerId as GameId<'players'>,
      args.conversationId as GameId<'conversations'>,
    );
    await sleep(Math.random() * 1000);
    await ctx.runMutation(api.aiTown.main.sendInput, {
      worldId: args.worldId,
      name: 'finishRememberConversation',
      args: {
        agentId: args.agentId,
        operationId: args.operationId,
      },
    });
  },
});

export const agentGenerateMessage = internalAction({
  args: {
    worldId: v.id('worlds'),
    playerId,
    agentId,
    conversationId,
    otherPlayerId: playerId,
    operationId: v.string(),
    type: v.union(v.literal('start'), v.literal('continue'), v.literal('leave')),
    messageUuid: v.string(),
  },
  handler: async (ctx, args) => {
    let completionFn;
    switch (args.type) {
      case 'start':
        completionFn = startConversationMessage;
        break;
      case 'continue':
        completionFn = continueConversationMessage;
        break;
      case 'leave':
        completionFn = leaveConversationMessage;
        break;
      default:
        assertNever(args.type);
    }
    const text = await completionFn(
      ctx,
      args.worldId,
      args.conversationId as GameId<'conversations'>,
      args.playerId as GameId<'players'>,
      args.otherPlayerId as GameId<'players'>,
    );

    await ctx.runMutation(internal.aiTown.agent.agentSendMessage, {
      worldId: args.worldId,
      conversationId: args.conversationId,
      agentId: args.agentId,
      playerId: args.playerId,
      text,
      messageUuid: args.messageUuid,
      leaveConversation: args.type === 'leave',
      operationId: args.operationId,
    });
  },
});

export const agentDoSomething = internalAction({
  args: {
    worldId: v.id('worlds'),
    player: v.object(serializedPlayer),
    agent: v.object(serializedAgent),
    map: v.object(serializedWorldMap),
    otherFreePlayers: v.array(v.object(serializedPlayer)),
    operationId: v.string(),
  },
  handler: async (ctx, args) => {
    const { player, agent } = args;
    const map = new WorldMap(args.map);
    const now = Date.now();
    // Don't try to start a new conversation if we were just in one.
    const justLeftConversation =
      agent.lastConversation && now < agent.lastConversation + CONVERSATION_COOLDOWN;
    // Don't try again if we recently tried to find someone to invite.
    const recentlyAttemptedInvite =
      agent.lastInviteAttempt && now < agent.lastInviteAttempt + CONVERSATION_COOLDOWN;
    const recentActivity = player.activity && now < player.activity.until + ACTIVITY_COOLDOWN;
    // Decide whether to do an activity or wander somewhere.
    if (!player.pathfinding) {
      // Config C (llm-heavy): the LLM decides where to go and what to do.
      if (policyMode() === 'llm-heavy') {
        const plan = await planIdleWithLlm(ctx, args.worldId, player.id);
        await ctx.runMutation(api.aiTown.main.sendInput, {
          worldId: args.worldId,
          name: 'finishDoSomething',
          args: { operationId: args.operationId, agentId: agent.id, plan },
        });
        return;
      }
      if (recentActivity || justLeftConversation) {
        await sleep(Math.random() * 1000);
        await ctx.runMutation(api.aiTown.main.sendInput, {
          worldId: args.worldId,
          name: 'finishDoSomething',
          args: {
            operationId: args.operationId,
            agentId: agent.id,
            destination: wanderDestination(map),
          },
        });
        return;
      } else {
        // TODO: have LLM choose the activity & emoji
        const activity = ACTIVITIES[Math.floor(Math.random() * ACTIVITIES.length)];
        await sleep(Math.random() * 1000);
        await ctx.runMutation(api.aiTown.main.sendInput, {
          worldId: args.worldId,
          name: 'finishDoSomething',
          args: {
            operationId: args.operationId,
            agentId: agent.id,
            activity: {
              description: activity.description,
              emoji: activity.emoji,
              until: Date.now() + activity.duration,
            },
          },
        });
        return;
      }
    }
    const invitee =
      justLeftConversation || recentlyAttemptedInvite
        ? undefined
        : await ctx.runQuery(internal.aiTown.agent.findConversationCandidate, {
            now,
            worldId: args.worldId,
            player: args.player,
            otherFreePlayers: args.otherFreePlayers,
          });

    // TODO: We hit a lot of OCC errors on sending inputs in this file. It's
    // easy for them to get scheduled at the same time and line up in time.
    await sleep(Math.random() * 1000);
    await ctx.runMutation(api.aiTown.main.sendInput, {
      worldId: args.worldId,
      name: 'finishDoSomething',
      args: {
        operationId: args.operationId,
        agentId: args.agent.id,
        invitee,
      },
    });
  },
});

// ---------------------------------------------------------------------------
// M3: LLM decisions for unusual events (see decisionPolicy.ts)
// ---------------------------------------------------------------------------

export const decisionPromptData = internalQuery({
  args: {
    worldId: v.id('worlds'),
    playerId,
  },
  handler: async (ctx, args) => {
    const world = await ctx.db.get(args.worldId);
    if (!world) {
      throw new Error(`World ${args.worldId} not found`);
    }
    const player = world.players.find((p) => p.id === args.playerId);
    const agent = world.agents.find((a) => a.playerId === args.playerId);
    if (!player || !agent) {
      throw new Error(`Agent for ${args.playerId} not found`);
    }
    const agentDescription = await ctx.db
      .query('agentDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', args.worldId).eq('agentId', agent.id))
      .first();
    const descriptions = await ctx.db
      .query('playerDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', args.worldId))
      .collect();
    const names = descriptions.map((d) => ({ playerId: d.playerId, name: d.name }));
    const now = Date.now();
    // Who this NPC could go and talk to (config C free time). Not offered
    // right after a conversation, so pairs don't chat back to back forever.
    const justTalked =
      agent.lastConversation !== undefined && now < agent.lastConversation + CONVERSATION_COOLDOWN;
    return {
      player,
      agent,
      identity: agentDescription?.identity ?? '',
      names,
      people: justTalked ? [] : freeToTalk(world, args.playerId, names, now),
      roster: villageRoster(world.agents, world.players, names, args.playerId),
    };
  },
});

export const agentDecide = internalAction({
  args: {
    worldId: v.id('worlds'),
    playerId,
    agentId,
    operationId: v.string(),
    event: serializedEvent,
    options: v.array(decisionChoice),
  },
  handler: async (ctx, args) => {
    const started = Date.now();
    let choice: DecisionChoice | undefined;
    let reason: string | undefined;
    try {
      const data = await ctx.runQuery(internal.aiTown.agentOperations.decisionPromptData, {
        worldId: args.worldId,
        playerId: args.playerId,
      });
      const nameOf = (id: string) => data.names.find((n) => n.playerId === id)?.name ?? 'someone';
      const name = nameOf(args.playerId);
      const subjectName = args.event.subject ? nameOf(args.event.subject) : undefined;
      const context = [
        ...livelihoodPrompts(
          { name, ...data.player },
          data.agent,
          { name: subjectName ?? '' },
          null,
          Date.now(),
        ),
        ...(args.event.subject && subjectName
          ? socialPrompts(data.agent, args.playerId, args.event.subject, subjectName, nameOf)
          : []),
        data.roster,
      ];
      const messages = decisionPrompt({
        name,
        identity: data.identity,
        context,
        event: describeEvent(args.event, nameOf),
        options: args.options,
        subjectName,
      });
      const { content } = await chatCompletion(
        // Option name plus a one-sentence reason (kept for the thesis's
        // believability analysis; see decisions.reason).
        { messages, max_tokens: 60, temperature: 0.7 },
        llmTrace(ctx, `decision.${args.event.kind}`, args.playerId),
      );
      ({ choice, reason } = parseDecisionReply(content, args.options));
      console.log(`[decision] ${args.playerId} LLM replied "${content.trim()}" -> ${choice}`);
    } catch (e) {
      console.error(`[decision] LLM decision failed for ${args.playerId}: ${String(e)}`);
    }
    const mode = choice ? 'llm' : 'llm-fallback';
    await ctx.runMutation(api.aiTown.main.sendInput, {
      worldId: args.worldId,
      name: 'finishDecision',
      args: {
        agentId: args.agentId,
        operationId: args.operationId,
        event: args.event,
        choice: choice ?? EVENT_OPTIONS[args.event.kind].fallback,
        mode,
        options: args.options,
        latencyMs: Date.now() - started,
        ...(reason ? { reason } : {}),
      },
    });
  },
});

/**
 * Config C: ask the LLM where the NPC goes and what it does in its free time.
 * Falls back to a random place and stock activity if the reply is unusable.
 */
async function planIdleWithLlm(
  ctx: ActionCtx,
  worldId: Id<'worlds'>,
  playerId: string,
): Promise<IdlePlan> {
  const started = Date.now();
  const randomPlace = PLACES[Math.floor(Math.random() * PLACES.length)];
  let parsed: ReturnType<typeof parseIdlePlan>;
  let people: IdlePerson[] = [];
  try {
    const data = await ctx.runQuery(internal.aiTown.agentOperations.decisionPromptData, {
      worldId,
      playerId: playerId as GameId<'players'>,
    });
    const nameOf = (id: string) => data.names.find((n) => n.playerId === id)?.name ?? 'someone';
    const name = nameOf(playerId);
    people = data.people;
    const { content } = await chatCompletion(
      {
        messages: idlePrompt({
          name,
          identity: data.identity,
          people,
          // Random order so neither option benefits from coming first.
          talkFirst: Math.random() < 0.5,
          context: [
            ...livelihoodPrompts(
              { name, ...data.player },
              data.agent,
              { name: '' },
              null,
              Date.now(),
            ),
            data.roster,
          ],
        }),
        max_tokens: 40,
        temperature: 0.9,
      },
      llmTrace(ctx, 'decision.idle', playerId),
    );
    parsed = parseIdlePlan(content, randomPlace, people);
    console.log(`[idle] ${playerId} LLM replied "${content.trim()}"`);
  } catch (e) {
    console.error(`[idle] LLM idle plan failed for ${playerId}: ${String(e)}`);
  }
  const fallback = ACTIVITIES[Math.floor(Math.random() * ACTIVITIES.length)];
  const place = parsed?.place ?? randomPlace;
  return {
    destination: place.target,
    place: place.name,
    description: parsed?.description ?? fallback.description,
    emoji: parsed?.emoji ?? fallback.emoji,
    mode: parsed ? 'llm' : 'llm-fallback',
    latencyMs: Date.now() - started,
    ...(parsed?.talkTo ? { talkTo: parsed.talkTo as GameId<'players'> } : {}),
    offered: people.map((p) => p.name),
  };
}

function wanderDestination(worldMap: WorldMap) {
  // Wander someonewhere at least one tile away from the edge.
  return {
    x: 1 + Math.floor(Math.random() * (worldMap.width - 2)),
    y: 1 + Math.floor(Math.random() * (worldMap.height - 2)),
  };
}
