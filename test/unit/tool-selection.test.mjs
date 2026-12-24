import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import minecraftData from 'minecraft-data';
import Vec3 from 'vec3';

import { planDigTool } from '../../src/legacy/core/tool-selection.js';
import { digBlock } from '../../src/legacy/core/unified-mining.js';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { MineflayerNavigator } from '../../src/legacy/backends/mineflayer-nav.js';

const data = minecraftData('1.21.1');

function stack(name, extra = {}) {
  const def = data.itemsByName[name];
  assert.ok(def, `unknown test item ${name}`);
  return {
    name,
    type: def.id,
    count: 1,
    ...(def.maxDurability ? { maxDurability: def.maxDurability } : {}),
    ...extra,
  };
}

function makeSlots(entries, extra = []) {
  const slots = new Array(46).fill(null);
  for (const [slot, name, opts] of entries) slots[slot] = stack(name, { slot, ...(opts || {}) });
  for (const [slot, name] of extra) slots[slot] = stack(name, { slot });
  return slots;
}

/* --------------------------- pure selection rules ------------------------- */

test('planDigTool: dirt prefers shovel/bare hand and never equips a held stone_sword or pickaxe', () => {
  const block = data.blocksByName.dirt;
  const items = [stack('stone_sword'), stack('stone_pickaxe'), stack('wooden_pickaxe'), stack('dirt', { count: 8 })];
  for (const harvest of [false, true]) {
    const plan = planDigTool({
      block,
      inventory: { items, mainHand: { name: 'stone_sword' } },
      registry: data,
      harvest,
    });
    assert.equal(plan.selectedName, null, `dirt must be dug bare-handed when no shovel exists (harvest=${harvest})`);
    assert.equal(plan.needsEquip, false);
    assert.equal(plan.needsUnequip, true);
    assert.equal(plan.candidates.length, 0);
  }
  const withShovel = planDigTool({
    block,
    inventory: { items: [...items, stack('stone_shovel')], mainHand: { name: 'stone_sword' } },
    registry: data,
  });
  assert.equal(withShovel.selectedName, 'stone_shovel');
  assert.equal(withShovel.needsEquip, true);
});

test('planDigTool: stone selects the fastest pickaxe and ignores swords even when held', () => {
  const plan = planDigTool({
    block: data.blocksByName.stone,
    inventory: {
      items: [stack('stone_sword'), stack('wooden_pickaxe'), stack('stone_pickaxe')],
      mainHand: { name: 'stone_sword' },
    },
    registry: data,
    harvest: true,
  });
  assert.equal(plan.selectedName, 'stone_pickaxe');
  assert.equal(plan.needsEquip, true);
  assert.equal(plan.missingHarvestTool, false);
});

test('planDigTool: leaves use hoe/shears and wood uses axe; swords/pickaxes fall back to bare hand', () => {
  const leaves = data.blocksByName.oak_leaves;
  const swordAndPickaxes = [stack('stone_sword'), stack('stone_pickaxe'), stack('wooden_pickaxe')];
  const none = planDigTool({
    block: leaves,
    inventory: { items: swordAndPickaxes, mainHand: { name: 'stone_sword' } },
    registry: data,
    harvest: true,
  });
  assert.equal(none.selectedName, null);
  assert.equal(none.needsUnequip, true);

  const withHoe = planDigTool({
    block: leaves,
    inventory: { items: [...swordAndPickaxes, stack('wooden_hoe')], mainHand: { name: 'stone_sword' } },
    registry: data,
  });
  assert.equal(withHoe.selectedName, 'wooden_hoe');

  const withShears = planDigTool({
    block: leaves,
    inventory: { items: [...swordAndPickaxes, stack('shears')], mainHand: { name: 'stone_sword' } },
    registry: data,
  });
  assert.equal(withShears.selectedName, 'shears');

  const log = data.blocksByName.oak_log;
  const withAxe = planDigTool({
    block: log,
    inventory: {
      items: [stack('stone_pickaxe'), stack('stone_sword'), stack('stone_axe')],
      mainHand: { name: 'stone_sword' },
    },
    registry: data,
    harvest: true,
  });
  assert.equal(withAxe.selectedName, 'stone_axe');

  const noAxe = planDigTool({
    block: log,
    inventory: { items: [stack('wooden_pickaxe'), stack('stone_sword')], mainHand: { name: 'wooden_pickaxe' } },
    registry: data,
  });
  assert.equal(noAxe.selectedName, null);
  assert.equal(noAxe.needsUnequip, true);
});

