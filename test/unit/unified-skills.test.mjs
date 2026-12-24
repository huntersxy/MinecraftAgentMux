/**
 * Comprehensive unit tests for:
 *  - Unified Baritone-grade navigation config & waypoints
 *  - Persistent ChestMemory
 *  - Smart Craft / Acquire Planner (golden_apple & general BOM/sub-craft/smelt)
 *  - Unified AgentSkills shortcuts (craft, container, inventory, smelt, world, waypoint)
 *  - Composable mc_sequence pipeline & sandboxed mc_script execution
 *  - ClientBridgeClient + HeadlessMcBackend unified parity
 *  - MCP server tool registration
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';

import { createNavConfig, mergeNavConfig, toBaritoneSetCommands } from '../../src/legacy/core/nav-config.js';
import { WaypointStore } from '../../src/legacy/core/waypoints.js';
import { ChestMemory } from '../../src/legacy/core/skills/chest-memory.js';
import { buildAcquirePlan } from '../../src/legacy/core/skills/craft-planner.js';
import { buildObtainPlan } from '../../src/legacy/core/skills/obtain-planner.js';
import { EventHub } from '../../src/legacy/core/event-hub.js';
import { installModdedBlockCompat, installRecipePacketBypass, unlockRecipesPacketId } from '../../src/legacy/core/mineflayer-compat.js';
import { createStuckTracker, updateStuckTracker } from '../../src/legacy/core/nav-guard.js';
import { decodeJsonBody, detectGarbledChat, normalizeChatArgs } from '../../src/legacy/core/text-encoding.js';
import { applyModdedRegistry, fetchModdedRegistry } from '../../src/legacy/core/modded-registry.js';
import { clearDynamicModdedMetadata, foodScore, isHostileEntityName, scoreEquipmentItem, setDynamicModdedMetadata, smeltingRecipesFor } from '../../src/legacy/core/smelting-data.js';
import { gzipSync } from 'node:zlib';
import prismarineRegistry from 'prismarine-registry';
import prismarineBlock from 'prismarine-block';
import prismarineItem from 'prismarine-item';
import { MineflayerNavigator } from '../../src/legacy/backends/mineflayer-nav.js';
import { searchLoadedBlocks } from '../../src/legacy/backends/block-search.js';
import { transferItems } from '../../src/legacy/core/skills/transfer.js';
import { EventEmitter } from 'node:events';
import Vec3 from 'vec3';
import { AgentSkills } from '../../src/legacy/core/skills/shortcuts.js';
import { runSequence, runScript, interpolateArgs } from '../../src/legacy/core/skills/pipeline.js';
import { ClientBridgeClient } from '../../src/legacy/core/client-bridge.js';
import { HeadlessMcBackend } from '../../src/legacy/backends/headlessmc.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { createMcpServer } from '../../src/legacy/mcp/server.js';
import { loadConfig } from '../../src/legacy/config.js';

/* ------------------------------- nav-config ------------------------------- */

test('nav-config: merges, clamps values, and emits Baritone #set commands', () => {
  const base = createNavConfig();
  assert.equal(base.allowBreak, true);
  assert.equal(base.maxFallHeight, 3);

  const { config, changed } = mergeNavConfig(base, {
    allowBreak: false,
    allowParkour: false,
    maxFallHeight: 99,
    legitMine: true,
    avoidHostileMobs: false,
    blocksToAvoidBreaking: ['minecraft:chest', 'spawner'],
  });
  assert.equal(config.allowBreak, false);
  assert.equal(config.maxFallHeight, 20, 'clamped to upper bound');
  assert.deepEqual(config.blocksToAvoidBreaking, ['chest', 'spawner']);

  const cmds = toBaritoneSetCommands(changed);
  assert.ok(cmds.includes('#set allowBreak false'));
  assert.ok(cmds.includes('#set allowParkour false'));
  assert.ok(cmds.includes('#set maxFallHeightNoWater 20'));
  assert.ok(cmds.includes('#set legitMine true'));
  assert.ok(cmds.includes('#set avoidance false'));
});

/* ------------------------------- waypoints -------------------------------- */

