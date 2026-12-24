/**
 * Unit tests for the Baritone-grade navigation layer:
 *   - src/legacy/core/nav-store.js  (task model: taskId / states / waiters / history)
 *   - src/legacy/core/nav-guard.js  (danger detection, stuck tracking, damage window)
 *   - src/legacy/core/baritone-driver.js (log/receipt parsing + argument validation)
 *   - src/legacy/backends/mineflayer-nav.js (goal planning + mine argument validation)
 *   - src/legacy/backends/headlessmc.js (capability matrix incl. Baritone mine gating)
 *
 * These tests never open a socket or launch a client: every bot/client is a
 * deterministic stub, so they are safe to run next to live servers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';

import { NavTaskStore, serializeTask, newTaskId } from '../../src/legacy/core/nav-store.js';
import { miningSpec, resumeMining } from '../../src/legacy/core/mining.js';
import {
  NAV_REASONS,
  DEFAULT_GUARD,
  evaluateDanger,
  createStuckTracker,
  resetStuckTracker,
  updateStuckTracker,
  updateDamageWindow,
  guardForGoal,
  isEmergencyEscapeGoal,
  isLavaBlockName,
  isWaterBlockName,
} from '../../src/legacy/core/nav-guard.js';
import { parseBaritoneLogLine, HeadlessBaritoneDriver } from '../../src/legacy/core/baritone-driver.js';
import { MineflayerNavigator } from '../../src/legacy/backends/mineflayer-nav.js';
import { HeadlessMcBackend } from '../../src/legacy/backends/headlessmc.js';
import { AgentError } from '../../src/legacy/core/errors.js';
import Vec3 from 'vec3';

/* ------------------------------- nav-store -------------------------------- */

test('nav-store: taskId format, lifecycle states and serialization', () => {
  const store = new NavTaskStore({ historyLimit: 3 });
  const task = store.create({ type: 'goto', args: { x: 1, z: 2 }, goal: { kind: 'xz', x: 1, z: 2 } });
  assert.match(task.taskId, /^goto-[a-z0-9]+-[0-9a-f]{8}$/);
  assert.equal(task.state, 'running');
  assert.equal(task.type, 'goto');
  assert.equal(task.goal.kind, 'xz');
  assert.deepEqual(task.events, []);
  assert.equal(newTaskId('mine').startsWith('mine-'), true);

  store.activate(task);
  assert.equal(store.active, task);
  store.addEvent(task, 'step', 'hello', { n: 1 });
  assert.equal(task.events.length, 1);
  assert.equal(task.events[0].message, 'hello');

  const snap = serializeTask(task);
  assert.equal(snap.taskId, task.taskId);
  assert.equal(snap._waiters, undefined);
  assert.equal(typeof snap.elapsedMs, 'number');
  assert.ok(snap.elapsedMs >= 0);

  store.finish(task, 'completed', { result: { arrived: true } });
  assert.equal(task.state, 'completed');
  assert.equal(store.active, null);
  assert.equal(task.result.arrived, true);
  assert.equal(store.history.length, 1);
  assert.equal(store.find(task.taskId), task);
  assert.equal(store.find('nope'), null);
  assert.equal(store.find(), null);
  assert.equal(store.recent(5).length, 1);
});

test('nav-store: history is bounded and waitFor resolves on finish', async () => {
  const store = new NavTaskStore({ historyLimit: 2 });
  const tasks = [];
  for (let i = 0; i < 4; i++) {
    const t = store.create({ type: 'mine', args: { i } });
    store.activate(t);
    store.finish(t, 'completed', { result: { i } });
    tasks.push(t);
  }
  assert.equal(store.history.length, 2);
  assert.deepEqual(store.history.map((t) => t.args.i), [2, 3]);

  const running = store.create({ type: 'follow', args: {} });
  store.activate(running);
  const waiter = store.waitFor(running, 2000);
  setTimeout(() => store.finish(running, 'cancelled', { error: { code: 'CANCELLED' } }), 20);
  const snap = await waiter;
  assert.equal(snap.state, 'cancelled');
  assert.equal(snap.error.code, 'CANCELLED');
});

test('nav-store: waitFor returns immediately for finished tasks and times out for running ones', async () => {
  const store = new NavTaskStore();
  const done = store.create({ type: 'goto', args: {} });
  store.activate(done);
  store.finish(done, 'failed', { error: { code: 'TIMEOUT' } });
  const immediate = await store.waitFor(done, 5000);
  assert.equal(immediate.state, 'failed');

  const running = store.create({ type: 'goto', args: {} });
  store.activate(running);
  const t0 = Date.now();
  const timedOut = await store.waitFor(running, 60);
  assert.equal(timedOut.state, 'running');
  assert.ok(Date.now() - t0 >= 40);
  const zero = await store.waitFor(running, 0);
  assert.equal(zero.state, 'running');
});

/* ------------------------------- nav-guard -------------------------------- */

