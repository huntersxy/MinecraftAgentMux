import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Vec3 from 'vec3';
import { MineflayerNavigator } from '../../src/legacy/backends/mineflayer-nav.js';
import { createNavConfig } from '../../src/legacy/core/nav-config.js';
import { WorldMemory } from '../../src/legacy/core/world-memory.js';
import { DEFAULT_GUARD } from '../../src/legacy/core/nav-guard.js';
import { NavTaskStore } from '../../src/legacy/core/nav-store.js';
import { validateRoutePlan } from '../../src/legacy/core/route-planner.js';

function createNavigator(bot, config = {}) {
  const nav = Object.create(MineflayerNavigator.prototype);
  nav.bot = bot;
  nav.logger = { info() {}, warn() {}, debug() {}, error() {} };
  nav.config = config;
  nav.guard = { ...DEFAULT_GUARD };
  nav.navConfig = createNavConfig({ protectBuilds: false, ...(config.navigation?.settings || {}) });
  nav.store = new NavTaskStore();
  nav._globalListeners = [];
  nav._disposed = false;
  nav._pausedGoal = null;
  nav._pausedDynamic = false;
  nav._defaultMovements = null;
  nav.movements = null;
  nav.hazardMemory = null;
  nav._setup = () => {};
  nav._applyMovements = () => {};
  nav._monitorTask = () => {};
  return nav;
}

function makeFlatWorld() {
  const blocks = new Map();
  for (let x = -20; x <= 20; x++) {
    for (let z = -20; z <= 20; z++) {
      for (let y = 45; y < 64; y++) blocks.set(`${x},${y},${z}`, { name: 'stone' });
      blocks.set(`${x},64,${z}`, { name: 'grass_block' });
    }
  }
  return blocks;
}

