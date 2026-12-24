import test from 'node:test';
import assert from 'node:assert/strict';
import { surveyLoadedBlocks } from '../../src/legacy/backends/block-search.js';
import { validateToolArgs } from '../../src/legacy/tools/registry.js';
import Vec3 from 'vec3';

test('extended surveys report incomplete coverage without loading missing chunks', async () => {
  const options = { action: 'find_blocks', blocks: ['demo:ore'], radius: 160 };
  validateToolArgs('mc_world', options);
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    registry: { blocksByStateId: [{ id: 0 }, { id: 22 }] },
    world: { getColumn: (x, z) => x === -8 && !z ? { minY: 64, sections: [
      { palette: [0,1], get: p => Number(!p.x && !p.y && !p.z) },
    ] } : null },
  };
  const r = await surveyLoadedBlocks(bot, [22], 160, 4, { exactTotal: true });
  assert.deepEqual(r.positions, [new Vec3(-128, 64, 0)]);
  assert.equal(r.coverage.loaded, 1);
  assert.equal(r.coverage.complete, false);
  assert.ok(r.coverage.requested > 100);
});

import { COMPASS_DIRECTIONS, chooseUnvisitedHeading, resolveHeadingYaw, survey } from '../../src/legacy/core/survey.js';
import { UnifiedNavigator } from '../../src/legacy/core/unified-navigator.js';
import { WorldMemory } from '../../src/legacy/core/world-memory.js';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('16-wind compass directions and explicit yaw map consistently for survey and navigation', async () => {
  assert.equal(COMPASS_DIRECTIONS.length, 16);
  assert.equal(resolveHeadingYaw('south'), 0);
  assert.equal(resolveHeadingYaw('west'), 90);
  assert.equal(resolveHeadingYaw('north'), 180);
  assert.equal(resolveHeadingYaw('east'), -90);
  assert.equal(resolveHeadingYaw('northwest'), 135);
  assert.equal(resolveHeadingYaw('nw'), 135);
  assert.equal(resolveHeadingYaw('south-southeast'), -22.5);
  assert.equal(resolveHeadingYaw('south', -135, 0), -135);
  validateToolArgs('mc_nav_action', { action: 'explore', direction: 'north-northwest', blocks: ['mod:ore'], allowNight: true });

  const goals = [];
  const position = { x: 0, y: 70, z: 0 };
  const nav = {
    _checkpoint() {},
    // food: null must not trigger LOW_FOOD, and allowNight: true allows night survey
    _state: () => ({ position, health: 20, food: null, time: { isDay: false } }),
    _safety: () => ({}),
    backend: { findBlocks: async () => ({ blocks: goals.length ? [{ name: 'mod:ore' }] : [] }) },
    _runToGoal: async (_task, goal) => {
      goals.push(goal);
      position.x = goal.x;
      position.z = goal.z;
      return { ok: true };
    },
  };
  const r = await survey(nav, { args: { direction: 'northwest', distance: 20, blocks: ['mod:ore'], allowNight: true } });
  assert.equal(r.reason, 'FOUND');
  assert.equal(goals.length, 1);
  // Northwest is (-X, -Z)
  assert.ok(goals[0].x < -3 && goals[0].z < -3);
});

test('survey detours without edits and stops immediately after an actual sighting', async () => {
  const args = { action: 'explore', direction: 'south', blocks: ['mod:ore'], radius: 160 };
  validateToolArgs('mc_nav_action', args);
  let calls = 0;
  const position = { x: 0, y: 70, z: 0 };
  const nav = {
    _checkpoint() {}, _state: () => ({ position, health: 20, food: 18, time: { isDay: true } }),
    _safety: () => ({}),
    backend: { findBlocks: async () => ({ blocks: calls === 2 ? [{ name: 'mod:ore' }] : [] }) },
    _runToGoal: async (task, goal, options) => {
      assert.equal(options.allowBreak, false);
      assert.equal(options.allowPlace, false);
      if (++calls === 1) return { ok: false, reason: 'NO_PATH' };
      position.z += 5;
      assert.notEqual(Math.round(goal.x), 0);
      return { ok: true };
    },
  };
  const r = await survey(nav, { args });
  assert.equal(r.reason, 'FOUND');
  assert.equal(calls, 2);
  nav._state = () => ({ position, health: 20, food: 18, time: { isDay: false } });
  calls = 0;
  assert.equal((await survey(nav, { args })).reason, 'NIGHTFALL');
  assert.equal(calls, 0);
  const backend = { state: () => ({ position, inWorld: true, health: 20, food: 18 }), findBlocks: async () => ({ blocks: [{ name: 'mod:ore' }] }) };
  const live = new UnifiedNavigator({ backend, config: {} });
  const result = await live.navAction(args);
  assert.equal(result.state, 'completed');
  assert.equal(result.found[0].name, 'mod:ore');
});

test('a partially visible mining face requires the target itself as first ray hit', async () => {
  const { MineflayerBackend } = await import('../../src/legacy/backends/mineflayer.js');
  const target = new Vec3(-427, 62, 629);
  const me = { _checkLineOfSight() { throw Object.assign(Error('blocked'), { details: { reason: 'LINE_OF_SIGHT_BLOCKED' } }); } };
  const bot = { entity: { position: new Vec3(-426.5,60,630.31) }, world: {
    raycast: (eye, direction, reach) => ({ position: reach < 1 && direction.z < 0 ? target : target.offset(0,-1,0) }),
  } };
  const face = () => MineflayerBackend.prototype._digFace.call(me, bot, target);
  assert.deepEqual(face(), new Vec3(0,0,1));
  bot.world.raycast = () => ({ position: target.offset(0,-1,0) });
  assert.throws(face, /blocked/);
});