test('nav-guard: danger detection covers death, lava, drowning, low health and damage spikes', () => {
  assert.equal(evaluateDanger({ health: 20, oxygen: 20 }), null);
  assert.equal(evaluateDanger({ dead: true }).reason, NAV_REASONS.DEATH);
  assert.equal(evaluateDanger({ inLava: true }).reason, NAV_REASONS.DANGER_LAVA);
  assert.equal(evaluateDanger({ feetBlock: 'lava' }).reason, NAV_REASONS.DANGER_LAVA);
  assert.equal(evaluateDanger({ headBlock: 'flowing_lava' }).reason, NAV_REASONS.DANGER_LAVA);
  assert.equal(evaluateDanger({ inWater: true, oxygen: 4 }).reason, NAV_REASONS.DANGER_DROWNING);
  assert.equal(evaluateDanger({ feetBlock: 'water', oxygen: 3 }).reason, NAV_REASONS.DANGER_DROWNING);
  assert.equal(evaluateDanger({ inWater: true, oxygen: 18 }), null);
  assert.equal(evaluateDanger({ health: 5 }).reason, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(evaluateDanger({ health: 11 }), null);
  assert.equal(evaluateDanger({ health: 12, damageWindow: { lost: 11 } }).reason, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(evaluateDanger({ health: 12, damageWindow: { lost: 2 } }), null);
  // Guard overrides are honoured
  assert.equal(evaluateDanger({ health: 9 }, { dangerHealth: 10 }).reason, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(isLavaBlockName('minecraft:lava'), true, 'minecraft: namespace is normalized automatically');
  assert.equal(isLavaBlockName('modid:lavastone'), false);
  assert.equal(isLavaBlockName('lava'), true);
  assert.equal(isWaterBlockName('water'), true);
  assert.equal(isWaterBlockName('bubble_column'), true);
  assert.equal(isWaterBlockName('stone'), false);
  assert.ok(DEFAULT_GUARD.dangerHealth > 0);
});

test('nav-guard: only explicit flee goals lift low-health and damage-spike aborts', () => {
  const flee = { kind: 'flee', x: 0, z: 0, distance: 8 };
  assert.equal(isEmergencyEscapeGoal(flee), true);
  assert.equal(isEmergencyEscapeGoal({ kind: 'xz', x: 0, z: 0 }), false);
  assert.equal(isEmergencyEscapeGoal(null), false);

  // Ordinary goals keep the configured critical-health threshold.
  const regular = guardForGoal({ kind: 'xz' }, { dangerHealth: 10 });
  assert.equal(regular.dangerHealth, 10);
  assert.equal(evaluateDanger({ health: 5 }, regular).reason, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(evaluateDanger({ health: 12, damageWindow: { lost: 11 } }, regular).reason, NAV_REASONS.DANGER_LOW_HEALTH);

  // A retreat can keep moving while low or freshly hit, but lethal hazards stay guarded.
  const escape = guardForGoal(flee, { dangerHealth: 10 });
  assert.equal(evaluateDanger({ health: 5 }, escape), null);
  assert.equal(evaluateDanger({ health: 0.2 }, escape), null);
  assert.equal(evaluateDanger({ health: 12, damageWindow: { lost: 11 } }, escape), null);
  assert.equal(evaluateDanger({ health: 0 }, escape).reason, NAV_REASONS.DEATH);
  assert.equal(evaluateDanger({ dead: true, health: 5 }, escape).reason, NAV_REASONS.DEATH);
  assert.equal(evaluateDanger({ health: 5, inLava: true }, escape).reason, NAV_REASONS.DANGER_LAVA);
  assert.equal(evaluateDanger({ health: 5, inWater: true, oxygen: 3 }, escape).reason, NAV_REASONS.DANGER_DROWNING);
  assert.equal(
    evaluateDanger({ health: 5, feetBlock: 'water', oxygen: null }, guardForGoal(flee, { dangerHealth: 10, avoidWater: true })).reason,
    NAV_REASONS.DANGER_DROWNING,
  );
});

test('mineflayer-nav: health events do not abort a flee task carrying a guard override', () => {
  const bot = new EventEmitter();
  bot.health = 5;
  bot.entity = { position: new Vec3(0, 64, 0) };
  const nav = Object.create(MineflayerNavigator.prototype);
  nav.bot = bot;
  nav.guard = { dangerHealth: 10 };
  nav._globalListeners = [];
  const finished = [];
  nav._finishTask = (task, state, outcome) => { finished.push({ task, state, outcome }); };
  nav.store = { active: { state: 'running', _damageWindow: null } };
  nav._attachGlobalListeners();

  bot.emit('health');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].outcome.error.reason, 'DANGER_LOW_HEALTH');

  finished.length = 0;
  nav.store.active = { state: 'running', _guardOverrides: { dangerHealth: 0, damageWindowMax: 999 }, _damageWindow: null };
  bot.emit('health');
  assert.equal(finished.length, 0);
});

test('nav-guard: water avoidance aborts even when oxygen telemetry is unavailable', () => {
  const danger = evaluateDanger({ feetBlock: 'water', oxygen: null }, { ...DEFAULT_GUARD, avoidWater: true });
  assert.equal(danger.reason, NAV_REASONS.DANGER_DROWNING);
  assert.equal(danger.details.avoidWater, true);
});

test('nav-guard: stuck tracker reports moving / busy / waiting / recover / limit', () => {
  const tracker = createStuckTracker();
  let now = 1000;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 0, y: 64, z: 0 }, now }).status, 'moving');
  now += 500;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now }).status, 'moving');
  now += 500;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now, busy: true }).status, 'busy');
  now += 500;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now, atGoal: true }).status, 'at_goal');
  now += 500;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now }).status, 'waiting');
  now += DEFAULT_GUARD.stuckMs;
  const r1 = updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now });
  assert.equal(r1.status, 'stuck_recover');
  assert.equal(r1.attempts, 1);
  now += DEFAULT_GUARD.stuckMs;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now }).status, 'stuck_recover');
  now += DEFAULT_GUARD.stuckMs;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now }).status, 'stuck_recover');
  now += DEFAULT_GUARD.stuckMs;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now }).status, 'stuck_limit');
  // Progress resets the counter
  now += 100;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 3, y: 64, z: 0 }, now }).status, 'moving');
  assert.equal(tracker.attempts, 0);
  resetStuckTracker(tracker, now);
  assert.equal(tracker.attempts, 0);
  assert.equal(tracker.lastPos, null);
  assert.equal(updateStuckTracker(tracker, { pos: null, now }).status, 'unknown');
});

test('nav-guard: damage window aggregates recent damage and forgets old samples', () => {
  let w = updateDamageWindow(null, { health: 20, now: 0 });
  assert.equal(w.lost, 0);
  w = updateDamageWindow(w, { health: 17, now: 1000 });
  assert.equal(w.lost, 3);
  w = updateDamageWindow(w, { health: 17, now: 1200 });
  assert.equal(w.lost, 3);
  w = updateDamageWindow(w, { health: 12, now: 2000 });
  assert.equal(w.lost, 8);
  w = updateDamageWindow(w, { health: 20, now: 2600 });
  assert.equal(w.lost, 8, 'healing does not add damage');
  w = updateDamageWindow(w, { health: 19, now: 9000 });
  assert.equal(w.lost, 1, 'samples older than damageWindowMs are dropped');
  assert.equal(updateDamageWindow(w, { health: undefined, now: 9100 }).lost, 1);
});

/* --------------------------- baritone log parsing -------------------------- */

