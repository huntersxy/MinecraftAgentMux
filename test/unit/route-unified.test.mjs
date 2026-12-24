import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UnifiedNavigator } from '../../src/legacy/core/unified-navigator.js';
import { WorldMemory } from '../../src/legacy/core/world-memory.js';
import { validateRoutePlan } from '../../src/legacy/core/route-planner.js';

function world() {
  const blocks = new Map();
  for (let x = -16; x <= 16; x++) {
    for (let z = -16; z <= 16; z++) {
      for (let y = 45; y < 64; y++) blocks.set(`${x},${y},${z}`, { name: 'stone', solid: true });
      blocks.set(`${x},64,${z}`, { name: 'grass_block', solid: true });
    }
  }
  blocks.set('0,60,0', { name: 'coal_ore', solid: true });
  return blocks;
}

function airRecord(p) {
  return { ...p, name: 'air', isAir: true, solid: false };
}

function makeBackend(blocks, start) {
  let position = { ...start };
  return {
    getPosition: () => ({ ...position }),
    setPosition: (p) => { position = { ...p }; },
    async state() { return { inWorld: true, connected: true, position: { ...position }, health: 20 }; },
    async blocksAt({ positions }) {
      return {
        blocks: positions.map((p) => {
          const k = `${p.x},${p.y},${p.z}`;
          const live = blocks.get(k);
          return live ? { ...live, ...p } : airRecord(p);
        }),
      };
    },
    async findBlocks({ blocks: names }) {
      const found = [];
      for (const [key, b] of blocks) {
        if (!names.includes(b.name)) continue;
        const [x, y, z] = key.split(',').map(Number);
        found.push({ x, y, z, name: b.name, distance: Math.hypot(x - position.x, y - position.y, z - position.z) });
      }
      found.sort((a, b) => a.distance - b.distance);
      return { blocks: found };
    },
    async interact(args) {
      if (args.action !== 'dig_block') return { ok: false };
      const k = `${args.x},${args.y},${args.z}`;
      const live = blocks.get(k);
      if (!live || live.name === 'air') return { ok: false, broken: false };
      if (args.expectedBlock && live.name !== args.expectedBlock) return { ok: false, broken: false };
      blocks.delete(k);
      return { ok: true, broken: true, blockBefore: live.name };
    },
  };
}

