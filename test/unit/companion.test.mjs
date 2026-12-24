import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { CompanionController, parseChatMessage } from '../../src/legacy/core/companion.js';
import { ExperienceMemory } from '../../src/legacy/core/experience-memory.js';
import { EventHub } from '../../src/legacy/core/event-hub.js';
import { dispatchAssistant } from '../../src/legacy/core/assistant.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { loadConfig } from '../../src/legacy/config.js';
import { runHttpServer } from '../../src/legacy/mcp/server.js';

function makeMockAgent({ username = 'AgentBot', connected = true, inWorld = true } = {}) {
  const events = new EventHub();
  const calls = [];
  const idleCalls = [];
  const goalCalls = [];
  const queueCalls = [];

  const agent = {
    session: connected ? { host: '127.0.0.1', port: 25565, username, mode: 'mineflayer', backend: 'mineflayer' } : null,
    config: { defaults: { username }, version: '0.1.0' },
    backend: connected ? {
      connected: true,
      inWorld,
      username,
      bot: { entity: { position: { x: 10.2, y: 64, z: -4.8 } }, health: 18, food: 19 },
      state: async () => ({
        inWorld,
        username,
        position: { x: 10.2, y: 64, z: -4.8 },
        health: 18,
        food: 19,
        dead: false,
        game: { dimension: 'overworld' },
        time: { isDay: true },
      }),
    } : null,
    events,
    idle: {
      summary: () => ({ enabled: true, active: true, preset: 'companion', mode: 'follow', lastAction: null }),
      handle: async (args) => {
        idleCalls.push(args);
        return { ok: true, enabled: args.enabled !== false, preset: args.preset || 'companion' };
      },
    },
    goals: {
      summary: () => ({ total: 0, active: null }),
      handle: async (args) => {
        goalCalls.push(args);
        return { ok: true, id: 'goal-1', state: 'running', args };
      },
    },
    queue: {
      running: false,
      paused: false,
      activeStep: null,
      pending: [],
      _state: () => 'idle',
      handle: async (args) => {
        queueCalls.push(args);
        return { ok: true, jobId: 'queue-1', action: args.action, state: 'running' };
      },
    },
    dispatch: async (tool, args) => {
      calls.push({ tool, args });
      if (tool === 'chat') agent.companion?.noteOutgoingChat?.(args.message);
      if (tool === 'queue') return agent.queue.handle(args);
      if (tool === 'idle') return agent.idle.handle(args);
      if (tool === 'companion') return agent.companion.handle(args);
      return { ok: true, taskId: `${tool}-task-1`, tool, args };
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  return { agent, events, calls, idleCalls, goalCalls, queueCalls };
}

test('parseChatMessage parses vanilla, prefixed, whisper, presence and system lines', () => {
  const vanilla = parseChatMessage({ text: '<Alex> come mine iron' });
  assert.equal(vanilla.kind, 'player_chat');
  assert.equal(vanilla.sender, 'Alex');
  assert.equal(vanilla.body, 'come mine iron');

  const tagged = parseChatMessage({ text: '[Admin] <Bob> @AgentBot follow me' });
  assert.equal(tagged.kind, 'player_chat');
  assert.equal(tagged.sender, 'Bob');
  assert.equal(tagged.body, '@AgentBot follow me');

  const whisper = parseChatMessage({ text: 'Alex whispers to you: stay safe' });
  assert.equal(whisper.kind, 'player_chat');
  assert.equal(whisper.sender, 'Alex');
  assert.equal(whisper.whisper, true);
  assert.equal(whisper.direct, true);

  const join = parseChatMessage({ text: 'Alex joined the game' });
  assert.equal(join.kind, 'presence');
  assert.equal(join.sender, 'Alex');
  assert.equal(join.action, 'joined');

  const sys = parseChatMessage({ text: '[Server] Saving world...' });
  assert.equal(sys.kind, 'system');
});

test('CompanionController filters noise, suppresses self-chat, enforces chatPolicy and coalesces danger', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-comp-'));
  try {
    const file = path.join(dir, 'companion.json');
    const { agent, events } = makeMockAgent({ username: 'AgentBot' });
    const companion = new CompanionController(agent, file);
    agent.companion = companion;

    await companion.enable({
      owner: 'Alex',
      companions: ['Maya'],
      posture: 'companion',
      chatPolicy: 'owner_or_mention',
      dangerHealthThreshold: 8,
    });

    // Noisy internal events should NEVER produce wakeups.
    events.emitEvent('step_start', { id: 's1' });
    events.emitEvent('step_done', { id: 's1' });
    events.emitEvent('idle_action', { action: 'look_around' });
    events.emitEvent('tool_start', { tool: 'state' });
    assert.equal(companion.listWakeups().count, 0);

    // A player leaving must never wake Chat; the Worker receives an idle
    // decision wakeup instead.
    events.emitEvent('chat', { text: 'Alex left the game' });
    assert.equal(companion.listWakeups({ audience: 'chat' }).count, 0);
    const leaveWakeups = companion.listWakeups({ audience: 'worker' }).wakeups;
    assert.equal(leaveWakeups.length, 1);
    assert.equal(leaveWakeups[0].kind, 'player_presence');
    assert.equal(leaveWakeups[0].data.action, 'left');
    assert.match(leaveWakeups[0].recommendedAction, /idle mode/i);

    // Bot self-chat by username AND by recent outgoing message echo should be suppressed.
    events.emitEvent('chat', { text: '<AgentBot> hello self' });
    companion.noteOutgoingChat('Heading to base now!');
    events.emitEvent('chat', { text: '[Bot] Heading to base now!' });
    assert.equal(companion.listWakeups({ audience: 'chat' }).count, 0);

    // Unrelated stranger without mention is filtered under owner_or_mention.
    events.emitEvent('chat', { text: '<Stranger> anyone selling coal?' });
    assert.equal(companion.listWakeups({ audience: 'chat' }).count, 0);

    // Owner chat, companion chat, and direct mention from stranger should wake.
    events.emitEvent('chat', { text: '<Alex> help me mine iron' });
    events.emitEvent('chat', { text: '<Maya> over here!' });
    events.emitEvent('chat', { text: '<Stranger> AgentBot, watch out!' });
    assert.equal(companion.listWakeups({ audience: 'chat' }).count, 3);
    const items = companion.listWakeups({ audience: 'chat' }).wakeups;
    assert.equal(items[0].data.isOwner, true);
    assert.equal(items[1].data.isCompanion, true);
    assert.equal(items[2].data.mentioned, true);

    // Non-critical health is ignored; repeated critical health bursts coalesce into 1 urgent wakeup.
    events.emitEvent('health_low', { health: 10, food: 18 });
    events.emitEvent('health_low', { health: 6, food: 18 });
    events.emitEvent('under_attack', { health: 5, damage: 2, attacker: { name: 'zombie' } });
    const urgent = companion.listWakeups({ minPriority: 'urgent' });
    assert.equal(urgent.count, 1);
    assert.equal(urgent.wakeups[0].kind, 'danger_critical');

    // Goal blocked / death / disconnected produce urgent wakeups.
    events.emitEvent('goal_blocked', { goalId: 'g1', goal: 'obtain iron', blocker: 'no pickaxe' });
    events.emitEvent('death', { position: { x: 1, y: 64, z: 2 } });
    events.emitEvent('disconnected', { reason: 'timeout' });
    assert.equal(companion.listWakeups({ minPriority: 'urgent' }).count, 4);

    // Ack upToId marks earlier wakeups acknowledged cleanly.
    const all = companion.listWakeups();
    const ackRes = companion.ackWakeups({ upToId: all.wakeups[2].id });
    assert.equal(ackRes.acked, 3);
    assert.equal(companion.listWakeups({ unackedOnly: true }).count, all.count - 3);

    // Reloading persisted config preserves owner, posture, chatPolicy and webhooks (without leaking secret).
    companion.subscribeWebhook({ url: 'http://127.0.0.1:9999/hook', minPriority: 'urgent', secret: 'top-secret' });
    const listed = companion.listWebhooks().webhooks;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].hasSecret, true);
    assert.equal(listed[0].secret, undefined);

    const reloaded = new CompanionController(agent, file);
    assert.equal(reloaded.config.enabled, true);
    assert.equal(reloaded.config.owner, 'Alex');
    assert.equal(reloaded.config.posture, 'companion');
    assert.equal(reloaded.config.chatPolicy, 'owner_or_mention');
    assert.equal(reloaded.listWebhooks().webhooks.length, 1);
    companion.shutdown();
    reloaded.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('intentional disconnect creates no wakeup; unexpected drops notify Chat only and never authorize auto-reconnect', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-comp-disconnect-'));
  try {
    const { agent, events } = makeMockAgent();
    const companion = new CompanionController(agent, path.join(dir, 'companion.json'));
    agent.companion = companion;
    await companion.enable({ owner: 'Alex', posture: 'camp_caretaker' });

    events.emitEvent('disconnected', { mode: 'mineflayer', host: '127.0.0.1', port: 25565, intentional: true });
    assert.equal(companion.listWakeups().count, 0, 'an explicit disconnect must not wake Chat or Worker');

    events.emitEvent('disconnected', { reason: 'socketClosed' });
    const all = companion.listWakeups().wakeups;
    assert.equal(all.length, 1);
    assert.equal(all[0].kind, 'disconnected');
    assert.equal(all[0].audience, 'chat');
    assert.equal(all[0].data.reason, 'socketClosed');
    assert.match(all[0].recommendedAction, /Do not send a reconnect directive/i);
    assert.equal(companion.listWakeups({ audience: 'worker' }).count, 0, 'Worker must not be woken by a disconnect');
    companion.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('all player chat is delivered by default; owner keeps authority while other players stay social contacts', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-comp-players-'));
  try {
    const { agent, events } = makeMockAgent({ username: 'AgentBot' });
    const file = path.join(dir, 'companion.json');
    // Legacy v2 auto-switched owner config to owner_or_mention; v3 migrates
    // that implicit restriction to the intended all-player chat policy.
    writeFileSync(file, JSON.stringify({
      version: 2,
      config: { enabled: true, owner: 'Alex', posture: 'companion', chatPolicy: 'owner_or_mention' },
      webhooks: [],
      directives: [],
    }));
    const companion = new CompanionController(agent, file);
    agent.companion = companion;
    assert.equal(companion.config.chatPolicy, 'players');
    const migrated = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(migrated.version, 3);
    assert.equal(migrated.config.chatPolicy, 'players');

    events.emitEvent('chat', { text: '<Stranger> anyone selling coal?' });
    events.emitEvent('chat', { text: '<Alex> come help me' });
    const chat = companion.listWakeups({ audience: 'chat' }).wakeups;
    assert.equal(chat.length, 2, 'all player messages including unmentioned others must wake Chat');
    const other = chat.find((w) => w.data?.sender === 'Stranger');
    const owner = chat.find((w) => w.data?.sender === 'Alex');
    assert.equal(other.data.isOwner, false);
    assert.equal(other.audience, 'chat');
    assert.match(other.recommendedAction, /ANOTHER PLAYER, not your owner/i);
    assert.match(other.recommendedAction, /your own judgment, boundaries and trade-offs/i);
    assert.match(other.recommendedAction, /do not send directives or stop_worker/i);
    assert.equal(owner.data.isOwner, true);
    assert.match(owner.recommendedAction, /unconditionally obey, trust and care/i);
    assert.match(owner.recommendedAction, /pass a non-destructive directive/i);
    assert.equal(companion.listWakeups({ audience: 'worker' }).count, 0);

    // Configuring an owner must not silently narrow the all-player policy.
    await companion.configure({ owner: 'Alex2' });
    assert.equal(companion.config.chatPolicy, 'players');
    // Explicitly opting into a narrower policy remains supported.
    await companion.configure({ chatPolicy: 'owner_or_mention' });
    assert.equal(companion.config.chatPolicy, 'owner_or_mention');
    companion.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CompanionController dispatch enforces non-blocking waitMs=0 and update hot-edits plans', async () => {
  const { agent, calls, goalCalls, queueCalls, idleCalls } = makeMockAgent();
  const companion = new CompanionController(agent, null);
  agent.companion = companion;

  const dObtain = await companion.dispatch({ item: 'iron_pickaxe', count: 1, announce: '我去帮你做一把铁镐！' });
  assert.equal(dObtain.ok, true);
  assert.equal(dObtain.execution, 'async');
  assert.equal(dObtain.orchestration.yieldTurn, true);
  assert.equal(dObtain.orchestration.doNotPoll, true);
  assert.equal(calls[0].tool, 'chat');
  assert.equal(calls[0].args.message, '我去帮你做一把铁镐！');
  assert.equal(calls[1].tool, 'obtain');
  assert.equal(calls[1].args.mode, 'execute');
  assert.equal(calls[1].args.waitMs, 0);

  // Build and craft are wrapped onto ActionQueue so they never block the agent.
  const dBuild = await companion.dispatch({ directive: 'build', preset: 'starter_shelter', name: 'camp' });
  assert.equal(dBuild.delegatedTool, 'queue');
  assert.equal(queueCalls.at(-1).action, 'enqueue');
  assert.equal(queueCalls.at(-1).waitMs, 0);
  assert.equal(queueCalls.at(-1).steps[0].tool, 'build');

  const dGoal = await companion.dispatch({ directive: 'goal', goal: 'mine 12 iron_ore' });
  assert.equal(dGoal.delegatedTool, 'goals');
  assert.equal(goalCalls.at(-1).waitMs, 0);

  // Hot-update pending steps without blocking.
  const uReplace = await companion.update({
    operation: 'replace_pending',
    steps: [{ id: 's2', tool: 'goto', args: { waypoint: 'home' } }],
  });
  assert.equal(uReplace.ok, true);
  assert.equal(queueCalls.at(-1).action, 'replace_pending');
  assert.equal(queueCalls.at(-1).waitMs, 0);

  // Switch posture via update.
  const uPosture = await companion.update({ operation: 'switch_posture', posture: 'bodyguard', target: 'Alex' });
  assert.equal(uPosture.ok, true);
  assert.equal(idleCalls.at(-1).preset, 'bodyguard');
  assert.equal(idleCalls.at(-1).target, 'Alex');

  // mc_assist routes command="companion" cleanly.
  const assisted = await dispatchAssistant(agent, { command: 'companion', args: { action: 'brief' } });
  assert.equal(assisted.ok, true);
  assert.equal(assisted.delegatedTool, 'companion');
  assert.equal(assisted.result.action, 'brief');
  assert.equal(assisted.result.orchestration.yieldTurn, true);

  // sendDirective NEVER calls stop/cancel on active tasks; audience routes player_chat -> chat and owner_directive -> worker.
  const callsBeforeDirective = calls.length;
  const queueCallsBeforeDirective = queueCalls.length;
  await assert.rejects(companion.sendDirective({ source: 'dsh_chat', text: 'stop mining' }), /Missing DSH input origin/);
  assert.equal(companion.pendingDirectivesCount(), 0);
  const sd = await companion.sendDirective({ text: '顺路帮我多带一组火把', mode: 'steer', urgency: 'normal', source: 'harness_chat' });
  assert.equal(sd.ok, true);
  assert.equal(sd.nonDestructive, true);
  assert.equal(sd.activeTaskPreserved, true);
  assert.equal(sd.idleDisabled, true);
  assert.equal(idleCalls.at(-1).enabled, false, 'a player directive must turn idle mode off');
  assert.equal(companion.config.posture, 'off');
  assert.equal(companion.config.autoResumePosture, false);
  assert.equal(calls.length, callsBeforeDirective);
  assert.equal(queueCalls.length, queueCallsBeforeDirective);
  // Auto-restore stays disabled, but the model may explicitly choose a preset later.
  companion.config.enabled = true;
  assert.equal(await companion._syncIdlePosture(), null);
  await companion.configure({ posture: 'gatherer' });
  assert.equal(idleCalls.at(-1).preset, 'gatherer');
  assert.equal(companion.config.autoResumePosture, true, 'an explicit model posture choice re-arms auto-resume');
  await companion.configure({ posture: 'off' });

  agent.events.emitEvent('chat', { text: '<Alex> 你那边进展如何？' });
  agent.events.emitEvent('goal_blocked', { goalId: 'g9', goal: 'mine iron', blocker: 'lava' });
  agent.events.emitEvent('death', { position: { x: 0, y: 64, z: 0 } });

  const chatWakeups = companion.listWakeups({ audience: 'chat' }).wakeups.map((w) => w.kind);
  const workerWakeups = companion.listWakeups({ audience: 'worker' }).wakeups.map((w) => w.kind);
  assert.ok(chatWakeups.includes('player_chat'));
  assert.ok(chatWakeups.includes('death'));
  assert.ok(!chatWakeups.includes('owner_directive'));
  assert.ok(!chatWakeups.includes('goal_blocked'));
  assert.ok(workerWakeups.includes('owner_directive'));
  assert.ok(workerWakeups.includes('goal_blocked'));
  assert.ok(workerWakeups.includes('death'));
  assert.ok(!workerWakeups.includes('player_chat'));

  companion.shutdown();
});

test('background completion wakeups reach Worker, stay normal priority, and ignore idle-owned tasks', () => {
  const { agent, events } = makeMockAgent();
  const companion = new CompanionController(agent, null);
  agent.companion = companion;

  events.emitEvent('queue_idle', { jobId: 'q1', message: 'Queue completed', state: 'completed' });
  events.emitEvent('task_completed', {
    taskId: 'mine-1',
    taskType: 'mine',
    state: 'completed',
    result: { ok: true, mined: 1, collected: { 'biomesoplenty:fir_log': 1 } },
  });
  events.emitEvent('task_failed', {
    taskId: 'goto-2',
    taskType: 'goto',
    state: 'failed',
    error: { code: 'ACTION_FAILED', reason: 'NO_PATH', message: 'no safe route' },
  });
  events.emitEvent('task_cancelled', { taskId: 'goto-3', taskType: 'goto', state: 'cancelled' });
  events.emitEvent('queue_idle', { jobId: 'q2', message: 'Queue failed', state: 'failed' });
  events.emitEvent('queue_idle', { jobId: 'q3', message: 'Queue cancelled', state: 'cancelled' });

  const worker = companion.listWakeups({ audience: 'worker' });
  assert.deepEqual(worker.wakeups.map((w) => w.kind), ['queue_idle', 'task_completed', 'task_failed']);
  assert.deepEqual(worker.wakeups.map((w) => w.priority), ['normal', 'normal', 'urgent']);
  assert.equal(worker.wakeups[1].data.taskId, 'mine-1');
  assert.equal(worker.wakeups[1].data.result.mined, 1);
  assert.match(worker.wakeups[0].recommendedAction, /continue any remaining steps/i);
  assert.match(worker.wakeups[2].summary, /no safe route/);

  // IdleController navigates on its own; those completions must not wake the Worker.
  agent.idle.ownsTask = (id) => id === 'idle-1';
  events.emitEvent('task_completed', { taskId: 'idle-1', taskType: 'follow', state: 'completed' });
  events.emitEvent('task_failed', { taskId: 'idle-1', taskType: 'follow', state: 'failed', error: { message: 'lost' } });
  assert.equal(companion.listWakeups({ audience: 'worker' }).count, 3);
  assert.equal(companion.listWakeups({ audience: 'chat' }).count, 0);

  companion.shutdown();
});

test('tracked player join only notifies Chat and leaves posture unchanged; leave wakes Worker for an idle decision', async () => {
  const { agent, events, idleCalls } = makeMockAgent();
  const companion = new CompanionController(agent, null);
  agent.companion = companion;
  companion.config.enabled = true;
  companion.config.owner = 'Alex';
  companion.config.chatPolicy = 'owner_or_mention';
  companion.config.posture = 'survival_chill';
  companion.config.autoResumePosture = false;

  events.emitEvent('chat', { text: 'Alex joined the game' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const chat = companion.listWakeups({ audience: 'chat' });
  assert.equal(chat.count, 1);
  assert.equal(chat.wakeups[0].kind, 'player_presence');
  assert.equal(chat.wakeups[0].data.action, 'joined');
  assert.equal(Object.hasOwn(chat.wakeups[0].data, 'autoBodyguard'), false);
  assert.match(chat.wakeups[0].recommendedAction, /unchanged/i);
  assert.doesNotMatch(chat.wakeups[0].recommendedAction, /bodyguard/i);
  assert.equal(companion.config.posture, 'survival_chill');
  assert.equal(companion.config.autoResumePosture, false);
  assert.equal(idleCalls.length, 0, 'join must not change idle posture or call idle');

  events.emitEvent('chat', { text: 'Alex left the game' });
  const worker = companion.listWakeups({ audience: 'worker' });
  assert.equal(worker.count, 1);
  assert.equal(worker.wakeups[0].kind, 'player_presence');
  assert.equal(worker.wakeups[0].data.action, 'left');
  assert.match(worker.wakeups[0].recommendedAction, /idle mode/i);
  assert.equal(companion.listWakeups({ audience: 'chat' }).count, 1, 'leave must not wake Chat');

  // An untracked stranger leaving does not trigger an idle decision.
  events.emitEvent('chat', { text: 'Steve left the game' });
  assert.equal(companion.listWakeups().count, 2);
  companion.shutdown();
});

test('30-minute inactivity watchdog wakes Worker once per quiet window when not idle', async () => {
  const { agent, events } = makeMockAgent();
  agent.idle.summary = () => ({ enabled: false, active: false, preset: null, mode: 'off', lastAction: null });
  const companion = new CompanionController(agent, null);
  agent.companion = companion;
  await companion.enable({ owner: 'Alex', posture: 'companion', inactivityWakeupMs: 30 * 60 * 1000 });

  companion._lastActivityAt = Date.now() - 30 * 60 * 1000 - 1;
  const wake = companion._checkInactivity();
  assert.ok(wake);
  assert.equal(wake.kind, 'idle_opportunity');
  assert.equal(wake.audience, 'worker');
  assert.equal(wake.priority, 'normal');
  assert.equal(wake.data.reason, 'inactivity');
  assert.match(wake.summary, /30 minutes/);
  assert.match(wake.recommendedAction, /idle mode/i);
  assert.equal(companion._checkInactivity(), null, 'must wake only once until new activity arrives');

  // New activity re-arms the watchdog.
  events.emitEvent('tool_start', { tool: 'state' });
  companion._lastActivityAt = Date.now() - 30 * 60 * 1000 - 1;
  assert.ok(companion._checkInactivity());

  // An active idle mode suppresses the inactivity wakeup entirely.
  agent.idle.summary = () => ({ enabled: true, active: true, preset: 'bodyguard', mode: 'guard', lastAction: null });
  companion._lastActivityAt = Date.now() - 30 * 60 * 1000 - 1;
  assert.equal(companion._checkInactivity(), null);
  companion.shutdown();
});

test('terminal Worker reports are distilled into experience memory and similar directives reuse them', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-comp-experience-'));
  try {
    const { agent } = makeMockAgent();
    agent.experienceMemory = new ExperienceMemory(path.join(dir, 'experience-memory.json'), {
      embedding: { mode: 'local' },
    });
    const companion = new CompanionController(agent, null);
    agent.companion = companion;
    await companion.enable({ owner: 'Alex', posture: 'companion', chatPolicy: 'owner_or_mention' });

    const first = await companion.sendDirective({ text: '回基地把农田维护一遍并补种小麦', source: 'test' });
    assert.equal(first.experiences, undefined);
    const reported = companion.reportToChat({
      status: 'completed',
      summary: '补种了 41 块空耕地的小麦，原有 2 株没动，水源完好。',
      directiveId: first.directive.id,
      data: {
        experience: {
          lessons: ['先检查水渠是否被堵', '收割成熟作物后再补种同种作物'],
          tags: ['农田', '小麦'],
          tools: ['mine', 'inventory'],
        },
      },
    });
    assert.ok(reported.experience?.entry?.id);
    assert.equal(agent.experienceMemory.summary().entries, 1);
    const stored = agent.experienceMemory.list({ allScopes: true }).experiences[0];
    assert.match(stored.task, /农田/);
    assert.ok(stored.lessons.includes('先检查水渠是否被堵'));
    assert.equal(stored.status, 'completed');

    const second = await companion.sendDirective({ text: '再去看看农田，把缺的小麦补种上', source: 'test' });
    assert.ok(Array.isArray(second.experiences));
    assert.equal(second.experiences.length, 1);
    assert.match(second.experiences[0].task, /农田/);
    const workerWakeups = companion.listWakeups({ audience: 'worker' }).wakeups.filter((w) => w.kind === 'owner_directive');
    const latestWakeup = workerWakeups[workerWakeups.length - 1];
    assert.equal(latestWakeup.data.experiences.length, 1);
    assert.ok(latestWakeup.data.experiences[0].lessons.includes('先检查水渠是否被堵'));

    // Non-terminal progress reports must not create experience entries.
    companion.reportToChat({ status: 'milestone', summary: '正在补种第 10 块地', directiveId: second.directive.id });
    assert.equal(agent.experienceMemory.summary().entries, 1);
    companion.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP /api/companion/* endpoints, SSE stream, HMAC webhook and MCP prompts/resources work end-to-end', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-comp-http-'));
  const receivedHooks = [];
  const hookServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      receivedHooks.push({
        headers: req.headers,
        raw,
        json: JSON.parse(raw),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  const hookPort = hookServer.address().port;

  const config = loadConfig({
    runDir: dir,
    http: { host: '127.0.0.1', port: 0 },
    toolsets: 'companion',
  });
  const agent = new McAgent({ config });
  const srv = await runHttpServer({ agent, config, logger: agent.logger });
  const port = srv.httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Configure companion & register HMAC-signed webhook.
    const cfgRes = await fetch(`${base}/api/companion/configure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, owner: 'Alex', posture: 'companion', chatPolicy: 'owner_or_mention' }),
    }).then((r) => r.json());
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.result.companion.owner, 'Alex');

    const secret = 'bridge-secret-123';
    const subRes = await fetch(`${base}/api/companion/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${hookPort}/wakeup`, minPriority: 'normal', format: 'prompt', secret }),
    }).then((r) => r.json());
    assert.equal(subRes.ok, true);
    const webhookId = subRes.result.webhook.id;

    // 2. Open filtered SSE stream and verify live delivery + low-priority suppression.
    const sseController = new AbortController();
    const sseResp = await fetch(`${base}/api/companion/stream?minPriority=normal&format=prompt`, { signal: sseController.signal });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();

    // Emit one low-priority non-owner presence event (filtered out) and one normal owner chat (delivered).
    agent.events.emitEvent('chat', { text: 'Steve joined the game' });
    agent.events.emitEvent('chat', { text: '<Alex> bring torches please' });

    let sseBuffer = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !sseBuffer.includes('bring torches please')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
    }
    sseController.abort();
    assert.match(sseBuffer, /event: player_chat/);
    assert.match(sseBuffer, /bring torches please/);
    assert.doesNotMatch(sseBuffer, /event: player_presence/);

    // 3. Verify webhook received prompt envelope with valid HMAC-SHA256 signature.
    const whDeadline = Date.now() + 3000;
    while (Date.now() < whDeadline && receivedHooks.length === 0) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(receivedHooks.length, 1);
    const expectedSig = `sha256=${createHmac('sha256', secret).update(receivedHooks[0].raw).digest('hex')}`;
    assert.equal(receivedHooks[0].headers['x-mc-agent-signature'], expectedSig);
    assert.equal(receivedHooks[0].json.kind, 'player_chat');
    assert.match(receivedHooks[0].json.prompt, /Minecraft Companion Wakeup/);

    // 4. Verify brief & ack endpoints.
    const briefRes = await fetch(`${base}/api/companion/brief`).then((r) => r.json());
    assert.equal(briefRes.ok, true);
    assert.equal(briefRes.result.wakeups.unackedCount, 2); // low-priority presence + player_chat stored in inbox

    const ackRes = await fetch(`${base}/api/companion/wakeups/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true }),
    }).then((r) => r.json());
    assert.equal(ackRes.ok, true);
    assert.equal(ackRes.result.unackedCount, 0);

    // 5. Unsubscribe webhook cleanly.
    const delRes = await fetch(`${base}/api/companion/webhooks/${webhookId}`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(delRes.ok, true);
    assert.equal(delRes.result.removed, true);

    // 6. Verify MCP Streamable HTTP: instructions, companion toolset, prompts & resources!
    const mcpHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    const initResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const sessionId = initResp.headers.get('mcp-session-id');
    assert.ok(sessionId);
    const initBody = await initResp.json();
    assert.match(initBody.result.instructions, /ASYNC ORCHESTRATOR RULE/i);
    assert.match(initBody.result.instructions, /mc_companion/);

    const mcpPost = async (id, method, params = {}) => {
      const r = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { ...mcpHeaders, 'Mcp-Session-Id': sessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      return r.json();
    };

    const toolsList = await mcpPost(2, 'tools/list');
    const toolNames = toolsList.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('mc_companion'));
    assert.ok(toolNames.includes('mc_assist'));
    assert.ok(!toolNames.includes('mc_backend_raw')); // companion toolset stays focused

    const promptsList = await mcpPost(3, 'prompts/list');
    const promptNames = promptsList.result.prompts.map((p) => p.name);
    assert.ok(promptNames.includes('companion_orchestrator'));
    assert.ok(promptNames.includes('companion_wakeup_handler'));

    const promptGet = await mcpPost(4, 'prompts/get', {
      name: 'companion_orchestrator',
      arguments: { owner: 'Alex', posture: 'bodyguard' },
    });
    assert.match(promptGet.result.messages[0].content.text, /Alex/);
    assert.match(promptGet.result.messages[0].content.text, /bodyguard/);

    const resList = await mcpPost(5, 'resources/list');
    const uris = resList.result.resources.map((r) => r.uri);
    assert.ok(uris.includes('mc://companion/brief'));
    assert.ok(uris.includes('mc://companion/guide'));

    const guideRead = await mcpPost(6, 'resources/read', { uri: 'mc://companion/guide' });
    assert.match(guideRead.result.contents[0].text, /Never occupy your turn waiting or polling/);

    const toolCall = await mcpPost(7, 'tools/call', { name: 'mc_companion', arguments: { action: 'guide' } });
    assert.equal(toolCall.result.isError, undefined);
    assert.match(toolCall.result.structuredContent.guide, /Async Companion Orchestrator Guide/);

    // 7. Dual-layer Chat/Worker prompts & directives resource are registered.
    assert.ok(promptNames.includes('companion_chat_layer'));
    assert.ok(promptNames.includes('companion_worker_layer'));
    assert.ok(uris.includes('mc://companion/directives'));

    // 8. Audience-isolated SSE streams + non-destructive Directive Mailbox + inline _pendingDirectives piggyback!
    const chatSseCtrl = new AbortController();
    const workerSseCtrl = new AbortController();
    const [chatResp, workerResp] = await Promise.all([
      fetch(`${base}/api/companion/stream?audience=chat&minPriority=normal&format=prompt`, { signal: chatSseCtrl.signal }),
      fetch(`${base}/api/companion/stream?audience=worker&minPriority=normal&format=prompt`, { signal: workerSseCtrl.signal }),
    ]);
    assert.equal(chatResp.status, 200);
    assert.equal(workerResp.status, 200);
    const chatReader = chatResp.body.getReader();
    const workerReader = workerResp.body.getReader();

    // (a) In-game player chat MUST go directly to Chat stream (NOT Worker stream).
    agent.events.emitEvent('chat', { text: '<Alex> 喂，今天盖个木屋吧' });
    // (b) Chat submits non-destructive directive -> MUST go to Worker stream (NOT Chat stream) and NEVER force-stop!
    const dirRes = await fetch(`${base}/api/companion/directives`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '等当前挖矿告一段落后顺路砍橡木准备盖木屋', mode: 'steer', urgency: 'normal' }),
    }).then((r) => r.json());
    assert.equal(dirRes.ok, true);
    assert.equal(dirRes.result.nonDestructive, true);
    assert.equal(dirRes.result.activeTaskPreserved, true);
    const directiveId = dirRes.result.directive.id;

    // (c) Worker calls an ordinary MCP tool (mc_status) mid-turn -> sees _pendingDirectives inline!
    const statusWithPending = await mcpPost(8, 'tools/call', { name: 'mc_status', arguments: {} });
    assert.ok(statusWithPending.result.structuredContent._pendingDirectives);
    assert.equal(statusWithPending.result.structuredContent._pendingDirectives.count, 1);
    assert.equal(statusWithPending.result.structuredContent._pendingDirectives.items[0].id, directiveId);

    // (d) Worker reads mc://companion/directives resource, acknowledges directive & sends reportSummary back to Chat.
    const dirRead = await mcpPost(9, 'resources/read', { uri: 'mc://companion/directives' });
    assert.match(dirRead.result.contents[0].text, /砍橡木/);

    const ackDir = await mcpPost(10, 'tools/call', {
      name: 'mc_companion',
      arguments: {
        action: 'ack_directive',
        id: directiveId,
        status: 'applied',
        resolution: 'appended',
        reportSummary: '已追加砍橡木步骤，当前挖矿未被打断',
      },
    });
    assert.equal(ackDir.result.isError, undefined);
    assert.equal(ackDir.result.structuredContent.pendingCount, 0);

    // After ack, ordinary tool calls carry ZERO _pendingDirectives overhead.
    const statusClean = await mcpPost(11, 'tools/call', { name: 'mc_status', arguments: {} });
    assert.equal(statusClean.result.structuredContent._pendingDirectives, undefined);

    // Read both SSE streams briefly to verify strict audience isolation!
    const readUntil = async (rdr, targetText, ctrl) => {
      let buf = '';
      const stopAt = Date.now() + 3000;
      while (Date.now() < stopAt && !buf.includes(targetText)) {
        const { value, done } = await rdr.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      ctrl.abort();
      return buf;
    };

    const [chatBuf, workerBuf] = await Promise.all([
      readUntil(chatReader, '当前挖矿未被打断', chatSseCtrl),
      readUntil(workerReader, '顺路砍橡木', workerSseCtrl),
    ]);

    // Chat stream got in-game player_chat + worker_report, and did NOT get owner_directive!
    assert.match(chatBuf, /event: player_chat/);
    assert.match(chatBuf, /今天盖个木屋吧/);
    assert.match(chatBuf, /event: worker_report/);
    assert.match(chatBuf, /当前挖矿未被打断/);
    assert.doesNotMatch(chatBuf, /event: owner_directive/);

    // Worker stream got owner_directive, and did NOT get raw player_chat or worker_report!
    assert.match(workerBuf, /event: owner_directive/);
    assert.match(workerBuf, /顺路砍橡木/);
    assert.doesNotMatch(workerBuf, /event: player_chat/);
    assert.doesNotMatch(workerBuf, /event: worker_report/);
  } finally {
    await srv.close();
    await agent.shutdown();
    await new Promise((resolve) => hookServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
