import { v } from 'convex/values';
import { agentId, conversationId, parseGameId, playerId } from './ids';
import { addItem, itemKind, removeItem, transferItem } from './inventory';
import { gossipFromLine, recordTheft } from './relationships';
import { mostHeldItem } from './actions';
import { HUNGER_FULL_TIME } from './needs';
import { decisionChoice, enqueueEvent, serializedEvent } from './decisionPolicy';
import { applyIdlePlan, finishLlmDecision, logRoutine } from './decisions';
import { placeAt, recordAction, serializedIdlePlan } from './idle';
import { Player, activity } from './player';
import { Conversation, conversationInputs } from './conversation';
import { movePlayer } from './movement';
import { inputHandler } from './inputHandler';
import { point } from '../util/types';
import { Descriptions } from '../../data/characters';
import { AgentDescription } from './agentDescription';
import { Agent } from './agent';
import { findOpenTile, isJobKind, isOnShift, jobKind, jobShift, newJob } from './jobs';
import { gameHour } from './clock';

/** The job (and shift override) a character in data/characters.ts should have. */
function jobFromDescription(description: (typeof Descriptions)[number]) {
  if (!('job' in description) || !isJobKind(description.job)) {
    return undefined;
  }
  const shift = 'shift' in description ? description.shift : undefined;
  return newJob(description.job, shift);
}

