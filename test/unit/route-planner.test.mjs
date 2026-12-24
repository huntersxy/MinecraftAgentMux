import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorldMemory } from '../../src/legacy/core/world-memory.js';
import { planAccessRoute, validateRoutePlan, routePreserveKeys } from '../../src/legacy/core/route-planner.js';
import { executeRoutePlan } from '../../src/legacy/core/route-executor.js';

function flatWorld({ top = 64, floor = 50 } = {}) {
  const blocks = new Map();
  for (let x = -16; x <= 16; x++) {
    for (let z = -16; z <= 16; z++) {
      for (let y = floor; y < top; y++) {
        blocks.set(`${x},${y},${z}`, { name: 'stone', boundingBox: 'block', solid: true });
      }
      blocks.set(`${x},${top},${z}`, { name: 'grass_block', boundingBox: 'block', solid: true });
    }
  }
  return blocks;
}

function blockReader(blocks) {
  return (x, y, z) => blocks.get(`${x},${y},${z}`) || { name: 'air', isAir: true, boundingBox: 'empty', solid: false };
}

function airBlock() {
  return { name: 'air', isAir: true, boundingBox: 'empty', solid: false };
}

function friendlyBlock(pos, blocks) {
  return { ...(blocks.get(`${pos.x},${pos.y},${pos.z}`) || airBlock()), x: pos.x, y: pos.y, z: pos.z };
}

test('ramp route forms a 45-degree, 3-high, reversible staircase with preserved floors', () => {
  const blocks = flatWorld();
  const plan = planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: null,
    depth: 8,
    shape: 'ramp',
    width: 1,
    headroom: 3,
    direction: 'east',
    blockAt: blockReader(blocks),
    isProtected: () => false,
  });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.shape, 'ramp');
  assert.equal(plan.steps.length, 8);
  assert.equal(plan.depth, 8);
  assert.equal(validateRoutePlan(plan).ok, true);
  for (let i = 0; i < plan.steps.length; i++) {
    const stand = plan.steps[i].stand;
    assert.deepEqual(stand, { x: i + 1, y: 64 - i, z: 0 });
    assert.equal(plan.steps[i].clear.length, 3);
    assert.equal(plan.steps[i].carve.length >= 1, true);
  }
  // Every planned floor remains intact and no floor is in the carve set.
  const preserve = routePreserveKeys(plan);
  for (const step of plan.steps) {
    for (const floor of step.preserve) {
      assert.equal(preserve.has(`${floor.x},${floor.y},${floor.z}`), true);
      assert.equal(step.carve.some((c) => c.x === floor.x && c.y === floor.y && c.z === floor.z), false);
      assert.equal(blocks.get(`${floor.x},${floor.y},${floor.z}`)?.name, 'stone');
    }
    // Reverse traversal is a sequence of one-block rises and horizontal steps.
    for (let i = 1; i < plan.steps.length; i++) {
      const a = plan.steps[i - 1].stand;
      const b = plan.steps[i].stand;
      assert.equal(Math.abs(a.x - b.x) + Math.abs(a.z - b.z), 1);
      assert.ok(Math.abs(a.y - b.y) <= 1);
    }
  }
  assert.equal(plan.steps.every((s) => {
    const cols = new Map();
    for (const c of s.clear) cols.set(`${c.x},${c.z}`, Math.min(cols.get(`${c.x},${c.z}`) ?? c.y, c.y));
    return [...cols.values()].every((y) => y === s.stand.y);
  }), true, 'no vertical-only tread exists');
});