test('UnifiedNavigator mine builds a structured route before extracting a buried target', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-route-unified-'));
  try {
    const blocks = world();
    const backend = makeBackend(blocks, { x: 0.5, y: 65, z: 0.5 });
    const nav = new UnifiedNavigator({ backend, config: { navigation: { routeSearchRadius: 12 } } });
    const memory = new WorldMemory(path.join(dir, 'memory.json'));
    nav.worldMemory = memory;
    nav.worldMemoryScope = () => ({ serverKey: 'test:25565', dimension: 'overworld' });
    // Simulate open-path walking: only allow moving onto an already-open stand
    // cell with a solid floor.  Solid rock around the buried target is not open.
    nav._runNoDigToStand = async (task, stand) => {
      const b = blocks.get(`${stand.x},${stand.y},${stand.z}`);
      const floor = blocks.get(`${stand.x},${stand.y - 1},${stand.z}`);
      const occupied = b && b.name !== 'air' && b.solid !== false;
      if (occupied || !floor || floor.solid === false) return { ok: false, reason: 'NO_PATH' };
      backend.setPosition({ x: stand.x + 0.5, y: stand.y, z: stand.z + 0.5 });
      return { ok: true };
    };
    const result = await nav.mine({ blocks: ['coal_ore'], quantity: 1, radius: 12, timeoutMs: 15000 });
    assert.equal(result.ok, true, JSON.stringify(result.skipped));
    assert.equal(result.mined.length, 1);
    assert.ok(result.route, 'mine result includes route summary');
    assert.ok(['ramp', 'spiral'].includes(result.route.shape));
    assert.equal(result.route.exitOpen, true);
    assert.equal(blocks.has('0,60,0'), false);
    const routes = memory.findRoutes({ scope: nav.worldMemoryScope() });
    assert.equal(routes.length, 1);
    assert.equal(validateRoutePlan(routes[0]).ok, true);
    assert.equal(routes[0].steps.every((s, i) => {
      const prev = i === 0 ? routes[0].entrance : routes[0].steps[i - 1].stand;
      return Math.abs(s.stand.x - prev.x) + Math.abs(s.stand.z - prev.z) === 1;
    }), true);
    // Route actions are exposed on the same navigator: pure plan and async build.
    const planned = await nav.navAction({ action: 'route_plan', depth: 3, shape: 'ramp', direction: 'east' });
    assert.equal(planned.ok, true, planned.reason);
    assert.equal(planned.validation.ok, true);
    const built = await nav.navAction({ action: 'route_build', depth: 2, shape: 'ramp', direction: 'east' });
    assert.equal(built.ok, true, built.reason);
    assert.equal(built.stepsDone, 2);
    assert.equal(built.exitOpen, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UnifiedNavigator returns NO_SAFE_ROUTE rather than using free-dig pathing on unknown terrain', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-route-unified-safe-'));
  try {
    const blocks = new Map([['0,25,0', { name: 'stone', solid: true }]]);
    const backend = makeBackend(blocks, { x: 0.5, y: 30, z: 0.5 });
    // Unknown cells must be reported as unknown/null, not air.
    backend.blocksAt = async ({ positions }) => ({
      blocks: positions.map((p) => {
        const live = blocks.get(`${p.x},${p.y},${p.z}`);
        return live ? { ...live, ...p } : { ...p, name: '', unknown: true };
      }),
    });
    const nav = new UnifiedNavigator({ backend, config: { navigation: {} } });
    const memory = new WorldMemory(path.join(dir, 'memory.json'));
    nav.worldMemory = memory;
    nav.worldMemoryScope = () => ({ serverKey: 'test:25565', dimension: 'overworld' });
    nav._runNoDigToStand = async () => ({ ok: false, reason: 'NO_PATH' });
    const result = await nav.mine({ blocks: ['stone'], quantity: 1, radius: 12, timeoutMs: 5000 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'NO_SAFE_ROUTE');
    assert.equal(memory.findRoutes({ scope: nav.worldMemoryScope() }).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('consecutive failed entrances yield to socket events and never persist speculative mine routes', async () => {
  const blocks = world();
  for (let i=1; i<=8; i++) blocks.set(i + ',60,0', { name: 'coal_ore', solid: true });
  const backend = makeBackend(blocks, { x: 0.5, y: 65, z: 0.5 });
  const nav = new UnifiedNavigator({ backend, config: {} });
  let saves = 0, yielded = false;
  nav.worldMemory = { rememberRoute() { saves++; }, updateRouteProgress() { saves++; } };
  nav._runNoDigToStand = async () => ({ ok: false, reason: 'NO_PATH' });
  setImmediate(() => { yielded = true; });
  const result = await nav.mine({ blocks: ['coal_ore'], count: 1, radius: 12, timeoutMs: 10000 });
  assert.equal(yielded, true);
  assert.equal(result.reason, 'TREAD_STEP_FAILED');
  assert.equal(result.skipped.length, 3);
  assert.equal(result.blocker.stopper.reason, 'NO_PATH');
  assert.equal(saves, 0);
});

test('a grounded player overlapping the previous ledge can finish a checked single descent', async () => {
  const blocks = world();
  const next = { x: 0, y: 64, z: 1 };
  blocks.delete('0,64,1');
  const backend = makeBackend(blocks, { x: 0.5, y: 65, z: 1.21 });
  const nav = new UnifiedNavigator({ backend, config: {} });
  const state = { health: 20, onGround: true, position: backend.getPosition() };
  const controls = [];
  nav._control = async (_, name, args) => {
    controls.push(name);
    if (name === 'move') backend.setPosition({ x: 0.5, y: 64, z: 1.7 });
    return { ok: true };
  };
  const settled = await nav._settleDescent({ moves: 0, _abort: new AbortController() }, next, state);
  assert.equal(settled.position.y, 64);
  assert.deepEqual(controls, ['look','move']);
  blocks.set('0,64,1', { name: 'lava', solid: false });
  await nav._settleDescent({ moves: 0, _abort: new AbortController() }, next, state);
  assert.equal(controls.length, 2);
});

test('replanning after a jump waits for the new support instead of using airborne feet', async () => {
  const backend = makeBackend(world(), { x: 0.5, y: 65, z: 0.5 });
  const nav = new UnifiedNavigator({ backend, config: {} });
  nav._state = async () => ({ position: { x: 0.5, y: 65, z: 0.5 }, onGround: true });
  const airborne = { position: { x: 0.5, y: 66.12, z: 0.5 }, onGround: false };
  const state = await nav._groundedState({ state: 'running', _deadline: Date.now() + 3000 }, airborne);
  assert.equal(state.position.y, 65);
  assert.equal(state.onGround, true);
});

test('occluded workface retries once from the previous tread without breaking the obstruction', async () => {
  const blocks = world();
  const backend = makeBackend(blocks, { x: 0.5, y: 65, z: 0.5 });
  const nav = new UnifiedNavigator({ backend, config: {} });
  const dig = backend.interact;
  const attempts = [];
  backend.interact = async args => {
    if (args.expectedBlock === 'coal_ore') {
      attempts.push(backend.getPosition());
      if (attempts.length === 1) throw Object.assign(Error('occluded'), { details: { reason: 'LINE_OF_SIGHT_BLOCKED' } });
    }
    return dig(args);
  };
  nav._runNoDigToStand = async (task, stand) => {
    backend.setPosition({ x: stand.x + 0.5, y: stand.y, z: stand.z + 0.5 });
    return { ok: true };
  };
  const result = await nav.mine({ block: 'coal_ore', count: 1, radius: 12, timeoutMs: 8000 });
  assert.equal(result.ok, true);
  assert.equal(attempts.length, 2);
  assert.notDeepEqual(attempts[0], attempts[1]);
});

test('grounded centre over air recovers only to a loaded support touching the player footprint', async () => {
  const blocks = world();
  blocks.delete('0,64,0');
  const backend = makeBackend(blocks, { x: 0.545, y: 65, z: 0.171 });
  const nav = new UnifiedNavigator({ backend, config: {} });
  const state = { position: backend.getPosition(), onGround: true };
  const task = { moves: 0, _abort: new AbortController() };
  const calls = [];
  nav._control = async (_, action, args) => { calls.push([action, args]); return { ok: true }; };
  nav._state = async () => ({ onGround: true, position: { x: 0.5, y: 65, z: -0.4 } });
  for (const name of ['water','lava','air']) {
    blocks.set('0,64,-1', { name, solid: false });
    assert.equal(await nav._recoverLedge(task, state), false);
  }
  assert.equal(calls.length, 0);
  blocks.set('0,64,-1', { name: 'grass_block', solid: true });
  assert.equal(await nav._recoverLedge(task, { ...state, onGround: false }), false);
  assert.equal(await nav._recoverLedge(task, state), true);
  assert.equal(Math.abs(calls[0][1].yaw) > 170, true);
  assert.deepEqual(calls.map(c => c[0]), ['look', 'move']);
});

test('explicit centering verifies a fractional position rather than accepting the original cell', async () => {
  const backend = makeBackend(world(), { x: 0.85, y: 65, z: 0.5 });
  const nav = new UnifiedNavigator({ backend, config: {} });
  const state = backend.state;
  backend.state = async () => ({ ...await state(), onGround: true });
  backend.look = async () => ({ ok: true });
  backend.move = async args => {
    assert.equal(args.sneak, true);
    backend.setPosition({ x: 0.55, y: 65, z: 0.5 });
    return { ok: true };
  };
  const r = await nav.goto({ goal: 'block', x: 0, y: 65, z: 0, center: true });
  assert.equal(r.centered, true);
  assert.equal(r.position.x, 0.55);
});

test('a drop still visible after near arrival gets a bounded no-dig step to its actual cell', async () => {
  const blocks = world();
  blocks.set('1,65,0', { name: 'coal_ore', solid: true });
  const backend = makeBackend(blocks, { x: 0.5, y: 65, z: 0.5 });
  let picked = false;
  backend.inventory = async () => ({ counts: picked ? { coal: 1 } : {} });
  const nav = new UnifiedNavigator({ backend, config: {} });
  nav._nearbyEntities = async () => picked ? [] : [{ id: 123, name: 'item', position: { x: 1.97, y: 65, z: 0.4 } }];
  const goals = [];
  nav._runToGoal = async (task, goal, opts) => {
    goals.push(goal);
    assert.equal(opts.allowBreak, false);
    assert.equal(opts.allowPlace, false);
    if (goal.kind === 'block') picked = true;
    return { ok: true };
  };
  const r = await nav.mine({ x: 1, y: 65, z: 0, collect: true });
  assert.equal(r.ok, true);
  assert.deepEqual(goals.map(g => g.kind), ['near','block']);
  assert.equal(r.collected.coal, 1);
});

test('near-full supports use the next stand cell only when grounded and preserve telemetry', async () => {
  const state = { position: { x: -795.6, y: 62.9375, z: 248.3 }, onGround: true, inWorld: true };
  const nav = new UnifiedNavigator({ backend: { state: () => state }, config: {} });
  const planned = await nav._state();
  assert.equal(planned.position.y, 63);
  assert.equal(planned.observedPosition.y, 62.9375);
  assert.equal(state.position.y, 62.9375);
  state.onGround = false;
  assert.equal((await nav._state()).position.y, 62.9375);
});
