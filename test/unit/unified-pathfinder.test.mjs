import test from 'node:test';
import assert from 'node:assert/strict';

import {
  blockKey,
  planUnifiedPath,
} from '../../src/legacy/core/unified-pathfinder.js';
import { UnifiedNavigator } from '../../src/legacy/core/unified-navigator.js';

function makeWorld({ minX = -6, maxX = 12, minY = 60, maxY = 67, minZ = -6, maxZ = 6, walls = [], hazards = [] } = {}) {
  const wallSet = new Set(walls.map((p) => blockKey(p.x, p.y, p.z)));
  const hazardSet = new Set(hazards.map((p) => blockKey(p.x, p.y, p.z)));
  const blocks = [];
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        const key = blockKey(x, y, z);
        const name = y === 63 ? 'stone' : wallSet.has(key) ? 'stone' : hazardSet.has(key) ? 'cactus' : 'air';
        const solid = name === 'stone' || name === 'cactus';
        blocks.push({ x, y, z, name, isAir: !solid, solid });
      }
    }
  }
  return blocks;
}

test('project-owned A* finds a safe route around a wall and never enters solid wall cells', () => {
  const walls = [];
  for (let y = 64; y <= 65; y++) {
    for (let z = -2; z <= 2; z++) walls.push({ x: 3, y, z });
  }
  const blocks = makeWorld({ walls });
  const result = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'xz', x: 7, y: 64, z: 0, range: 0.5 },
    blocks,
    bounds: { minX: -6, maxX: 12, minY: 60, maxY: 67, minZ: -6, maxZ: 6 },
  });
  assert.equal(result.ok, true);
  assert.ok(result.path.length > 7);
  assert.equal(result.path.some((p) => p.x === 3 && p.y === 64 && p.z >= -2 && p.z <= 2), false);
  assert.deepEqual(result.path.at(-1), { x: 7, y: 64, z: 0, edge: { cost: 1, breakPositions: [] } });
});

test('project-owned A* treats omitted world cells as unknown and refuses an unsafe shortcut', () => {
  const full = makeWorld();
  const partial = full.filter((b) => !(b.x >= 2 && b.x <= 4));
  const result = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'xz', x: 6, y: 64, z: 0, range: 0.5 },
    blocks: partial,
    bounds: { minX: -6, maxX: 12, minY: 60, maxY: 67, minZ: -6, maxZ: 6 },
    config: { allowBreak: false },
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /NO_PATH|WORLD_SAMPLE_INCOMPLETE|TIME_BUDGET|EXPANSION_LIMIT/);
});

test('project-owned A* avoids cactus contact even when the direct route is shorter', () => {
  const blocks = makeWorld({ hazards: [{ x: 2, y: 64, z: 0 }] });
  const result = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'xz', x: 5, y: 64, z: 0, range: 0.5 },
    blocks,
    bounds: { minX: -6, maxX: 12, minY: 60, maxY: 67, minZ: -6, maxZ: 6 },
  });
  assert.equal(result.ok, true);
  assert.equal(result.path.some((p) => p.x === 2 && p.y === 64 && p.z === 0), false);
});

