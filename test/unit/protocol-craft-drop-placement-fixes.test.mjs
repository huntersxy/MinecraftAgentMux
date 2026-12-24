/**
 * Regression tests from continued survival play:
 *   - mc_craft count is an incremental batch (up to full inventory capacity),
 *     even when the inventory already holds more than count of the target.
 *   - mc_inventory drop with item+count drops exactly that many, never the
 *     whole stack.
 *   - mc_world place_block face=up over short_grass/fern clears the plant and
 *     retries when the server rejects direct placement.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import Vec3 from 'vec3';

import { AgentSkills } from '../../src/legacy/core/skills/shortcuts.js';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { blockKey } from '../../src/legacy/core/mining.js';

function tempDir(name) {
  return mkdtempSync(path.join(os.tmpdir(), `mc-agent-${name}-`));
}

function baseAgent(backend, dir) {
  return {
    config: { stateDir: dir, cacheDir: dir },
    session: { host: '127.0.0.1', port: 25565 },
    events: { emitEvent() {} },
    memory: { scopeFromAgent: () => ({ serverKey: '127.0.0.1:25565', dimension: 'overworld' }) },
    _requireCapability: () => backend,
  };
}

test('mc_craft batches planks from logs even when inventory already holds >64 planks', async () => {
  const dir = tempDir('craft-batch');
  try {
    const inventory = {
      'biomesoplenty:fir_planks': 100,
      'biomesoplenty:fir_log': 16,
    };
    const recipe = {
      id: 'test:fir_planks',
      result: 'biomesoplenty:fir_planks',
      resultCount: 4,
      requiresTable: false,
      ingredients: [{ choices: ['biomesoplenty:fir_log'], count: 1 }],
    };
    const craftCalls = [];
    const backend = {
      name: 'mineflayer',
      state: async () => ({
        inWorld: true,
        position: { x: 0.5, y: 64, z: 0.5 },
        blockPosition: { x: 0, y: 64, z: 0 },
        game: { dimension: 'overworld', gameMode: 'survival' },
      }),
      inventory: async () => ({
        ok: true,
        counts: { ...inventory },
        items: Object.entries(inventory).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })),
        emptySlots: 30,
      }),
      recipes: async ({ item }) => ({
        ok: true,
        item,
        crafting: item === 'biomesoplenty:fir_planks' ? [recipe] : [],
        smelting: [],
      }),
      findBlocks: async () => ({ ok: true, blocks: [], total: 0, truncated: false }),
      craftAtMenu: async ({ item, count = 1 }) => {
        // Mimic the protocol backend's 64-operation clamp per call.
        const ops = Math.min(64, count);
        const logs = inventory['biomesoplenty:fir_log'] || 0;
        if (item !== 'biomesoplenty:fir_planks' || logs < ops) throw new Error('missing fir_log');
        inventory['biomesoplenty:fir_log'] = logs - ops;
        inventory['biomesoplenty:fir_planks'] = (inventory['biomesoplenty:fir_planks'] || 0) + ops * 4;
        craftCalls.push({ item, requested: count, ops });
        return { ok: true, item, craftOperations: ops, craftedCount: ops * 4 };
      },
    };
    const skills = new AgentSkills(baseAgent(backend, dir));

    // 100 planks already held (>64), asking for count=64 must still plan and craft 64 more.
    const plan = await skills.craft({ item: 'biomesoplenty:fir_planks', count: 64, mode: 'plan' });
    assert.equal(plan.recommendedOption, 'craft_direct');
    assert.equal(plan.inventory.readyCount, 100);
    assert.equal(plan.options.some((option) => option.id === 'already_have'), false);

    const crafted = await skills.craft({ item: 'biomesoplenty:fir_planks', count: 64, mode: 'execute' });
    assert.equal(crafted.ok, true);
    assert.equal(crafted.strategy, 'craft_direct');
    assert.equal(crafted.requestedCount, 64);
    assert.equal(crafted.beforeCount, 100);
    assert.equal(crafted.afterCount, 164);
    assert.equal(crafted.acquiredCount, 64);
    assert.equal(crafted.remaining, 0);
    assert.equal(inventory['biomesoplenty:fir_planks'], 164);
    assert.equal(inventory['biomesoplenty:fir_log'], 0);
    assert.equal(craftCalls[0].ops, 16);

    // count up to 512+ is accepted and continues across multiple backend batches.
    inventory['biomesoplenty:fir_planks'] = 100;
    inventory['biomesoplenty:fir_log'] = 200;
    const huge = await skills.craft({ item: 'biomesoplenty:fir_planks', count: 512, mode: 'execute' });
    assert.equal(huge.ok, true);
    assert.equal(huge.requestedCount, 512);
    assert.equal(huge.beforeCount, 100);
    assert.equal(huge.afterCount, 612);
    assert.equal(huge.acquiredCount, 512);
    assert.equal(huge.remaining, 0);
    assert.equal(inventory['biomesoplenty:fir_planks'], 612);
    assert.equal(craftCalls.length, 3, 'expected 16-op batch then two 64-op batches');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mc_inventory drop with item+count drops exactly count and never the whole stack', async () => {
  const dir = tempDir('drop-exact');
  try {
    const inventory = { dirt: 100, stone: 40 };
    const interactCalls = [];
    let heldItem = null;
    const backend = {
      name: 'mineflayer',
      state: async () => ({
        inWorld: true,
        position: { x: 0.5, y: 64, z: 0.5 },
        game: { dimension: 'overworld', gameMode: 'survival' },
      }),
      inventory: async () => ({
        ok: true,
        counts: { ...inventory },
        items: Object.entries(inventory).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })),
      }),
      equip: async ({ item }) => { heldItem = item; return { ok: true }; },
      interact: async (args) => {
        interactCalls.push(args);
        if (args.action !== 'drop_item') return { ok: true, action: args.action };
        const name = heldItem || args.item || 'dirt';
        const held = inventory[name] || 0;
        const wanted = args.all === true ? held : Math.max(1, Number(args.count) || 1);
        const dropped = Math.min(wanted, held);
        inventory[name] = held - dropped;
        return { ok: true, action: 'drop_item', dropped: true, all: args.all === true, count: dropped, droppedCount: dropped };
      },
    };
    const skills = new AgentSkills(baseAgent(backend, dir));

    const res = await skills.inventory({ action: 'drop', item: 'dirt', count: 10 });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'drop');
    assert.equal(res.item, 'dirt');
    assert.equal(res.all, false);
    assert.equal(res.requestedCount, 10);
    assert.equal(res.beforeCount, 100);
    assert.equal(res.afterCount, 90);
    assert.equal(res.droppedCount, 10);
    assert.equal(res.remaining, 0);
    assert.equal(inventory.dirt, 90);
    assert.deepEqual(interactCalls[0], { action: 'drop_item', all: false, count: 10 });

    // A count larger than the available stack never drops more than available.
    const partial = await skills.inventory({ action: 'drop', item: 'dirt', count: 500 });
    assert.equal(partial.droppedCount, 90);
    assert.equal(partial.remaining, 410);
    assert.equal(interactCalls.at(-1).count, 90);
    assert.equal(inventory.dirt, 0);

    // Omitting count (all default true) keeps the full-stack behavior.
    inventory.stone = 40;
    const allDropped = await skills.inventory({ action: 'drop', item: 'stone' });
    assert.equal(allDropped.all, true);
    assert.equal(allDropped.droppedCount, 40);
    assert.equal(allDropped.afterCount, 0);
    assert.equal(inventory.stone, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MineflayerBackend drop_item uses toss(count) for exact counts instead of tossStack', async () => {
  const calls = [];
  const stack = { name: 'dirt', type: 1, metadata: 0, count: 64, slot: 36 };
  const items = [{ name: 'dirt', type: 1, metadata: 0, count: 64 }];
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), height: 1.62 },
    registry: { items: { 1: { name: 'dirt' } }, itemsByName: { dirt: { id: 1, name: 'dirt' } } },
    heldItem: stack,
    inventory: {
      slots: Array(46).fill(null),
      items: () => items,
    },
    async toss(type, metadata, count) {
      calls.push({ type, metadata, count });
      stack.count -= count;
      if (stack.count > 0) items[0].count = stack.count;
      else items.length = 0;
      if (stack.count <= 0) bot.heldItem = null;
    },
    async tossStack(item) {
      calls.push({ type: 'tossStack', count: item.count });
      items.length = 0;
      bot.heldItem = null;
    },
    async waitForTicks() {},
  };
  const backend = new MineflayerBackend({ config: {}, logger: { info() {}, warn() {}, debug() {} } });
  backend.bot = bot;
  backend.connected = true;
  backend.inWorld = true;

  const res = await backend.interact({ action: 'drop_item', count: 5 });
  assert.deepEqual(calls, [{ type: 1, metadata: 0, count: 5 }]);
  assert.equal(res.dropped, true);
  assert.equal(res.all, false);
  assert.equal(res.droppedCount, 5);
  assert.equal(res.count, 5);
  assert.equal(stack.count, 59);
  assert.equal(bot.heldItem.count, 59);

  const full = await backend.interact({ action: 'drop_item', all: true });
  assert.equal(full.all, true);
  assert.equal(full.droppedCount, 59);
  assert.equal(calls.at(-1).type, 'tossStack');
  assert.equal(items.length, 0);
});

test('mc_world place_block face=up clears short_grass/fern and retries when the server refuses direct placement', async () => {
  const dir = tempDir('place-plant');
  try {
    const world = new Map();
    const setBlock = (x, y, z, name, { solid = true, boundingBox = solid ? 'block' : 'empty' } = {}) => {
      world.set(blockKey({ x, y, z }), { x, y, z, name, isAir: name === 'air', solid, boundingBox });
    };
    for (let x = 2; x <= 8; x++) {
      for (let z = 2; z <= 8; z++) {
        setBlock(x, 63, z, 'grass_block');
        setBlock(x, 64, z, 'air', { solid: false });
        setBlock(x, 65, z, 'air', { solid: false });
      }
    }
    const playerPos = { x: 6.5, y: 64, z: 5.5 };
    let heldItem = null;
    const digs = [];
    const placeCalls = [];
    const backend = {
      name: 'mineflayer',
      state: async () => ({
        inWorld: true,
        health: 20,
        position: { ...playerPos },
        game: { dimension: 'overworld', gameMode: 'survival' },
      }),
      blocksAt: async ({ positions }) => ({
        blocks: positions.map((p) => world.get(blockKey(p)) || { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' }),
      }),
      equip: async ({ item }) => { heldItem = item; return { ok: true }; },
      interact: async (args) => {
        if (args.action === 'dig_block') {
          digs.push({ x: args.x, y: args.y, z: args.z });
          setBlock(args.x, args.y, args.z, 'air', { solid: false });
          return { ok: true, broken: true };
        }
        if (args.action === 'place_block') {
          placeCalls.push({ ...args, heldItem });
          if (args.face !== 'up') throw new Error(`expected face=up, got ${args.face}`);
          const current = world.get(blockKey(args));
          // Simulate the real server rejecting placement into a fern, and the
          // protocol backend reporting placed:false when the block stays verdant.
          if (current?.name === 'fern') throw new Error('Server refused to place cobblestone: the block is still fern');
          if (current?.name === 'short_grass') {
            return { ok: false, placed: false, blockAfter: 'short_grass' };
          }
          if (current && current.name !== 'air') throw new Error(`target occupied by ${current.name}`);
          setBlock(args.x, args.y, args.z, heldItem || 'cobblestone');
          return { ok: true, placed: true, blockAfter: heldItem || 'cobblestone' };
        }
        return { ok: true };
      },
    };
    const skills = new AgentSkills(baseAgent(backend, dir));

    // 1) fern at target + face=up -> first attempt throws, auto-clear digs and retries.
    setBlock(5, 64, 5, 'fern', { solid: false });
    const fernResult = await skills.world({ action: 'place_block', x: 5, y: 64, z: 5, face: 'up', item: 'cobblestone' });
    assert.equal(fernResult.placed, true);
    assert.equal(world.get(blockKey({ x: 5, y: 64, z: 5 })).name, 'cobblestone');
    assert.ok(digs.some((p) => p.x === 5 && p.y === 64 && p.z === 5));
    assert.equal(placeCalls.length, 2);
    assert.equal(placeCalls.every((call) => call.face === 'up'), true);

    // 2) short_grass at target + face=up -> backend reports placed:false, skill clears and retries.
    digs.length = 0;
    placeCalls.length = 0;
    setBlock(5, 64, 4, 'short_grass', { solid: false });
    const grassResult = await skills.world({ action: 'place_block', x: 5, y: 64, z: 4, face: 'up', item: 'cobblestone' });
    assert.equal(grassResult.placed, true);
    assert.equal(world.get(blockKey({ x: 5, y: 64, z: 4 })).name, 'cobblestone');
    assert.ok(digs.some((p) => p.x === 5 && p.y === 64 && p.z === 4));
    assert.equal(placeCalls.length, 2);
    assert.equal(placeCalls.every((call) => call.face === 'up'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