test('spiral route uses a 3x3 ring around a preserved centre pillar and is walkable both ways', () => {
  const blocks = flatWorld();
  const plan = planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: null,
    depth: 9,
    shape: 'spiral',
    blockAt: blockReader(blocks),
    isProtected: () => false,
  });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.shape, 'spiral');
  assert.equal(plan.steps.length, 9);
  assert.equal(validateRoutePlan(plan).ok, true);
  const xs = new Set(plan.steps.map((s) => s.stand.x));
  const zs = new Set(plan.steps.map((s) => s.stand.z));
  assert.equal(xs.size <= 3, true);
  assert.equal(zs.size <= 3, true);
  const pillars = new Set(plan.steps.flatMap((s) => s.preserve).filter((p) => p.x === plan.entrance.x - 1 && p.z === plan.entrance.z).map((p) => `${p.x},${p.y},${p.z}`));
  assert.equal(pillars.size > 0, true, 'central pillar cells are preserved');
  for (const step of plan.steps) {
    assert.equal(step.carve.some((c) => c.x === plan.entrance.x - 1 && c.z === plan.entrance.z), false, 'centre pillar is never carved');
    assert.ok(step.clear.length >= 2);
  }
  for (let i = 1; i < plan.steps.length; i++) {
    const a = plan.steps[i - 1].stand;
    const b = plan.steps[i].stand;
    assert.equal(Math.abs(a.x - b.x) + Math.abs(a.z - b.z), 1, 'consecutive ring cells share an edge');
    assert.ok(Math.abs(a.y - b.y) <= 1);
  }
});

test('auto planner always returns a valid ramp/spiral/corridor and never a vertical pit', () => {
  const blocks = flatWorld();
  for (const target of [
    { x: 0, y: 55, z: 3 },
    { x: 5, y: 60, z: -2 },
    { x: 2, y: 64, z: 4 },
  ]) {
    const plan = planAccessRoute({
      entrance: { x: 0, y: 65, z: 0 },
      target,
      shape: 'auto',
      blockAt: blockReader(blocks),
      isProtected: () => false,
    });
    assert.equal(plan.ok, true, `${JSON.stringify(target)}: ${plan.reason}`);
    assert.equal(['ramp', 'spiral', 'corridor'].includes(plan.shape), true);
    assert.equal(validateRoutePlan(plan).ok, true);
    for (const step of plan.steps) {
      const prev = step === plan.steps[0] ? plan.entrance : plan.steps[plan.steps.indexOf(step) - 1].stand;
      assert.equal(Math.abs(step.stand.x - prev.x) + Math.abs(step.stand.z - prev.z), 1);
      assert.ok(step.stand.y <= prev.y, 'mining access only descends or stays level');
    }
  }
});

test('route planner rejects hazards, missing support, protected zones, falling blocks and unknown cells', () => {
  const base = flatWorld();
  const cases = [
    ['fluid nearby', (map) => { map.set('1,64,1', { name: 'lava', boundingBox: 'empty', solid: false }); }, { shape: 'ramp', direction: 'east', depth: 3 }],
    ['falling ceiling', (map) => { for (let x = 1; x <= 4; x++) map.set(`${x},67,0`, { name: 'gravel', boundingBox: 'block', solid: true }); }, { shape: 'ramp', direction: 'east', depth: 3 }],
    ['missing floor', (map) => { map.delete('1,63,0'); }, { shape: 'ramp', direction: 'east', depth: 3 }],
  ];
  for (const [label, mutate, opts] of cases) {
    const map = new Map(base);
    mutate(map);
    const result = planAccessRoute({
      entrance: { x: 0, y: 65, z: 0 },
      target: null,
      shape: 'ramp', width: 1, headroom: 3,
      blockAt: blockReader(map), isProtected: () => false, ...opts,
    });
    assert.equal(result.ok, false, label);
  }
  const protectedRes = planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 }, target: null, depth: 2, shape: 'ramp', direction: 'east',
    blockAt: blockReader(base), isProtected: (p) => p.x === 1 && p.y === 64,
  });
  assert.equal(protectedRes.ok, false, 'protected carve cell rejects route');
  const unknownRes = planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 }, target: null, depth: 2, shape: 'ramp', direction: 'east',
    blockAt: (x, y, z) => blocksOrUnknown(base, x, y, z), isProtected: () => false,
  });
  assert.equal(unknownRes.ok, false, 'unknown/unloaded cells are never treated as air');
});

