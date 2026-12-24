import test from 'node:test';
import assert from 'node:assert/strict';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { HeadlessMcBackend } from '../../src/legacy/backends/headlessmc.js';
import { UnifiedNavigator } from '../../src/legacy/core/unified-navigator.js';

const key = ({ x, y, z }) => [x, y, z].join(',');
const pos = (x, y = 64, z = 0) => ({ x, y, z });

// Only the backend primitives are simulated. The public backend methods,
// navigator, task store and planner run unchanged for both sessions.
function fixture(Backend) {
  const backend = new Backend({
    config: { headlessmc: { homeDir: '.', env: {} }, navigation: { engine: 'mineflayer-pathfinder' } },
    logger: { info() {}, warn() {}, debug() {} },
  });
  backend.connected = backend.inWorld = true;
  if (backend instanceof MineflayerBackend) backend.bot = { entity: {} };
  else {
    backend.instance = 'test';
    backend.baritone.bridgeLoaded = true;
  }
  const cells = new Map();
  const held = {};
  const actions = [];
  const moveArgs = [];
  const events = [];
  let yaw = 0;
  const player = { position: pos(0.5, 64, 0.5), health: 20, connected: true, inWorld: true };
  const state = () => structuredClone(player);
  const read = (p) => {
    const name = cells.get(key(p)) ?? (p.z === 0 && p.y === 63 ? 'stone' : 'air');
    return { ...p, name, solid: name !== 'air', isAir: name === 'air', loaded: true };
  };
  backend.on('gameEvent', (event) => events.push(event));
  backend.state = backend instanceof MineflayerBackend ? state : async () => state();
  backend.blocksAt = async ({ positions }) => ({ blocks: positions.map(read) });
  backend.blocksBox = async (b) => {
    const blocks = [];
    for (let x = b.minX; x <= b.maxX; x++) for (let z = b.minZ; z <= b.maxZ; z++) {
      for (let y = b.minY; y <= b.maxY; y++) blocks.push(read(pos(x, y, z)));
    }
    return { blocks };
  };
  backend.findBlocks = async ({ blocks }) => ({
    blocks: [...cells].filter(([, name]) => blocks.includes(name)).map(([k, name]) => ({ ...pos(...k.split(',').map(Number)), name })),
  });
  backend.observe = async () => ({ nearbyEntities: { entities: [
    { id: 1, username: 'Other', position: pos(0.5), distance: 0.5 },
    { id: 2, username: 'Alex', position: pos(5.5), distance: 5 },
  ] } });
  backend.look = async (args) => { yaw = args.yaw; };
  backend.move = async (args = {}) => {
    moveArgs.push(args);
    if (!args.emergencyEscape && typeof player.health === 'number' && player.health > 0 && player.health <= 10) {
      return { ok: false, reason: 'DANGER_LOW_HEALTH', message: 'Movement stopped at critically low health', state: state() };
    }
    const rad = yaw * Math.PI / 180;
    player.position.x -= Math.round(Math.sin(rad));
    player.position.z += Math.round(Math.cos(rad));
    actions.push('move');
    return { ok: true, state: state() };
  };
  backend.inventory = async () => ({ counts: { ...held } });
  backend.equip = async ({ item }) => { actions.push('equip ' + item); };
  backend.interact = async (args) => {
    actions.push(args.action);
    if (args.action === 'place_block') {
      cells.set(key(args), 'dirt');
      return { ok: true, placed: true };
    }
    assert.equal(args.action, 'dig_block');
    assert.equal(read(args).name, args.expectedBlock);
    cells.set(key(args), 'air');
    held[args.expectedBlock] = (held[args.expectedBlock] ?? 0) + 1;
    return { ok: true, broken: true };
  };
  return { backend, player, cells, held, events, actions, moveArgs };
}