test('planDigTool: a weapon is only a last resort when harvestTools explicitly requires it', () => {
  const cobweb = data.blocksByName.cobweb;
  const swordOnly = { items: [stack('stone_sword')], mainHand: { name: 'stone_sword' } };
  const harvest = planDigTool({ block: cobweb, inventory: swordOnly, registry: data, harvest: true });
  assert.equal(harvest.selectedName, 'stone_sword');
  assert.equal(harvest.needsEquip, false);
  assert.equal(harvest.missingHarvestTool, false);

  const clearance = planDigTool({ block: cobweb, inventory: swordOnly, registry: data, harvest: false });
  assert.equal(clearance.selectedName, null);
  assert.equal(clearance.needsUnequip, true);

  const preserved = planDigTool({
    block: cobweb,
    inventory: swordOnly,
    registry: data,
    harvest: false,
    preserveRequiredHeldWeapon: true,
  });
  assert.equal(preserved.selectedName, 'stone_sword');

  const withShears = planDigTool({
    block: cobweb,
    inventory: { items: [stack('stone_sword'), stack('shears')], mainHand: { name: 'stone_sword' } },
    registry: data,
    harvest: true,
  });
  assert.equal(withShears.selectedName, 'shears');
});

test('planDigTool: modded tool metadata and harvestTools are supported while weapon scores never win', () => {
  const registry = {
    itemsByName: {
      'demo:blade': { id: 1, name: 'demo:blade' },
      'demo:spade': { id: 2, name: 'demo:spade', maxDurability: 400 },
      'demo:pick': { id: 3, name: 'demo:pick', maxDurability: 500 },
      'demo:shears': { id: 4, name: 'demo:shears', maxDurability: 500 },
    },
    // The blade even appears with a high raw speed, but its tool kind is a
    // weapon; attackBonus/score metadata must not turn it into a digger.
    materials: { 'mineable/shovel': { 1: 99 } },
  };
  const moddedTools = {
    'demo:blade': { kind: 'sword', speed: 99, attackBonus: 100, score: 999 },
    'demo:spade': { kind: 'shovel', speed: 8, attackBonus: 2, score: 64 },
    'demo:pick': { kind: 'pickaxe', speed: 9, attackBonus: 2, score: 72 },
    'demo:shears': { kind: 'shears', speed: 5 },
  };
  const dirt = { name: 'dirt', material: 'mineable/shovel' };
  const plan = planDigTool({
    block: dirt,
    inventory: {
      items: [{ name: 'demo:blade', count: 1 }, { name: 'demo:spade', count: 1 }],
      mainHand: { name: 'demo:blade' },
    },
    registry,
    moddedTools,
  });
  assert.equal(plan.selectedName, 'demo:spade');

  const bladeOnly = planDigTool({
    block: dirt,
    inventory: { items: [{ name: 'demo:blade', count: 1 }], mainHand: { name: 'demo:blade' } },
    registry,
    moddedTools,
  });
  assert.equal(bladeOnly.selectedName, null);
  assert.equal(bladeOnly.needsUnequip, true);

  const wrongKind = planDigTool({
    block: dirt,
    inventory: {
      items: [{ name: 'demo:blade', count: 1 }, { name: 'demo:pick', count: 1 }],
      mainHand: { name: 'demo:blade' },
    },
    registry,
    moddedTools,
  });
  assert.equal(wrongKind.selectedName, null, 'a modded pickaxe must not be treated as a shovel');

  const wool = { name: 'wool', material: 'wool' };
  const woolPlan = planDigTool({
    block: wool,
    inventory: {
      items: [{ name: 'demo:blade', count: 1 }, { name: 'demo:shears', count: 1 }],
      mainHand: { name: 'demo:blade' },
    },
    registry,
    moddedTools,
  });
  assert.equal(woolPlan.selectedName, 'demo:shears');

  const moddedRock = { name: 'demo:rock', material: 'demo:material', harvestTools: { 3: true } };
  const rock = planDigTool({
    block: moddedRock,
    inventory: {
      items: [{ name: 'demo:blade', count: 1 }, { name: 'demo:pick', count: 1 }],
      mainHand: { name: 'demo:blade' },
    },
    registry,
    moddedTools,
    harvest: true,
  });
  assert.equal(rock.selectedName, 'demo:pick');
  assert.equal(rock.missingHarvestTool, false);
});