test('baritone-driver: parses HeadlessMC instance_log chat/Baritone lines', () => {
  const baritone = parseBaritoneLogLine('  42 out: [17:41:39] [Render thread/INFO] [net.minecraft.client.gui.components.ChatComponent/]: [CHAT] [Baritone] Going to: GoalXZ{x=170,z=-38}');
  assert.equal(baritone.isBaritone, true);
  assert.equal(baritone.text, '[Baritone] Going to: GoalXZ{x=170,z=-38}');

  const serverChat = parseBaritoneLogLine('  7 out: [17:41:42] [Render thread/INFO] [ChatComponent/]: [System] [CHAT] Changed the block at 172, 58, -38');
  assert.equal(serverChat.isBaritone, false);
  assert.equal(serverChat.chat, 'Changed the block at 172, 58, -38');

  const bridge = parseBaritoneLogLine('  9 out: [17:41:23] [modloading-worker-0/INFO] [mcagent-baritone-bridge/]: mc-agent Baritone bridge v0.1.0 loaded (client-side Baritone registry warm-up)');
  assert.equal(bridge.isBridge, true);
  assert.equal(bridge.isBaritone, false);

  const warm = parseBaritoneLogLine(' 12 out: [INFO] [mcagent-baritone-bridge/]: mc-agent Baritone bridge: Baritone loot/registry warm-up READY (#mine will not deadlock)');
  assert.equal(warm.isBridge, true);

  const noise = parseBaritoneLogLine(' 14 out: [17:41:39] [Render thread/INFO] [net.minecraft.advancements.AdvancementTree/]: Loaded 48 advancements');
  assert.equal(noise.isBaritone, false);
  assert.equal(noise.isBridge, false);
  assert.equal(noise.chat, null);
});

test('baritone-driver: Baritone receipts with Minecraft ANSI colour codes are still parsed', () => {
  // The real client writes Minecraft formatting colours as ANSI escapes into
  // latest.log (e.g. `[CHAT] \x1b[m\x1b[35m[\x1b[95mBaritone\x1b[35m]\x1b[0m \x1b[97m> stop`).
  const raw = ' 165 out: [1812月2026 00:30:13.021] [Render thread/INFO] [net.minecraft.client.gui.components.ChatComponent/]: [CHAT] \u001b[m\u001b[35m[\u001b[95mBaritone\u001b[35m]\u001b[0m \u001b[97m> stop\u001b[0m';
  const parsed = parseBaritoneLogLine(raw);
  assert.equal(parsed.isBaritone, true);
  assert.match(parsed.text, /\[Baritone\]\s*>\s*stop/);
  assert.equal(parsed.text.includes('\u001b'), false, 'ANSI escapes are stripped');

  const going = parseBaritoneLogLine(' 166 out: [1812月2026 00:30:13.021] [Render thread/INFO] [ChatComponent/]: [CHAT] \u001b[m\u001b[35m[\u001b[95mBaritone\u001b[35m]\u001b[0m \u001b[37mGoing to: GoalBlock{x=88,y=74,z=-49}\u001b[0m');
  assert.equal(going.isBaritone, true);
  assert.match(going.text, /Going to: GoalBlock\{x=88,y=74,z=-49\}/);
});

/* ------------------------- headlessmc driver arguments --------------------- */

function bareDriver() {
  const backend = {
    instance: '1',
    baritone: { loaded: true, version: '1.11.3', bridgeLoaded: true, warmupReady: true },
    capabilities: () => ({ goto: true, mine: true, follow: true, stop: true, path: true }),
  };
  return new HeadlessBaritoneDriver({ backend, logger: { warn() {}, info() {} }, config: {} });
}

test('baritone-driver: #goto argument mapping (xz vs xyz) and arrival detection', () => {
  const d = bareDriver();
  const xz = d._parseGotoArgs({ x: 170, z: -38 });
  assert.equal(xz.command, '#goto 170 -38');
  assert.equal(xz.hasY, false);
  assert.deepEqual(xz.goal, { kind: 'xz', x: 170, z: -38 });
  assert.equal(xz.arrived({ x: 170.4, y: 70, z: -37.6 }), true);
  assert.equal(xz.arrived({ x: 171.4, y: 70, z: -37.6 }), false);
  // Coordinates are block coordinates: fractional values are floored (Baritone's GoalXZ semantics).
  assert.equal(d._parseGotoArgs({ x: 170.7, z: -38.2 }).command, '#goto 170 -39');

  const xyz = d._parseGotoArgs({ x: 192, y: 88, z: 0 });
  assert.equal(xyz.command, '#goto 192 88 0');
  assert.equal(xyz.hasY, true);
  assert.deepEqual(xyz.goal, { kind: 'block', x: 192, y: 88, z: 0 });
  assert.equal(xyz.arrived({ x: 192.2, y: 88.1, z: 0.4 }), true);
  assert.equal(xyz.arrived({ x: 192.2, y: 89.1, z: 0.4 }), false);

  assert.throws(() => d._parseGotoArgs({ x: 1 }), (e) => e instanceof AgentError && e.code === 'INVALID_ARGS');
  assert.throws(() => d._parseGotoArgs({ target: 'Steve' }), (e) => /coordinates only/.test(e.message));
});

test('baritone-driver: #mine argument mapping rejects coordinates and builds the quantity command', () => {
  const d = bareDriver();
  assert.equal(d._parseMineArgs({ block: 'oak_log' }).command, '#mine 1 oak_log');
  assert.equal(d._parseMineArgs({ block: 'oak_log', count: 3 }).command, '#mine 3 oak_log');
  assert.equal(d._parseMineArgs({ blocks: ['stone', 'coal_ore'], count: 2 }).command, '#mine 2 stone coal_ore');
  assert.equal(d._parseMineArgs({ block: 'minecraft:oak_log', count: 5 }).command, '#mine 5 oak_log');
  assert.equal(d._parseMineArgs({ block: 'oak_log', all: true }).command, '#mine oak_log');
  assert.equal(d._parseMineArgs({ block: 'oak_log', count: 0 }).command, '#mine oak_log');
  assert.equal(d._parseMineArgs({ block: 'oak_log', quantity: 7 }).command, '#mine 7 oak_log');
  // The driver's message is a normal sentence ("Coordinate/region mining is
  // available in mineflayer mode."), so match case-insensitively; the
  // implementation is right and this assertion was over-specific.
  assert.throws(() => d._parseMineArgs({ x: 1, y: 2, z: 3 }), (e) => e.code === 'INVALID_ARGS' && /coordinate\/region mining/i.test(e.message));
  assert.throws(() => d._parseMineArgs({ block: 'not a block!' }), (e) => e.code === 'INVALID_ARGS');
  assert.throws(() => d._parseMineArgs({}), (e) => e.code === 'INVALID_ARGS');
});