function blocksOrUnknown(map, x, y, z) {
  if (x === 1 && y === 64) return null;
  return map.get(`${x},${y},${z}`) || null;
}

test('stand-mode route reaches the exact target cell and corridor stays on one level', () => {
  const blocks = flatWorld();
  const plan = planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: { x: 6, y: 62, z: 2 },
    shape: 'auto',
    targetMode: 'stand',
    blockAt: blockReader(blocks),
    isProtected: () => false,
  });
  assert.equal(plan.ok, true, plan.reason);
  assert.deepEqual(plan.exit, { x: 6, y: 62, z: 2 });
  assert.equal(validateRoutePlan(plan).ok, true);
});

test('structured executor digs only planned cells, preserves floors, checkpoints and resumes safely', async () => {
  const blocks = flatWorld();
  const plan = planAccessRoute({
    entrance: { x: 4, y: 65, z: 4 },
    target: null,
    depth: 6,
    shape: 'ramp',
    direction: 'east',
    width: 1,
    blockAt: blockReader(blocks),
    isProtected: () => false,
  });
  assert.equal(plan.ok, true, plan.reason);
  const preserveBefore = new Map(plan.preserveCells.map((p) => [`${p.x},${p.y},${p.z}`, blocks.get(`${p.x},${p.y},${p.z}`)]));
  let stand = { ...plan.entrance };
  const dug = [];
  const adapter = {
    async getStand() { return { ...stand }; },
    async readBlocks(positions) { return positions.map((p) => friendlyBlock(p, blocks)); },
    async dig(cell) {
      const k = `${cell.x},${cell.y},${cell.z}`;
      const live = blocks.get(k);
      if (!live || live.name === 'air') return { ok: true, broken: false };
      assert.equal(cell.expectedName, live.name, 'executor must preserve expected material for auto-tool');
      dug.push({ ...cell, name: live.name });
      blocks.delete(k);
      return { ok: true, broken: true, blockBefore: live.name };
    },
    async walkTo(next) { stand = { ...next }; return { ok: true }; },
    async isCancelled() { return false; },
  };
  const result = await executeRoutePlan({ plan, adapter });
  assert.equal(result.ok, true);
  assert.equal(result.exitOpen, true);
  assert.equal(result.completed, plan.steps.length);
  const plannedKeys = new Set(plan.carveCells.map((p) => `${p.x},${p.y},${p.z}`));
  assert.equal(dug.length, plannedKeys.size);
  assert.equal(dug.every((c) => plannedKeys.has(`${c.x},${c.y},${c.z}`)), true);
  assert.deepEqual(stand, plan.exit);
  for (const [key, original] of preserveBefore) {
    const live = blocks.get(key);
    if (live) {
      assert.equal(live.name, 'stone', `preserved floor at ${key} was not removed`);
      assert.equal(live, original);
    } else {
      // Air cells in preserveCells are only the optional centre pillar cells of
      // a spiral plan; ramp plans must leave every floor block in place.
      assert.fail(`preserved cell ${key} disappeared`);
    }
  }

  // Cancel after the first tread via a fresh plan: the prefix must remain open.
  const plan2 = planAccessRoute({ entrance: { x: 4, y: 65, z: 4 }, target: null, depth: 4, shape: 'ramp', direction: 'east', blockAt: blockReader(blocks), isProtected: () => false });
  const stand2 = { ...plan2.entrance };
  let moves = 0;
  const adapter2 = {
    async getStand() { return { ...stand2 }; },
    async readBlocks(positions) { return positions.map((p) => friendlyBlock(p, blocks)); },
    async dig(cell) { blocks.delete(`${cell.x},${cell.y},${cell.z}`); return { ok: true, broken: true, blockBefore: cell.expectedName }; },
    async walkTo(next) { moves++; stand2.x = next.x; stand2.y = next.y; stand2.z = next.z; return { ok: true }; },
    async isCancelled() { return moves >= 1; },
  };
  const cancelled = await executeRoutePlan({ plan: plan2, adapter: adapter2 });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reason, 'CANCELLED');
  assert.equal(cancelled.completed, 1);
  assert.equal(cancelled.exitOpen, true);
  assert.deepEqual(stand2, plan2.steps[0].stand);
});