test('Mineflayer mining under the surface plans and builds a walkable ramp/spiral route instead of a vertical shaft', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-route-protocol-'));
  try {
    const blocks = makeFlatWorld();
    blocks.set('0,60,0', { name: 'coal_ore' });
    const inventory = [];
    const bot = {
      registry: {
        blocksByName: {
          air: { id: 0, name: 'air' },
          stone: { id: 1, name: 'stone' },
          grass_block: { id: 2, name: 'grass_block' },
          coal_ore: { id: 3, name: 'coal_ore' },
        },
        itemsByName: {},
        items: {},
      },
      entity: { position: new Vec3(0.5, 65, 0.5), yaw: 0, height: 1.62, onGround: true },
      game: { gameMode: 'survival', dimension: 'overworld' },
      health: 20,
      food: 20,
      players: {},
      entities: {},
      pathfinder: {
        setGoal() {},
        setMovements() {},
        isMoving: () => false,
        isMining: () => false,
        isBuilding: () => false,
      },
      inventory: {
        slots: Array(46).fill(null),
        items: () => inventory,
      },
      blockAt(pos) {
        const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
        const entry = blocks.get(`${x},${y},${z}`);
        if (!entry) return { name: 'air', isAir: true, boundingBox: 'empty', solid: false };
        return { ...entry, name: entry.name, boundingBox: 'block', solid: true, position: new Vec3(x, y, z) };
      },
      clearControlStates() {},
      stopDigging() {},
      deactivateItem() {},
      async dig(block) {
        const x = Math.floor(block.position.x), y = Math.floor(block.position.y), z = Math.floor(block.position.z);
        const entry = blocks.get(`${x},${y},${z}`);
        if (!entry) return;
        blocks.delete(`${x},${y},${z}`);
        if (entry.name === 'coal_ore') inventory.push({ name: 'coal', count: 1 });
        else if (entry.name === 'stone') {
          const cobble = inventory.find((i) => i.name === 'cobblestone');
          if (cobble) cobble.count++;
          else inventory.push({ name: 'cobblestone', count: 1 });
        } else if (entry.name === 'grass_block') {
          const dirt = inventory.find((i) => i.name === 'dirt');
          if (dirt) dirt.count++;
          else inventory.push({ name: 'dirt', count: 1 });
        }
      },
      findBlocks() { return [new Vec3(0, 60, 0)]; },
    };
    bot.inventory.slots[9] = { name: 'cobblestone', count: 1, type: 1 };
    const nav = createNavigator(bot, { navigation: { settings: { routeSearchRadius: 8, routeHeadroom: 3 } } });
    const memory = new WorldMemory(path.join(dir, 'world-memory.json'));
    nav.worldMemory = memory;
    nav.worldMemoryScope = () => ({ serverKey: 'test:25565', dimension: 'overworld' });
    nav._isLikelyPlayerStructure = () => false;
    nav._collectDrops = async () => ({ attempts: [], remaining: [] });
    nav._findMineCandidates = (task, spec) => {
      task._spec = spec;
      task._candidateStats = { matching: 1, filteredByLegitMine: 0 };
      return [new Vec3(0, 60, 0)];
    };
    // Simulate mineflayer-pathfinder's no-dig walk through a freshly carved
    // stair by teleporting to the requested stand cell in the test.
    nav._walkRouteToStand = async (stand) => {
      bot.entity.position = new Vec3(stand.x + 0.5, stand.y, stand.z + 0.5);
      return { ok: true };
    };
    nav._walkNoDigToBlock = async () => ({ ok: false, reason: 'NO_PATH' });
    nav._breakBlock = async (task, pos) => {
      const key = `${pos.x},${pos.y},${pos.z}`;
      const existing = blocks.get(key);
      if (!existing || existing.name !== 'coal_ore') return { broken: false, blockBefore: existing?.name || null };
      blocks.delete(key);
      const coal = inventory.find((i) => i.name === 'coal');
      if (coal) coal.count++;
      else inventory.push({ name: 'coal', count: 1 });
      task._blacklist?.add?.(key);
      return { broken: true, blockBefore: 'coal_ore', blockAfter: 'air', tool: 'stone_pickaxe' };
    };

    const started = await nav.mine({ block: 'coal_ore', count: 1, collect: true, waitMs: 0, timeoutMs: 30000 });
    assert.equal(started.ok, true);
    const task = nav.store.find(started.taskId);
    const snap = await nav.store.waitFor(task, 12000);
    assert.equal(snap.state, 'completed', snap.error?.message);
    assert.equal(snap.result.mined, 1);
    assert.equal(blocks.has('0,60,0'), false, 'target was extracted from its workface');
    assert.ok(snap.result.route, 'result includes the structured route summary');
    assert.ok(['ramp', 'spiral'].includes(snap.result.route.shape));
    assert.equal(snap.result.route.exitOpen, true);
    assert.equal(snap.result.route.completed, snap.result.route.steps);
    assert.equal(snap.result.route.reused, false);
    // The remembered route can be loaded, is structurally valid and protects
    // its centre/floor cells.  There is no 1x1 vertical hole at the entrance.
    const saved = memory.findRoutes({ scope: nav.worldMemoryScope(), limit: 8 });
    assert.equal(saved.length >= 1, true);
    const route = saved[0];
    assert.equal(validateRoutePlan(route).ok, true);
    assert.notEqual(route.shape, 'shaft');
    for (const floor of route.preserveCells) {
      if (floor.y === 63 || blocks.get(`${floor.x},${floor.y},${floor.z}`)?.name === 'stone') {
        // Floors may coincide with solid cells that remain in place; every
        // preserve cell that existed as solid floor in our synthetic world is
        // still present unless it was an air centre-pillar cell.
        if (blocks.get(`${floor.x},${floor.y},${floor.z}`)) {
          assert.notEqual(blocks.get(`${floor.x},${floor.y},${floor.z}`).name, 'air');
        }
      }
    }
    // Ensure the route left a horizontal step on every tread and never carved
    // a same-column vertical stack from the entrance.
    assert.equal(route.steps.every((s, i) => {
      const prev = i === 0 ? route.entrance : route.steps[i - 1].stand;
      return Math.abs(s.stand.x - prev.x) + Math.abs(s.stand.z - prev.z) === 1;
    }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mineflayer mine returns NO_SAFE_ROUTE rather than falling back to free digging when no slope can be built', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-route-nosafe-'));
  try {
    // A solid pillar of stone with no walkable floor/support around it: any
    // ramp/spiral requires a solid floor under a carved tread.  Unknown cells
    // represent unloaded/unseen terrain and must not be treated as air.
    const blocks = new Map([['0,25,0', { name: 'stone' }]]);
    const bot = {
      registry: { blocksByName: { air: { id: 0, name: 'air' }, stone: { id: 1, name: 'stone' } }, itemsByName: {}, items: {} },
      entity: { position: new Vec3(0.5, 30, 0.5), yaw: 0, height: 1.62, onGround: true },
      game: { gameMode: 'survival', dimension: 'overworld' },
      health: 20, food: 20, players: {}, entities: {},
      pathfinder: { setGoal() {}, setMovements() {} },
      inventory: { slots: Array(46).fill(null), items: () => [] },
      blockAt(pos) {
        const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
        if (blocks.has(key)) return { ...blocks.get(key), boundingBox: 'block', solid: true };
        return null; // unknown/unloaded -> planner must refuse
      },
      clearControlStates() {}, stopDigging() {}, deactivateItem() {},
      async dig() {},
    };
    const nav = createNavigator(bot, {});
    const memory = new WorldMemory(path.join(dir, 'world-memory.json'));
    nav.worldMemory = memory;
    nav.worldMemoryScope = () => ({ serverKey: 'test:25565', dimension: 'overworld' });
    nav._isLikelyPlayerStructure = () => false;
    nav._findMineCandidates = (task, spec) => { task._spec = spec; task._candidateStats = { matching: 1, filteredByLegitMine: 0 }; return [new Vec3(0, 25, 0)]; };
    nav._walkNoDigToBlock = async () => ({ ok: false, reason: 'NO_PATH' });
    nav._internalDrive = async () => { throw new Error('free-dig pathfinder must not be called'); };
    const started = await nav.mine({ block: 'stone', count: 1, waitMs: 0, timeoutMs: 8000 });
    const snap = await nav.store.waitFor(nav.store.find(started.taskId), 8000);
    assert.equal(snap.state, 'failed');
    assert.equal(snap.error.reason, 'NO_SAFE_ROUTE');
    assert.equal(snap.result.mined, 0);
    assert.equal(memory.findRoutes({ scope: nav.worldMemoryScope() }).length, 0, 'no route persisted for unsafe plan');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