test('baritone-driver: #follow argument mapping (player vs entity type)', () => {
  const d = bareDriver();
  const player = d._parseFollowArgs({ target: 'Steve', stopDistance: 4 });
  assert.equal(player.followCommand, '#follow player Steve');
  assert.equal(player.kind, 'player');
  assert.equal(player.stopDistance, 4);
  const entity = d._parseFollowArgs({ type: 'minecraft:cow' });
  assert.equal(entity.followCommand, '#follow entity cow');
  assert.equal(entity.stopDistance, 3);
  assert.throws(() => d._parseFollowArgs({ entityId: 12 }), (e) => e.code === 'INVALID_ARGS');
  assert.throws(() => d._parseFollowArgs({}), (e) => e.code === 'INVALID_ARGS');
});

test('baritone-driver: capabilities are reported from the backend and warm-up state is tracked', async () => {
  const d = bareDriver();
  assert.equal(typeof d.status, 'function');
  d._updateWarmupFromText(' 3 out: [INFO] [mcagent-baritone-bridge/]: mc-agent Baritone bridge: Baritone loot/registry warm-up READY (#mine will not deadlock)');
  assert.equal(d.backend.baritone.warmupReady, true);
  assert.equal(d.backend.baritone.warmupStatus, 'ready');
  assert.equal(d.backend.baritone.bridgeLoaded, true);
  d._updateWarmupFromText(' 4 out: [INFO] [mcagent-baritone-bridge/]: mc-agent Baritone bridge: warm-up skipped');
  assert.equal(d.backend.baritone.warmupStatus, 'baritone-absent');
  // Missing Baritone must yield a structured UNSUPPORTED_BY_MODE instead of a crash
  const noBt = new HeadlessBaritoneDriver({ backend: { instance: '1', baritone: { loaded: false }, capabilities: () => ({}) }, logger: { warn() {} }, config: {} });
  assert.throws(() => noBt._assertLoaded('goto'), (e) => e instanceof AgentError && e.code === 'UNSUPPORTED_BY_MODE' && e.details.capability === 'goto');
});

/* -------------------------- mineflayer goal planning ---------------------- */

function stubBot() {
  const blocks = {
    dirt: { id: 1, name: 'dirt' },
    stone: { id: 2, name: 'stone' },
    oak_log: { id: 3, name: 'oak_log' },
    oak_planks: { id: 4, name: 'oak_planks' },
    lava: { id: 5, name: 'lava' },
    bedrock: { id: 6, name: 'bedrock' },
  };
  const items = {
    dirt: { id: 11, name: 'dirt' },
    cobblestone: { id: 12, name: 'cobblestone' },
    stone: { id: 13, name: 'stone' },
    oak_planks: { id: 14, name: 'oak_planks' },
    oak_log: { id: 15, name: 'oak_log' },
  };
  return {
    registry: { blocksByName: blocks, itemsByName: items },
    entity: { position: { x: 10.5, y: 64, z: -3.5 }, height: 1.62 },
    health: 20,
    food: 20,
    players: {},
    entities: {},
  };
}

function bareNavigator() {
  const nav = Object.create(MineflayerNavigator.prototype);
  nav.bot = stubBot();
  nav.logger = { warn() {}, info() {} };
  nav.config = {};
  nav.guard = { ...DEFAULT_GUARD };
  nav.store = new NavTaskStore();
  return nav;
}

test('both mining paths validate selections and preserve filters/remaining work on resume', () => {
  const from = { x: 1, y: 60, z: 0 }, to = { x: 5, y: 62, z: 1 };
  for (const bad of [
    { block: 'stone', from }, { x: 1, block: 'stone' }, { ...from, from, to },
    { from, to, blocks: [] }, { block: 'stone', count: 0.5 },
    { from, to: { x: 200000, y: 61, z: 1 } }, { x: null, y: 60, z: 5 },
  ]) assert.throws(() => miningSpec(bad), { code: 'INVALID_ARGS' });
  const store = new NavTaskStore();
  const args = { from, to, blocks: ['minecraft:stone', 'stone'], all: true, max: 6, legitMine: true };
  const task = store.create({ type: 'mine', args });
  task.progress.resumeState = { remaining: 3, blacklist: ['1,60,0'] };
  store.activate(task);
  assert.throws(() => resumeMining({ resumeTaskId: task.taskId }, store));
  store.finish(task, 'failed');
  const resumed = resumeMining({ resumeTaskId: task.taskId }, store);
  const spec = bareNavigator()._parseMineArgs(resumed.args);
  assert.equal(spec.want, 3);
  assert.equal(spec.all, false);
  assert.equal(spec.legitMine, true);
  assert.deepEqual(spec.region, { from, to });
  assert.deepEqual(spec.blocks, ['stone']);
  assert.ok(resumed.blacklist.has('1,60,0'));
});

test('mining spec preserves explicit no-placement traversal', () => {
  const spec = bareNavigator()._parseMineArgs({ block: 'stone', count: 1, allowPlace: false });
  assert.equal(spec.allowPlace, false);
});

test('Mineflayer candidate discovery skips the blacklist before world reads and never sorts by repeated scoring', () => {
  const nav = bareNavigator();
  let reads = 0;
  nav.bot.blockAt = () => { reads++; return { name: 'stone' }; };
  nav._scoreMineCandidate = () => assert.fail('dynamic scoring belongs in the mining loop');
  const spec = nav._parseMineArgs({ from: { x: 0, y: 0, z: 0 }, to: { x: 49, y: 0, z: 0 }, block: 'stone' });
  const positions = nav._findMineCandidates({ _blacklist: new Set(['0,0,0']) }, spec);
  assert.equal(positions.length, 49);
  assert.equal(reads, 49);
});

test('Mineflayer mining reports buried matches when legitMine filters every candidate', () => {
  const nav = bareNavigator();
  nav.bot.blockAt = (pos) => ({ name: 'stone', position: pos });
  nav._isExposedBlock = () => false;
  const spec = nav._parseMineArgs({ from: { x: 0, y: 0, z: 0 }, to: { x: 1, y: 0, z: 0 }, block: 'stone', legitMine: true });
  const task = { _blacklist: new Set() };
  assert.deepEqual(nav._findMineCandidates(task, spec), []);
  assert.equal(task._candidateStats.matching, 2);
  assert.equal(task._candidateStats.filteredByLegitMine, 2);
});