/* ----------------------------- unified digBlock --------------------------- */

function makeDigHarness({ slots, quick = 0, registry = data, equipResult = null }) {
  let quickBar = quick;
  let digHeld = null;
  const calls = [];
  const snapshot = () => {
    const hand = slots[36 + quickBar] || null;
    return {
      items: slots.filter(Boolean).map((it) => ({ ...it })),
      counts: Object.fromEntries(slots.filter(Boolean).map((it) => [it.name, it.count || 1])),
      mainHand: hand ? { name: hand.name, maxDurability: hand.maxDurability } : null,
      selectedSlot: quickBar,
    };
  };
  const nav = {
    _protected: () => false,
    config: { blocksToAvoidBreaking: [], autoTool: true },
    backend: {
      navigationRegistry: registry,
      inventory: async () => snapshot(),
      equip: async () => ({ ok: true }),
    },
    _control: async (task, op, args) => {
      calls.push({ op, ...args });
      if (op === 'equip') {
        if (equipResult !== null) return equipResult;
        const src = slots.findIndex((it) => it?.name === args.item);
        const dest = 36 + quickBar;
        if (src >= 0) {
          const prev = slots[dest] || null;
          slots[dest] = slots[src];
          slots[src] = prev;
          if (slots[dest]) slots[dest].slot = dest;
          if (slots[src]) slots[src].slot = src;
        }
        return { ok: true, item: args.item };
      }
      if (op === 'interact' && args.action === 'switch_hotbar') {
        quickBar = args.slot;
        const held = slots[36 + quickBar];
        return { ok: true, slot: quickBar, heldItem: held ? { name: held.name } : null };
      }
      if (op === 'interact' && args.action === 'dig_block') {
        digHeld = slots[36 + quickBar]?.name || null;
        return { ok: true, broken: true, held: digHeld };
      }
      return { ok: true };
    },
  };
  return {
    nav,
    slots,
    calls,
    get quickBar() { return quickBar; },
    get held() { return slots[36 + quickBar]?.name || null; },
    get digHeld() { return digHeld; },
  };
}

const digTask = () => ({ _deadline: Date.now() + 5000 });

test('digBlock: dirt while holding stone_sword switches to an empty hand slot before digging', async () => {
  const harness = makeDigHarness({
    slots: makeSlots([[36, 'stone_sword'], [37, 'stone_pickaxe'], [38, 'wooden_pickaxe'], [39, 'dirt']]),
  });
  const res = await digBlock(harness.nav, digTask(), { expectedName: 'dirt' });
  assert.equal(res.ok, true);
  assert.equal(harness.quickBar, 4, 'must move off the sword/pickaxes to the empty hotbar slot');
  assert.equal(harness.held, null);
  assert.equal(harness.digHeld, null);
  assert.deepEqual(harness.calls.map((c) => c.op === 'interact' ? c.action : c.op), ['switch_hotbar', 'dig_block']);
  assert.equal(harness.calls.some((c) => c.op === 'equip'), false);
});

test('digBlock: dirt with a shovel equips the shovel instead of keeping the held sword', async () => {
  const harness = makeDigHarness({ slots: makeSlots([[36, 'stone_sword'], [37, 'stone_shovel']]) });
  const res = await digBlock(harness.nav, digTask(), { expectedName: 'dirt' });
  assert.equal(res.ok, true);
  assert.equal(harness.held, 'stone_shovel');
  assert.equal(harness.digHeld, 'stone_shovel');
  assert.deepEqual(harness.calls.map((c) => c.op === 'interact' ? c.action : c.op), ['equip', 'dig_block']);
});

test('digBlock: stone while holding stone_sword equips the best pickaxe before digging', async () => {
  const harness = makeDigHarness({
    slots: makeSlots([[36, 'stone_sword'], [37, 'stone_pickaxe'], [38, 'wooden_pickaxe'], [39, 'dirt']]),
  });
  const res = await digBlock(harness.nav, digTask(), { expectedName: 'stone' });
  assert.equal(res.ok, true);
  assert.equal(harness.held, 'stone_pickaxe');
  assert.equal(harness.digHeld, 'stone_pickaxe');
  assert.deepEqual(harness.calls.map((c) => c.op === 'interact' ? c.action : c.op), ['equip', 'dig_block']);
});