function fakeBackend() {
  const blocks = makeWorld({ minX: -8, maxX: 20, minZ: -8, maxZ: 8 });
  const byKey = new Map(blocks.map((b) => [blockKey(b.x, b.y, b.z), b]));
  const backend = {
    position: { x: 0.5, y: 64, z: 0.5 },
    yaw: 0,
    moves: 0,
    chats: 0,
    state() {
      return {
        ok: true, connected: true, inWorld: true, dead: false,
        position: { ...this.position }, health: 20, food: 20, oxygen: 20,
        inWater: false, inLava: false, yawDeg: this.yaw,
      };
    },
    async blocksBox(bounds) {
      const out = [];
      for (let x = bounds.minX; x <= bounds.maxX; x++) {
        for (let y = bounds.minY; y <= bounds.maxY; y++) {
          for (let z = bounds.minZ; z <= bounds.maxZ; z++) {
            out.push(byKey.get(blockKey(x, y, z)) || { x, y, z, name: 'air', isAir: true, solid: false });
          }
        }
      }
      return { ok: true, blocks: out };
    },
    async blocksAt({ positions }) {
      return { ok: true, blocks: positions.map((p) => byKey.get(blockKey(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) || { ...p, name: 'air', isAir: true, solid: false }) };
    },
    async observe() {
      return { nearbyEntities: { entities: [] } };
    },
    async look({ yaw }) {
      this.yaw = yaw;
      return { ok: true };
    },
    async move() {
      const radians = this.yaw * Math.PI / 180;
      const next = { x: Math.floor(this.position.x - Math.sin(radians)) + 0.5, y: this.position.y, z: Math.floor(this.position.z + Math.cos(radians)) + 0.5 };
      const foot = byKey.get(blockKey(Math.floor(next.x), Math.floor(next.y), Math.floor(next.z)));
      if (foot?.isAir) {
        this.position = next;
        this.moves++;
      }
      return { ok: true, state: this.state(), position: this.position };
    },
    async chat() {
      this.chats++;
      throw new Error('chat must never be used by the custom navigator');
    },
  };
  return backend;
}

test('UnifiedNavigator executes short closed-loop steps without a Baritone/chat command', async () => {
  const backend = fakeBackend();
  const navigator = new UnifiedNavigator({
    backend,
    config: { navigation: { pathfinder: { segmentLength: 8, timeBudgetMs: 300 } } },
  });
  const result = await navigator.goto({ x: 4, z: 0, timeoutMs: 5000, nodesPerPlan: 2, stepMs: 80 });
  assert.equal(result.ok, true);
  assert.ok(backend.moves >= 3);
  assert.equal(backend.chats, 0);
  assert.equal(result.engine, 'mcagent-a-star');
});


test('a built passage is not a scaffold site even without saved structure bounds', () => {
  const blocks = makeWorld({ minX: 0, maxX: 1, minZ: 0, maxZ: 0 });
  const floor = blocks.find(b => b.x === 1 && b.y === 63);
  const plan = () => planUnifiedPath({ start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'block', x: 1, y: 65, z: 0 }, blocks,
    config: { scaffold: 'dirt', allowBreak: false, allowPlace: true, protectBuilds: true } });
  assert.equal(plan().ok, true);
  floor.name = 'example:fir_planks';
  assert.equal(plan().ok, false);
});

test('walk into a narrow opening aims inward when the body would clip a side wall', async () => {
  const nav = new UnifiedNavigator({ backend: {}, config: {} });
  let yaw;
  nav._control = async (task, method, args) => {
    if (method === 'look') yaw = args.yaw;
    return { ok: true, state: { position: { x: -413.5, y: 81, z: 169.5 }, onGround: true, health: 20 } };
  };
  const from = { x: -414, y: 81, z: 170 };
  await nav._moveOne({ moves: 0, _abort: new AbortController() }, from, { ...from, z: 169 }, {}, { x: -413.728, y: 81, z: 170.3 });
  assert.ok(yaw < -150 && yaw > -180);
});

test('vertical navigation looks beyond immediate walls and does not turn back toward the start XZ', () => {
  const nav = new UnifiedNavigator({ backend: {}, config: {} });
  const start = { x: 0, y: 51, z: 3 };
  const current = { x: 17, y: 56, z: 0 };
  const seg = nav._segmentGoal(current, { ...start, kind: 'y', y: 65 }, {});
  assert.equal(seg.kind, 'y');
  assert.equal(seg.x, current.x);
  assert.equal(seg.z, current.z);
  const bounds = nav._regionBounds(current, seg, 18);
  assert.ok(bounds.maxX - current.x > 10);
  assert.ok((bounds.maxX - bounds.minX + 1) * (bounds.maxY - bounds.minY + 1) * (bounds.maxZ - bounds.minZ + 1) <= 28000);
});

test('partial routes can guide exploration, never ordinary arrival', () => {
  const blocks = makeWorld({ minX: 0, maxX: 7, minZ: 0, maxZ: 0 });
  const opts = { start: { x: 0, y: 64, z: 0 }, goal: { kind: 'block', x: 10, y: 64, z: 0 }, blocks };
  assert.equal(planUnifiedPath(opts).ok, false);
  const prefix = planUnifiedPath({ ...opts, config: { survey: true, allowBreak: false } });
  assert.equal(prefix.reason, 'SURVEY_PREFIX');
  assert.equal(prefix.path.at(-1).x, 7);
});

test('intermediate long-range targets can deviate without widening the final goal', () => {
  const nav = new UnifiedNavigator({ backend: {}, config: {} });
  const goal = { kind: 'block', x: 50, y: 64, z: 0, range: 0 };
  const mid = nav._segmentGoal({ x: 0, y: 64, z: 0 }, goal, {});
  assert.equal(mid.intermediate, true);
  assert.equal(mid.range, 3);
  assert.equal(nav._segmentGoal({ x: 45, y: 64, z: 0 }, goal, {}).range, 0);
  assert.equal(nav._segmentGoal({ x: 0, y: 64, z: 0 }, goal, { progressive: false }), goal);
  const distant = nav._segmentGoal({ x: 0, y: 64, z: 0 }, { ...goal, x: 120, z: 110 }, { progressive: false });
  assert.equal(distant.intermediate, true);
});