test('Mineflayer mining collection deltas omit consumed inventory items', () => {
  const nav = bareNavigator();
  assert.deepEqual(nav._inventoryDelta({ dirt: 5, cobblestone: 2 }, { dirt: 1, cobblestone: 3, iron_ore: 1 }), {
    cobblestone: 1,
    iron_ore: 1,
  });
});

function miningDriver() {
  const driver = bareDriver();
  const calls = [];
  const bridge = {
    available: true, inventory: async () => ({ counts: {} }),
    state: async () => ({ inWorld: true, health: 20, position: { x: 0.5, y: 60, z: 0.5 } }),
    blocksAt: async ({ positions }) => ({
      blocks: positions.map((p) => {
        const name = p.y !== 60 || p.z !== 0 ? 'air' : p.x === 2 ? 'glass' : 'stone';
        return { ...p, name, isAir: name === 'air', solid: name !== 'air' };
      }),
    }),
    interact: async (args) => { calls.push(args); return { broken: true, blockBefore: 'stone' }; },
  };
  driver.backend.bridge = bridge;
  driver._consume = async () => [];
  driver._getState = bridge.state;
  driver._sendAndConsume = async (cmd) => {
    calls.push(cmd);
    return [];
  };
  return { driver, bridge, calls };
}

test('Baritone selection never clears a box or digs mismatched, replaced or hazardous targets', async () => {
  const { driver, bridge, calls } = miningDriver();
  const args = { from: { x: 3, y: 60, z: 0 }, to: { x: 1, y: 60, z: 0 }, blocks: ['stone'], max: 1, collect: false };
  const res = await driver.navAction({ ...args, action: 'clear_area' });
  assert.equal(res.type, 'mine');
  assert.equal(res.result.mined, 1);
  assert.equal(calls[1].x, 1);
  assert.equal(calls[1].expectedBlock, 'stone');
  assert.equal(calls[1].taskId, res.taskId);
  assert.equal(calls.some((cmd) => String(cmd).includes('#sel')), false);
  const blocksAt = bridge.blocksAt;
  for (const change of ['lava', 'gravel', 'chest']) {
    bridge.blocksAt = async (input) => {
      const out = await blocksAt(input);
      if (out.blocks.length === 7) out.blocks[change === 'chest' ? 0 : 1].name = change;
      return out;
    };
    const unsafe = await driver.mine(args);
    assert.equal(unsafe.ok, false);
    assert.equal(unsafe.result.mined, 0);
  }
  assert.equal(calls.filter((c) => c.action === 'dig_block').length, 1);
  bridge.available = false;
  await assert.rejects(driver.mine(args), { code: 'UNSUPPORTED_BY_MODE' });
});

test('mc_stop cancels the specific in-flight client dig, including when waitMs=0', async () => {
  const { driver, bridge } = miningDriver();
  let started, done;
  const waiting = new Promise((resolve) => { started = resolve; });
  bridge.interact = async (args) => {
    if (args.action === 'dig_block') {
      started(args.taskId);
      return new Promise((resolve) => { done = resolve; });
    }
    assert.equal(args.action, 'cancel_dig');
    assert.equal(args.taskId, await waiting);
    done({ broken: false });
  };
  const job = await driver.mine({ x: 1, y: 60, z: 0, waitMs: 0 });
  assert.equal(job.running, true);
  assert.equal(await waiting, job.taskId);
  const stop = await driver.stop({ taskId: job.taskId });
  assert.equal(stop.state, 'cancelled');
  assert.equal(driver.store.find(job.taskId).state, 'cancelled');
});

test('Baritone honors delta vs total, caps all, accepts namespaced blocks and handles immediate receipts', async () => {
  const { driver, bridge, calls } = miningDriver();
  let count = 4;
  bridge.inventory = async () => ({ counts: { 'example:ore': count } });
  driver._sendAndConsume = async (command) => {
    calls.push(command);
    if (!command.startsWith('#mine')) return [];
    count = Number(command.split(' ')[1]);
    return [{ isBaritone: true, text: '[Baritone] Have ' + count + ' valid items' }];
  };
  const first = await driver.mine({ blocks: ['example:ore', 'example:ore'], count: 3, timeoutMs: 1500 });
  assert.equal(first.result.command, '#mine 7 example:ore');
  assert.equal(first.result.mined, 3);
  assert.equal(first.result.collected['example:ore'], 3);
  const enough = await driver.mine({ block: 'example:ore', countMode: 'total', count: 6 });
  assert.equal(enough.result.alreadySatisfied, true);
  const capped = await driver.mine({ block: 'example:ore', all: true, max: 2 });
  assert.equal(capped.result.command, '#mine 9 example:ore');
  assert.equal(calls.filter((cmd) => cmd.startsWith('#mine')).length, 2);
});

test('mineflayer-nav: goto plan selects GoalXZ / GoalNear / GoalBlock with range fallback', () => {
  const nav = bareNavigator();
  const xz = nav._buildGotoPlan({ x: 192, z: 0 });
  assert.equal(xz.goalDesc.kind, 'xz');
  assert.equal(xz.goal.constructor.name, 'GoalXZ');
  assert.equal(xz.fallbackGoal, null);

  const near = nav._buildGotoPlan({ x: 192, y: 88, z: 0, range: 2 });
  assert.equal(near.goalDesc.kind, 'near');
  assert.equal(near.goal.constructor.name, 'GoalNear');
  assert.equal(near.goalDesc.range, 2);
  assert.ok(near.fallbackGoal, 'GoalNear gets a widened fallback goal');
  assert.equal(near.fallbackDesc.range, 5);

  const block = nav._buildGotoPlan({ x: 5, y: 70, z: -8, goal: 'block' });
  assert.equal(block.goal.constructor.name, 'GoalBlock');
  assert.equal(block.goalDesc.kind, 'block');

  assert.throws(() => nav._buildGotoPlan({ x: 'abc', z: 1 }), (e) => e.code === 'INVALID_ARGS');
  const explicitBlock = nav._buildGotoPlan({ x: 1.4, y: 2.6, z: 3.2, goal: 'block' });
  assert.deepEqual(explicitBlock.goalDesc, { kind: 'block', x: 1, y: 2, z: 3 });
  assert.equal(explicitBlock.fallbackDesc.kind, 'near');
  assert.throws(() => nav._buildGotoPlan({ x: 1, z: 2, goal: 'block' }), (e) => e.code === 'INVALID_ARGS' && /requires y/.test(e.message));
});