test('digBlock: an already adequate held shovel is retained for clearance', async () => {
  const harness = makeDigHarness({ slots: makeSlots([[36, 'stone_shovel'], [37, 'stone_sword']]) });
  const res = await digBlock(harness.nav, digTask(), { expectedName: 'dirt' });
  assert.equal(res.ok, true);
  assert.equal(harness.held, 'stone_shovel');
  assert.deepEqual(harness.calls.map((c) => c.op === 'interact' ? c.action : c.op), ['dig_block']);
});

test('digBlock: refuses to dig dirt with a weapon when every hotbar slot is a durability tool', async () => {
  const entries = [];
  entries.push([36, 'stone_sword']);
  entries.push([37, 'stone_pickaxe']);
  entries.push([38, 'wooden_pickaxe']);
  for (let slot = 39; slot <= 44; slot++) entries.push([slot, 'stone_sword']);
  const harness = makeDigHarness({ slots: makeSlots(entries) });
  const res = await digBlock(harness.nav, digTask(), { expectedName: 'dirt' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'BARE_HAND_UNAVAILABLE');
  assert.equal(harness.calls.length, 0, 'no dig attempt may run while a blade is still held');
});

test('digBlock: an unconfirmed equip aborts before digging', async () => {
  const harness = makeDigHarness({
    slots: makeSlots([[36, 'stone_sword'], [37, 'stone_pickaxe'], [38, 'stone_shovel']]),
    equipResult: { ok: true, item: 'stone_sword' },
  });
  const res = await digBlock(harness.nav, digTask(), { expectedName: 'stone' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'EQUIP_NOT_CONFIRMED');
  assert.equal(harness.calls.some((c) => c.op === 'interact' && c.action === 'dig_block'), false);
});

/* ------------------------- MineflayerBackend handler ---------------------- */

function makeProtocolHarness({ entries, quick = 0, blockName = 'dirt', autoTool = true, equipNoop = false } = {}) {
  const backend = new MineflayerBackend({ config: {}, logger: { info() {}, warn() {}, debug() {} } });
  backend.connected = true;
  backend.inWorld = true;
  backend.nav = { config: { autoTool } };
  const slots = new Array(46).fill(null);
  for (const [slot, name, opts] of entries) slots[slot] = stack(name, { slot, ...(opts || {}) });
  let quickBar = quick;
  const blocks = new Map([['0,64,0', { name: blockName }]]);
  const digs = [];
  const switches = [];
  const equips = [];
  const bot = {
    registry: data,
    entity: { position: new Vec3(0.5, 64, 0.5), height: 1.62, yaw: 0, pitch: 0, onGround: true },
    username: 'TestBot',
    game: { gameMode: 'survival', dimension: 'overworld' },
    time: { timeOfDay: 1000 },
    inventory: {
      slots,
      items() { return slots.filter(Boolean); },
    },
    get quickBarSlot() { return quickBar; },
    get heldItem() { return slots[36 + quickBar] || null; },
    setQuickBarSlot(slot) {
      quickBar = slot;
      switches.push(slot);
    },
    async equip(item, destination = 'hand') {
      equips.push({ name: item?.name, destination });
      if (equipNoop) return;
      const src = slots.indexOf(item);
      const dest = 36 + quickBar;
      if (src >= 0 && src !== dest) {
        const prev = slots[dest] || null;
        slots[dest] = item;
        slots[src] = prev;
        slots[dest].slot = dest;
        if (slots[src]) slots[src].slot = src;
      }
    },
    updateHeldItem() {},
    blockAt(pos) {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      const live = blocks.get(key);
      const def = live ? data.blocksByName[live.name] : null;
      return {
        name: live?.name || 'air',
        material: def?.material,
        harvestTools: def?.harvestTools ? { ...def.harvestTools } : undefined,
        hardness: def?.hardness,
        boundingBox: live ? 'block' : 'empty',
        diggable: Boolean(live),
        position: new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
      };
    },
    async dig(block) {
      digs.push({ block: block.name, held: bot.heldItem?.name || null });
      blocks.delete(`${block.position.x},${block.position.y},${block.position.z}`);
    },
    async waitForTicks() {},
  };
  backend.bot = bot;
  backend._checkLineOfSight = () => true;
  backend._waitTicks = async () => {};
  return {
    backend,
    bot,
    slots,
    blocks,
    digs,
    switches,
    equips,
    get quickBar() { return quickBar; },
  };
}

test('protocol interact dig_block: dirt with held stone_sword and no shovel digs bare-handed', async () => {
  const h = makeProtocolHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_pickaxe'], [38, 'wooden_pickaxe'], [39, 'dirt']],
    blockName: 'dirt',
  });
  const res = await h.backend.interact({ action: 'dig_block', x: 0, y: 64, z: 0 });
  assert.equal(res.broken, true);
  assert.equal(h.quickBar, 4);
  assert.equal(h.digs.at(-1).held, null);
  assert.deepEqual(h.equips, []);
});