test('WorldMemory persists routes, protects floors/corridors and supports progress updates', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-route-memory-'));
  try {
    const memory = new WorldMemory(path.join(dir, 'memory.json'));
    const scope = { serverKey: 'test:25565', dimension: 'overworld' };
    const route = {
      id: 'route-test-1', shape: 'ramp', entrance: { x: 0, y: 65, z: 0 }, exit: { x: 4, y: 61, z: 0 },
      targetLevel: 61, headroom: 3, completedSteps: 1, status: 'partial',
      steps: [{ stand: { x: 1, y: 64, z: 0 }, preserve: [{ x: 1, y: 63, z: 0 }] }],
      stands: [{ x: 0, y: 65, z: 0 }, { x: 1, y: 64, z: 0 }],
      preserveCells: [{ x: 1, y: 63, z: 0 }],
    };
    memory.rememberRoute({ scope, route });
    const found = memory.findRoutes({ scope, near: { x: 0, y: 65, z: 0 } });
    assert.equal(found.length, 1);
    assert.equal(found[0].id, route.id);
    assert.equal(memory.isProtectedByRoute({ scope, pos: { x: 1, y: 63, z: 0 } }).protected, true);
    assert.equal(memory.isProtectedByRoute({ scope, pos: { x: 1, y: 64, z: 0 } }).protected, true, 'corridor headroom protected');
    assert.equal(memory.isProtectedByRoute({ scope, pos: { x: 2, y: 64, z: 0 } }).protected, false);
    const updated = memory.updateRouteProgress({ scope, id: route.id, patch: { completedSteps: 1, status: 'partial' } });
    assert.equal(updated.completedSteps, 1);
    assert.equal(memory.findRoutes({ scope, status: 'partial' }).length, 1);
    const removed = memory.forgetRoute({ scope, id: route.id });
    assert.equal(removed.removed, true);
    assert.equal(memory.findRoutes({ scope }).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mining ramps keep target and helper-linked veins out of treads and supports', () => {
  const blocks = flatWorld();
  const entrance = { x: 0, y: 65, z: 0 };
  const target = { x: 0, y: 60, z: 5 };
  blocks.set('0,60,5', { name: 'demo:ore', solid: true });
  const options = { entrance, target, shape: 'ramp', direction: 'south', blockAt: blockReader(blocks) };
  const direct = planAccessRoute(options);
  assert.equal(direct.ok, false);
  assert.equal(direct.rejections[0].reason, 'WOULD_CARVE_HARVEST_TARGET');
  const alternate = planAccessRoute({ ...options, direction: 'east' });
  assert.equal(alternate.ok, true);
  blocks.set('1,63,0', { name: 'demo:ore', solid: true });
  const risky = planAccessRoute({ ...options, direction: 'east', harvestMaterial: 'demo:ore' });
  assert.equal(risky.ok, false);
  assert.equal(risky.rejections[0].reason, 'HARVEST_WOULD_REMOVE_SUPPORT');
});

test('protected open corridors can be traversed but their blocks cannot be carved', () => {
  const blocks = flatWorld();
  const opts = { entrance: {x:0,y:65,z:0}, target: {x:4,y:65,z:0},
    shape:'corridor', targetMode:'stand', blockAt: blockReader(blocks), isProtected: () => true };
  const reuse = planAccessRoute(opts);
  assert.equal(reuse.ok, true);
  assert.equal(reuse.carveCells.length, 0);
  blocks.set('2,65,0', { name: 'stone', solid: true });
  assert.equal(planAccessRoute(opts).ok, false);
});