test('mineflayer-nav: opens a closed door aligned with the goal before planning', async () => {
  const nav = bareNavigator();
  nav.navConfig = { canOpenDoors: true };
  nav.bot.entity.position = { x: -23.3, y: 112, z: 1.7 };
  let open = false;
  let activated = 0;
  nav.bot.blockAt = (pos) => {
    if (pos.x === -24 && pos.y === 112 && pos.z === 2) {
      return {
        name: 'oak_door',
        properties: { half: 'lower', open, facing: 'south' },
      };
    }
    if (pos.x === -26 && pos.y === 112 && pos.z === 3) {
      return {
        name: 'oak_door',
        properties: { half: 'lower', open: false, facing: 'west' },
      };
    }
    return { name: 'air', properties: {} };
  };
  nav.bot.lookAt = async () => {};
  nav.bot.activateBlock = async () => { activated += 1; open = true; };
  const events = [];
  nav._addEvent = (_task, type, message, data) => events.push({ type, message, data });
  const task = { state: 'running', goal: { kind: 'near', x: -24, y: 112, z: 3 } };
  const result = await nav._openDoorForGoal(task);
  assert.equal(result.opened, true);
  assert.equal(activated, 1);
  assert.equal(events[0].type, 'door_opened_for_path');
});

test('mineflayer-nav: closes a door it opened when the destination remains in reach', async () => {
  const nav = bareNavigator();
  let open = true;
  let activated = 0;
  nav.bot.entity.position = new Vec3(-23.5, 112, 3.5);
  nav.bot.entity.height = 1.62;
  nav.bot.blockAt = () => ({ name: 'oak_door', properties: { open, half: 'lower', facing: 'south' } });
  nav.bot.lookAt = async () => {};
  nav.bot.activateBlock = async () => { activated += 1; open = false; };
  const events = [];
  nav._addEvent = (_task, type, message, data) => events.push({ type, message, data });
  const task = {
    state: 'running',
    _openedDoors: [{ block: 'oak_door', position: { x: -24, y: 112, z: 2 } }],
  };
  const result = await nav._closeOpenedDoors(task);
  assert.equal(result.closed.length, 1);
  assert.equal(result.leftOpen.length, 0);
  assert.equal(activated, 1);
  assert.equal(events[0].type, 'door_closed_after_path');
});

test('mineflayer-nav: progressive goto warms distant unloaded routes before the final goal', async () => {
  const nav = bareNavigator();
  const plan = nav._buildGotoPlan({ x: 50, z: 0 });
  const task = {
    state: 'running',
    _goal: plan.goal,
    _deadline: Date.now() + 30000,
  };
  const segments = [];
  nav._addEvent = () => {};
  nav._driveToGoal = async (_task, goal) => {
    segments.push(goal.constructor.name);
    nav.bot.entity.position.x = goal.x + 0.5;
    nav.bot.entity.position.z = goal.z + 0.5;
    return { ok: true };
  };
  const result = await nav._driveProgressivelyToGoal(task, plan, { progressiveStep: 12, progressiveThreshold: 8 });
  assert.equal(result.ok, true);
  assert.equal(result.progressive, true);
  assert.ok(result.warmupSteps >= 3);
  assert.equal(segments.at(-1), 'GoalXZ');
  assert.ok(Math.hypot(50 - nav.bot.entity.position.x, nav.bot.entity.position.z) <= 1);
});

test('mineflayer-nav: hazard detour selects a safe waypoint before resuming the distant goal', async () => {
  const nav = bareNavigator();
  nav.bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
  nav.bot.blockAt = () => ({ name: 'air' });
  const plan = nav._buildGotoPlan({ x: 40, z: 0 });
  const task = { state: 'running', _goal: plan.goal, _deadline: Date.now() + 30000 };
  const seen = [];
  nav._addEvent = () => {};
  nav._driveToGoal = async (_task, goal) => {
    seen.push({ x: goal.x, z: goal.z });
    nav.bot.entity.position.x = goal.x + 0.5;
    nav.bot.entity.position.z = goal.z + 0.5;
    return { ok: true };
  };
  const result = await nav._driveAroundHazard(task, plan, { progressiveStep: 12, progressiveThreshold: 8 }, {
    name: 'biomesoplenty:tiny_cactus',
    pos: { x: 16, y: 64, z: 0 },
  });
  assert.equal(result.ok, true);
  assert.equal(result.hazardDetour, true);
  assert.ok(seen.length >= 2);
  assert.ok(seen[0].x !== 16 || seen[0].z !== 0);
  assert.ok(Math.hypot(40 - nav.bot.entity.position.x, nav.bot.entity.position.z) <= 1);
});

test('mineflayer-nav: stuck recovery respects a per-task allowBreak=false override', async () => {
  const nav = bareNavigator();
  let digs = 0;
  nav.navConfig = { allowBreak: true, autoTool: false, blocksToAvoidBreaking: [], protectBuilds: false };
  nav._isSafeToBreak = () => true;
  nav._isLikelyPlayerStructure = () => false;
  nav.bot.entity.yaw = 0;
  nav.bot.entity.position.floored = () => ({ x: 0, y: 64, z: 0 });
  nav.bot.pathfinder = { setGoal() {}, setMovements() {} };
  nav.bot.clearControlStates = () => {};
  nav.bot.setControlState = () => {};
  nav.bot.blockAt = () => ({ name: 'stone', boundingBox: 'block' });
  nav.bot.dig = async () => { digs += 1; return true; };
  const task = {
    state: 'running',
    _recovering: false,
    _lastPath: null,
    _stuck: { attempts: 1 },
    _currentGoal: null,
    _allowBreakOverride: false,
  };
  nav._recoverStuck(task);
  await new Promise((resolve) => setTimeout(resolve, 550));
  assert.equal(digs, 0);
});