test('protocol interact dig_block: dirt with stone_shovel equips the shovel automatically', async () => {
  const h = makeProtocolHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_shovel']],
    blockName: 'dirt',
  });
  const res = await h.backend.interact({ action: 'dig_block', x: 0, y: 64, z: 0 });
  assert.equal(res.broken, true);
  assert.deepEqual(h.equips.map((e) => e.name), ['stone_shovel']);
  assert.equal(h.digs.at(-1).held, 'stone_shovel');
});

test('protocol interact dig_block: stone while holding stone_sword uses the held stone_pickaxe', async () => {
  const h = makeProtocolHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_pickaxe'], [38, 'wooden_pickaxe']],
    blockName: 'stone',
  });
  const res = await h.backend.interact({ action: 'dig_block', x: 0, y: 64, z: 0 });
  assert.equal(res.broken, true);
  assert.deepEqual(h.equips.map((e) => e.name), ['stone_pickaxe']);
  assert.equal(h.digs.at(-1).held, 'stone_pickaxe');
});

test('protocol interact dig_block: refuses with BARE_HAND_UNAVAILABLE when all hotbar slots hold tools', async () => {
  const entries = [];
  for (let slot = 36; slot <= 44; slot++) entries.push([slot, 'stone_sword']);
  const h = makeProtocolHarness({ entries, blockName: 'dirt' });
  await assert.rejects(
    h.backend.interact({ action: 'dig_block', x: 0, y: 64, z: 0 }),
    (err) => err.code === 'ACTION_FAILED' && err.details?.reason === 'BARE_HAND_UNAVAILABLE',
  );
  assert.equal(h.digs.length, 0);
  assert.equal(h.bot.heldItem.name, 'stone_sword');
});

test('protocol interact dig_block: manual autoTool=false preserves the explicitly held item', async () => {
  const h = makeProtocolHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_shovel']],
    blockName: 'dirt',
    autoTool: false,
  });
  const res = await h.backend.interact({ action: 'dig_block', x: 0, y: 64, z: 0 });
  assert.equal(res.broken, true);
  assert.equal(h.digs.at(-1).held, 'stone_sword');
  assert.equal(h.equips.length, 0);
  assert.equal(h.switches.length, 0);
});

test('protocol interact dig_block: a non-updating equip is rejected before bot.dig', async () => {
  const h = makeProtocolHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_pickaxe']],
    blockName: 'stone',
    equipNoop: true,
  });
  await assert.rejects(
    h.backend.interact({ action: 'dig_block', x: 0, y: 64, z: 0 }),
    (err) => err.code === 'ACTION_FAILED' && err.details?.reason === 'EQUIP_NOT_CONFIRMED',
  );
  assert.equal(h.digs.length, 0);
  assert.equal(h.bot.heldItem.name, 'stone_sword');
});

/* ----------------------- legacy MineflayerNavigator ----------------------- */