export const agentInputs = {
  finishRememberConversation: inputHandler({
    args: {
      operationId: v.string(),
      agentId,
    },
    handler: (game, now, args) => {
      const agentId = parseGameId('agents', args.agentId);
      const agent = game.world.agents.get(agentId);
      if (!agent) {
        throw new Error(`Couldn't find agent: ${agentId}`);
      }
      if (
        !agent.inProgressOperation ||
        agent.inProgressOperation.operationId !== args.operationId
      ) {
        console.debug(`Agent ${agentId} isn't remembering ${args.operationId}`);
      } else {
        delete agent.inProgressOperation;
        delete agent.toRemember;
      }
      return null;
    },
  }),
  finishDoSomething: inputHandler({
    args: {
      operationId: v.string(),
      agentId: v.id('agents'),
      destination: v.optional(point),
      invitee: v.optional(v.id('players')),
      activity: v.optional(activity),
      // Config C (llm-heavy): where to go and what to do there, chosen by the LLM.
      plan: v.optional(serializedIdlePlan),
    },
    handler: (game, now, args) => {
      const agentId = parseGameId('agents', args.agentId);
      const agent = game.world.agents.get(agentId);
      if (!agent) {
        throw new Error(`Couldn't find agent: ${agentId}`);
      }
      if (
        !agent.inProgressOperation ||
        agent.inProgressOperation.operationId !== args.operationId
      ) {
        console.debug(`Agent ${agentId} didn't have ${args.operationId} in progress`);
        return null;
      }
      delete agent.inProgressOperation;
      const player = game.world.players.get(agent.playerId)!;
      // A wander/invite/activity decided before the shift started can arrive
      // after it. Drop it so the job keeps control of an on-shift worker.
      if (agent.job && isOnShift(agent.job, gameHour(now))) {
        console.log(`[job] ${player.id} on shift, ignoring stale agentDoSomething result`);
        return null;
      }
      if (args.invitee) {
        const inviteeId = parseGameId('players', args.invitee);
        const invitee = game.world.players.get(inviteeId);
        if (!invitee) {
          throw new Error(`Couldn't find player: ${inviteeId}`);
        }
        Conversation.start(game, now, player, invitee);
        agent.lastInviteAttempt = now;
      }
      if (args.destination) {
        movePlayer(game, now, player, args.destination);
      }
      if (args.activity) {
        player.activity = args.activity;
        recordAction(agent, now, args.activity.description, placeAt(player.position));
      }
      if (args.plan) {
        applyIdlePlan(game, now, agent, player, args.plan);
      }
      // Stock AI Town idle behavior is a routine scripted decision too.
      if (args.invitee) logRoutine(game, now, player, 'invite');
      if (args.destination) logRoutine(game, now, player, 'wander');
      if (args.activity) logRoutine(game, now, player, 'idleActivity');
      return null;
    },
  }),
  agentFinishSendingMessage: inputHandler({
    args: {
      agentId,
      conversationId,
      timestamp: v.number(),
      operationId: v.string(),
      leaveConversation: v.boolean(),
      text: v.optional(v.string()),
    },
    handler: (game, now, args) => {
      const agentId = parseGameId('agents', args.agentId);
      const agent = game.world.agents.get(agentId);
      if (!agent) {
        throw new Error(`Couldn't find agent: ${agentId}`);
      }
      const player = game.world.players.get(agent.playerId);
      if (!player) {
        throw new Error(`Couldn't find player: ${agent.playerId}`);
      }
      const conversationId = parseGameId('conversations', args.conversationId);
      const conversation = game.world.conversations.get(conversationId);
      if (!conversation) {
        throw new Error(`Couldn't find conversation: ${conversationId}`);
      }
      if (
        !agent.inProgressOperation ||
        agent.inProgressOperation.operationId !== args.operationId
      ) {
        console.debug(`Agent ${agentId} wasn't sending a message ${args.operationId}`);
        return null;
      }
      delete agent.inProgressOperation;
      // Gossip: listeners learn only the beliefs this line actually talks about.
      if (args.text) {
        for (const listenerId of conversation.participants.keys()) {
          if (listenerId === agent.playerId) continue;
          for (const b of gossipFromLine(game, agent.playerId, listenerId, args.text)) {
            console.log(
              `[belief] ${agent.playerId} told ${listenerId} that ${b.thief} stole ${b.quantity} ${b.item} from ${b.victim}: "${args.text.slice(0, 120)}"`,
            );
          }
        }
      }
      conversationInputs.finishSendingMessage.handler(game, now, {
        playerId: agent.playerId,
        conversationId: args.conversationId,
        timestamp: args.timestamp,
      });
      if (args.leaveConversation) {
        conversation.leave(game, now, player);
      }
      return null;
    },
  }),
  // M3: the LLM's (or fallback) choice for an unusual event comes back here.
  finishDecision: inputHandler({
    args: {
      agentId,
      operationId: v.string(),
      event: serializedEvent,
      choice: decisionChoice,
      mode: v.union(v.literal('llm'), v.literal('llm-fallback')),
      options: v.array(decisionChoice),
      latencyMs: v.number(),
      reason: v.optional(v.string()),
    },
    handler: (game, now, args) => {
      const agent = game.world.agents.get(parseGameId('agents', args.agentId));
      if (!agent) {
        throw new Error(`Couldn't find agent: ${args.agentId}`);
      }
      if (agent.inProgressOperation?.operationId !== args.operationId) {
        console.debug(`Agent ${args.agentId} wasn't deciding ${args.operationId}`);
        return null;
      }
      delete agent.inProgressOperation;
      const player = game.world.players.get(agent.playerId);
      if (!player) {
        throw new Error(`Couldn't find player: ${agent.playerId}`);
      }
      finishLlmDecision(
        game,
        now,
        agent,
        player,
        args.event,
        args.choice,
        args.mode,
        args.options,
        args.latencyMs,
        args.reason,
      );
      return null;
    },
  }),
  // Testing helper: queue an unusual event on an agent (see testing:event).
  // M6 scripted events (testing:injectEvent): a theft staged where the victim
  // stands, so the victim and onlookers react through the decision policy.
  stageTheft: inputHandler({
    args: { thiefId: playerId, victimId: playerId },
    handler: (game, now, args) => {
      const thief = game.world.players.get(parseGameId('players', args.thiefId));
      const victim = game.world.players.get(parseGameId('players', args.victimId));
      if (!thief || !victim || thief.id === victim.id) {
        throw new Error('stageTheft needs two different players');
      }
      const item = mostHeldItem(victim.inventory) ?? 'bread';
      const took = transferItem(victim.inventory, thief.inventory, item, 1);
      const { witnesses } = recordTheft(game, now, thief.id, victim.id, item, 1, victim.position);
      const thiefAgent = [...game.world.agents.values()].find((a) => a.playerId === thief.id);
      if (thiefAgent) {
        const victimName = game.playerDescriptions.get(victim.id)?.name ?? 'someone';
        recordAction(thiefAgent, now, `stole ${item} from ${victimName}`, placeAt(victim.position));
      }
      console.log(
        `[event] staged theft: ${thief.id} took ${took ? 1 : 0} ${item} from ${victim.id}; witnesses: ${
          witnesses.join(', ') || 'none'
        }`,
      );
      return { item, took, witnesses };
    },
  }),
  // M6 scripted events: make an NPC actually broke and hungry (no coins, no
  // bread, hunger past EAT_AT); the needs system then raises brokeAndHungry.
  stageBrokeAndHungry: inputHandler({
    args: { playerId },
    handler: (game, now, args) => {
      const player = game.world.players.get(parseGameId('players', args.playerId));
      const agent = [...game.world.agents.values()].find((a) => a.playerId === args.playerId);
      if (!player || !agent) {
        throw new Error(`No NPC ${args.playerId}`);
      }
      player.coins = 0;
      const bread = player.inventory.bread ?? 0;
      if (bread > 0) removeItem(player.inventory, 'bread', bread);
      agent.needs = { lastAteAt: now - HUNGER_FULL_TIME * 0.6 };
      console.log(`[event] staged broke and hungry: ${player.id}`);
      return null;
    },
  }),
  debugEvent: inputHandler({
    args: { playerId, event: serializedEvent },
    handler: (game, now, args) => {
      const agent = [...game.world.agents.values()].find((a) => a.playerId === args.playerId);
      if (!agent) {
        throw new Error(`No agent for ${args.playerId}`);
      }
      return enqueueEvent(agent, { ...args.event, at: now });
    },
  }),
  // Testing helper: adjust a player's items and/or coins (negative = take).
  debugGive: inputHandler({
    args: {
      playerId,
      item: v.optional(itemKind),
      quantity: v.optional(v.number()),
      coins: v.optional(v.number()),
    },
    handler: (game, now, args) => {
      const player = game.world.players.get(parseGameId('players', args.playerId));
      if (!player) {
        throw new Error(`Couldn't find player: ${args.playerId}`);
      }
      if (args.item && args.quantity) {
        if (args.quantity > 0) {
          addItem(player.inventory, args.item, args.quantity);
        } else if (!removeItem(player.inventory, args.item, -args.quantity)) {
          throw new Error(`${player.id} doesn't have ${-args.quantity} ${args.item}`);
        }
      }
      if (args.coins) {
        player.coins = Math.max(0, player.coins + Math.trunc(args.coins));
      }
      return { inventory: { ...player.inventory }, coins: player.coins };
    },
  }),
  // Give an agent a scripted job, or remove it with `job: null`. Assigning
  // resets progress; any in-progress task activity is left to expire.
  assignJob: inputHandler({
    args: {
      agentId,
      job: v.union(jobKind, v.null()),
    },
    handler: (game, now, args) => {
      const agentId = parseGameId('agents', args.agentId);
      const agent = game.world.agents.get(agentId);
      if (!agent) {
        throw new Error(`Couldn't find agent: ${agentId}`);
      }
      agent.job = args.job === null ? undefined : newJob(args.job);
      return null;
    },
  }),
  // Apply data/characters.ts (descriptions, goals, jobs, shifts) to an existing
  // world, matching characters by name. Keeps job progress when the job and
  // shift are unchanged.
  syncCharacters: inputHandler({
    args: {},
    handler: (game, now) => {
      const updated: string[] = [];
      for (const description of Descriptions) {
        const playerDescription = [...game.playerDescriptions.values()].find(
          (d) => d.name === description.name,
        );
        if (!playerDescription) {
          continue;
        }
        playerDescription.description = description.identity;
        const agent = [...game.world.agents.values()].find(
          (a) => a.playerId === playerDescription.playerId,
        );
        if (!agent) {
          continue;
        }
        const agentDescription = game.agentDescriptions.get(agent.id);
        if (agentDescription) {
          agentDescription.identity = description.identity;
          agentDescription.plan = description.plan;
        }
        const desired = jobFromDescription(description);
        const unchanged =
          desired &&
          agent.job?.kind === desired.kind &&
          JSON.stringify(agent.job.shift) === JSON.stringify(desired.shift);
        if (!unchanged) {
          agent.job = desired;
        }
        updated.push(`${description.name}: ${desired ? desired.kind : 'no job'}`);
      }
      game.descriptionsModified = true;
      return updated;
    },
  }),
  // M6: add one generated villager (see villagers.ts and testing:addVillagers).
  addVillager: inputHandler({
    args: {
      name: v.string(),
      character: v.string(),
      identity: v.string(),
      plan: v.string(),
      job: jobKind,
      shift: v.optional(jobShift),
      workplaceTarget: point,
    },
    handler: (game, now, args) => {
      const playerId = Player.join(game, now, args.name, args.character, args.identity);
      const agentId = game.allocId('agents');
      const job = newJob(args.job, args.shift);
      job.workplace = findOpenTile(game.worldMap, args.workplaceTarget) ?? args.workplaceTarget;
      game.world.agents.set(
        agentId,
        new Agent({
          id: agentId,
          playerId,
          inProgressOperation: undefined,
          lastConversation: undefined,
          lastInviteAttempt: undefined,
          toRemember: undefined,
          job,
        }),
      );
      game.agentDescriptions.set(
        agentId,
        new AgentDescription({ agentId, identity: args.identity, plan: args.plan }),
      );
      return { agentId };
    },
  }),
  createAgent: inputHandler({
    args: {
      descriptionIndex: v.number(),
    },
    handler: (game, now, args) => {
      const description = Descriptions[args.descriptionIndex];
      const playerId = Player.join(
        game,
        now,
        description.name,
        description.character,
        description.identity,
      );
      const agentId = game.allocId('agents');
      game.world.agents.set(
        agentId,
        new Agent({
          id: agentId,
          playerId: playerId,
          inProgressOperation: undefined,
          lastConversation: undefined,
          lastInviteAttempt: undefined,
          toRemember: undefined,
          job: jobFromDescription(description),
        }),
      );
      game.agentDescriptions.set(
        agentId,
        new AgentDescription({
          agentId: agentId,
          identity: description.identity,
          plan: description.plan,
        }),
      );
      return { agentId };
    },
  }),
};