test('mineflayer-nav: hazard field scan sees contact hazards above the standing level', () => {
  const nav = bareNavigator();
  nav.bot.entity.position = { x: -2.5, y: 109, z: -3.5 };
  nav.bot.blockAt = (pos) => {
    if (pos.y === 112 && new Set(['1,-1', '2,2', '2,0', '3,1']).has(`${pos.x},${pos.z}`)) {
      return { name: 'biomesoplenty:tiny_cactus' };
    }
    return { name: 'air' };
  };
  const field = nav.findHazardFieldNear(nav.bot.entity.position, 8);
  assert.ok(field);
  assert.equal(field.count, 4);
  assert.equal(field.nearest.name, 'biomesoplenty:tiny_cactus');
});

test('mineflayer-nav: surface detection never calls a water block already on the surface', () => {
  const nav = bareNavigator();
  nav.bot.entity.position = { x: 0.5, y: 64, z: 0.5, isInWater: true };
  nav.bot.blockAt = (pos) => {
    if (pos.y === 63) return { name: 'stone', boundingBox: 'block' };
    if (pos.y === 64) return { name: 'water', boundingBox: 'empty' };
    return { name: 'air', boundingBox: 'empty' };
  };
  nav._isSkyOpen = () => true;
  assert.equal(nav._isAlreadyOnSurface({ x: 0, y: 64, z: 0 }), false);
  nav.bot.entity.isInWater = false;
  assert.equal(nav._isAlreadyOnSurface({ x: 0, y: 64, z: 0 }), false, 'current water block remains unsafe');
});

test('mineflayer-nav: path hazard ring treats live water as unsafe before entering it', () => {
  const nav = bareNavigator();
  nav.bot.blockAt = (pos) => pos.x === 1 && pos.y === 64 && pos.z === 0
    ? { name: 'water', boundingBox: 'liquid' }
    : { name: 'air', boundingBox: 'empty' };
  const hazard = nav._hazardNearPathNode({ x: 0, y: 64, z: 0 });
  assert.equal(hazard.name, 'water');
});

test('mineflayer-nav: path hazard ring ignores water well below or above a dry-land path', () => {
  const nav = bareNavigator();
  nav.bot.blockAt = (pos) => {
    if (pos.x === 1 && pos.y === 62 && pos.z === 0) return { name: 'water', boundingBox: 'liquid' };
    if (pos.x === 0 && pos.y === 67 && pos.z === 0) return { name: 'flowing_water', boundingBox: 'liquid' };
    return { name: 'air', boundingBox: 'empty' };
  };
  assert.equal(nav._hazardNearPathNode({ x: 0, y: 65, z: 0 }), null);
});

test('mineflayer-nav: drowning recovery chooses a nearby dry standing block', () => {
  const nav = bareNavigator();
  nav.bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
  nav.bot.blockAt = (pos) => {
    if (pos.x === 1 && pos.y === 63 && pos.z === 0) return { name: 'stone', boundingBox: 'block' };
    if (pos.x === 1 && (pos.y === 64 || pos.y === 65) && pos.z === 0) return { name: 'air', boundingBox: 'empty' };
    if (pos.x === 0 && pos.y === 63 && pos.z === 0) return { name: 'stone', boundingBox: 'block' };
    return { name: 'water', boundingBox: 'empty' };
  };
  assert.deepEqual(nav._findDryEscapeGoal(nav.bot.entity.position, 3), { x: 1, y: 64, z: 0 });
});

test('mineflayer-nav: surface scan does not treat liquid as headroom', () => {
  const nav = bareNavigator();
  assert.equal(nav._isPassableSurfaceSpace({ name: 'air', boundingBox: 'empty' }), true);
  assert.equal(nav._isPassableSurfaceSpace({ name: 'water', boundingBox: 'liquid' }), false);
  assert.equal(nav._isPassableSurfaceSpace({ name: 'water', boundingBox: 'empty' }), false);
  assert.equal(nav._isPassableSurfaceSpace({ name: 'lava', boundingBox: 'liquid' }), false);
});

test('mineflayer-nav: surface recovery gives slow bare-hand stone digging enough time', () => {
  const nav = bareNavigator();
  assert.equal(nav._surfaceDigTimeoutMs({ name: 'stone' }, null), 15000);
  assert.equal(nav._surfaceDigTimeoutMs({ name: 'dirt' }, null), 8000);
  assert.equal(nav._surfaceDigTimeoutMs({ name: 'stone' }, { name: 'stone_pickaxe' }), 5000);
});

test('mineflayer-nav: successful path completes when goal condition is already satisfied', () => {
  const nav = bareNavigator();
  nav.bot.entity.position.floored = () => ({ x: 4, y: 64, z: -2 });
  const goal = { isEnd: (position) => position.x === 4 && position.z === -2 };
  assert.equal(nav._goalSatisfied(goal), true);
  assert.equal(nav._goalSatisfied({ isEnd: () => false }), false);
});

test('mineflayer-nav: mine argument validation (blocks / coords / region / counts)', () => {
  const nav = bareNavigator();
  const byBlock = nav._parseMineArgs({ block: 'oak_log', count: 4, radius: 16 });
  assert.deepEqual(byBlock.blocks, ['oak_log']);
  assert.deepEqual(byBlock.blockIds, [3]);
  assert.equal(byBlock.want, 4);
  assert.equal(byBlock.all, false);
  assert.equal(byBlock.radius, 16);
  assert.equal(byBlock.collect, true);

  const list = nav._parseMineArgs({ blocks: ['stone', 'minecraft:oak_log'], count: 2 });
  assert.deepEqual(list.blocks, ['stone', 'oak_log']);

  const coords = nav._parseMineArgs({ x: 1.7, y: 2.2, z: -3.9 });
  assert.deepEqual(coords.coords, { x: 1, y: 2, z: -4 });
  assert.equal(coords.want, 1);

  const region = nav._parseMineArgs({ from: { x: 0, y: 60, z: 0 }, to: { x: 3, y: 62, z: 3 }, block: 'stone', max: 20 });
  assert.deepEqual(region.region, { from: { x: 0, y: 60, z: 0 }, to: { x: 3, y: 62, z: 3 } });
  assert.equal(region.all, true);
  assert.equal(region.want, 20);

  const all = nav._parseMineArgs({ block: 'oak_log', all: true, max: 12 });
  assert.equal(all.all, true);
  assert.equal(all.want, 12);

  assert.throws(() => nav._parseMineArgs({ block: 'diamond_ore_typo' }), (e) => e.code === 'INVALID_ARGS' && /Unknown block/.test(e.message));
  assert.throws(() => nav._parseMineArgs({}), (e) => e.code === 'INVALID_ARGS');
  assert.throws(() => nav._parseMineArgs({ block: 'stone', count: -2 }), (e) => e.code === 'INVALID_ARGS');
});