function makeLegacyHarness({ entries, quick = 0, blockName = 'dirt' } = {}) {
  const slots = new Array(46).fill(null);
  for (const [slot, name, opts] of entries) slots[slot] = stack(name, { slot, ...(opts || {}) });
  let quickBar = quick;
  const world = new Map([
    ['0,64,0', {
      name: blockName,
      boundingBox: 'block',
      diggable: true,
    }],
  ]);
  const digs = [];
  const bot = new EventEmitter();
  Object.assign(bot, {
    registry: data,
    entity: { position: new Vec3(0.5, 64, 1.5), height: 1.62, yaw: 0, pitch: 0 },
    inventory: { slots, items() { return slots.filter(Boolean); } },
    setQuickBarSlot(slot) { quickBar = slot; },
    blockAt(pos) {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      const live = world.get(key);
      const def = live ? data.blocksByName[live.name] : null;
      return {
        name: live?.name || 'air',
        material: def?.material,
        harvestTools: def?.harvestTools ? { ...def.harvestTools } : undefined,
        hardness: def?.hardness,
        boundingBox: live ? 'block' : 'empty',
        diggable: Boolean(live),
        position: new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
      };
    },
    async equip(item) {
      const src = slots.indexOf(item);
      const dest = 36 + quickBar;
      if (src >= 0 && src !== dest) {
        const prev = slots[dest] || null;
        slots[dest] = item;
        slots[src] = prev;
        if (slots[dest]) slots[dest].slot = dest;
        if (slots[src]) slots[src].slot = src;
      }
    },
    async dig(block) {
      digs.push({ block: block.name, held: bot.heldItem?.name || null });
      world.delete(`${block.position.x},${block.position.y},${block.position.z}`);
    },
  });
  Object.defineProperty(bot, 'quickBarSlot', { get: () => quickBar, enumerable: true });
  Object.defineProperty(bot, 'heldItem', { get: () => slots[36 + quickBar] || null, enumerable: true });
  const nav = Object.create(MineflayerNavigator.prototype);
  nav.bot = bot;
  nav.logger = { info() {}, warn() {}, debug() {} };
  nav.config = {};
  nav.worldMemory = null;
  nav.navConfig = {
    allowBreak: true,
    autoTool: true,
    blocksToAvoidBreaking: [],
    protectBuilds: false,
    protectRoutes: false,
    avoidHazards: false,
    dontMineUnderFallingBlock: false,
  };
  return { nav, bot, slots, digs, get quickBar() { return quickBar; } };
}

test('MineflayerNavigator._bestTool: dirt never returns stone_sword or pickaxes; stone returns the best pickaxe', () => {
  const dirt = makeLegacyHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_pickaxe'], [38, 'wooden_pickaxe']],
    blockName: 'dirt',
  });
  assert.equal(dirt.nav._bestTool(data.blocksByName.dirt), null);
  const withShovel = makeLegacyHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_shovel']],
    blockName: 'dirt',
  });
  assert.equal(withShovel.nav._bestTool(data.blocksByName.dirt)?.name, 'stone_shovel');
  const stone = makeLegacyHarness({
    entries: [[36, 'stone_sword'], [37, 'wooden_pickaxe'], [38, 'stone_pickaxe']],
    blockName: 'stone',
  });
  assert.equal(stone.nav._bestTool(data.blocksByName.stone)?.name, 'stone_pickaxe');
  const leaves = makeLegacyHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_pickaxe']],
    blockName: 'oak_leaves',
  });
  assert.equal(leaves.nav._bestTool(data.blocksByName.oak_leaves), null);
});

test('MineflayerNavigator._breakBlock: dirt with held stone_sword switches to an empty hotbar slot and digs bare-handed', async () => {
  const h = makeLegacyHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_pickaxe'], [38, 'wooden_pickaxe'], [39, 'dirt']],
    blockName: 'dirt',
  });
  const res = await h.nav._breakBlock(null, new Vec3(0, 64, 0));
  assert.equal(res.broken, true);
  assert.equal(res.tool, 'bare_hand');
  assert.equal(h.quickBar, 4);
  assert.equal(h.digs.at(-1).held, null);
});

test('MineflayerNavigator._digRouteCell: dirt route clearing does not dig with a held sword', async () => {
  const h = makeLegacyHarness({
    entries: [[36, 'stone_sword'], [37, 'stone_pickaxe'], [38, 'wooden_pickaxe']],
    blockName: 'dirt',
  });
  const res = await h.nav._digRouteCell({ x: 0, y: 64, z: 0 }, null);
  assert.equal(res.ok, true);
  assert.equal(h.quickBar, 3);
  assert.equal(h.digs.at(-1).held, null);
});