test('waypoints: save, get, list, filter by tag, delete and persist on disk', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-wp-'));
  const file = path.join(dir, 'waypoints.json');
  try {
    const store = new WaypointStore(file);
    const saved = store.save({ serverKey: '127.0.0.1:25565', dimension: 'overworld', name: 'Home', x: 10.7, y: 64.2, z: -20.9, tag: 'base' });
    assert.equal(saved.x, 10);
    assert.equal(saved.y, 64);
    assert.equal(saved.z, -21);
    store.save({ serverKey: '127.0.0.1:25565', dimension: 'overworld', name: 'Mine', x: 50, y: 11, z: 30, tag: 'mine' });

    // Reload from disk
    const reloaded = new WaypointStore(file);
    assert.equal(reloaded.get({ serverKey: '127.0.0.1:25565', dimension: 'overworld', name: 'home' }).x, 10);
    assert.equal(reloaded.list({ serverKey: '127.0.0.1:25565', dimension: 'overworld' }).length, 2);
    assert.equal(reloaded.list({ serverKey: '127.0.0.1:25565', dimension: 'overworld', tag: 'mine' }).length, 1);
    assert.equal(reloaded.delete({ serverKey: '127.0.0.1:25565', dimension: 'overworld', name: 'Mine' }), true);
    assert.equal(reloaded.list({ serverKey: '127.0.0.1:25565', dimension: 'overworld' }).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('waypoints: persist a world identity when a save belongs to a distinct world session', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-wp-world-'));
  const file = path.join(dir, 'waypoints.json');
  try {
    const store = new WaypointStore(file);
    const saved = store.save({ serverKey: '127.0.0.1:25565', dimension: 'overworld', name: 'home', x: 1, y: 64, z: 2, worldId: 'world-a' });
    assert.equal(saved.worldId, 'world-a');
    const reloaded = new WaypointStore(file);
    assert.equal(reloaded.get({ serverKey: '127.0.0.1:25565', dimension: 'overworld', name: 'home' }).worldId, 'world-a');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------ chest-memory ------------------------------ */

test('chest-memory: records, searches by item & distance, and persists', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-chest-'));
  const file = path.join(dir, 'container-memory.json');
  try {
    const mem = new ChestMemory(file);
    mem.record({
      serverKey: '127.0.0.1:25565',
      dimension: 'overworld',
      pos: { x: 10, y: 64, z: 10 },
      block: 'chest',
      items: [{ slot: 0, name: 'minecraft:golden_apple', count: 2 }, { slot: 1, name: 'gold_ingot', count: 12 }],
    });
    mem.record({
      serverKey: '127.0.0.1:25565',
      dimension: 'overworld',
      pos: { x: 2, y: 64, z: 2 },
      block: 'barrel',
      items: [{ slot: 0, name: 'apple', count: 4 }],
    });

    const reloaded = new ChestMemory(file);
    const foundApple = reloaded.findItem({ serverKey: '127.0.0.1:25565', dimension: 'overworld', item: 'apple', origin: { x: 0, y: 64, z: 0 }, radius: 20 });
    assert.equal(foundApple.totalCount, 4);
    assert.equal(foundApple.matches[0].block, 'barrel');

    const nearby = reloaded.listNearby({ serverKey: '127.0.0.1:25565', dimension: 'overworld', origin: { x: 0, y: 64, z: 0 }, radius: 20 });
    assert.equal(nearby.length, 2);
    assert.ok(nearby[0].distance < nearby[1].distance, 'sorted nearest first');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------ craft-planner ----------------------------- */

const GOLDEN_APPLE_RECIPE = {
  id: 'minecraft:golden_apple',
  result: 'golden_apple',
  resultCount: 1,
  requiresTable: true,
  ingredients: [
    { choices: ['apple'], count: 1 },
    { choices: ['gold_ingot'], count: 8 },
  ],
};

test('craft planner reserves specific ingredients first and reuses sub-craft leftovers', () => {
  const recipe = { result: 'test', ingredients: [
    { choices: ['oak_planks', 'birch_planks'], count: 2 },
    { choices: ['oak_planks'], count: 1 },
    { choices: ['oak_planks'], count: 3 },
  ] };
  const plan = buildAcquirePlan({
    item: 'test', craftingRecipes: [recipe],
    inventoryCounts: { oak_log: 1, birch_planks: 2 },
    containerEntries: [{ pos: { x: 1, y: 1, z: 1 }, counts: { oak_planks: 4 } }],
  });
  assert.equal(plan.recommendedOption, 'craft_direct');
  assert.deepEqual(plan.bestRecipe.withdrawPlan, []);
  assert.equal(plan.bestRecipe.subCraftSteps.length, 1);
  assert.equal(plan.bestRecipe.subCraftSteps[0].produces, 4);
  assert.equal(plan.bestRecipe.missingMaterials.length, 0);
  const exact = buildAcquirePlan({
    item: 'test', craftingRecipes: [{ ...recipe, ingredients: recipe.ingredients.slice(0, 2) }],
    inventoryCounts: { oak_planks: 1, birch_planks: 2 },
  });
  assert.equal(exact.recommendedOption, 'craft_direct');
});

test('craft planner ranks usable recipes ahead of recipes missing a workstation and partial chest stock', () => {
  const inventoryCounts = { stick: 2, crafting_table: 1 };
  const base = { result: 'test', ingredients: [{ choices: ['stick'], count: 1 }] };
  const plan = buildAcquirePlan({
    item: 'test', count: 2, inventoryCounts, allowPlaceCraftingTable: false,
    craftingRecipes: [{ ...base, requiresTable: true }, base],
    containerEntries: [{ pos: { x: 0, y: 63, z: 0 }, counts: { test: 1 } }],
  });
  assert.equal(plan.recommendedOption, 'craft_direct');
  assert.equal(plan.bestRecipe.recipeIndex, 1);
});

test('craft planner reports the usable vanilla choice for a flexible modded ingredient', () => {
  const plan = buildAcquirePlan({
    item: 'test_tool',
    count: 1,
    inventoryCounts: { stick: 1 },
    craftingRecipes: [{
      result: 'test_tool',
      resultCount: 1,
      requiresTable: true,
      ingredients: [{ choices: ['immersiveengineering:stick_treated', 'stick'], count: 2 }],
    }],
    nearbyWorkstations: { craftingTable: { x: 0, y: 64, z: 0 } },
  });
  assert.equal(plan.bestRecipe.missingMaterials[0].item, 'stick');
  assert.ok(plan.bestRecipe.missingMaterials[0].gatherHint.mineBlocks.includes('oak_log'));
});

test('smelting requires one compatible input stack, enough fuel and the correct station', () => {
  const furnace = { name: 'furnace', x: 1, y: 2, z: 3, distance: 4 };
  const args = {
    item: 'iron_ingot', count: 9, smeltingRecipes: smeltingRecipesFor('iron_ingot'),
    nearbyWorkstations: { furnaces: [{ name: 'smoker', distance: 1 }, furnace] },
  };
  const insufficient = buildAcquirePlan({ ...args, inventoryCounts: { raw_iron: 9, coal: 1 } });
  assert.equal(insufficient.smeltPlan.hasFuel, false);
  assert.notEqual(insufficient.recommendedOption, 'smelt');
  const mixed = buildAcquirePlan({ ...args, inventoryCounts: { raw_iron: 5, iron_ore: 4, coal: 2 } });
  assert.equal(mixed.smeltPlan.hasEnoughInput, false);
  const enough = buildAcquirePlan({
    ...args, inventoryCounts: { raw_iron: 9, coal: 1 },
    containerEntries: [{ pos: { x: 5, y: 2, z: 2 }, counts: { coal: 1 } }],
  });
  assert.equal(enough.smeltPlan.nearestFurnace.name, 'furnace');
  assert.equal(enough.smeltPlan.fuelCount, 2);
  assert.deepEqual(enough.smeltPlan.withdrawPlan[0].items, [{ item: 'coal', count: 1 }]);
  assert.equal(enough.recommendedOption, 'smelt');
});

test('obtain caches recipes per plan, reserves fuel, waits the full batch and collects from the same furnace', async () => {
  const calls = new Map();
  const plan = await buildObtainPlan({
    item: 'iron_ingot', count: 12, inventoryCounts: { raw_iron: 12, coal: 2, furnace: 1 },
    recipeProvider: async (name) => {
      calls.set(name, (calls.get(name) || 0) + 1);
      return { smelting: smeltingRecipesFor(name) };
    },
  });
  assert.equal(plan.feasible, true);
  const start = plan.steps[0];
  assert.equal(start.tool, 'smelt');
  assert.equal(start.args.fuelCount, 2);
  assert.equal(start.args.allowPlaceFurnace, true);
  const waits = plan.steps.filter((step) => step.tool === 'wait');
  assert.ok(waits.every((step) => step.args.ms <= 60000));
  assert.ok(waits.reduce((n, step) => n + step.args.ms, 0) >= 120000);
  const pos = { x: 3, y: 62, z: -4 };
  const collect = interpolateArgs(plan.steps.at(-1).args, { steps: { [start.id]: { pos } } });
  assert.deepEqual(collect, { action: 'collect', item: 'iron_ingot', ...pos });
  assert.equal(calls.get('iron_ingot'), 1);
});

test('block search matches a brute-force sphere across negative coordinates, chunk corners and height boundaries', () => {
  const pos = new Vec3(15, -1, -2);
  const block = (x, y, z) => x === 16 && y === 0 && z === 0 ? 2 : (x * 3 + y * 7 - z) % 4 === 0 ? 1 : 0;
  const bot = {
    entity: { position: pos }, registry: { blocksByStateId: [{ id: 0 }, { id: 1 }, { id: 12 }] },
    world: { getColumn: (cx, cz) => ({
      minY: -64,
      sections: Array.from({ length: 8 }, (_, sy) => ({
        palette: [0, 1, 2],
        get: (p) => block(cx * 16 + p.x, sy * 16 - 64 + p.y, cz * 16 + p.z),
      })),
    }) },
  };
  assert.deepEqual(searchLoadedBlocks(bot, [12], 6, 1).positions, [new Vec3(16, 0, 0)]);
  const expected = [];
  for (let x = -18; x <= 18; x++) for (let y = -18; y <= 18; y++) for (let z = -18; z <= 18; z++) {
    const p = pos.offset(x, y, z);
    if (x*x + y*y + z*z <= 18*18 && block(p.x, p.y, p.z)) expected.push(p);
  }
  expected.sort((a, b) => a.distanceTo(pos) - b.distanceTo(pos));
  const res = searchLoadedBlocks(bot, [1, 12], 18, 25, { exactTotal: true });
  assert.equal(res.total, expected.length);
  assert.deepEqual(res.positions, expected.slice(0, 25));
  assert.deepEqual(searchLoadedBlocks(bot, [1, 12], 18, 25).positions, res.positions);
});

test('container split transfers use the smaller remainder, and rejected clicks never count as transfers', async () => {
  let clicks = 0, carried = 0;
  const counts = [64, 0];
  const backend = {
    async container() {
      return {
        open: true, windowId: 1, carried: carried || null,
        slots: counts.map((count, index) => ({
          index, isPlayerSlot: index === 1, empty: count === 0, item: count ? { name: 'tuff', count } : null,
        })),
      };
    },
    async click({ slot, mode }) {
      clicks++;
      if (mode === 'quick_move') return;
      if (mode === 'right') { counts[slot]++; carried--; }
      else [carried, counts[slot]] = [counts[slot], carried];
    },
  };
  assert.deepEqual(await transferItems(backend, [{ item: 'tuff', count: 63 }], false), { tuff: 63 });
  assert.deepEqual(counts, [1, 63]);
  assert.equal(clicks, 3);
  assert.deepEqual(await transferItems(backend, [{ item: 'tuff', count: 1 }], false), {});
  assert.equal(clicks, 4);
});

test('a halted queue exposes its error and the next job starts cleanly', async () => {
  const { agent, dir, mockBackend } = createMockAgent();
  try {
    mockBackend.goto = async () => ({ ok: false, error: { code: 'ACTION_FAILED', reason: 'NO_PATH' } });
    const first = await agent.dispatch('queue', { action: 'enqueue', steps: [{ tool: 'goto' }, { tool: 'state' }], waitMs: 2000 });
    assert.equal(first.ok, false);
    assert.equal(first.state, 'failed');
    const status = await agent.dispatch('queue', { action: 'status' });
    assert.equal(status.state, 'failed');
    assert.equal(status.error.reason, 'NO_PATH');
    assert.equal(status.pendingCount, 0);
    const second = await agent.dispatch('queue', { action: 'enqueue', steps: [{ tool: 'state' }], waitMs: 2000 });
    assert.equal(second.state, 'completed');
    assert.notEqual(first.jobId, second.jobId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('craft-planner: golden_apple ready in nearby chest recommends take_ready alongside craft & cancel options', () => {
  const plan = buildAcquirePlan({
    item: 'golden_apple',
    count: 1,
    inventoryCounts: { apple: 1 },
    containerEntries: [
      { pos: { x: 4, y: 64, z: 2 }, block: 'chest', distance: 3.5, counts: { golden_apple: 2, gold_ingot: 10 } },
    ],
    craftingRecipes: [GOLDEN_APPLE_RECIPE],
    nearbyWorkstations: { craftingTable: { x: 5, y: 64, z: 2, distance: 4 } },
  });

  assert.equal(plan.recommendedOption, 'take_ready');
  assert.equal(plan.containers.readyTotalCount, 2);
  const optIds = plan.options.map((o) => o.id);
  assert.ok(optIds.includes('take_ready'));
  assert.ok(optIds.includes('withdraw_and_craft'));
  assert.ok(optIds.includes('cancel'));
});

test('craft-planner: golden_apple materials split across inventory + chest with gold_block sub-craft recommends withdraw_and_craft', () => {
  const plan = buildAcquirePlan({
    item: 'golden_apple',
    count: 1,
    inventoryCounts: { apple: 1, gold_ingot: 2 },
    containerEntries: [
      { pos: { x: 8, y: 64, z: -2 }, block: 'chest', distance: 6.2, counts: { gold_block: 1 } },
    ],
    craftingRecipes: [GOLDEN_APPLE_RECIPE],
    nearbyWorkstations: { craftingTable: { x: 6, y: 64, z: 0, distance: 4.5 } },
  });

  assert.equal(plan.recommendedOption, 'withdraw_and_craft');
  assert.equal(plan.bestRecipe.canCraftWithContainers, true);
  assert.equal(plan.bestRecipe.subCraftSteps.length, 1);
  assert.equal(plan.bestRecipe.subCraftSteps[0].item, 'gold_ingot');
  assert.equal(plan.bestRecipe.withdrawPlan.length, 1);
  assert.deepEqual(plan.bestRecipe.withdrawPlan[0].items, [{ item: 'gold_block', count: 1 }]);
});

test('craft-planner: missing materials + unindexed chests yields inspect_more_chests, gather_missing with hints, and cancel', () => {
  const plan = buildAcquirePlan({
    item: 'golden_apple',
    count: 1,
    inventoryCounts: { apple: 1, gold_ingot: 3 },
    containerEntries: [],
    unindexedContainers: [{ x: 12, y: 64, z: 4, block: 'chest', distance: 9 }],
    craftingRecipes: [GOLDEN_APPLE_RECIPE],
    nearbyWorkstations: {},
  });

  const optIds = plan.options.map((o) => o.id);
  assert.ok(optIds.includes('inspect_more_chests'));
  assert.ok(optIds.includes('gather_missing'));
  assert.ok(optIds.includes('cancel'));
  assert.equal(plan.bestRecipe.missingMaterials.length, 1);
  assert.equal(plan.bestRecipe.missingMaterials[0].item, 'gold_ingot');
  assert.equal(plan.bestRecipe.missingMaterials[0].missing, 5);
  assert.ok(plan.bestRecipe.missingMaterials[0].gatherHint.mineBlocks.includes('gold_ore'));
});

test('craft-planner: smelting option detected when raw_gold + coal + furnace exist', () => {
  const plan = buildAcquirePlan({
    item: 'gold_ingot',
    count: 4,
    inventoryCounts: { raw_gold: 6, coal: 2 },
    containerEntries: [],
    craftingRecipes: [],
    smeltingRecipes: [{ station: 'furnace', inputs: ['raw_gold', 'gold_ore'], result: 'gold_ingot', resultCount: 1 }],
    nearbyWorkstations: { furnace: { x: 2, y: 64, z: 2, distance: 2 } },
  });

  assert.equal(plan.recommendedOption, 'smelt');
  assert.equal(plan.smeltPlan.hasEnoughInput, true);
  assert.equal(plan.smeltPlan.hasFuel, true);
  assert.equal(plan.smeltPlan.hasNearbyFurnace, true);
});

/* ------------------- unified AgentSkills + pipeline + script -------------- */

function createMockAgent(backendName = 'mineflayer') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-skills-'));
  const cfg = loadConfig({ runDir: dir, logsDir: path.join(dir, 'logs'), stateDir: path.join(dir, 'state'), screenshotsDir: path.join(dir, 'shots') });
  const agent = new McAgent({ config: cfg });

  const playerInv = { apple: 1, gold_ingot: 2, stone_pickaxe: 1, diamond_pickaxe: 1, cooked_beef: 3 };
  const chestContents = { '4,64,2': { golden_apple: 1, gold_ingot: 8 } };
  let openChestKey = null;
  let carried = null;
  let food = 14;
  let health = 20;
  const pos = { x: 2, y: 64, z: 2 };

  const buildInv = () => {
    const items = Object.entries(playerInv).filter(([, c]) => c > 0).map(([name, count], idx) => ({ slot: 36 + idx, name, displayName: name, count }));
    return {
      ok: true,
      selectedSlot: 0,
      mainHand: items[0] || null,
      offHand: null,
      armor: [],
      items,
      counts: { ...playerInv },
      itemCount: items.reduce((s, i) => s + i.count, 0),
      emptySlots: 36 - items.length,
    };
  };

  const buildContainer = () => {
    if (!openChestKey) return { ok: true, open: false, isPlayerInventory: true, slots: [] };
    const chestMap = chestContents[openChestKey] || {};
    const slots = [];
    let idx = 0;
    for (const [name, count] of Object.entries(chestMap)) {
      if (count > 0) slots.push({ index: idx++, isPlayerSlot: false, item: { slot: idx - 1, name, displayName: name, count } });
    }
    while (idx < 27) slots.push({ index: idx++, isPlayerSlot: false, empty: true });
    for (const [name, count] of Object.entries(playerInv)) {
      if (count > 0) slots.push({ index: idx++, isPlayerSlot: true, item: { slot: idx - 1, name, displayName: name, count } });
    }
    while (idx < 63) slots.push({ index: idx++, isPlayerSlot: true, empty: true });
    return { ok: true, open: true, isPlayerInventory: false, screen: 'minecraft:generic_9x3', title: 'Chest', containerSlotCount: 27, totalSlots: 63, slots, carried };
  };

  const mockBackend = {
    name: backendName,
    capabilities: () => ({
      state: true, observe: true, screen: true, chat: true, move: true, look: true,
      interact: true, click: true, wait: true, logs: true, goto: true, mine: true,
      follow: true, stop: true, path: true, navConfig: true, navAction: true,
      inventory: true, container: true, findBlocks: true, recipes: true, craft: true,
    }),
    state: async () => ({
      inWorld: true, dead: false, position: { ...pos }, blockPosition: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      health, food, game: { gameMode: 'survival', dimension: 'overworld' },
    }),
    observe: async () => ({
      state: await mockBackend.state(),
      nearbyBlocks: { counts: { chest: 1, crafting_table: 1 } },
      nearbyEntities: { entities: [{ id: 9, name: 'zombie', type: 'mob', position: { x: 5, y: 64, z: 2 }, distance: 3 }] },
      inventory: buildInv(),
      chat: [],
    }),
    inventory: async () => buildInv(),
    container: async () => buildContainer(),
    closeContainer: async () => { openChestKey = null; return { ok: true, closed: true }; },
    findBlocks: async ({ blocks }) => {
      const list = [];
      const set = new Set(Array.isArray(blocks) ? blocks : [blocks]);
      if (set.has('chest')) list.push({ x: 4, y: 64, z: 2, name: 'chest', distance: 2 });
      if (set.has('crafting_table')) list.push({ x: 3, y: 64, z: 2, name: 'crafting_table', distance: 1 });
      return { ok: true, blocks: list, total: list.length };
    },
    blocksAt: async ({ positions }) => ({ ok: true, blocks: positions.map((p) => ({ ...p, name: p.y < 64 ? 'stone' : 'air', isAir: p.y >= 64, solid: p.y < 64 })) }),
    goto: async ({ x, y, z }) => {
      pos.x = x ?? pos.x;
      pos.y = y ?? pos.y;
      pos.z = z ?? pos.z;
      return { ok: true, taskId: 'goto-mock', state: 'completed', result: { arrived: true } };
    },
    stop: async () => ({ ok: true, stopped: true }),
    equip: async ({ item, destination }) => ({ ok: true, equipped: true, item, destination }),
    interact: async ({ action, x, y, z }) => {
      if (action === 'use_block') {
        const key = `${x},${y},${z}`;
        if (chestContents[key]) openChestKey = key;
        return { ok: true, used: true, block: chestContents[key] ? 'chest' : 'crafting_table' };
      }
      if (action === 'use_item') {
        if (playerInv.cooked_beef > 0) {
          playerInv.cooked_beef--;
          food = Math.min(20, food + 8);
        }
        return { ok: true, used: true };
      }
      return { ok: true, action };
    },
    click: async ({ slot, mode }) => {
      const cont = buildContainer();
      const s = cont.slots[slot];
      if (mode === 'quick_move' && s?.item && !s.isPlayerSlot) {
        const nm = s.item.name;
        const cnt = s.item.count;
        chestContents[openChestKey][nm] = 0;
        playerInv[nm] = (playerInv[nm] || 0) + cnt;
      } else if (mode === 'left') {
        if (!carried && s?.item && !s.isPlayerSlot) {
          carried = { name: s.item.name, count: s.item.count };
          chestContents[openChestKey][s.item.name] = 0;
        } else if (carried) {
          const dest = s.isPlayerSlot ? playerInv : chestContents[openChestKey];
          dest[carried.name] = (dest[carried.name] || 0) + carried.count;
          carried = null;
        }
      } else if (mode === 'right' && carried && s) {
        const dest = s.isPlayerSlot ? playerInv : chestContents[openChestKey];
        dest[carried.name] = (dest[carried.name] || 0) + 1;
        carried.count -= 1;
        if (carried.count <= 0) carried = null;
      }
      return { ok: true, clicked: true, slot };
    },
    recipes: async ({ item }) => ({
      ok: true,
      item,
      crafting: item === 'golden_apple' ? [GOLDEN_APPLE_RECIPE] : [],
      smelting: [],
    }),
    craftAtMenu: async ({ item, count = 1 }) => {
      if (item === 'golden_apple' && (playerInv.apple || 0) >= count && (playerInv.gold_ingot || 0) >= 8 * count) {
        const before = playerInv.golden_apple || 0;
        playerInv.apple -= count;
        playerInv.gold_ingot -= 8 * count;
        playerInv.golden_apple = before + count;
        return { ok: true, item, beforeCount: before, afterCount: playerInv.golden_apple, craftedCount: count };
      }
      throw new Error('missing ingredients');
    },
    setHealth(h) { health = h; },
  };

  agent.backend = mockBackend;
  agent.session = { mode: backendName, backend: backendName, host: '127.0.0.1', port: 25565 };
  return { agent, mockBackend, dir, playerInv };
}

test('smelt collect recovers drops when a remembered furnace is gone', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-smelt-recovery-'));
  const cfg = loadConfig({ runDir: dir, logsDir: path.join(dir, 'logs'), stateDir: path.join(dir, 'state'), screenshotsDir: path.join(dir, 'shots') });
  const agent = new McAgent({ config: cfg });
  let pickedUp = false;
  const backend = {
    capabilities: () => ({ state: true, inventory: true, observe: true, goto: true, findBlocks: true, blocksAt: true }),
    state: async () => ({ blockPosition: { x: 0, y: 64, z: 0 }, game: { dimension: 'overworld' } }),
    findBlocks: async () => ({ ok: true, blocks: [], total: 0 }),
    blocksAt: async ({ positions }) => ({ ok: true, blocks: positions.map((p) => ({ ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' })) }),
    inventory: async () => ({ ok: true, counts: pickedUp ? { iron_ingot: 1, furnace: 1 } : {}, items: [] }),
    observe: async () => ({ nearbyEntities: { entities: [{ name: 'item', type: 'other', position: { x: 1, y: 64, z: 0 } }] } }),
    goto: async () => { pickedUp = true; return { ok: true, state: 'completed' }; },
  };
  agent.backend = backend;
  agent.session = { mode: 'mineflayer', backend: 'mineflayer', host: '127.0.0.1', port: 25565 };
  const skills = new AgentSkills(agent);
  skills.chestMemory.record({
    serverKey: '127.0.0.1:25565',
    dimension: 'overworld',
    pos: { x: 2, y: 64, z: 2 },
    block: 'furnace',
    items: [{ slot: 2, name: 'iron_ingot', count: 1 }],
  });
  try {
    const result = await skills.smelt({ action: 'collect', item: 'iron_ingot', radius: 8 });
    assert.equal(result.ok, true);
    assert.equal(result.recoveredFromDroppedStation, true);
    assert.deepEqual(result.collected, { iron_ingot: 1, furnace: 1 });
    assert.equal(skills.chestMemory.get({ serverKey: '127.0.0.1:25565', dimension: 'overworld', pos: { x: 2, y: 64, z: 2 } }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const backendName of ['mineflayer', 'headlessmc']) {
  test(`unified skills (${backendName}): golden_apple plan -> take_ready & withdraw_and_craft + inventory/eat/waypoint`, async () => {
    const { agent, dir, playerInv } = createMockAgent(backendName);
    try {
      // 1) Plan with inspectChests:true discovers chest contents and offers take_ready + withdraw_and_craft
      const plan = await agent.dispatch('craft', { item: 'golden_apple', count: 1, mode: 'plan', inspectChests: true });
      assert.equal(plan.ok, true);
      assert.equal(plan.recommendedOption, 'take_ready');
      assert.equal(plan.containers.readyTotalCount, 1);

      // 2) Execute take_ready withdraws ready golden_apple from chest
      const took = await agent.dispatch('craft', { item: 'golden_apple', count: 1, mode: 'execute', strategy: 'take_ready' });
      assert.equal(took.ok, true);
      assert.equal(took.acquiredCount, 1);
      assert.equal(playerInv.golden_apple, 1);

      // 3) Plan again: count is an incremental request, so holding 1 already
      //    still offers and recommends crafting one additional golden_apple.
      const plan2 = await agent.dispatch('craft', { item: 'golden_apple', count: 1, mode: 'plan' });
      assert.equal(plan2.containers.readyTotalCount, 0);
      assert.equal(plan2.inventory.readyCount, 1);
      assert.equal(plan2.recommendedOption, 'withdraw_and_craft');
      assert.ok(plan2.options.some((o) => o.id === 'withdraw_and_craft' && o.feasible));

      playerInv.golden_apple = 0; // simulate consuming the first golden apple
      const plan3 = await agent.dispatch('craft', { item: 'golden_apple', count: 1, mode: 'plan' });
      assert.equal(plan3.recommendedOption, 'withdraw_and_craft');

      // 4) Execute withdraw_and_craft withdraws gold_ingots from chest & crafts at crafting_table
      const crafted = await agent.dispatch('craft', { item: 'golden_apple', count: 1, mode: 'execute', strategy: 'withdraw_and_craft' });
      assert.equal(crafted.ok, true);
      assert.equal(crafted.acquiredCount, 1);
      assert.equal(playerInv.golden_apple, 1);

      // 5) Smart inventory summary, equip best_pickaxe, eat
      const invSum = await agent.dispatch('inventory', { action: 'summary' });
      assert.equal(invSum.bestTools.pickaxe, 'diamond_pickaxe');
      const eq = await agent.dispatch('inventory', { action: 'equip', item: 'best_pickaxe' });
      assert.equal(eq.item, 'diamond_pickaxe');
      const ate = await agent.dispatch('inventory', { action: 'eat' });
      assert.equal(ate.ok, true);
      assert.equal(ate.item, 'cooked_beef');

      // 6) Waypoint save & goto via mc_goto { waypoint }
      await agent.dispatch('waypoint', { action: 'save', name: 'chest_room' });
      const goWp = await agent.dispatch('goto', { waypoint: 'chest_room' });
      assert.equal(goWp.ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('craft execution retries a second crafting table when the nearest route is unsafe', async () => {
  const { agent, mockBackend, playerInv, dir } = createMockAgent('mineflayer');
  try {
    playerInv.golden_apple = 0;
    playerInv.apple = 0;
    playerInv.gold_ingot = 0;
    playerInv.stone_pickaxe = 0;
    playerInv.cobblestone = 3;
    playerInv.stick = 2;
    let gotoCalls = 0;
    mockBackend.findBlocks = async ({ blocks }) => {
      const set = new Set(Array.isArray(blocks) ? blocks : [blocks]);
      if (set.has('crafting_table')) {
        return {
          ok: true,
          total: 2,
          blocks: [
            { x: 10, y: 64, z: 2, name: 'crafting_table', distance: 8 },
            { x: 12, y: 64, z: 2, name: 'crafting_table', distance: 10 },
          ],
        };
      }
      return { ok: true, total: 0, blocks: [] };
    };
    mockBackend.recipes = async ({ item }) => ({
      ok: true,
      item,
      crafting: item === 'stone_pickaxe' ? [{
        id: 'test:stone_pickaxe',
        result: 'stone_pickaxe',
        resultCount: 1,
        requiresTable: true,
        ingredients: [
          { choices: ['cobblestone'], count: 3 },
          { choices: ['stick'], count: 2 },
        ],
      }] : [],
      smelting: [],
    });
    mockBackend.goto = async ({ x, y, z }) => {
      gotoCalls++;
      if (x === 10) return { ok: false, state: 'failed', error: { reason: 'HAZARD_PATH', message: 'unsafe table route' } };
      return { ok: true, taskId: 'goto-second-table', state: 'completed', result: { arrived: true } };
    };
    mockBackend.craftAtMenu = async ({ item, count = 1 }) => {
      playerInv[item] = (playerInv[item] || 0) + count;
      return { ok: true, item, beforeCount: 0, afterCount: playerInv[item], craftedCount: count };
    };

    const result = await agent.dispatch('craft', {
      item: 'stone_pickaxe',
      count: 1,
      mode: 'execute',
      strategy: 'craft_direct',
      searchRadius: 16,
    });
    assert.equal(result.ok, true);
    assert.equal(result.acquiredCount, 1);
    assert.equal(gotoCalls, 2);
    assert.ok(result.steps.some((step) => step.step === 'skip_unreachable_workstation' && step.reason === 'HAZARD_PATH'));
    assert.equal(result.steps.at(-1).tablePos.x, 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('craft execution repeats a partial batch until the requested output is confirmed', async () => {
  const { agent, mockBackend, playerInv, dir } = createMockAgent('mineflayer');
  try {
    playerInv.oak_planks = 8;
    playerInv.stick = 4;
    let calls = 0;
    mockBackend.recipes = async ({ item }) => item === 'oak_fence'
      ? {
        ok: true,
        item,
        crafting: [{
          id: 'test:oak_fence',
          result: 'oak_fence',
          resultCount: 3,
          requiresTable: true,
          ingredients: [
            { choices: ['oak_planks'], count: 4 },
            { choices: ['stick'], count: 2 },
          ],
        }],
        smelting: [],
      }
      : { ok: true, item, crafting: [], smelting: [] };
    mockBackend.craftAtMenu = async ({ item, count }) => {
      assert.equal(item, 'oak_fence');
      const ops = calls++ === 0 ? 1 : count;
      if ((playerInv.oak_planks || 0) < 4 * ops || (playerInv.stick || 0) < 2 * ops) throw new Error('missing ingredients');
      playerInv.oak_planks -= 4 * ops;
      playerInv.stick -= 2 * ops;
      playerInv.oak_fence = (playerInv.oak_fence || 0) + 3 * ops;
      return { ok: true, item, craftOperations: ops, craftedCount: 3 * ops };
    };
    const result = await agent.dispatch('craft', { item: 'oak_fence', count: 6, mode: 'execute', strategy: 'craft_direct' });
    assert.equal(result.ok, true);
    assert.equal(result.acquiredCount, 6);
    assert.equal(calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: mc_sequence interpolates $steps/$prev, supports conditions, dryRun and low-health stop', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  try {
    // interpolateArgs unit check
    const interp = interpolateArgs(
      { x: '$steps.s1.pos.x', msg: 'goto $prev.name' },
      { prev: { name: 'base' }, steps: { s1: { pos: { x: 42 } } } },
    );
    assert.equal(interp.x, 42);
    assert.equal(interp.msg, 'goto base');

    // dryRun check
    const dry = await runSequence(agent, {
      dryRun: true,
      steps: [{ id: 'a', tool: 'mc_state' }, { id: 'b', tool: 'craft', args: { item: 'golden_apple' } }],
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.totalSteps, 2);

    // Live sequence: inspect -> plan -> conditional execute
    const seq = await runSequence(agent, {
      steps: [
        { id: 'plan', tool: 'craft', args: { item: 'golden_apple', count: 1, mode: 'plan', inspectChests: true } },
        { id: 'skip_me', tool: 'state', when: { path: '$steps.plan.recommendedOption', equals: 'impossible' } },
        { id: 'exec', tool: 'craft', args: { item: 'golden_apple', count: 1, mode: 'execute', strategy: '$steps.plan.recommendedOption' } },
      ],
    });
    assert.equal(seq.ok, true);
    assert.equal(seq.completedSteps, 2);
    assert.equal(seq.skippedSteps, 1);
    assert.equal(seq.results[2].result.acquiredCount, 1);

    // Low health danger stop
    mockBackend.setHealth(4);
    const halted = await runSequence(agent, {
      stopOnDanger: true,
      dangerHealth: 6,
      steps: [{ id: 'go', tool: 'goto', args: { x: 10, y: 64, z: 10 } }],
    });
    assert.equal(halted.ok, false);
    assert.equal(halted.failedStep.error.reason, 'DANGER_LOW_HEALTH');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: mc_script runs sandboxed async JS against unified mc SDK and isolates globals', async () => {
  const { agent, dir } = createMockAgent('headlessmc');
  try {
    const res = await runScript(agent, {
      params: { target: 'golden_apple' },
      code: `
        const hasProcess = typeof process !== 'undefined';
        const plan = await mc.craft({ item: args.target, count: 1, inspectChests: true });
        mc.log('recommended:', plan.recommendedOption);
        const exec = await mc.craft({ item: args.target, count: 1, mode: 'execute', strategy: plan.recommendedOption });
        return { hasProcess, acquired: exec.acquiredCount, strategy: exec.strategy };
      `,
    });
    assert.equal(res.ok, true);
    assert.equal(res.result.hasProcess, false, 'process must not leak into script sandbox');
    assert.equal(res.result.acquired, 1);
    assert.equal(res.result.strategy, 'take_ready');
    assert.equal(res.callsCount, 2);
    assert.ok(res.logs.some((l) => l.includes('take_ready')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------- ClientBridgeClient + HeadlessMcBackend --------------- */

test('client-bridge: discovers mcagent-bridge.json, enforces token, and unifies HeadlessMcBackend state/observe/look/interact', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-bridge-'));
  const token = 'test-secret-token-1234';
  const srv = http.createServer((req, res) => {
    if (req.headers['x-mcagent-token'] !== token) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', message: 'bad token' }));
      return;
    }
    const send = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/health') return send({ ok: true, version: '0.2.0', warmupStatus: 'ready', inWorld: true });
    if (req.url === '/state') return send({ ok: true, inWorld: true, dead: false, username: 'RealBot', position: { x: 1, y: 64, z: 2 }, blockPosition: { x: 1, y: 64, z: 2 }, yawDeg: 90, pitchDeg: 0, health: 20, food: 20, game: { dimension: 'overworld', gameMode: 'survival' } });
    if (req.url === '/look') return send({ ok: true, yawDeg: 45, pitchDeg: 10 });
    if (req.url === '/interact') return send({ ok: true, action: 'switch_hotbar', slot: 2 });
    if (req.url === '/observe') return send({ ok: true, state: { inWorld: true, health: 20 }, nearbyBlocks: { counts: { chest: 1 } }, nearbyEntities: { entities: [] }, inventory: { counts: { apple: 2 }, items: [] }, chat: [] });
    send({ ok: true });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();

  try {
    writeFileSync(path.join(dir, 'mcagent-bridge.json'), JSON.stringify({ port, token, version: '0.2.0', pid: process.pid }));
    const client = new ClientBridgeClient({ profileDir: dir });
    const disc = await client.discover();
    assert.equal(disc.available, true);
    assert.equal(disc.version, '0.2.0');

    const cfg = loadConfig({ runDir: path.join(dir, 'run') });
    const be = new HeadlessMcBackend({ config: cfg, logger: { info() {}, warn() {} } });
    be.instance = 'client-1';
    be.connected = true;
    be.baritone.loaded = true;
    be.baritone.bridgeLoaded = true;
    be.bridge = client;

    const caps = be.capabilities();
    assert.equal(caps.look, true);
    assert.equal(caps.interact, true);
    assert.equal(caps.inventory, true);
    assert.equal(caps.container, true);
    assert.equal(caps.craft, true);

    const st = await be.state();
    assert.equal(st.username, 'RealBot');
    assert.equal(st.game.dimension, 'overworld');
    assert.equal(st.yawDeg, 90);

    const obs = await be.observe({ radius: 8 });
    assert.equal(obs.nearbyBlocks.counts.chest, 1);
    assert.equal(obs.inventory.counts.apple, 2);

    const lk = await be.look({ yaw: 45, pitch: 10 });
    assert.equal(lk.yawDeg, 45);

    const inter = await be.interact({ action: 'switch_hotbar', slot: 2 });
    assert.equal(inter.slot, 2);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------- MCP server registration ------------------------ */

test('mcp server: registers all unified tools without schema errors', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-mcp-'));
  try {
    const cfg = loadConfig({ runDir: dir, logsDir: path.join(dir, 'logs'), stateDir: path.join(dir, 'state'), screenshotsDir: path.join(dir, 'shots') });
    const agent = new McAgent({ config: cfg });
    const server = createMcpServer(agent);
    assert.ok(server);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent connect: idempotently reuses active in-world session unless reconnect/target/mode changes', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-reuse-'));
  try {
    const cfg = loadConfig({ runDir: dir, logsDir: path.join(dir, 'logs'), stateDir: path.join(dir, 'state'), screenshotsDir: path.join(dir, 'shots') });
    const agent = new McAgent({ config: cfg });
    let disconnectCalls = 0;
    agent.backend = {
      name: 'mineflayer',
      connected: true,
      inWorld: true,
      bot: { entity: { position: { x: 0, y: 64, z: 0 } } },
      capabilities: () => ({ state: true }),
      state: async () => ({ inWorld: true, health: 20 }),
      disconnect: async () => {
        disconnectCalls++;
        return { disconnected: true };
      },
    };
    agent.session = {
      mode: 'adapted:minecraftagentmux-compat',
      backend: 'mineflayer',
      adapter: 'minecraftagentmux-compat',
      host: '127.0.0.1',
      port: 25565,
      username: 'Offline',
      version: '1.21.1',
      decision: { mode: 'adapted:minecraftagentmux-compat', backend: 'mineflayer', reason: 'test' },
    };

    // Same host/port/username with auto mode -> reuses session without disconnecting!
    const reused = await agent.connect({ hostPort: '127.0.0.1:25565', username: 'Offline' });
    assert.equal(reused.ok, true);
    assert.equal(reused.reused, true);
    assert.equal(reused.connected, true);
    assert.equal(disconnectCalls, 0);

    // Different username or explicit reconnect=true must NOT reuse
    assert.equal(agent._canReuseActiveSession({ host: '127.0.0.1', port: 25565, req: { parsedMode: { kind: 'auto' }, requestedMode: 'auto' }, args: { username: 'OtherBot' } }), false);
    assert.equal(agent._canReuseActiveSession({ host: '127.0.0.1', port: 25565, req: { parsedMode: { kind: 'auto' }, requestedMode: 'auto' }, args: { reconnect: true } }), false);
    assert.equal(agent._canReuseActiveSession({ host: '127.0.0.1', port: 25570, req: { parsedMode: { kind: 'auto' }, requestedMode: 'auto' }, args: {} }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- recipe unlock bypass + smart mine scoring --------------- */

test('mineflayer-compat: drops both declare_recipes (0x77) and unlock_recipes (0x41) on 1.21.1', () => {
  assert.equal(unlockRecipesPacketId('1.21.1'), 0x41);
  const client = new EventEmitter();
  const pushed = [];
  client.state = 'play';
  client.version = '1.21.1';
  client.deserializer = { _transform(chunk, _enc, cb) { pushed.push(chunk); cb(); } };
  const ctrl = installRecipePacketBypass(client, { enabled: true });
  client.deserializer._transform(Buffer.from([0x77, 1]), 'buffer', () => {});
  client.deserializer._transform(Buffer.from([0x41, 2]), 'buffer', () => {});
  client.deserializer._transform(Buffer.from([0x22, 3]), 'buffer', () => {});
  assert.equal(ctrl.skippedPackets, 2);
  assert.equal(ctrl.skippedByName.declare_recipes, 1);
  assert.equal(ctrl.skippedByName.unlock_recipes, 1);
  assert.equal(pushed.length, 1);
  ctrl.dispose();
});

test('mineflayer-nav: smart candidate scoring ranks exposed surface stone ahead of buried/deep slope stone', () => {
  const nav = Object.create(MineflayerNavigator.prototype);
  const solid = { name: 'stone', boundingBox: 'block' };
  const air = { name: 'air', boundingBox: 'empty' };
  nav.bot = {
    blockAt(v) {
      // Surface block at (5,64,0) has air at (5,65,0); buried block at (3,60,0) is surrounded by stone
      if (v.x === 5 && v.y === 65 && v.z === 0) return air;
      return solid;
    },
  };
  const playerPos = new Vec3(0, 64, 0);
  const exposedSurface = new Vec3(5, 64, 0);
  const buriedSlope = new Vec3(3, 60, 0);
  assert.ok(
    nav._scoreMineCandidate(exposedSurface, playerPos) < nav._scoreMineCandidate(buriedSlope, playerPos),
    'exposed surface stone must score lower (higher priority) than closer buried slope stone',
  );
});

/* ---------------------- recursive tech-tree mc_obtain --------------------- */

test('obtain-planner: furnace from scratch plans logs->planks->table->pickaxe->cobblestone->furnace, and skips completed steps', async () => {
  const full = await buildObtainPlan({ item: 'furnace', count: 1, inventoryCounts: {}, containerEntries: [], nearbyWorkstations: {} });
  assert.equal(full.feasible, true);
  assert.ok(full.steps.some((s) => s.tool === 'mine' && (Array.isArray(s.args.block) ? s.args.block.includes('oak_log') : s.args.block === 'oak_log')));
  assert.ok(full.steps.some((s) => s.tool === 'craft' && s.args.item === 'crafting_table'));
  assert.ok(full.steps.some((s) => s.tool === 'craft' && s.args.item === 'wooden_pickaxe'));
  assert.ok(full.steps.some((s) => s.tool === 'mine' && (Array.isArray(s.args.block) ? s.args.block.includes('stone') : s.args.block === 'stone') && s.args.count === 8));
  assert.equal(full.steps[full.steps.length - 1].tool, 'craft');
  assert.equal(full.steps[full.steps.length - 1].args.item, 'furnace');

  // Player already has wooden_pickaxe, 4 cobblestone, and nearby crafting_table -> only 2 steps!
  const partial = await buildObtainPlan({
    item: 'furnace',
    count: 1,
    inventoryCounts: { wooden_pickaxe: 1, cobblestone: 4 },
    nearbyWorkstations: { craftingTable: { x: 233, y: 70, z: -50 } },
  });
  assert.equal(partial.feasible, true);
  assert.equal(partial.steps.length, 2);
  assert.equal(partial.steps[0].tool, 'mine');
  assert.equal(partial.steps[0].args.count, 4);
  assert.equal(partial.steps[1].tool, 'craft');
  assert.equal(partial.steps[1].args.item, 'furnace');
});

/* ---------------- background ActionQueue + parallel + lookahead ----------- */

test('mc_queue & mc_sequence: non-blocking background execution, hot replace_pending, lookahead & parallel', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  try {
    // Slow down goto slightly so we can hot-edit pending steps WHILE step 1 is running!
    const origGoto = mockBackend.goto;
    mockBackend.goto = async (args) => {
      await new Promise((r) => setTimeout(r, 80));
      return await origGoto(args);
    };

    const enq = await agent.dispatch('queue', {
      action: 'enqueue',
      waitMs: 0,
      steps: [
        {
          id: 'walk',
          tool: 'goto',
          args: { x: 10, y: 64, z: 10 },
          lookahead: [
            { id: 'pre_inv', tool: 'inventory', args: { action: 'summary' } },
          ],
        },
        { id: 'old_step', tool: 'state' },
      ],
    });
    assert.equal(enq.ok, true);
    assert.equal(enq.running, true);

    // Hot-replace pending step 2 while step 1 ("walk") is still running!
    const rep = await agent.dispatch('queue', {
      action: 'replace_pending',
      steps: [
        {
          id: 'fanout',
          parallel: [
            { id: 'p_state', tool: 'state' },
            { id: 'p_scan', tool: 'container', args: { action: 'scan' } },
          ],
        },
      ],
    });
    assert.equal(rep.ok, true);
    assert.equal(rep.replacedCount, 1);

    const final = await agent.dispatch('queue', { action: 'wait', waitMs: 3000 });
    assert.equal(final.running, false);
    assert.ok(final.contextKeys.includes('pre_inv'), 'lookahead ran concurrently and stored $steps.pre_inv');
    assert.ok(final.contextKeys.includes('fanout'), 'replaced parallel step ran cleanly');
    assert.ok(!final.contextKeys.includes('old_step'), 'old pending step was replaced before running');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------- EventHub & IdleController ---------------------- */

test('event-hub: poll, long-poll wait wakes on matching chat, and SSE listener receives events', async () => {
  const hub = new EventHub();
  const sseReceived = [];
  hub.addSseListener((ev) => sseReceived.push(ev));

  const waitPromise = hub.wait({ types: ['chat'], filter: 'furnace', timeoutMs: 2000 });
  setTimeout(() => {
    hub.emitEvent('chat', { sender: 'Boss', text: 'hello' });
    hub.emitEvent('chat', { sender: 'Boss', text: 'please craft a furnace' });
  }, 25);

  const res = await waitPromise;
  assert.equal(res.timedOut, false);
  assert.equal(res.count, 1);
  assert.match(res.events[0].data.text, /furnace/);
  assert.equal(sseReceived.length, 2);

  const polled = hub.poll({ sinceId: 0, types: ['chat'] });
  assert.equal(polled.count, 2);
});

test('idle-controller: presets, set_home, anti-caveman preferSurface, overrides, and immediate preemption', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  let lookCalls = 0;
  let stopCalls = 0;
  let surfaceCalls = 0;
  mockBackend.look = async () => { lookCalls++; return { ok: true }; };
  mockBackend.stop = async () => { stopCalls++; return { ok: true }; };
  mockBackend.navAction = async ({ action }) => {
    if (action === 'surface') surfaceCalls++;
    return { ok: true, taskId: 'surface-idle-1' };
  };
  mockBackend.nav = { store: { active: null } };
  try {
    // 1) List all curated presets
    const listed = await agent.idle.handle({ action: 'presets' });
    assert.equal(listed.ok, true);
    assert.ok(listed.presets.length >= 7);
    assert.ok(listed.presets.some((p) => p.id === 'survival_chill'));
    assert.ok(listed.presets.some((p) => p.id === 'companion'));
    assert.ok(listed.presets.some((p) => p.id === 'camp_caretaker'));

    // 2) Apply survival_chill preset with custom radius override (open-sky default in mock)
    const chill = await agent.idle.handle({ preset: 'survival_chill', radius: 18, activities: ['look_around'] });
    assert.equal(chill.ok, true);
    assert.equal(chill.active, true);
    assert.equal(chill.config.preset, 'survival_chill');
    assert.equal(chill.config.radius, 18);
    assert.equal(chill.config.autoEat, true);
    assert.equal(chill.config.autoSleep, true);
    assert.equal(chill.config.preferSurface, true);

    // 3) Run idle ticks: tick 1 triggers auto_eat (mock food=12), tick 2 triggers look_around
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal((await agent.idle.handle({ action: 'status' })).lastAction?.action, 'auto_eat');
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.ok(lookCalls >= 1, 'second idle tick should execute look_around');
    assert.ok((await agent.idle.handle({ action: 'status' })).recentActions.length >= 2);

    // 4) Underground detection + preferSurface triggers auto_surface instead of caveman wandering
    mockBackend.blocksAt = async ({ positions }) => ({
      ok: true,
      blocks: positions.map((p) => ({ ...p, name: 'stone', isAir: false, solid: true })),
    });
    agent.idle._activityCooldowns.clear();
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(surfaceCalls, 1, 'underground bot with preferSurface=true should climb to surface');
    assert.equal((await agent.idle.handle({ action: 'status' })).lastAction?.action, 'idle_go_surface');

    // 5) set_home saves "home" waypoint and auto-links idle homeWaypoint
    const homed = await agent.idle.handle({ action: 'set_home', x: 101, y: 68, z: -69 });
    assert.equal(homed.ok, true);
    assert.equal(homed.waypoint.name, 'home');
    assert.equal(homed.waypoint.y, 68);
    assert.equal(agent.idle.config.homeWaypoint, 'home');

    // 6) Preempt active idle micro-task when explicit command runs
    agent.idle._idleTaskId = 'goto-idle-123';
    mockBackend.nav.store.active = { taskId: 'goto-idle-123', state: 'running' };
    agent.idle.notifyBusy({ preempt: true });
    assert.equal(stopCalls, 1);
    assert.equal(agent.idle._idleTaskId, null);

    // Damage must preempt a navigation task even when it was not tagged as an idle-owned task.
    agent.idle.config.activities = ['self_defense', 'look_around'];
    mockBackend.nav.store.active = { taskId: 'external-nav-1', state: 'running' };
    const stopsBeforeDamage = stopCalls;
    agent.idle.notifyUnderAttack({ damage: 2, health: 10, attacker: { id: 77, name: 'zombie' } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(stopCalls, stopsBeforeDamage + 1);
    mockBackend.nav.store.active = null;

    // A recent death starts a temporary safety lock after the reactive defense pass.
    agent.incidents.recordDeath({ position: { x: 2, y: 64, z: 2 } }, { scope: agent.incidents.activeScope });
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    const safetyStatus = await agent.idle.handle({ action: 'status' });
    assert.equal(safetyStatus.state, 'safety_lock');
    assert.equal(safetyStatus.safetyLock.active, true);
    assert.ok(safetyStatus.safetyLock.remainingMs > 0);
    agent.idle._safetyLockUntil = 0;

    // 7) Companion preset works without explicit target (auto-follows nearest player)
    const comp = await agent.idle.handle({ preset: 'companion' });
    assert.equal(comp.ok, true);
    assert.equal(comp.config.preset, 'companion');
    assert.equal(comp.config.target, null);

    // 8) Self-defense ignores underground hostile separated by solid floor
    let fleeCalls = 0;
    mockBackend.navAction = async ({ action }) => {
      if (action === 'flee') fleeCalls++;
      return { ok: true, taskId: 'flee-1' };
    };
    mockBackend.observe = async () => ({
      nearbyEntities: { entities: [{ id: 77, name: 'skeleton', position: { x: 1, y: 60, z: 1 }, distance: 4.0 }] },
    });
    mockBackend.blocksAt = async ({ positions }) => ({
      ok: true,
      blocks: positions.map((p) => ({ ...p, name: 'stone', isAir: false, solid: true })),
    });
    const defended = await agent.idle._trySelfDefense({ position: { x: 1, y: 64, z: 1 }, health: 5 });
    assert.equal(defended, false, 'skeleton buried beneath solid floor should not trigger panic flee');
    assert.equal(fleeCalls, 0);

    // 9) Stop cleanly
    const stopped = await agent.idle.handle({ action: 'stop' });
    assert.equal(stopped.active, false);
    assert.equal(stopped.config.mode, 'off');
    assert.equal(stopped.config.preset, null);
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller escapes a visible hazard before following or fighting', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  let fleeArgs = null;
  mockBackend.nav = {
    store: { active: null },
    findHazardNear: () => ({ name: 'biomesoplenty:tiny_cactus', pos: { x: 3, y: 64, z: 2 }, remembered: false }),
  };
  mockBackend.navAction = async (args) => {
    if (args.action === 'flee') fleeArgs = args;
    return { ok: true, taskId: 'hazard-escape-1' };
  };
  try {
    await mockBackend.interact({ action: 'use_item' }); // refill food so the test reaches hazard reflex
    await agent.idle.handle({ preset: 'bodyguard' });
    agent.idle._preemptIdleTask('test reset');
    agent.idle._activityCooldowns.set('auto_eat', Date.now());
    agent.idle._activityCooldowns.set('auto_equip', Date.now());
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(fleeArgs.action, 'flee');
    assert.equal(fleeArgs.x, 3);
    assert.equal(fleeArgs.allowBreak, false);
    assert.equal((await agent.idle.handle({ action: 'status' })).lastAction.action, 'idle_escape_hazard');
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller leaves a dense contact-hazard field without terrain mutation', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  let fleeArgs = null;
  let gotoArgs = null;
  mockBackend.nav = {
    store: { active: null },
    findHazardNear: () => null,
    findHazardFieldNear: () => ({
      count: 13,
      center: { x: 5, y: 110, z: 9 },
      nearest: { name: 'biomesoplenty:tiny_cactus', pos: { x: 7, y: 110, z: 9 } },
    }),
  };
  mockBackend.navAction = async (args) => {
    if (args.action === 'flee') fleeArgs = args;
    return { ok: true, taskId: 'field-escape-1' };
  };
  mockBackend.goto = async (args) => {
    gotoArgs = args;
    return { ok: true, taskId: 'field-goto-1', state: 'running' };
  };
  try {
    agent.idle.config.enabled = true;
    agent.idle.config.mode = 'guard';
    agent.idle.config.preset = 'bodyguard';
    agent.idle._activityCooldowns.set('auto_eat', Date.now());
    agent.idle._activityCooldowns.set('auto_equip', Date.now());
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(fleeArgs, null);
    assert.equal(gotoArgs.goal, 'xz');
    assert.equal(gotoArgs.allowBreak, false);
    assert.equal(gotoArgs.allowPlace, false);
    assert.equal(gotoArgs.allowParkour, false);
    assert.ok(gotoArgs.x < 5);
    assert.equal((await agent.idle.handle({ action: 'status' })).lastAction.action, 'idle_escape_hazard_field');
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller cools down a hazard field whose escape route made no progress', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  let gotoCalls = 0;
  mockBackend.nav = {
    store: { active: null },
    findHazardNear: () => null,
    findHazardFieldNear: () => ({ count: 8, center: { x: 5, y: 110, z: 9 }, nearest: null }),
  };
  mockBackend.goto = async () => {
    gotoCalls += 1;
    return { ok: true, taskId: 'field-cooldown-goto', state: 'running' };
  };
  mockBackend.path = async () => ({
    task: {
      state: 'failed',
      error: { reason: 'TIMEOUT' },
      result: { traveledDistance: 0 },
    },
  });
  try {
    agent.idle.config.enabled = true;
    agent.idle.config.mode = 'guard';
    agent.idle.config.preset = 'bodyguard';
    agent.idle._hazardFieldCooldowns.set('5,110,9', Date.now() + 60000);
    agent.idle._activityCooldowns.set('auto_eat', Date.now());
    agent.idle._activityCooldowns.set('auto_equip', Date.now());
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(gotoCalls, 0);
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller seeks an existing covered column at night without terrain mutation', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  let gotoArgs = null;
  mockBackend.nav = { store: { active: null }, findHazardNear: () => null };
  mockBackend.observe = async () => ({ nearbyEntities: { entities: [] } });
  mockBackend.blocksAt = async ({ positions }) => ({
    ok: true,
    blocks: positions.map((p) => {
      if (p.y === 63) return { ...p, name: 'stone', solid: true, boundingBox: 'block' };
      if (p.y === 66) return { ...p, name: 'stone', solid: true, boundingBox: 'block' };
      return { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' };
    }),
  });
  mockBackend.goto = async (args) => {
    gotoArgs = args;
    return { ok: true, taskId: 'cover-1' };
  };
  try {
    agent.idle.config.enabled = true;
    agent.idle.config.mode = 'guard';
    agent.idle.config.preset = 'bodyguard';
    const result = await agent.idle._tryNightSafety({
      username: 'Offline',
      position: { x: 0, y: 64, z: 0 },
      blockPosition: { x: 2, y: 64, z: 2 },
      time: { isDay: false },
    }, agent.idle._epoch, { getEntities: async () => [] });
    assert.equal(result, true);
    assert.equal(gotoArgs.allowBreak, false);
    assert.equal(gotoArgs.allowPlace, false);
    assert.equal((await agent.idle.handle({ action: 'status' })).lastAction.action, 'idle_seek_cover');

    gotoArgs = null;
    const alreadySafe = await agent.idle._tryNightSafety({
      username: 'Offline',
      position: { x: 2, y: 64, z: 2 },
      blockPosition: { x: 2, y: 64, z: 2 },
      time: { isDay: false },
    }, agent.idle._epoch, { getEntities: async () => [] });
    assert.equal(alreadySafe, true);
    assert.equal(gotoArgs, null);
    assert.equal((await agent.idle.handle({ action: 'status' })).lastAction.action, 'idle_cover_already_safe');
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller night safety can run during a thunderstorm while it is daytime', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  mockBackend.nav = { store: { active: null }, findHazardNear: () => null };
  mockBackend.observe = async () => ({ nearbyEntities: { entities: [] } });
  mockBackend.blocksAt = async ({ positions }) => ({
    ok: true,
    blocks: positions.map((p) => ({ ...p, name: p.y === 63 || p.y === 66 ? 'stone' : 'air', isAir: p.y !== 63 && p.y !== 66, solid: p.y === 63 || p.y === 66, boundingBox: p.y === 63 || p.y === 66 ? 'block' : 'empty' })),
  });
  mockBackend.goto = async () => ({ ok: true, taskId: 'storm-cover-1' });
  try {
    agent.idle.config.enabled = true;
    agent.idle.config.mode = 'guard';
    agent.idle.config.preset = 'bodyguard';
    const result = await agent.idle._tryNightSafety({
      username: 'Offline',
      position: { x: 2, y: 64, z: 2 },
      blockPosition: { x: 2, y: 64, z: 2 },
      time: { isDay: true },
      weather: { thunderState: 1 },
    }, agent.idle._epoch, { getEntities: async () => [] });
    assert.equal(result, true);
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller death safety lock blocks every ambient movement branch', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  let navCalls = 0;
  let gotoCalls = 0;
  mockBackend.nav = {
    store: { active: null },
    findHazardNear: () => ({ name: 'phantom', pos: { x: 4, y: 64, z: 4 } }),
    findHazardFieldNear: () => ({ count: 3, center: { x: 4, y: 64, z: 4 }, nearest: null }),
  };
  mockBackend.navAction = async () => { navCalls++; return { ok: true, taskId: 'blocked-nav' }; };
  mockBackend.goto = async () => { gotoCalls++; return { ok: true, taskId: 'blocked-goto' }; };
  try {
    agent.idle.config.enabled = true;
    agent.idle.config.mode = 'guard';
    agent.idle.config.preset = 'bodyguard';
    agent.idle.config.activities = ['self_defense', 'night_safety', 'look_around'];
    agent.incidents.recordDeath({ position: { x: 2, y: 64, z: 2 } }, { scope: agent.incidents.activeScope });
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(navCalls, 0);
    assert.equal(gotoCalls, 0);
    const status = await agent.idle.handle({ action: 'status' });
    assert.equal(status.state, 'safety_lock');
    assert.equal(status.safetyLock.active, true);
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller respawn safety leaves a contact hazard even when idle is disabled', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  let gotoArgs = null;
  mockBackend.state = async () => ({
    inWorld: true,
    dead: false,
    position: { x: 0.5, y: 64, z: 0.5 },
    blockPosition: { x: 0, y: 64, z: 0 },
    health: 20,
    food: 20,
    time: { isDay: true },
    game: { gameMode: 'survival', dimension: 'overworld' },
  });
  mockBackend.nav = {
    store: { active: null },
    findHazardNear: ({ x, z }) => (x === 0 && z === 0 ? { name: 'biomesoplenty:tiny_cactus' } : null),
  };
  mockBackend.blocksAt = async ({ positions }) => ({
    ok: true,
    blocks: positions.map((p) => {
      if (p.y === 63) return { ...p, name: 'grass_block', solid: true, boundingBox: 'block' };
      return { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' };
    }),
  });
  mockBackend.goto = async (args) => {
    gotoArgs = args;
    return { ok: true, taskId: 'respawn-safe-1', state: 'completed', result: { arrived: true } };
  };
  try {
    agent.idle.config.enabled = false;
    agent.idle.config.mode = 'off';
    agent.idle._safetyLockUntil = Date.now() + 120000;
    const moved = await agent.idle._tryRespawnSafety();
    assert.equal(moved, true);
    assert.ok(gotoArgs);
    assert.equal(gotoArgs.allowBreak, false);
    assert.equal(gotoArgs.allowPlace, false);
    assert.notDeepEqual({ x: gotoArgs.x, z: gotoArgs.z }, { x: 0, z: 0 });
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller respawn safety stays put when the current daytime column is safe', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  let gotoCalls = 0;
  mockBackend.state = async () => ({
    inWorld: true,
    dead: false,
    position: { x: 0.5, y: 64, z: 0.5 },
    blockPosition: { x: 0, y: 64, z: 0 },
    health: 20,
    food: 20,
    time: { isDay: true },
    game: { gameMode: 'survival', dimension: 'overworld' },
  });
  mockBackend.nav = { store: { active: null }, findHazardNear: () => null, _findReachableHostiles: () => [] };
  mockBackend.blocksAt = async ({ positions }) => ({
    ok: true,
    blocks: positions.map((p) => {
      if (p.x === 0 && p.y === 63 && p.z === 0) return { ...p, name: 'grass_block', solid: true, boundingBox: 'block' };
      return { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' };
    }),
  });
  mockBackend.goto = async () => { gotoCalls++; return { ok: true }; };
  try {
    agent.idle.config.enabled = false;
    agent.idle.config.mode = 'off';
    agent.idle._safetyLockUntil = Date.now() + 120000;
    const moved = await agent.idle._tryRespawnSafety();
    assert.equal(moved, true);
    assert.equal(gotoCalls, 0);
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller seeks night cover before phantom self-defense movement', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  let gotoArgs = null;
  let fleeCalls = 0;
  mockBackend.state = async () => ({
    inWorld: true,
    dead: false,
    username: 'Offline',
    position: { x: 0, y: 64, z: 0 },
    blockPosition: { x: 0, y: 64, z: 0 },
    health: 20,
    food: 20,
    time: { isDay: false },
    weather: { thunderState: 0 },
    game: { gameMode: 'survival', dimension: 'overworld' },
  });
  mockBackend.nav = { store: { active: null }, findHazardNear: () => null };
  mockBackend.observe = async () => ({
    nearbyEntities: { entities: [{ id: 88, name: 'phantom', type: 'mob', position: { x: 5, y: 66, z: 2 }, distance: 3 }] },
  });
  mockBackend.blocksAt = async ({ positions }) => ({
    ok: true,
    blocks: positions.map((p) => {
      if (p.x === 2 && p.z === 2 && (p.y === 63 || p.y === 66)) {
        return { ...p, name: 'stone', solid: true, boundingBox: 'block' };
      }
      return { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' };
    }),
  });
  mockBackend.goto = async (args) => {
    gotoArgs = args;
    return { ok: true, taskId: 'cover-priority-1' };
  };
  mockBackend.navAction = async ({ action }) => {
    if (action === 'flee') fleeCalls++;
    return { ok: true, taskId: `nav-${action}` };
  };
  try {
    agent.idle.config.enabled = true;
    agent.idle.config.mode = 'guard';
    agent.idle.config.preset = 'bodyguard';
    agent.idle.config.autoEat = false;
    agent.idle.config.autoEquip = false;
    agent.idle.config.activities = ['self_defense', 'night_safety'];
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    const debugStatus = await agent.idle.handle({ action: 'status' });
    assert.ok(gotoArgs, 'night safety should choose the covered column first');
    assert.equal(gotoArgs.allowBreak, false);
    assert.equal(gotoArgs.allowPlace, false);
    assert.equal(fleeCalls, 0, 'phantom self-defense must wait until cover selection fails');
    assert.equal(debugStatus.lastAction.action, 'idle_seek_cover');
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller AI switch: enable/disable/toggle/pre-configure, saved config restore, mode=off & mc_status visibility', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  mockBackend.nav = { store: { active: null } };
  let stopCalls = 0;
  mockBackend.stop = async () => { stopCalls++; return { ok: true, stopped: true }; };
  try {
    // 1) Fresh session: mc_idle({ enabled: true }) auto-activates default preset survival_chill
    const onFresh = await agent.dispatch('idle', { enabled: true });
    assert.equal(onFresh.ok, true);
    assert.equal(onFresh.enabled, true);
    assert.equal(onFresh.active, true);
    assert.equal(onFresh.usedDefaultPreset, true);
    assert.equal(onFresh.config.preset, 'survival_chill');

    // 2) mc_status surfaces live idle summary
    const st1 = await agent.status();
    assert.equal(st1.idle.enabled, true);
    assert.equal(st1.idle.active, true);
    assert.equal(st1.idle.preset, 'survival_chill');

    // 3) Configure custom overrides, then disable: preserves config & preempts running idle task
    await agent.dispatch('idle', { preset: 'camp_caretaker', radius: 22, idleDelayMs: 1200, activities: ['look_around', 'collect_drops'] });
    agent.idle._idleTaskId = 'idle-task-99';
    mockBackend.nav.store.active = { taskId: 'idle-task-99', state: 'running' };
    const offRes = await agent.dispatch('idle', { enabled: false });
    assert.equal(offRes.enabled, false);
    assert.equal(offRes.active, false);
    assert.equal(offRes.state, 'disabled');
    assert.equal(stopCalls, 1, 'disabling idle should immediately preempt its active task');
    assert.equal(offRes.config.preset, 'camp_caretaker', 'disable must preserve preset');
    assert.equal(offRes.config.radius, 22, 'disable must preserve custom radius');
    assert.deepEqual(offRes.config.activities, ['look_around', 'collect_drops']);

    // 4) Re-enable via toggle restores preserved config seamlessly
    const toggledOn = await agent.dispatch('idle', { action: 'toggle' });
    assert.equal(toggledOn.toggledTo, true);
    assert.equal(toggledOn.enabled, true);
    assert.equal(toggledOn.active, true);
    assert.equal(toggledOn.config.preset, 'camp_caretaker');
    assert.equal(toggledOn.config.radius, 22);
    assert.equal(toggledOn.config.idleDelayMs, 1200);

    // 5) Toggle again turns it off
    const toggledOff = await agent.dispatch('idle', { action: 'toggle' });
    assert.equal(toggledOff.toggledTo, false);
    assert.equal(toggledOff.enabled, false);
    assert.equal(toggledOff.active, false);

    // 6) Pre-configure while disabled: preset + enabled:false does not start timer
    const preCfg = await agent.dispatch('idle', { preset: 'explorer', enabled: false });
    assert.equal(preCfg.enabled, false);
    assert.equal(preCfg.active, false);
    assert.equal(preCfg.config.preset, 'explorer');
    assert.equal(agent.idle._timer, null);

    // 7) action="on" activates the pre-configured explorer preset
    const activated = await agent.dispatch('idle', { action: 'on' });
    assert.equal(activated.enabled, true);
    assert.equal(activated.active, true);
    assert.equal(activated.config.preset, 'explorer');

    // 8) action="stop" resets mode/preset, yet subsequent action="enable" restores saved snapshot
    const stopped = await agent.dispatch('idle', { action: 'stop' });
    assert.equal(stopped.active, false);
    assert.equal(stopped.config.mode, 'off');
    assert.equal(stopped.config.preset, null);
    assert.equal(stopped.hasSavedConfig, true);

    const restored = await agent.dispatch('idle', { action: 'enable' });
    assert.equal(restored.enabled, true);
    assert.equal(restored.active, true);
    assert.equal(restored.restoredSavedConfig, true);
    assert.equal(restored.config.preset, 'explorer');

    // 9) Setting mode="off" alone actually disables idle (doesn't stay active from leftover autoEat)
    const modeOff = await agent.dispatch('idle', { mode: 'off' });
    assert.equal(modeOff.enabled, false);
    assert.equal(modeOff.active, false);

    // 10) Unknown action or unknown activity throws INVALID_ARGS
    await assert.rejects(() => agent.dispatch('idle', { action: 'bogus' }), (e) => e.code === 'INVALID_ARGS');
    await assert.rejects(() => agent.dispatch('idle', { activities: ['not_a_real_activity'] }), (e) => e.code === 'INVALID_ARGS');
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller concurrency: explicit tool busy refcount, TOCTOU epoch preemption, and mc_stop passthrough', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  mockBackend.nav = { store: { active: null } };
  let lookCalls = 0;
  let stoppedIds = [];
  mockBackend.look = async () => { lookCalls++; return { ok: true }; };
  mockBackend.stop = async ({ taskId } = {}) => {
    stoppedIds.push(taskId || 'active');
    mockBackend.nav.store.active = null;
    return { ok: true, stopped: true, taskId: taskId || 'active' };
  };
  try {
    await agent.dispatch('idle', { preset: 'survival_chill', idleDelayMs: 0, actionCooldownMs: 1000, activities: ['look_around'] });

    // 1) Long-running explicit tool holds busy refcount so idle cannot sneak in mid-execution
    let releaseMove;
    mockBackend.move = () => new Promise((r) => { releaseMove = () => r({ ok: true, ticks: 20 }); });
    const movePromise = agent.dispatch('move', { forward: 1, ticks: 20 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(agent.idle._busyReason(), 'explicit_command');
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(lookCalls, 0, 'idle tick must not execute while an explicit tool is still in flight');
    releaseMove();
    await movePromise;
    assert.equal(agent.idle._busyCount, 0);

    // 2) TOCTOU preemption: explicit command arriving mid-tick cancels newly spawned idle task immediately
    let releaseGoto;
    mockBackend.goto = () => new Promise((r) => {
      releaseGoto = () => r({ ok: true, taskId: 'late-wander-1', state: 'running' });
    });
    await agent.dispatch('idle', { preset: 'survival_chill', idleDelayMs: 0, actionCooldownMs: 1000, activities: ['wander'], preferSurface: false, autoEat: false, autoEquip: false });
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    const tickPromise = agent.idle._tick();
    await new Promise((r) => setTimeout(r, 15));
    // Explicit command arrives while idle goto is still resolving
    await agent.idle.notifyBusy({ preempt: true });
    releaseGoto();
    await tickPromise;
    assert.ok(stoppedIds.includes('late-wander-1'), 'late-arriving idle taskId after epoch bump must be immediately cancelled');
    assert.equal(agent.idle._idleTaskId, null);

    // 3) mc_stop passes through to backend.stop (does not swallow the active idle task before backend.stop runs)
    agent.idle._idleTaskId = 'idle-active-7';
    mockBackend.nav.store.active = { taskId: 'idle-active-7', state: 'running' };
    stoppedIds = [];
    const stopRes = await agent.dispatch('stop', {});
    assert.equal(stopRes.stopped, true);
    assert.equal(stoppedIds.length, 1);
    assert.equal(agent.idle._idleTaskId, null);
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle-controller optimizations: dimension safety, vertical defense, creeper flee, armor upgrade, pickaxe tier & single-observe tick', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  mockBackend.connected = true;
  mockBackend.nav = { store: { active: null } };
  let sleepCalls = 0;
  let surfaceCalls = 0;
  let fleeCalls = 0;
  let observeCalls = 0;
  const equippedLog = [];
  const minedRequests = [];

  mockBackend.look = async () => ({ ok: true });
  mockBackend.navAction = async ({ action }) => {
    if (action === 'surface') surfaceCalls++;
    if (action === 'flee') fleeCalls++;
    return { ok: true, taskId: `nav-${action}-1` };
  };
  mockBackend.equip = async ({ item, destination }) => {
    equippedLog.push({ item, destination });
    return { ok: true, item, destination };
  };
  mockBackend.mine = async (args) => {
    minedRequests.push(args);
    return { ok: true, taskId: 'idle-mine-1' };
  };
  mockBackend.findBlocks = async ({ blocks }) => {
    const set = new Set(Array.isArray(blocks) ? blocks : [blocks]);
    const out = [];
    if (set.has('red_bed')) out.push({ x: 3, y: 64, z: 3, name: 'red_bed', distance: 2 });
    if (set.has('iron_ore')) out.push({ x: 5, y: 64, z: 2, name: 'iron_ore', distance: 3 });
    if (set.has('coal_ore')) out.push({ x: 6, y: 64, z: 2, name: 'coal_ore', distance: 4 });
    if (set.has('oak_log')) out.push({ x: 7, y: 64, z: 2, name: 'oak_log', distance: 5 });
    return { ok: true, blocks: out, total: out.length };
  };
  const origWorld = agent.skills.world.bind(agent.skills);
  agent.skills.world = async (args) => {
    if (args.action === 'sleep') { sleepCalls++; return { ok: true, bed: { x: 3, y: 64, z: 3 } }; }
    if (args.action === 'combat_engage') return { ok: true, hits: 2, killed: false };
    return origWorld(args);
  };

  try {
    // 1) Nether safety: never sleeps in bed (no explosion!) and never digs through Nether roof
    mockBackend.state = async () => ({
      inWorld: true, dead: false, health: 20, food: 20,
      position: { x: 10, y: 64, z: 10 }, blockPosition: { x: 10, y: 64, z: 10 },
      time: { isDay: false }, game: { gameMode: 'survival', dimension: 'the_nether' },
    });
    mockBackend.blocksAt = async ({ positions }) => ({
      ok: true,
      blocks: positions.map((p) => ({ ...p, name: 'netherrack', isAir: false, solid: true })),
    });
    mockBackend.observe = async () => { observeCalls++; return { nearbyEntities: { entities: [] } }; };
    await agent.dispatch('idle', {
      preset: 'survival_chill',
      idleDelayMs: 0,
      actionCooldownMs: 1000,
      autoEquip: false,
      activities: ['auto_sleep', 'collect_drops', 'look_around'],
    });
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    observeCalls = 0;
    await agent.idle._tick();
    assert.equal(sleepCalls, 0, 'must never sleep in a bed in the Nether');
    assert.equal(surfaceCalls, 0, 'must never run preferSurface in the Nether');
    assert.equal(observeCalls, 1, 'multiple entity activities in one tick should share a single observe() call');

    // 2) Vertical self-defense: hostile ABOVE bot on open ledge IS engaged (not falsely blocked by floor under feet!)
    mockBackend.blocksAt = async ({ positions }) => ({
      ok: true,
      // Only y < 64 is solid floor; air everywhere at y >= 64
      blocks: positions.map((p) => ({ ...p, name: p.y < 64 ? 'stone' : 'air', isAir: p.y >= 64, solid: p.y < 64 })),
    });
    mockBackend.observe = async () => ({
      nearbyEntities: { entities: [{ id: 88, name: 'skeleton', position: { x: 3, y: 67.5, z: 3 }, distance: 4.5 }] },
    });
    const engagedAbove = await agent.idle._trySelfDefense({ position: { x: 3, y: 64, z: 3 }, health: 20 });
    assert.equal(engagedAbove, true, 'skeleton on open ledge above bot must be engaged, not ignored by floor under bot');

    // 3) Close creeper triggers flee instead of suicidal melee
    mockBackend.observe = async () => ({
      nearbyEntities: { entities: [{ id: 89, name: 'creeper', position: { x: 4, y: 64, z: 3 }, distance: 2.5 }] },
    });
    fleeCalls = 0;
    agent.idle._activityCooldowns.delete('idle_flee');
    const fledCreeper = await agent.idle._trySelfDefense({ position: { x: 3, y: 64, z: 3 }, health: 20 });
    assert.equal(fledCreeper, true);
    assert.equal(fleeCalls, 1, 'close-range creeper should trigger flee instead of melee');

    // 4) Armor upgrade: upgrades leather_helmet -> iron_helmet even when all 4 armor slots are filled
    mockBackend.inventory = async () => ({
      ok: true,
      armor: [
        { name: 'leather_helmet', count: 1 },
        { name: 'iron_chestplate', count: 1 },
        { name: 'iron_leggings', count: 1 },
        { name: 'iron_boots', count: 1 },
      ],
      items: [
        { name: 'iron_helmet', count: 1 },
        { name: 'leather_boots', count: 1 },
      ],
      counts: { iron_helmet: 1, leather_boots: 1 },
      emptySlots: 30,
    });
    mockBackend.state = async () => ({
      inWorld: true, dead: false, health: 20, food: 20,
      position: { x: 10, y: 64, z: 10 }, blockPosition: { x: 10, y: 64, z: 10 },
      time: { isDay: true }, game: { gameMode: 'survival', dimension: 'overworld' },
    });
    mockBackend.blocksAt = async ({ positions }) => ({
      ok: true,
      blocks: positions.map((p) => ({ ...p, name: p.y < 64 ? 'grass_block' : 'air', isAir: p.y >= 64, solid: p.y < 64 })),
    });
    await agent.dispatch('idle', { preset: 'survival_chill', idleDelayMs: 0, autoEquip: true, activities: ['look_around'] });
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.deepEqual(equippedLog, [{ item: 'iron_helmet', destination: 'head' }], 'should only equip genuine armor upgrades');

    // 5) Pickaxe tier filtering in gather_nearby: bare hands skips ores and only mines oak_log
    mockBackend.inventory = async () => ({
      ok: true, armor: [], items: [{ name: 'bread', count: 2 }], counts: { bread: 2 }, emptySlots: 30,
    });
    await agent.dispatch('idle', {
      preset: 'gatherer',
      idleDelayMs: 0,
      actionCooldownMs: 1000,
      autoEquip: false,
      gatherBlocks: ['iron_ore', 'coal_ore', 'oak_log'],
      activities: ['gather_nearby'],
    });
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(minedRequests.length, 1);
    assert.deepEqual(minedRequests[0].blocks, ['oak_log'], 'bare hands must not waste iron_ore/coal_ore');

    // 6) Non-blocking collect_drops tracks _idleTaskId and skips when inventory is full
    let gotoDropCalls = 0;
    mockBackend.goto = async () => { gotoDropCalls++; return { ok: true, taskId: 'drop-goto-1', state: 'running' }; };
    mockBackend.observe = async () => ({
      nearbyEntities: { entities: [{ id: 501, name: 'item', itemName: 'cobblestone', position: { x: 12, y: 64, z: 10 }, distance: 2 }] },
    });
    mockBackend.inventory = async () => ({ ok: true, armor: [], items: [], counts: {}, emptySlots: 0 });
    await agent.dispatch('idle', {
      preset: 'survival_chill', idleDelayMs: 0, actionCooldownMs: 1000, autoEquip: false, preferSurface: false, activities: ['collect_drops'],
    });
    agent.idle._lastBusyAt = 0;
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(gotoDropCalls, 0, 'collect_drops must skip when inventory is full');

    mockBackend.inventory = async () => ({ ok: true, armor: [], items: [], counts: {}, emptySlots: 10 });
    agent.idle._activityCooldowns.clear();
    agent.idle._lastActionAt = 0;
    await agent.idle._tick();
    assert.equal(gotoDropCalls, 1, 'collect_drops should launch non-blocking goto when bag has space');
    assert.equal(agent.idle._idleTaskId, 'drop-goto-1', 'collect_drops must track _idleTaskId for instant preemption');
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------- Live-Gameplay Real-World Bug Fixes ------------------ */

test('modded-block compat: unknown non-air modded blocks become solid non-diggable', () => {
  const blocks = new Map([
    ['0,64,0', { stateId: 82374, type: undefined, name: '', boundingBox: 'empty', shapes: [], diggable: true }],
    ['1,64,0', { stateId: 0, type: 0, name: 'air', boundingBox: 'empty', shapes: [], diggable: false }],
    ['2,64,0', { stateId: 1, type: 1, name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]], diggable: true }],
    ['3,64,0', { stateId: 4615, type: 4615, name: 'oak_door', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]], diggable: true, getProperties() { return { open: true, half: 'lower' }; } }],
  ]);
  const bot = {
    blockAt(pos) {
      return blocks.get(`${pos.x},${pos.y},${pos.z}`) || null;
    },
  };
  installModdedBlockCompat(bot);
  const modded = bot.blockAt({ x: 0, y: 64, z: 0 });
  assert.equal(modded.boundingBox, 'block');
  assert.equal(modded.diggable, false);
  assert.equal(modded.name, 'modded_block_82374');
  assert.deepEqual(modded.shapes, [[0, 0, 0, 1, 1, 1]]);
  // Air and vanilla blocks remain untouched
  assert.equal(bot.blockAt({ x: 1, y: 64, z: 0 }).boundingBox, 'empty');
  assert.equal(bot.blockAt({ x: 2, y: 64, z: 0 }).name, 'stone');
  const openDoor = bot.blockAt({ x: 3, y: 64, z: 0 });
  assert.equal(openDoor.boundingBox, 'empty');
  assert.deepEqual(openDoor.shapes, []);
});

test('nav-guard stuck tracker: jumping in place triggers stuck_recover instead of resetting', () => {
  const tracker = createStuckTracker();
  const guard = { stuckMs: 3000, maxStuckRecoveries: 2, progressEpsilon: 0.4 };
  assert.equal(updateStuckTracker(tracker, { pos: { x: 138.5, y: 56.0, z: -103.5 }, now: 0, guard }).status, 'moving');
  // Simulate repeated 1.2-block jumps in place over 3.5s
  assert.equal(updateStuckTracker(tracker, { pos: { x: 138.5, y: 57.2, z: -103.5 }, now: 1000, guard }).status, 'waiting');
  assert.equal(updateStuckTracker(tracker, { pos: { x: 138.5, y: 56.0, z: -103.5 }, now: 2000, guard }).status, 'waiting');
  const r = updateStuckTracker(tracker, { pos: { x: 138.5, y: 57.1, z: -103.5 }, now: 3500, guard });
  assert.equal(r.status, 'stuck_recover');
  // Genuine horizontal movement resets stuck
  assert.equal(updateStuckTracker(tracker, { pos: { x: 139.5, y: 56.0, z: -103.5 }, now: 4000, guard }).status, 'moving');
});

test('obtain-planner: prefers cobblestone variant over cobbled_deepslate and enforces log species consistency', async () => {
  const recipeProvider = async (item) => {
    if (item === 'stone_pickaxe') {
      return {
        crafting: [
          { result: 'stone_pickaxe', resultCount: 1, requiresTable: true, ingredients: [{ choices: ['cobbled_deepslate'], count: 3 }, { choices: ['stick'], count: 2 }] },
          { result: 'stone_pickaxe', resultCount: 1, requiresTable: true, ingredients: [{ choices: ['cobblestone'], count: 3 }, { choices: ['stick'], count: 2 }] },
        ],
        smelting: [],
      };
    }
    return null;
  };
  const plan = await buildObtainPlan({
    item: 'stone_pickaxe',
    count: 1,
    inventoryCounts: { cobblestone: 3, stick: 2 },
    nearbyWorkstations: { craftingTable: { x: 1, y: 64, z: 1 } },
    recipeProvider,
  });
  assert.equal(plan.feasible, true);
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0].tool, 'craft');

  const logPlan = await buildObtainPlan({ item: 'oak_planks', count: 4, inventoryCounts: {} });
  assert.equal(logPlan.feasible, true);
  const mineStep = logPlan.steps.find((s) => s.tool === 'mine');
  assert.equal(mineStep.args.block, 'oak_log');
});

test('obtain-planner: falls back from an unavailable dynamic wood recipe to an available log species', async () => {
  const recipeProvider = async (item) => {
    if (item === 'crafting_table') {
      return {
        crafting: [{ result: 'crafting_table', resultCount: 1, requiresTable: false, ingredients: [{ choices: ['cherry_planks'], count: 4 }] }],
        smelting: [],
      };
    }
    if (item === 'cherry_planks') {
      return {
        crafting: [{ result: 'cherry_planks', resultCount: 4, requiresTable: false, ingredients: [{ choices: ['cherry_log'], count: 1 }] }],
        smelting: [],
      };
    }
    return null;
  };
  const plan = await buildObtainPlan({
    item: 'furnace',
    count: 1,
    inventoryCounts: {},
    nearbyWorkstations: {},
    recipeProvider,
  });
  assert.equal(plan.feasible, true);
  const mineLogs = plan.steps.filter((step) => step.tool === 'mine' && String(step.args.block).includes('log'));
  assert.equal(mineLogs.some((step) => step.args.block === 'oak_log'), true);
  assert.equal(mineLogs.some((step) => step.args.block === 'cherry_log'), false);
});

test('navigator mining safety: prevents digging under own feet into deep drop and respects falling blocks + vein clustering', () => {
  const world = new Map();
  const setBlk = (x, y, z, name, boundingBox = 'block') => world.set(`${x},${y},${z}`, { name, boundingBox });
  // Standing on (10, 51, 10) over a 10-block ravine (y=50..41 air, y=40 stone)
  setBlk(10, 51, 10, 'iron_ore', 'block');
  for (let y = 41; y <= 50; y++) setBlk(10, y, 10, 'air', 'empty');
  setBlk(10, 40, 10, 'stone', 'block');
  // Safe block with solid stone directly beneath
  setBlk(12, 51, 10, 'iron_ore', 'block');
  setBlk(12, 50, 10, 'stone', 'block');
  // Gravel above (14, 51, 10)
  setBlk(14, 51, 10, 'iron_ore', 'block');
  setBlk(14, 52, 10, 'gravel', 'block');
  setBlk(14, 50, 10, 'stone', 'block');

  const bot = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(10.5, 52, 10.5), height: 1.62 },
    blockAt: (p) => world.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) || { name: 'air', boundingBox: 'empty' },
    inventory: { items: () => [] },
  });
  const nav = new MineflayerNavigator({ bot, config: {} });
  assert.equal(nav._isUnsafeDigUnderFeet(new Vec3(10, 51, 10)), true);
  assert.equal(nav._isUnsafeDigUnderFeet(new Vec3(12, 51, 10)), false);
  assert.equal(nav._isSafeToBreak(new Vec3(14, 51, 10)), false);
  assert.equal(nav._isSafeToBreak(new Vec3(12, 51, 10)), true);

  // Vein clustering bonus makes clustered block score better than identical-distance lone block
  const clusterSet = new Set(['20,52,10', '21,52,10', '20,53,10', '20,52,11']);
  const loneSet = new Set(['0,52,10']);
  const clusterScore = nav._scoreMineCandidate(new Vec3(20, 52, 10), bot.entity.position, clusterSet);
  const loneScore = nav._scoreMineCandidate(new Vec3(0, 52, 10), bot.entity.position, loneSet);
  assert.ok(clusterScore < loneScore, `expected cluster score (${clusterScore}) < lone score (${loneScore})`);

  // Natural terrain ground filter rejects tree canopies (leaves/logs) so surface nav never lands on treetops
  assert.equal(nav._isNaturalTerrainGround({ name: 'oak_leaves', boundingBox: 'block' }), false);
  assert.equal(nav._isNaturalTerrainGround({ name: 'jungle_log', boundingBox: 'block' }), false);
  assert.equal(nav._isNaturalTerrainGround({ name: 'grass_block', boundingBox: 'block' }), true);
  assert.equal(nav._isNaturalTerrainGround({ name: 'stone', boundingBox: 'block' }), true);
});

test('structure protection & smart bare-hand fallback: never chops houses or wastes pickaxe on logs', async () => {
  const world = new Map();
  const setBlk = (x, y, z, name, boundingBox = 'block') => world.set(`${x},${y},${z}`, { name, boundingBox, diggable: true, digTime: () => 3000 });
  // 1) House log pillar at (0, 64, 0) next to oak_planks wall & glass_pane
  setBlk(0, 64, 0, 'oak_log');
  setBlk(1, 64, 0, 'oak_planks');
  setBlk(1, 65, 0, 'glass_pane');
  // 2) Isolated decorative log at (10, 64, 0) with NO leaves above
  setBlk(10, 64, 0, 'oak_log');
  setBlk(10, 63, 0, 'grass_block');
  // 3) Real natural tree at (20, 64, 0) with oak_leaves above
  setBlk(20, 64, 0, 'oak_log');
  setBlk(20, 65, 0, 'oak_log');
  setBlk(20, 66, 0, 'oak_log');
  setBlk(20, 67, 0, 'oak_leaves');
  setBlk(20, 63, 0, 'dirt');

  let quickBarSlot = 0;
  const slots = new Array(46).fill(null);
  slots[36] = { name: 'wooden_pickaxe', type: 820, maxDurability: 59 }; // slot 0 in hotbar
  slots[37] = null; // empty hotbar slot 1
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(20.5, 64, 1.5), height: 1.62 },
    blockAt: (p) => world.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) || { name: 'air', boundingBox: 'empty' },
    inventory: { slots, items: () => slots.filter(Boolean) },
    get heldItem() { return slots[36 + quickBarSlot]; },
    setQuickBarSlot(q) { quickBarSlot = q; },
    dig: async () => { world.delete('20,64,0'); },
  });
  const nav = new MineflayerNavigator({ bot, config: {} });

  // House pillar & leafless log are protected; real tree with leaves is allowed
  assert.equal(nav._isLikelyPlayerStructure(new Vec3(0, 64, 0)), true, 'log pillar adjacent to planks/glass must be protected');
  assert.equal(nav._isLikelyPlayerStructure(new Vec3(10, 64, 0)), true, 'log without tree leaves must be protected');
  assert.equal(nav._isLikelyPlayerStructure(new Vec3(20, 64, 0)), false, 'natural tree with leaves should be choppable');

  // Breaking a natural oak_log while holding wooden_pickaxe (and no axe) switches to empty bare hand slot 1!
  assert.equal(bot.heldItem.name, 'wooden_pickaxe');
  await nav._breakBlock(null, new Vec3(20, 64, 0));
  assert.equal(quickBarSlot, 1, 'should switch off wooden_pickaxe to empty bare hand slot when chopping wood without an axe');
});

test('agent.dispatch accepts mc_ prefixed tool names and status alias', async () => {
  const { agent, dir } = createMockAgent('mineflayer');
  try {
    const inv = await agent.dispatch('mc_inventory', { action: 'summary' });
    assert.equal(inv.ok, true);
    const st = await agent.dispatch('mc_status');
    assert.equal(st.connected, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('text-encoding fallback: auto-decodes UTF-8, BOM, and GBK/CP936 JSON bodies', () => {
  const utf8Buf = Buffer.from('\uFEFF{"message":"铁套已完成"}', 'utf8');
  const u = decodeJsonBody(utf8Buf, 'application/json');
  assert.equal(u.encoding, 'utf-8');
  assert.equal(u.value.message, '铁套已完成');

  // GBK bytes for "铁套" = 0xCC 0xFA 0xCC 0xD7 (common on Chinese Windows curl/CP936)
  const gbkBuf = Buffer.concat([
    Buffer.from('{"message":"', 'ascii'),
    Buffer.from([0xcc, 0xfa, 0xcc, 0xd7]),
    Buffer.from('"}', 'ascii'),
  ]);
  const g = decodeJsonBody(gbkBuf, 'application/json');
  assert.equal(g.encoding, 'gb18030');
  assert.equal(g.value.message, '铁套');
});

test('garbled-chat safeguard: blocks ???/U+FFFD corruption, allows normal questions, supports messageBase64 & force', async () => {
  // PowerShell 5.1 mangled Chinese
  assert.ok(detectGarbledChat('??(???/???/???/???)?????????!'));
  assert.ok(detectGarbledChat('hello \uFFFD world'));
  // Normal chat & slash commands must NOT trigger false positives
  assert.equal(detectGarbledChat('?'), null);
  assert.equal(detectGarbledChat('???'), null);
  assert.equal(detectGarbledChat('what happened???'), null);
  assert.equal(detectGarbledChat('你好吗？'), null);
  assert.equal(detectGarbledChat('/say ????????'), null);

  // Base64 lossless transport
  const b64 = Buffer.from('铁套全部穿戴完成！', 'utf8').toString('base64');
  assert.equal(normalizeChatArgs({ messageBase64: b64 }).message, '铁套全部穿戴完成！');

  // Force escape hatch
  assert.equal(normalizeChatArgs({ message: '????????', force: true }).message, '????????');

  // Integrated into agent.dispatch('chat')
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  const sent = [];
  mockBackend.chat = async ({ message }) => {
    sent.push(message);
    return { sent: true, message };
  };
  try {
    await assert.rejects(() => agent.dispatch('mc_chat', { message: '??(???/???/???)??????!' }), /encoding-corrupted/);
    assert.equal(sent.length, 0);
    const res = await agent.dispatch('mc_chat', { messageBase64: b64 });
    assert.equal(res.sent, true);
    assert.deepEqual(sent, ['铁套全部穿戴完成！']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('modded-registry bridge: gzip HTTP fetch + SHA-256 disk cache + isolated prismarine injection', async () => {
  const snapshot = {
    ok: true,
    schemaVersion: 1,
    minecraft: '1.21.1',
    hash: 'deadbeef12345678',
    mods: ['farmersdelight', 'twilightforest'],
    counts: { mods: 2, blocks: 2, blockStates: 3, items: 4, entities: 1, craftingRecipes: 1, smeltingRecipes: 1 },
    blocks: [
      {
        id: 9001,
        name: 'farmersdelight:tomato_crate',
        displayName: 'Tomato Crate',
        minStateId: 82374,
        maxStateId: 82375,
        defaultState: 82374,
        hardness: 2.0,
        diggable: true,
        boundingBox: 'block',
        transparent: false,
        material: 'mineable/axe',
        dropItemId: 9502,
      },
      {
        id: 9002,
        name: 'twilightforest:glowflower',
        displayName: 'Glowflower',
        minStateId: 82400,
        maxStateId: 82400,
        defaultState: 82400,
        hardness: 0.0,
        diggable: true,
        boundingBox: 'empty',
        transparent: true,
      },
    ],
    items: [
      { id: 9501, name: 'farmersdelight:beef_stew', displayName: 'Beef Stew', stackSize: 16, food: { nutrition: 12, saturation: 14.4 } },
      { id: 9502, name: 'farmersdelight:tomato_crate', displayName: 'Tomato Crate', stackSize: 64 },
      { id: 9503, name: 'farmersdelight:tomato', displayName: 'Tomato', stackSize: 64, food: { nutrition: 2, saturation: 1.2 } },
      { id: 9504, name: 'twilightforest:fiery_helmet', displayName: 'Fiery Helmet', stackSize: 1, maxDurability: 300, armor: { slot: 'head', defense: 4, toughness: 1.5 } },
      { id: 9505, name: 'twilightforest:fiery_pickaxe', displayName: 'Fiery Pickaxe', stackSize: 1, maxDurability: 1024, tool: { kind: 'pickaxe', speed: 9.0, attackBonus: 4.0 } },
    ],
    entities: [
      { id: 9801, name: 'twilightforest:lich', displayName: 'Twilight Lich', category: 'monster', hostile: true, width: 1.1, height: 2.5 },
    ],
    craftingRecipes: [
      {
        id: 'farmersdelight:tomato_crate',
        type: 'shaped',
        resultId: 9502,
        result: 'farmersdelight:tomato_crate',
        count: 1,
        width: 3,
        height: 3,
        inShape: [
          [[9503], [9503], [9503]],
          [[9503], [9503], [9503]],
          [[9503], [9503], [9503]],
        ],
      },
    ],
    smeltingRecipes: [
      { id: 'twilightforest:fiery_ingot', station: 'furnace', inputs: ['twilightforest:raw_fiery'], output: 'twilightforest:fiery_ingot', outputId: 9599, cookingTime: 200 },
    ],
  };

  let snapshotHits = 0;
  const gzBytes = gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'));
  const srv = http.createServer((req, res) => {
    if (req.url === '/registry/summary') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hash: snapshot.hash, counts: snapshot.counts, mods: snapshot.mods }));
      return;
    }
    if (req.url === '/registry/snapshot') {
      snapshotHits++;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      res.end(gzBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'mc-modreg-'));
  try {
    // 1) First fetch downloads gzipped snapshot and saves cache
    const first = await fetchModdedRegistry({ host: '127.0.0.1', registryPort: port, cacheDir });
    assert.equal(first.source, 'http');
    assert.equal(first.fromCache, false);
    assert.equal(snapshotHits, 1);

    // 2) Second fetch with same hash hits disk cache (no /registry/snapshot download)
    const second = await fetchModdedRegistry({ host: '127.0.0.1', registryPort: port, cacheDir });
    assert.equal(second.source, 'cache');
    assert.equal(second.fromCache, true);
    assert.equal(snapshotHits, 1);

    // 3) Inject into a real prismarine-registry 1.21.1 instance BEFORE prismarine-block/item init
    const reg = prismarineRegistry('1.21.1');
    const bot = { registry: reg };
    const handle = applyModdedRegistry(bot, second.snapshot, { source: second.source, fromCache: true });
    assert.equal(handle.summary.loaded, true);
    assert.equal(handle.summary.counts.blocks, 2);
    assert.equal(handle.summary.counts.items, 5);
    assert.equal(handle.summary.counts.craftingRecipes, 1);
    assert.equal(handle.summary.counts.smeltingRecipes, 1);

    // Verify prismarine-block decodes solid & non-solid modded blocks with exact shapes
    const Block = prismarineBlock(reg);
    const crate = Block.fromStateId(82374, 0);
    assert.equal(crate.name, 'farmersdelight:tomato_crate');
    assert.equal(crate.boundingBox, 'block');
    assert.equal(crate.diggable, true);
    assert.deepEqual(crate.shapes, [[0, 0, 0, 1, 1, 1]]);
    const flower = Block.fromStateId(82400, 0);
    assert.equal(flower.name, 'twilightforest:glowflower');
    assert.equal(flower.boundingBox, 'empty');
    assert.deepEqual(flower.shapes, []);

    // Verify prismarine-item decodes modded items instead of "unknown"
    const Item = prismarineItem(reg);
    const stew = new Item(9501, 2);
    assert.equal(stew.name, 'farmersdelight:beef_stew');
    assert.equal(stew.displayName, 'Beef Stew');

    // Verify modded recipes injected into reg.recipes
    assert.ok(Array.isArray(reg.recipes[9502]) && reg.recipes[9502].length >= 1);

    // Verify dynamic metadata overlay feeds foods, armor, tools, hostiles, and smelting
    setDynamicModdedMetadata(handle);
    assert.ok(foodScore('farmersdelight:beef_stew') > 20);
    assert.ok(scoreEquipmentItem('twilightforest:fiery_helmet', 'helmet') >= 40);
    assert.ok(scoreEquipmentItem('twilightforest:fiery_pickaxe', 'pickaxe') >= 60);
    assert.equal(isHostileEntityName('twilightforest:lich'), true);
    const smRecs = smeltingRecipesFor('twilightforest:fiery_ingot');
    assert.equal(smRecs.length, 1);
    assert.deepEqual(smRecs[0].inputs, ['twilightforest:raw_fiery']);

    // Verify search helper
    const sr = handle.search({ mod: 'farmersdelight', query: 'tomato' });
    assert.equal(sr.blocks.length, 1);
    assert.equal(sr.items.length, 2);
    assert.equal(sr.craftingRecipes.length, 1);

    // Verify global prismarine-registry isolation (vanilla sessions stay clean!)
    const freshVanilla = prismarineRegistry('1.21.1');
    assert.equal(freshVanilla.blocksByStateId[82374], undefined);
    assert.equal(freshVanilla.items[9501], undefined);
  } finally {
    clearDynamicModdedMetadata();
    srv.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('shortcuts: _withLineOfSightRetry skips blocker tile, repositions to clear cardinal stand, and retries', async () => {
  const { agent, mockBackend, dir } = createMockAgent('mineflayer');
  const visited = [];
  let attempts = 0;
  mockBackend.state = async () => ({ inWorld: true, position: { x: -417.5, y: 81, z: 164.5 }, health: 20 });
  mockBackend.goto = async (args) => {
    visited.push({ x: args.x, y: args.y, z: args.z, allowBreak: args.allowBreak, allowPlace: args.allowPlace });
    return { ok: true, running: false, taskId: `los-${visited.length}` };
  };
  try {
    const res = await agent.skills._withLineOfSightRetry(
      mockBackend,
      { x: -419, y: 81, z: 163 },
      async () => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error('Target is occluded by chest at (-419,81,164)');
          err.details = { reason: 'LINE_OF_SIGHT_BLOCKED', blocker: { name: 'chest', x: -419, y: 81, z: 164 } };
          throw err;
        }
        return { ok: true, opened: true };
      },
    );
    assert.deepEqual(res, { ok: true, opened: true });
    assert.equal(attempts, 2);
    assert.equal(visited.length, 1);
    assert.equal(visited[0].allowBreak, false);
    assert.equal(visited[0].allowPlace, false);
    assert.notDeepEqual({ x: visited[0].x, z: visited[0].z }, { x: -419, z: 164 }, 'must skip the blocker column');

    // Non-LOS errors must rethrow immediately without attempting movement.
    visited.length = 0;
    await assert.rejects(
      () => agent.skills._withLineOfSightRetry(mockBackend, { x: -419, y: 81, z: 163 }, async () => {
        const err = new Error('Unrelated error');
        err.details = { reason: 'OTHER' };
        throw err;
      }),
      /Unrelated error/,
    );
    assert.equal(visited.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