for (const Backend of [MineflayerBackend, HeadlessMcBackend]) {
  const name = Backend.name;
  test(name + ': one A* instance handles coordinate, block, player and follow goals', async () => {
    const { backend, cells, player } = fixture(Backend);
    assert.equal((await backend.navConfig()).engine, 'mcagent-a-star');
    assert.ok(backend.nav instanceof UnifiedNavigator);
    assert.equal(backend.capabilities().navigationEngine, 'mcagent-a-star');
    cells.set(key(pos(4)), 'chest');
    const go = await backend.goto({ block: 'chest', range: 1 });
    assert.equal(go.state, 'completed');
    assert.equal(go.result.arrived, true);
    assert.equal(Math.floor(player.position.x), 3);
    cells.clear();
    assert.equal((await backend.goto({ x: 0, z: 0, range: 0 })).state, 'completed');
    const followed = await backend.follow({ target: 'Alex', stopDistance: 1, once: true, timeoutMs: 2000 });
    assert.equal(followed.result.arrived, true);
    assert.ok(player.position.x >= 4.5);
    assert.equal((await backend.goto({ entityId: 123 })).error.reason, 'TARGET_NOT_FOUND');
    assert.equal((await backend.path({ taskId: go.taskId })).task.state, 'completed');
  });

  test(name + ': waitMs=0 claims before state reads, cancellation is scoped and emits once', async () => {
    const { backend, events, actions } = fixture(Backend);
    const gate = Promise.withResolvers();
    const state = backend.state;
    backend.state = () => gate.promise;
    const running = await backend.goto({ x: 12, z: 0, waitMs: 0 });
    backend.state = state;
    assert.equal(running.state, 'running');
    assert.equal(backend.nav.store.active.taskId, running.taskId);
    await assert.rejects(backend.goto({ x: 1, z: 0 }), { code: 'ACTION_FAILED' });
    await assert.rejects(backend.stop({ taskId: 'unknown' }), { code: 'INVALID_ARGS' });
    assert.equal((await backend.navAction({ action: 'pause' })).paused, true);
    assert.equal((await backend.path()).paused, true);
    assert.equal((await backend.navAction({ action: 'resume' })).paused, false);
    assert.equal((await backend.stop({ taskId: running.taskId })).state, 'cancelled');
    gate.resolve(await state());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await backend.path({ taskId: running.taskId })).task.error.reason, 'CANCELLED');
    assert.deepEqual(actions, []);
    assert.deepEqual(events.map((e) => e.type), ['task_cancelled']);
    const next = await backend.follow({ target: 'Other', waitMs: 0 });
    assert.equal((await backend.stop({ taskId: running.taskId })).stopped, false);
    assert.equal((await backend.path()).task.taskId, next.taskId);
    await backend.nav.dispose();
    assert.equal(backend.nav.active, null);
  });

  test(name + ': a finite wait expires independently; pausing blocks later movement', async () => {
    const { backend, actions } = fixture(Backend);
    const gate = Promise.withResolvers();
    const read = backend.blocksBox;
    backend.blocksBox = async (bounds) => {
      await gate.promise;
      return read(bounds);
    };
    const running = await backend.goto({ x: 4, z: 0, waitMs: 10, timeoutMs: 3000 });
    assert.equal(running.running, true);
    await backend.navAction({ action: 'pause' });
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(actions, []);
    const status = await backend.path({ taskId: running.taskId });
    assert.equal(status.paused, true);
    assert.ok(status.path.next.length);
    await backend.navAction({ action: 'resume' });
    const completed = await backend.nav.store.waitFor(backend.nav.store.find(running.taskId), 2000);
    assert.equal(completed.state, 'completed');
    assert.ok(actions.includes('move'));
  });

  test(name + ': background completion and failure remain queryable and wake the agent', async () => {
    const { backend, events, player } = fixture(Backend);
    for (const [health, state] of [[20, 'completed'], [5, 'failed']]) {
      player.health = health;
      const { taskId } = await backend.goto({ x: 3, z: 0, waitMs: 0 });
      await backend.nav.store.waitFor(backend.nav.store.find(taskId), 2000);
      const snapshot = await backend.path({ taskId });
      assert.equal(snapshot.task.state, state);
      assert.equal(events.at(-1).data.taskId, taskId);
      assert.equal(events.at(-1).type, 'task_' + state);
      if (health === 5) assert.equal(snapshot.task.error.reason, 'DANGER_LOW_HEALTH');
    }
    assert.equal(events.length, 2);
  });

  test(name + ': low health blocks ordinary navigation but explicit flee remains a bounded escape', async () => {
    const { backend, player, cells, actions, moveArgs } = fixture(Backend);
    const key = ({ x, y, z }) => [x, y, z].join(',');

    // Healthy ordinary navigation never opts into the emergency movement flag.
    const normal = await backend.goto({ x: 3, z: 0, timeoutMs: 3000 });
    assert.equal(normal.state, 'completed');
    assert.ok(moveArgs.length > 0 && moveArgs.every((a) => !a.emergencyEscape));
    Object.assign(player.position, { x: 0.5, y: 64, z: 0.5 });
    actions.length = 0;
    moveArgs.length = 0;

    backend.observe = async () => ({ nearbyEntities: { entities: [
      { id: 9, name: 'skeleton', position: pos(-2.5, 64, 0.5), distance: 3 },
    ] } });
    player.health = 6;

    // Ordinary travel is still refused at critical health and moves nothing.
    const blocked = await backend.goto({ x: 3, z: 0, timeoutMs: 1500 });
    assert.equal(blocked.state, 'failed');
    assert.equal(blocked.error.reason, 'DANGER_LOW_HEALTH');
    assert.deepEqual(actions, []);

    // The system under-attack flee path (navAction flee) keeps moving and arrives.
    const viaNav = await backend.navAction({ action: 'flee', x: -2.5, y: 64, z: 0.5, distance: 6, timeoutMs: 3000 });
    assert.equal(viaNav.state, 'completed');
    assert.equal(viaNav.result.arrived, true);
    assert.ok(player.position.x >= 3.5, 'flee moved far enough from the threat');
    assert.ok(actions.length > 0 && moveArgs.every((a) => a.emergencyEscape === true));

    // An explicit goto flee/invert goal uses the same emergency guard.
    Object.assign(player.position, { x: 0.5, y: 64, z: 0.5 });
    actions.length = 0;
    moveArgs.length = 0;
    const viaGoto = await backend.goto({ goal: 'invert', x: -2.5, y: 64, z: 0.5, distance: 6, timeoutMs: 3000 });
    assert.equal(viaGoto.state, 'completed');
    assert.equal(viaGoto.result.arrived, true);
    assert.ok(player.position.x >= 3.5, 'goto flee moved far enough from the threat');
    assert.ok(actions.length > 0 && moveArgs.every((a) => a.emergencyEscape === true));

    // Escape never bypasses death, lava or drowning guards.
    Object.assign(player.position, { x: 0.5, y: 64, z: 0.5 });
    player.health = 6;
    cells.set(key(pos(0, 64, 0)), 'lava');
    const lava = await backend.navAction({ action: 'flee', x: -2.5, y: 64, z: 0.5, distance: 6, timeoutMs: 1500 });
    assert.equal(lava.state, 'failed');
    assert.equal(lava.error.reason, 'DANGER_LAVA');
    cells.delete(key(pos(0, 64, 0)));

    player.inWater = true;
    player.oxygen = 3;
    const drowning = await backend.navAction({ action: 'flee', x: -2.5, y: 64, z: 0.5, distance: 6, timeoutMs: 1500 });
    assert.equal(drowning.state, 'failed');
    assert.equal(drowning.error.reason, 'DANGER_DROWNING');
    delete player.inWater;
    delete player.oxygen;

    player.health = 0;
    const dead = await backend.navAction({ action: 'flee', x: -2.5, y: 64, z: 0.5, distance: 6, timeoutMs: 1500 });
    assert.equal(dead.state, 'failed');
    assert.equal(dead.error.reason, 'DEATH');
  });

  test(name + ': an explicit flee that cannot reach safety is still bounded by the task deadline', async () => {
    const { backend, player, moveArgs } = fixture(Backend);
    const baseMove = backend.move;
    backend.move = async (args) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return await baseMove(args);
    };
    player.health = 6;
    const startedAt = Date.now();
    const timed = await backend.navAction({ action: 'flee', x: -2.5, y: 64, z: 0.5, distance: 1000, timeoutMs: 1000 });
    assert.equal(timed.state, 'failed');
    assert.equal(timed.error.reason, 'TIMEOUT');
    assert.ok(Date.now() - startedAt < 2500);
    assert.ok(moveArgs.length > 0 && moveArgs.every((a) => a.emergencyEscape === true));
    await backend.nav.dispose();
  });

  test(name + ': no-dig and memory protection constrain planning; placement requires permission and verification', async () => {
    const { backend, cells, actions } = fixture(Backend);
    cells.set(key(pos(1)), 'stone');
    cells.set(key(pos(1, 65)), 'stone');
    cells.set(key(pos(1, 66)), 'stone');
    const goal = { x: 2, y: 64, z: 0, goal: 'block', allowPlace: false };
    assert.equal((await backend.goto({ ...goal, allowBreak: false })).reason, 'NO_PATH');
    backend.nav.worldMemory = { isProtectedFromMining: () => ({ protected: true }) };
    assert.equal((await backend.goto(goal)).reason, 'NO_PATH');
    assert.equal((await backend.mine(pos(1))).reason, 'PROTECTED_BLOCK');
    assert.deepEqual(actions, []);
    backend.nav.worldMemory = null;
    const through = await backend.goto(goal);
    assert.equal(through.state, 'completed');
    assert.equal(through.result.blocksDugForPath, 2);
    cells.set(key(pos(3, 63)), 'air');
    const gap = { ...goal, x: 4 };
    assert.equal((await backend.goto(gap)).reason, 'NO_PATH');
    backend.inventory = async () => ({ counts: { dirt: 3 } });
    const bridged = await backend.goto({ ...gap, allowPlace: true });
    assert.equal(bridged.result.blocksPlaced, 1);
    assert.equal(actions.filter((a) => a === 'place_block').length, 1);
  });

  test(name + ': count mode, region filter, partial resume and coordinate mining use the same task contract', async () => {
    const { backend, cells, held } = fixture(Backend);
    held.coal_ore = 3;
    cells.set(key(pos(1)), 'coal_ore');
    cells.set(key(pos(2)), 'iron_ore');
    const args = { block: 'coal_ore', countMode: 'total', from: pos(3), to: pos(1), collect: false };
    assert.equal((await backend.mine({ ...args, count: 3 })).result.alreadySatisfied, true);
    const partial = await backend.mine({ ...args, count: 5 });
    assert.equal(partial.state, 'failed');
    assert.equal(partial.result.mined, 1);
    assert.equal(partial.progress.resumeState.remaining, 1);
    cells.set(key(pos(3)), 'coal_ore');
    const resumed = await backend.mine({ resumeTaskId: partial.taskId });
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.result.minedBlocks[0].pos.x, 3);
    assert.equal(held.coal_ore, 5);
    const single = await backend.mine(pos(2));
    assert.deepEqual(single.result.collected, { iron_ore: 1 });
    assert.equal(single.result.mined, 1);
  });
  test(name + ': cancelling a live dig releases the controls and prevents subsequent digs', async () => {
    const { backend, cells, events } = fixture(Backend);
    cells.set(key(pos(1)), 'stone');
    cells.set(key(pos(2)), 'stone');
    const started = Promise.withResolvers();
    const released = Promise.withResolvers();
    const calls = [];
    backend.interact = async ({ taskId }) => {
      calls.push('dig');
      started.resolve(taskId);
      await released.promise;
      return { broken: false };
    };
    backend.releaseNavigationControls = async (taskId) => {
      calls.push(taskId);
      released.resolve();
    };
    const job = await backend.navAction({ action: 'clear_area', from: pos(1), to: pos(2), waitMs: 0, timeoutMs: 2000 });
    assert.equal(await started.promise, job.taskId);
    const result = await backend.stop({ taskId: job.taskId, cancelReason: 'fixture' });
    assert.equal(result.controlsReleased, true);
    assert.deepEqual(calls, ['dig', job.taskId]);
    const ended = await backend.path({ taskId: job.taskId });
    assert.equal(ended.task.error.message, 'fixture');
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'task_cancelled');
  });

  test(name + ': harvest tools come from the session registry, and unsupported mining fails without digging', async () => {
    const { backend, cells, held, actions } = fixture(Backend);
    Object.defineProperty(backend, 'navigationRegistry', { value: {
      blocksByName: { 'example:ore': { material: 'rock', harvestTools: { 101: true, 102: true } } },
      itemsByName: { slow: { id: 101, name: 'slow' }, fast: { id: 102, name: 'fast' } },
      materials: { rock: { 101: 2, 102: 6 } },
    } });
    cells.set(key(pos(1)), 'example:ore');
    assert.equal((await backend.mine(pos(1))).reason, 'MISSING_HARVEST_TOOL');
    assert.deepEqual(actions, []);
    held.fast = held.slow = 1;
    assert.equal((await backend.mine({ ...pos(1), collect: false })).state, 'completed');
    assert.deepEqual(actions, ['equip fast', 'dig_block']);
  });

  test(name + ': config changes and tunnel direction affect the same active planner', async () => {
    const { backend, cells, actions } = fixture(Backend);
    cells.set(key(pos(1)), 'stone');
    cells.set(key(pos(2)), 'stone');
    cells.set(key(pos(1, 63)), 'cobblestone');
    await backend.navConfig({ blocksToAvoidBreaking: ['stone'] });
    const tunnel = { action: 'tunnel', depth: 2, width: 1, height: 2, direction: 'east' };
    assert.equal((await backend.navAction(tunnel)).ok, false);
    assert.deepEqual(actions, []);
    await backend.navConfig({ blocksToAvoidBreaking: [] });
    const built = await backend.navAction(tunnel);
    assert.equal(built.result.mined, 2);
    assert.equal(cells.get(key(pos(1, 63))), 'cobblestone');
    assert.equal((await backend.navAction({ action: 'farm' })).harvested, 0);
  });
}