test('a sufficient tool in mainHand is retained for clearance, then upgraded for harvesting', async () => {
  const { digBlock } = await import('../../src/legacy/core/unified-mining.js');
  const calls = [];
  const nav = {
    _protected: () => false,
    config: { blocksToAvoidBreaking: [], autoTool: true },
    backend: {
      navigationRegistry: {
        blocksByName: { rock: { material: 'solid', harvestTools: { 1: true, 2: true } } },
        itemsByName: { basic: { id: 1, name: 'basic' }, rare: { id: 2, name: 'rare' } },
        materials: { solid: { 1: 4, 2: 6 } },
      },
      inventory: () => ({ mainHand: { name: 'basic' }, counts: { basic: 1, rare: 1 } }),
      equip() {},
    },
    _control: async (task, op, args) => { calls.push(args.item || args.action); return { ok: true }; },
  };
  const task = { _deadline: Date.now() + 5000 };
  await digBlock(nav, task, { expectedName: 'rock' });
  await digBlock(nav, task, { name: 'rock' }, { harvest: true });
  assert.deepEqual(calls, ['dig_block', 'rare', 'dig_block']);
});

test('drop observations decode item metadata and distinguish adjacent tools from dropped stacks', async () => {
  const { MineflayerBackend } = await import('../../src/legacy/backends/mineflayer.js');
  const position = new Vec3(1,64,2);
  const raw = { 8: { itemId: 2800, itemCount: 4 } };
  const bot = { entity: { position }, registry: { items: { 2800: { name: 'demo:crystal' } } },
    entities: [
      { id: 1, name: 'item', metadata: raw, position },
      { id: 2, name: 'item', getDroppedItem: () => ({ name: 'coal', count: 3 }), position },
      { id: 3, name: 'villager', metadata: raw, position },
    ] };
  const { entities } = MineflayerBackend.prototype._listEntities.call({ _requireInWorld: () => bot }, 6);
  assert.equal(entities[0].itemName, 'demo:crystal');
  assert.equal(entities[0].itemCount, 4);
  assert.equal(entities[1].itemName, 'coal');
  assert.equal(entities[2].itemName, undefined);
});

test('survey remembers explored 32x32 sectors and automatically picks an unvisited heading', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-survey-mem-'));
  try {
    const wm = new WorldMemory(path.join(dir, 'world-memory.json'));
    const scope = { serverKey: 'test-srv', worldId: 'w1', dimension: 'minecraft:overworld' };
    // Mark south (+Z) sectors as already explored
    wm.recordSurveySector({ scope, pos: { x: 0, y: 70, z: 24 } });
    wm.recordSurveySector({ scope, pos: { x: 0, y: 70, z: 48 } });
    const pick = chooseUnvisitedHeading({ x: 0, z: 0 }, 48, wm.listSurveySectors({ scope }), 0);
    assert.notEqual(pick.direction, 'south');
    assert.ok(pick.suggestedNextDirections.length >= 1);

    const goals = [];
    const position = { x: 0, y: 70, z: 0 };
    const nav = {
      worldMemory: wm,
      _routeScope: () => scope,
      _checkpoint() {},
      _state: () => ({ position, yawDeg: 0, health: 20, food: 18, time: { isDay: true } }),
      _safety: () => ({}),
      backend: { findBlocks: async () => ({ blocks: [] }) },
      _runToGoal: async (_task, goal) => {
        goals.push(goal);
        position.x = goal.x;
        position.z = goal.z;
        return { ok: true };
      },
    };
    const res = await survey(nav, { args: { distance: 20, blocks: ['mod:ore'] } });
    assert.equal(res.reason, 'NOT_FOUND');
    assert.notEqual(res.heading, 'south');
    assert.equal(res.mode, 'foot');
    assert.ok(Array.isArray(res.suggestedNextDirections) && res.suggestedNextDirections.length >= 1);
    assert.ok(wm.listSurveySectors({ scope }).length >= 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('survey cruises by boat when riding a water vehicle instead of terrestrial A*', async () => {
  const position = { x: 0, y: 62, z: 0 };
  let moveCalls = 0;
  let footCalls = 0;
  const nav = {
    _checkpoint() {},
    _state: () => ({ position, yawDeg: 0, health: 20, food: 20, time: { isDay: true }, vehicle: { id: 7, name: 'oak_boat' } }),
    _safety: () => ({}),
    backend: { findBlocks: async () => ({ blocks: moveCalls >= 2 ? [{ name: 'ae2:sky_stone_block', x: 0, y: 62, z: 20 }] : [] }) },
    _control: async (_task, op, args) => {
      if (op === 'move') {
        assert.equal(args.allowWater, true);
        moveCalls++;
        position.z += 6;
      }
      return { ok: true, state: { position: { ...position }, vehicle: { id: 7, name: 'oak_boat' } } };
    },
    _runToGoal: async () => { footCalls++; return { ok: true }; },
  };
  const res = await survey(nav, { args: { direction: 'south', distance: 30, blocks: ['ae2:sky_stone_block'] } });
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'FOUND');
  assert.equal(res.mode, 'boat');
  assert.equal(footCalls, 0);
  assert.equal(moveCalls, 2);
});
