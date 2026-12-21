/**
 * Regression tests for protocol-side (Mineflayer / adapted) gameplay bugs:
 *   - synchronous backend.state() must be awaited safely everywhere
 *   - MineflayerNavigator.mine() must not reference an undefined `bot`
 *   - the default protocol navigation engine uses the full MineflayerNavigator
 *   - large blueprints execute in batches instead of failing with BLUEPRINT_TOO_LARGE
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import Vec3 from 'vec3';

import { readBackendState } from '../../src/core/util.js';
import { McAgent } from '../../src/core/agent.js';
import { StructureBuilder } from '../../src/core/skills/builder.js';
import { AgentSkills } from '../../src/core/skills/shortcuts.js';
import { UnifiedNavigator } from '../../src/core/unified-navigator.js';
import { MineflayerNavigator } from '../../src/backends/mineflayer-nav.js';
import { MineflayerBackend } from '../../src/backends/mineflayer.js';
import { createNavConfig } from '../../src/core/nav-config.js';
import { DEFAULT_GUARD } from '../../src/core/nav-guard.js';
import { NavTaskStore } from '../../src/core/nav-store.js';
import { loadConfig } from '../../src/config.js';

test('readBackendState supports synchronous and asynchronous backends and swallows failures', async () => {
  const sync = { state: () => ({ health: 20 }) };
  const syncThrows = { state: () => { throw new Error('boom'); } };
  const asyncOk = { state: async () => ({ health: 12 }) };
  const asyncRejects = { state: async () => { throw new Error('nope'); } };
  assert.deepEqual(await readBackendState(sync), { health: 20 });
  assert.equal(await readBackendState(syncThrows), null);
  assert.deepEqual(await readBackendState(asyncOk), { health: 12 });
  assert.equal(await readBackendState(asyncRejects), null);
  assert.deepEqual(await readBackendState(syncThrows, {}), {});
  assert.equal(await readBackendState(null, 'fallback'), 'fallback');
});

test('mc_interact safety check accepts a synchronous mineflayer state()', async () => {
  const calls = [];
  const backend = {
    name: 'mineflayer',
    state: () => ({ health: 5, dead: false }),
    async interact(args) {
      calls.push(args);
      return { ok: true, action: args.action };
    },
  };
  const fakeAgent = {
    session: { mode: 'adapted:minecraftagentmux-compat', backend: 'mineflayer' },
    idle: null,
    _requireCapability: () => backend,
  };
  await assert.rejects(
    McAgent.prototype._dispatchInner.call(fakeAgent, 'interact', { action: 'dig_block', x: 1, y: 2, z: 3 }),
    (e) => e.code === 'ACTION_FAILED' && e.details?.reason === 'DANGER_LOW_HEALTH',
  );
  assert.equal(calls.length, 0);

  backend.state = () => ({ health: 20, dead: false });
  const res = await McAgent.prototype._dispatchInner.call(fakeAgent, 'interact', { action: 'dig_block', x: 1, y: 2, z: 3 });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
});

test('builder material check and place_block station memory accept synchronous state()', async () => {
  const world = new Map();
  const key = (p) => `${p.x},${p.y},${p.z}`;
  const backend = {
    state: () => ({ inWorld: true, position: { x: 0.5, y: 64, z: 0.5 }, game: { dimension: 'overworld', gameMode: 'survival' } }),
    inventory: async () => ({ counts: {} }),
    blocksAt: async ({ positions }) => positions.map((p) => world.get(key(p)) || ({ ...p, name: 'air', isAir: true, solid: false, properties: {} })),
    equip: async () => ({ ok: true }),
    interact: async (args) => {
      if (args.action === 'place_block') {
        world.set(key(args), { x: args.x, y: args.y, z: args.z, name: args.item, isAir: false, solid: true, properties: {} });
        return { placed: true, blockAfter: args.item };
      }
      return { ok: true };
    },
  };
  const events = [];
  const agent = {
    _requireCapability: () => backend,
    events: { emitEvent: (type, data) => events.push({ type, data }) },
    memory: {
      scopeFromAgent: () => ({ serverKey: 'local', dimension: 'overworld' }),
    },
  };
  const builder = new StructureBuilder({ agent, world: async () => ({ placed: true }) });
  const missing = await builder.handle({
    action: 'execute',
    blocks: [{ x: 0, y: 64, z: 0, name: 'stone' }],
    requireMaterials: true,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.reason, 'MATERIALS_MISSING');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-sync-state-'));
  try {
    let remembered = null;
    agent.memory.scopeFromAgent = (_agent, st) => ({ serverKey: 'local', dimension: st?.game?.dimension || 'overworld' });
    agent.memory.rememberPlacement = (entry) => { remembered = entry; };
    const skills = new AgentSkills({
      config: { stateDir: dir, cacheDir: dir },
      session: { host: '127.0.0.1', port: 25565 },
      memory: agent.memory,
      events: agent.events,
      _requireCapability: () => backend,
    });
    const placed = await skills.world({ action: 'place_block', x: 2, y: 64, z: 2, item: 'crafting_table', skipApproach: true });
    assert.equal(placed.placed, true);
    assert.equal(remembered?.blockName, 'crafting_table');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UnifiedNavigator.status tolerates a synchronous backend.state()', async () => {
  const navigator = new UnifiedNavigator({
    backend: { state: () => ({ inWorld: true, position: { x: 1, y: 2, z: 3 } }) },
    config: {},
  });
  const status = await navigator.status();
  assert.equal(status.ok, true);
  assert.deepEqual(status.position, { x: 1, y: 2, z: 3 });
});

test('default protocol navigation engine is the full MineflayerNavigator', () => {
  const prev = process.env.MC_AGENT_NAV_ENGINE;
  delete process.env.MC_AGENT_NAV_ENGINE;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-nav-default-'));
  try {
    const cfg = loadConfig({ runDir: dir, serversConfigFile: path.join(dir, 'missing-servers.json'), headlessmc: { enabled: false } });
    assert.equal(cfg.navigation.engine, 'mineflayer-pathfinder');

    const stubBot = {
      entity: { position: new Vec3(10.5, 64, -3.5), height: 1.62 },
      health: 20,
      food: 20,
      players: {},
      entities: {},
      registry: { blocksByName: {}, itemsByName: {} },
      loadPlugin: () => {},
      on: () => {},
    };
    const logger = { info() {}, warn() {}, debug() {} };
    const nav = MineflayerBackend.prototype._createNavigator.call({
      bot: stubBot,
      logger,
      config: { navigation: { engine: cfg.navigation.engine } },
    });
    assert.ok(nav instanceof MineflayerNavigator);
    assert.equal(nav.getConfig().engine, 'mineflayer-pathfinder');

    const unified = MineflayerBackend.prototype._createNavigator.call({
      bot: stubBot,
      logger,
      config: { navigation: { engine: 'mcagent-a-star' } },
    });
    assert.ok(unified instanceof UnifiedNavigator);
  } finally {
    if (prev === undefined) delete process.env.MC_AGENT_NAV_ENGINE;
    else process.env.MC_AGENT_NAV_ENGINE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MineflayerNavigator.mine() breaks blocks and verifies drops without an undefined bot reference', async () => {
  const bot = {
    registry: {
      blocksByName: {
        oak_log: { id: 3, name: 'oak_log' },
        oak_leaves: { id: 4, name: 'oak_leaves' },
        air: { id: 0, name: 'air' },
      },
      itemsByName: { oak_log: { id: 15, name: 'oak_log' } },
      items: {},
    },
    entity: { position: new Vec3(10.5, 64, -3.5), height: 1.62, onGround: true },
    game: { gameMode: 'survival', dimension: 'overworld' },
    health: 20,
    food: 20,
    players: {},
    entities: {},
    pathfinder: { setGoal() {}, isMoving: () => false, isMining: () => false, isBuilding: () => false },
    clearControlStates() {},
    stopDigging() {},
    deactivateItem() {},
  };
  const remainingBlocks = new Map([['10,64,-4', { name: 'oak_log', position: new Vec3(10, 64, -4) }]]);
  const inventoryItems = [];
  bot.inventory = {
    slots: Array(46).fill(null),
    items: () => inventoryItems,
  };
  bot.blockAt = (pos) => {
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    const hit = remainingBlocks.get(`${x},${y},${z}`);
    return hit || { name: 'air', boundingBox: 'empty', position: new Vec3(x, y, z) };
  };
  bot.findBlocks = () => [new Vec3(10, 64, -4)];

  const nav = Object.create(MineflayerNavigator.prototype);
  nav.bot = bot;
  nav.logger = { info() {}, warn() {}, debug() {} };
  nav.config = {};
  nav.guard = { ...DEFAULT_GUARD };
  nav.navConfig = createNavConfig({ protectBuilds: false, noVerticalShaft: false, allowBreak: true });
  nav.store = new NavTaskStore();
  nav._globalListeners = [];
  nav._disposed = false;
  nav._setup = () => {};
  nav._applyMovements = () => {};
  nav._collectDrops = async () => ({ attempts: [], remaining: [] });
  nav._breakBlock = async (_task, pos) => {
    const block = bot.blockAt(pos);
    remainingBlocks.delete(`${pos.x},${pos.y},${pos.z}`);
    const stack = inventoryItems.find((item) => item.name === 'oak_log');
    if (stack) stack.count++;
    else inventoryItems.push({ name: 'oak_log', count: 1 });
    return { broken: true, blockBefore: block.name, blockAfter: 'air', tool: 'bare_hand' };
  };

  const started = await nav.mine({ block: 'oak_log', count: 1, collect: true, waitMs: 0 });
  assert.equal(started.ok, true);
  assert.equal(started.running, true);
  assert.ok(started.taskId);
  const snap = await nav.store.waitFor(nav.store.find(started.taskId), 3000);
  assert.equal(snap.state, 'completed');
  assert.equal(snap.result.mined, 1);
  assert.equal(snap.result.collected.oak_log, 1);
  assert.equal(snap.result.minedBlocks[0].block, 'oak_log');
  const status = await nav.status({ taskId: started.taskId });
  assert.equal(status.ok, true);
  assert.equal(status.task.taskId, started.taskId);
});

test('mc_build execute batches large blueprints instead of rejecting them as too large', async () => {
  const world = new Map();
  const key = (p) => `${p.x},${p.y},${p.z}`;
  const blocks = [];
  for (let y = 0; y < 9; y++) {
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) blocks.push({ x, y: 64 + y, z, name: 'stone' });
    }
  }
  assert.equal(blocks.length, 576);
  const backend = {
    state: async () => ({ inWorld: true, position: { x: -1.5, y: 64, z: -1.5 }, game: { dimension: 'overworld', gameMode: 'creative' } }),
    inventory: async () => ({ counts: {} }),
    blocksAt: async ({ positions }) => positions.map((p) => world.get(key(p)) || ({ ...p, name: 'air', isAir: true, solid: false, properties: {} })),
  };
  const agent = { events: { emitEvent() {} }, _requireCapability: () => backend };
  const skills = {
    agent,
    world: async (args) => {
      world.set(key(args), { x: args.x, y: args.y, z: args.z, name: args.item || 'stone', isAir: false, solid: true, properties: {} });
      return { ok: true, placed: true };
    },
  };
  const builder = new StructureBuilder(skills);

  const plan = await builder.plan({ blocks });
  assert.equal(plan.missing, 576);
  assert.equal(plan.missingBlocks.length, 512);
  assert.equal(plan.truncated, true);

  // One explicit batch keeps moving; repeated batches finish the blueprint.
  const first = await builder.execute({ blocks, maxBlocks: 200, requireMaterials: true });
  assert.equal(first.error?.reason, undefined);
  assert.equal(first.placed, 200);
  assert.equal(first.remaining, 376);
  assert.equal(first.batched, true);

  const second = await builder.execute({ blocks, maxBlocks: 400, requireMaterials: true });
  assert.equal(second.ok, true);
  assert.equal(second.verified, true);
  assert.equal(second.placed, 376);
  assert.equal(second.remaining, 0);
  assert.equal(second.moreWork, false);
  assert.equal(world.size, 576);
});