test('mineflayer-nav: stop() is a no-op with structured output when nothing is running', async () => {
  const nav = bareNavigator();
  nav.bot.pathfinder = { setGoal() {}, isMoving: () => false };
  nav.bot.clearControlStates = () => {};
  nav.bot.stopDigging = () => {};
  const res = await nav.stop({});
  assert.equal(res.ok, true);
  assert.equal(res.stopped, false);
  assert.equal(res.state, 'idle');
  assert.equal(res.controlsReleased, true);
  await assert.rejects(() => nav.stop({ taskId: 'missing-task' }), (e) => e.code === 'INVALID_ARGS');
});

test('mineflayer-nav: status() reports an idle navigator without touching the world', async () => {
  const nav = bareNavigator();
  nav.bot.pathfinder = { isMoving: () => false, isMining: () => false };
  const st = await nav.status({});
  assert.equal(st.ok, true);
  assert.equal(st.active, false);
  assert.equal(st.task, null);
  assert.equal(st.capabilities.goto, true);
  assert.equal(st.capabilities.mine, true);
  assert.equal(st.state.health, 20);
  await assert.rejects(() => nav.status({ taskId: 'nope' }), (e) => e.code === 'INVALID_ARGS');
});

/* ----------------------- headlessmc capability matrix --------------------- */

function fakeHmcConfig(root, overrides = {}) {
  return {
    root,
    logsDir: path.join(root, 'logs'),
    runDir: path.join(root, 'run'),
    screenshotsDir: path.join(root, 'run', 'screenshots'),
    stateDir: path.join(root, 'run', 'state'),
    version: '0.1.0-test',
    headlessmc: {
      enabled: true,
      runtime: 'exe',
      command: path.join(root, 'missing-hmc.exe'),
      jar: path.join(root, 'missing-hmc.jar'),
      java: 'java',
      javaHome: null,
      homeDir: path.join(root, 'hmc'),
      mcDir: path.join(root, 'hmc', 'mc'),
      env: {},
      mcVersion: '1.21.1',
      loader: 'neoforge',
      profile: 'test-profile',
      jvmArgs: '-Xmx1G',
      launchTimeoutSeconds: 10,
      connectTimeoutSeconds: 10,
      waitTimeoutSeconds: 10,
      offline: true,
      headless: true,
      keepClientOnDisconnect: false,
      extraMods: [],
      logFile: path.join(root, 'run', 'logs', 'hmc.log'),
      baritone: { enabled: true, install: true, jar: path.join(root, 'baritone.jar'), bridgeJar: path.join(root, 'bridge.jar'), version: '1.11.3' },
      ...overrides,
    },
  };
}

test('headlessmc capabilities: custom navigation requires the client bridge and ignores a Baritone-only jar', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mcagent-nav-'));
  try {
    const cfg = fakeHmcConfig(root);
    const be = new HeadlessMcBackend({ config: cfg, logger: { warn() {}, info() {} } });
    // No bridge is available yet, so project-owned navigation is not promised.
    assert.equal(be.capabilities().goto, false);
    assert.equal(be.capabilities().mine, false);

    // A legacy Baritone jar alone must not enable navigation anymore.
    writeFileSync(cfg.headlessmc.baritone.jar, 'jar');
    assert.equal(be.capabilities().goto, false);
    assert.equal(be.capabilities().mine, false);
    assert.equal(be.capabilities().baritone, true);
    writeFileSync(cfg.headlessmc.baritone.bridgeJar, 'jar');
    assert.equal(be.capabilities().goto, true);
    assert.equal(be.capabilities().mine, true);

    // A launched-but-not-loaded client must not claim navigation.
    be.instance = '1';
    be.connected = true;
    be.baritone.loaded = false;
    assert.equal(be.capabilities().goto, false);
    assert.equal(be.capabilities().mine, false);
    be.baritone.loaded = true;
    be.baritone.bridgeLoaded = false;
    assert.equal(be.capabilities().goto, false);
    assert.equal(be.capabilities().mine, false);
    be.baritone.bridgeLoaded = true;
    assert.equal(be.capabilities().mine, true);

    // Disabling the legacy Baritone switch leaves the project bridge enabled.
    const off = new HeadlessMcBackend({ config: fakeHmcConfig(root, { baritone: { enabled: false, jar: cfg.headlessmc.baritone.jar, bridgeJar: cfg.headlessmc.baritone.bridgeJar } }), logger: { warn() {}, info() {} } });
    assert.equal(off.capabilities().goto, true);
    assert.equal(off.capabilities().mine, true);
    assert.equal(off.capabilities().baritone, false);
    assert.equal(off.capabilities().move, true, 'non-navigation capabilities are untouched');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('headlessmc capabilities: profile mods folder alone is enough before launch', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mcagent-nav-profile-'));
  try {
    const cfg = fakeHmcConfig(root);
    const modsDir = path.join(root, 'hmc', 'xdg-data', 'headlessmc', 'client', 'test-profile', 'mods');
    mkdirSync(modsDir, { recursive: true });
    writeFileSync(path.join(modsDir, 'baritone-standalone-neoforge-1.11.3.jar'), 'jar');
    writeFileSync(path.join(modsDir, 'mcagent_baritone_bridge-0.1.0.jar'), 'jar');
    rmSync(cfg.headlessmc.baritone.jar, { force: true });
    rmSync(cfg.headlessmc.baritone.bridgeJar, { force: true });
    const be = new HeadlessMcBackend({ config: cfg, logger: { warn() {}, info() {} } });
    assert.equal(be.capabilities().goto, true);
    assert.equal(be.capabilities().mine, true);
    const desc = be.describe();
    assert.equal(desc.baritone.installedInProfile, true);
    assert.equal(desc.baritone.loaded, false);
    assert.equal(desc.baritone.jarExists, false, 'the configured jar path itself is gone; only the profile copy remains');
    assert.equal(desc.baritone.bridgeJarExists, false);
    assert.equal(be._baritoneModJar().endsWith('baritone-standalone-neoforge-1.11.3.jar'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
