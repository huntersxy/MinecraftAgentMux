import test from 'node:test';
import assert from 'node:assert/strict';

import { DANGER_HEALTH } from '../../src/modules/combat/index.ts';
import {
  CROP_METADATA,
  DEFAULT_GUARD,
  DEFAULT_NAV_CONFIG,
  DEFAULT_PATHFINDER_CONFIG,
  DEFAULT_ROUTE_OPTIONS,
  DIRS,
  NAV_ENGINE,
  NAV_REASONS,
  SPIRAL_RING,
  axisSections,
  blockKey,
  classifyRouteBlock,
  compareBlockSearchHits,
  createNavConfig,
  createStuckTracker,
  cropMetadataFor,
  evaluateDanger,
  generateRouteCandidates,
  goalIsSatisfied,
  guardForGoal,
  isEmergencyEscapeGoal,
  isHostileEntity,
  isLavaBlockName,
  isMatureCrop,
  isWaterBlockName,
  isWaterVehicleName,
  makeBlockMap,
  mergeNavConfig,
  normalizeBlockName,
  normalizeBlockRecord,
  planAccessRoute,
  planUnifiedPath,
  resetStuckTracker,
  routeBlockKey,
  routeCarveKeys,
  routePreserveKeys,
  searchLoadedBlocks,
  surveyLoadedBlocks,
  toBaritoneSetCommands,
  tunnelSpec,
  updateDamageWindow,
  updateStuckTracker,
  validateRoutePlan,
} from '../../src/modules/navigation/index.ts';
import type {
  BlockSearchBotLike,
  BlockSearchScheduler,
  PathPosition,
  RouteBlockKind,
  StuckTracker,
  TunnelArgs,
  TunnelState,
} from '../../src/modules/navigation/index.ts';

interface TestBlock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly isAir: boolean;
  readonly solid: boolean;
}

function makeWorld({
  minX = -6,
  maxX = 12,
  minY = 60,
  maxY = 67,
  minZ = -6,
  maxZ = 6,
  walls = [],
  hazards = [],
}: {
  minX?: number;
  maxX?: number;
  minY?: number;
  maxY?: number;
  minZ?: number;
  maxZ?: number;
  walls?: readonly PathPosition[];
  hazards?: readonly PathPosition[];
} = {}): TestBlock[] {
  const wallSet = new Set(walls.map((p) => blockKey(p.x, p.y, p.z)));
  const hazardSet = new Set(hazards.map((p) => blockKey(p.x, p.y, p.z)));
  const blocks: TestBlock[] = [];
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

function lastItem<T>(items: readonly T[]): T {
  const item = items.at(-1);
  if (item === undefined) throw new Error('expected a non-empty list');
  return item;
}

/* ------------------------------ unified A* ------------------------------- */

void test('A* finds a safe route around a wall and never enters solid wall cells', () => {
  const walls: PathPosition[] = [];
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
  assert.equal(result.reason, 'FOUND');
  assert.ok(result.path.length > 7);
  assert.equal(result.path.some((p) => p.x === 3 && p.y === 64 && p.z >= -2 && p.z <= 2), false);
  assert.deepEqual(lastItem(result.path), {
    x: 7,
    y: 64,
    z: 0,
    edge: { cost: 1, breakPositions: [] },
  });
  assert.equal(result.durationMs, 0);
  assert.equal(result.expanded !== undefined && result.expanded > 0, true);
  assert.equal(result.bounds?.minX, -6);
  assert.equal(result.sampled, blocks.length);
});

void test('A* treats omitted world cells as unknown and refuses an unsafe shortcut', () => {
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
  assert.deepEqual(result.path, []);
  assert.equal(result.closestDistance !== undefined, true);
});

void test('A* avoids cactus contact and hostile-mob proximity even when the direct route is shorter', () => {
  const hazards = makeWorld({ hazards: [{ x: 2, y: 64, z: 0 }] });
  const hazardResult = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'xz', x: 5, y: 64, z: 0, range: 0.5 },
    blocks: hazards,
    bounds: { minX: -6, maxX: 12, minY: 60, maxY: 67, minZ: -6, maxZ: 6 },
  });
  assert.equal(hazardResult.ok, true);
  assert.equal(hazardResult.path.some((p) => p.x === 2 && p.y === 64 && p.z === 0), false);

  const entities = [
    { name: 'zombie', position: { x: 5, y: 64, z: 0 } },
    { type: 'player', name: 'zombie', position: { x: 0, y: 64, z: 0 } },
  ];
  const mobResult = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'xz', x: 10, y: 64, z: 0, range: 0.5 },
    blocks: makeWorld(),
    entities,
    bounds: { minX: -6, maxX: 14, minY: 60, maxY: 67, minZ: -8, maxZ: 8 },
  });
  assert.equal(mobResult.ok, true);
  for (const node of mobResult.path) {
    assert.ok(Math.hypot(node.x - 5, node.z) > 4, `path must keep distance from the zombie at ${node.x},${node.z}`);
  }
  // Crossing the zombie's x-column requires a detour of at least 5 blocks in z.
  assert.equal(mobResult.path.filter((node) => node.x === 5).every((node) => Math.abs(node.z) >= 5), true);
});

void test('A* reports stable failure codes and supports injected clock budgets', () => {
  const blocks = makeWorld();
  const bounds = { minX: -6, maxX: 12, minY: 60, maxY: 67, minZ: -6, maxZ: 6 };
  assert.equal(planUnifiedPath({ start: null, goal: { x: 0, y: 64, z: 0 } }).reason, 'INVALID_START');
  assert.equal(planUnifiedPath({ start: { x: 0, y: 64, z: 0 }, goal: null }).reason, 'INVALID_GOAL');
  assert.equal(
    planUnifiedPath({ start: { x: 0, y: 64, z: 0 }, goal: { x: 'not-a-number', y: 64, z: 0 } }).reason,
    'INVALID_GOAL',
  );
  assert.equal(
    planUnifiedPath({ start: { x: 0, y: 64, z: 0 }, goal: { x: 1, y: 64, z: 0 }, blocks: [] }).reason,
    'WORLD_SAMPLE_INCOMPLETE',
  );
  const blocked = [...blocks, { x: 0, y: 64, z: 0, name: 'stone', isAir: false, solid: true }];
  assert.equal(
    planUnifiedPath({ start: { x: 0, y: 64, z: 0 }, goal: { x: 1, y: 64, z: 0 }, blocks: blocked, bounds }).reason,
    'START_BLOCKED',
  );
  const arrived = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'near', x: 0, y: 64, z: 0, range: 1 },
    blocks,
    bounds,
  });
  assert.equal(arrived.ok, true);
  assert.equal(arrived.reason, 'ARRIVED');
  assert.equal(arrived.path.length, 1);
  assert.equal(arrived.cost, 0);
  assert.equal(arrived.expanded, 0);

  // EXPANSION_LIMIT: a long corridor with an artificially small expansion cap.
  const corridor: TestBlock[] = [];
  for (let x = 0; x <= 150; x++) {
    for (let y = 63; y <= 65; y++) {
      const solid = y === 63;
      corridor.push({ x, y, z: 0, name: solid ? 'stone' : 'air', isAir: !solid, solid });
    }
  }
  const limited = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'block', x: 150, y: 64, z: 0 },
    blocks: corridor,
    bounds: { minX: 0, maxX: 150, minY: 63, maxY: 65, minZ: 0, maxZ: 0 },
    config: { maxExpansions: 100 },
  });
  assert.equal(limited.ok, false);
  assert.equal(limited.reason, 'EXPANSION_LIMIT');
  assert.equal(limited.expanded, 100);

  // TIME_BUDGET: every clock read advances, so the deadline expires immediately.
  const ticks = [0];
  const timed = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'block', x: 5, y: 64, z: 0 },
    blocks,
    bounds,
    config: { timeBudgetMs: 50 },
    clock: { nowMs: (): number => { ticks[0] = (ticks[0] ?? 0) + 100; return ticks[0]; } },
  });
  assert.equal(timed.ok, false);
  assert.equal(timed.reason, 'TIME_BUDGET');
  assert.equal(timed.expanded, 0);
  assert.equal(timed.durationMs !== undefined && timed.durationMs > 50, true);
});

void test('A* can return a survey prefix and respects blocked nodes, dig costs and scaffolding rules', () => {
  const smallWorld = makeWorld({ minX: 0, maxX: 7, minY: 63, maxY: 65, minZ: 0, maxZ: 0 });
  const opts = { start: { x: 0, y: 64, z: 0 }, goal: { kind: 'block', x: 10, y: 64, z: 0 }, blocks: smallWorld };
  assert.equal(planUnifiedPath(opts).ok, false);
  const prefix = planUnifiedPath({ ...opts, config: { survey: true, allowBreak: false } });
  assert.equal(prefix.ok, true);
  assert.equal(prefix.reason, 'SURVEY_PREFIX');
  assert.equal(lastItem(prefix.path).x, 7);

  // Blocking the direct neighbour forces a detour around it.
  const detour = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'block', x: 3, y: 64, z: 0 },
    blocks: makeWorld(),
    bounds: { minX: -4, maxX: 6, minY: 62, maxY: 66, minZ: -4, maxZ: 4 },
    blockedNodes: new Set([blockKey(1, 64, 0)]),
  });
  assert.equal(detour.ok, true);
  assert.equal(detour.path.some((p) => p.x === 1 && p.y === 64 && p.z === 0), false);

  // Digging into a solid cell produces a dig edge with the legacy cost formula.
  const digBlocks = [
    ...makeWorld({ minX: 0, maxX: 2, minY: 62, maxY: 66, minZ: 0, maxZ: 2 }),
    { x: 1, y: 64, z: 0, name: 'grass_block', isAir: false, solid: true },
  ];
  const digStep = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'block', x: 1, y: 64, z: 0 },
    blocks: digBlocks,
    bounds: { minX: 0, maxX: 2, minY: 62, maxY: 66, minZ: 0, maxZ: 2 },
  });
  assert.equal(digStep.ok, true);
  const digEdge = lastItem(digStep.path).edge;
  assert.ok(digEdge);
  assert.deepEqual(digEdge.breakPositions, [{ x: 1, y: 64, z: 0, name: 'grass_block' }]);
  assert.equal(digEdge.cost, 4);

  // A sampled gap with a solid reference floor can be bridged with an explicit scaffold.
  const gapBlocks: { x: number; y: number; z: number; name: string; isAir: boolean; solid: boolean }[] = [];
  const pushGap = (x: number, y: number, z: number, name: string, solid: boolean): void => {
    gapBlocks.push({ x, y, z, name, isAir: !solid, solid });
  };
  pushGap(0, 63, 0, 'stone', true);
  pushGap(1, 63, 0, 'air', false);
  pushGap(2, 63, 0, 'stone', true);
  for (const x of [0, 1, 2]) {
    for (const y of [64, 65]) pushGap(x, y, 0, 'air', false);
  }
  const bridged = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'block', x: 2, y: 64, z: 0 },
    blocks: gapBlocks,
    bounds: { minX: 0, maxX: 2, minY: 62, maxY: 66, minZ: 0, maxZ: 0 },
    config: { allowPlace: true, scaffold: 'dirt', allowBreak: false, maxFallHeight: 0, avoidHostileMobs: false },
  });
  assert.equal(bridged.ok, true);
  const placedNode = bridged.path.find((node) => node.x === 1 && node.y === 64 && node.z === 0);
  assert.ok(placedNode?.edge);
  assert.deepEqual(placedNode.edge.place, { x: 1, y: 63, z: 0, face: 'east', item: 'dirt' });
  assert.equal(placedNode.edge.cost, 21);

  const passage = makeWorld({ minX: 0, maxX: 1, minY: 62, maxY: 66, minZ: 0, maxZ: 0 });
  const planPassage = (): ReturnType<typeof planUnifiedPath> => planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'block', x: 1, y: 65, z: 0 },
    blocks: passage,
    config: { scaffold: 'dirt', allowBreak: false, allowPlace: true, protectBuilds: true },
  });
  assert.equal(planPassage().ok, true);
  // Rename the sampled floor at (1,63,0) to planks: the passage becomes a built structure.
  const index = passage.findIndex((b) => b.x === 1 && b.y === 63 && b.z === 0);
  assert.ok(index >= 0);
  const originalFloor = passage[index];
  assert.ok(originalFloor);
  passage[index] = {
    x: originalFloor.x,
    y: originalFloor.y,
    z: originalFloor.z,
    name: 'example:fir_planks',
    isAir: false,
    solid: true,
  };
  assert.equal(planPassage().ok, false);
});

void test('pathfinder helpers normalize records, maps, goals and hostile entities', () => {
  assert.equal(DEFAULT_PATHFINDER_CONFIG.allowBreak, true);
  assert.equal(DEFAULT_PATHFINDER_CONFIG.allowPlace, false);
  assert.equal(Object.isFrozen(DEFAULT_PATHFINDER_CONFIG), true);
  assert.equal(normalizeBlockName('Minecraft:Oak_Planks'), 'oak_planks');
  assert.equal(normalizeBlockName('demo:ore'), 'demo:ore');

  const rec = normalizeBlockRecord({ x: 1.9, y: '64', z: -2.2, name: 'Minecraft:Stone', solid: true, properties: { age: 3 } });
  assert.ok(rec);
  assert.equal(rec.x, 1);
  assert.equal(rec.y, 64);
  assert.equal(rec.z, -3);
  assert.equal(rec.name, 'stone');
  assert.equal(rec.isAir, false);
  assert.equal(rec.solid, true);
  assert.deepEqual(rec.properties, { age: 3 });
  assert.equal(normalizeBlockRecord({ name: 'air' }), null);
  const airRec = normalizeBlockRecord({ x: 0, y: 1, z: 2, name: 'minecraft:air' });
  assert.ok(airRec);
  assert.equal(airRec.isAir, true);
  assert.equal(airRec.solid, false);
  const unknownRec = normalizeBlockRecord({ x: 0, y: 1, z: 2, name: 'stone', loaded: false });
  assert.ok(unknownRec);
  assert.equal(unknownRec.known, false);

  const fromMap = makeBlockMap(new Map([['custom-key', { x: 0, y: 1, z: 2, name: 'stone' }]]));
  assert.equal(fromMap.get('custom-key')?.name, 'stone');
  const fromRecord = makeBlockMap({ blocks: [{ x: 0, y: 1, z: 2, name: 'minecraft:air' }] });
  assert.equal(fromRecord.get(blockKey(0, 1, 2))?.isAir, true);

  assert.equal(isHostileEntity({ name: 'zombie' }), true);
  assert.equal(isHostileEntity({ kind: 'hostile' }), true);
  assert.equal(isHostileEntity({ type: 'player', name: 'zombie' }), false);
  assert.equal(isHostileEntity({ type: 'object', name: 'zombie' }), false);
  assert.equal(isHostileEntity({ name: 'cow' }), false);
  assert.equal(isHostileEntity(null), false);

  assert.equal(goalIsSatisfied({ x: 2, y: 64, z: 0 }, { kind: 'block', x: 2, y: 64, z: 0, range: 0 }), true);
  assert.equal(goalIsSatisfied({ x: 3, y: 64, z: 0 }, { kind: 'block', x: 2, y: 64, z: 0, range: 0 }), false);
  assert.equal(goalIsSatisfied({ x: 0, y: 64, z: 0 }, { kind: 'near', x: 0, y: 64, z: 0 }), true);
  assert.equal(goalIsSatisfied({ x: 0, y: 64, z: 0 }, { kind: 'flee', x: 0, y: 64, z: 0, distance: 8 }), false);
  assert.equal(goalIsSatisfied({ x: 9, y: 64, z: 0 }, { kind: 'flee', x: 0, y: 64, z: 0, distance: 8 }), true);
  assert.equal(goalIsSatisfied({ x: 0, y: 64, z: 0 }, { kind: 'y', y: 70, range: 1, requiredY: 65 }), false);
  assert.equal(
    goalIsSatisfied({ x: 0, y: 64, z: 0 }, { kind: 'block', x: 2, y: 64, z: 0, range: 0, avoidPositions: [{ x: 0, y: 64, z: 0 }] }),
    false,
  );
});

/* ---------------------------- route planner ------------------------------ */

interface RouteTestBlock {
  readonly name: string;
  readonly isAir?: boolean;
  readonly boundingBox?: string;
  readonly solid?: boolean;
}

function airBlock(): RouteTestBlock {
  return { name: 'air', isAir: true, boundingBox: 'empty', solid: false };
}

function flatWorld({ top = 64, floor = 50 }: { top?: number; floor?: number } = {}): Map<string, RouteTestBlock> {
  const blocks = new Map<string, RouteTestBlock>();
  for (let x = -16; x <= 16; x++) {
    for (let z = -16; z <= 16; z++) {
      for (let y = floor; y < top; y++) blocks.set(`${x},${y},${z}`, { name: 'stone', boundingBox: 'block', solid: true });
      blocks.set(`${x},${top},${z}`, { name: 'grass_block', boundingBox: 'block', solid: true });
    }
  }
  return blocks;
}

function blockReader(
  blocks: ReadonlyMap<string, RouteTestBlock>,
): (x: number, y: number, z: number) => RouteTestBlock {
  return (x, y, z) => blocks.get(`${x},${y},${z}`) ?? airBlock();
}

function expectRoute(result: ReturnType<typeof planAccessRoute>): Extract<ReturnType<typeof planAccessRoute>, { ok: true }> {
  if (!result.ok) assert.fail(`route rejected: ${result.reason} (${JSON.stringify(result.rejections.slice(0, 2))})`);
  return result;
}

void test('route planner builds a reversible 45-degree ramp with preserved floors', () => {
  const blocks = flatWorld();
  const plan = expectRoute(planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: null,
    depth: 8,
    shape: 'ramp',
    width: 1,
    headroom: 3,
    direction: 'east',
    blockAt: blockReader(blocks),
    isProtected: () => false,
  }));
  assert.equal(plan.shape, 'ramp');
  assert.equal(plan.steps.length, 8);
  assert.equal(plan.depth, 8);
  assert.equal(plan.direction, 'east');
  assert.equal(validateRoutePlan(plan).ok, true);
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    assert.ok(step);
    assert.deepEqual(step.stand, { x: i + 1, y: 64 - i, z: 0 });
    assert.equal(step.kind, 'ramp');
    assert.equal(step.clear.length, 3);
    assert.ok(step.carve.length >= 1);
    assert.equal(step.carve.every((cell) => cell.expectedName === 'grass_block' || cell.expectedName === 'stone'), true);
  }
  const preserve = routePreserveKeys(plan);
  for (const step of plan.steps) {
    for (const floor of step.preserve) {
      assert.equal(preserve.has(`${floor.x},${floor.y},${floor.z}`), true);
      assert.equal(step.carve.some((c) => c.x === floor.x && c.y === floor.y && c.z === floor.z), false);
      assert.equal(blocks.get(`${floor.x},${floor.y},${floor.z}`)?.name, 'stone');
    }
    const columnMins = new Map<string, number>();
    for (const cell of step.clear) {
      const key = `${cell.x},${cell.z}`;
      const previous = columnMins.get(key);
      columnMins.set(key, previous === undefined ? cell.y : Math.min(previous, cell.y));
    }
    assert.equal([...columnMins.values()].every((y) => y === step.stand.y), true, 'no vertical-only tread exists');
  }
  for (let i = 1; i < plan.steps.length; i++) {
    const previous = plan.steps[i - 1]?.stand;
    const current = plan.steps[i]?.stand;
    assert.ok(previous && current);
    assert.equal(Math.abs(previous.x - current.x) + Math.abs(previous.z - current.z), 1);
    assert.ok(Math.abs(previous.y - current.y) <= 1);
  }
});

void test('route planner builds a 3x3 spiral around a preserved centre pillar', () => {
  const blocks = flatWorld();
  const plan = expectRoute(planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: null,
    depth: 9,
    shape: 'spiral',
    blockAt: blockReader(blocks),
    isProtected: () => false,
  }));
  assert.equal(plan.shape, 'spiral');
  assert.equal(plan.steps.length, 9);
  assert.equal(validateRoutePlan(plan).ok, true);
  assert.equal(new Set(plan.steps.map((s) => s.stand.x)).size <= 3, true);
  assert.equal(new Set(plan.steps.map((s) => s.stand.z)).size <= 3, true);
  const pillarCells = plan.steps.flatMap((s) => s.preserve)
    .filter((p) => p.x === plan.entrance.x - 1 && p.z === plan.entrance.z);
  assert.ok(pillarCells.length > 0, 'centre pillar cells are preserved');
  for (const step of plan.steps) {
    assert.equal(step.carve.some((c) => c.x === plan.entrance.x - 1 && c.z === plan.entrance.z), false);
    assert.ok(step.clear.length >= 2);
    assert.equal(step.carve.some((c) => pillarCells.some((p) => p.x === c.x && p.y === c.y && p.z === c.z)), false);
  }
  for (let i = 1; i < plan.steps.length; i++) {
    const previous = plan.steps[i - 1]?.stand;
    const current = plan.steps[i]?.stand;
    assert.ok(previous && current);
    assert.equal(Math.abs(previous.x - current.x) + Math.abs(previous.z - current.z), 1);
    assert.ok(Math.abs(previous.y - current.y) <= 1);
  }
});

void test('route planner auto mode always returns a validated ramp/spiral/corridor and never a vertical pit', () => {
  const blocks = flatWorld();
  for (const target of [
    { x: 0, y: 55, z: 3 },
    { x: 5, y: 60, z: -2 },
    { x: 2, y: 64, z: 4 },
  ]) {
    const plan = expectRoute(planAccessRoute({
      entrance: { x: 0, y: 65, z: 0 },
      target,
      shape: 'auto',
      blockAt: blockReader(blocks),
      isProtected: () => false,
    }));
    assert.equal(['ramp', 'spiral', 'corridor'].includes(plan.shape), true);
    assert.equal(validateRoutePlan(plan).ok, true);
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      assert.ok(step);
      const previous = i === 0 ? plan.entrance : plan.steps[i - 1]?.stand;
      assert.ok(previous);
      assert.equal(Math.abs(step.stand.x - previous.x) + Math.abs(step.stand.z - previous.z), 1);
      assert.ok(step.stand.y <= previous.y, 'mining access only descends or stays level');
    }
  }
  const standPlan = expectRoute(planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: { x: 6, y: 62, z: 2 },
    shape: 'auto',
    targetMode: 'stand',
    blockAt: blockReader(blocks),
    isProtected: () => false,
  }));
  assert.deepEqual(standPlan.exit, { x: 6, y: 62, z: 2 });
  assert.equal(validateRoutePlan(standPlan).ok, true);
});

void test('route planner rejects fluids, missing support, falling ceilings, protected zones and unknown cells', () => {
  const base = flatWorld();
  const cases: [string, (map: Map<string, RouteTestBlock>) => void, Record<string, unknown>][] = [
    ['fluid nearby', (map) => { map.set('1,64,1', { name: 'lava', boundingBox: 'empty', solid: false }); }, { shape: 'ramp', direction: 'east', depth: 3 }],
    ['falling ceiling', (map) => {
      for (let x = 1; x <= 4; x++) map.set(`${x},67,0`, { name: 'gravel', boundingBox: 'block', solid: true });
    }, { shape: 'ramp', direction: 'east', depth: 3 }],
    ['missing floor', (map) => { map.delete('1,63,0'); }, { shape: 'ramp', direction: 'east', depth: 3 }],
  ];
  for (const [label, mutate, opts] of cases) {
    const map = new Map(base);
    mutate(map);
    const result = planAccessRoute({
      entrance: { x: 0, y: 65, z: 0 },
      target: null,
      shape: 'ramp',
      width: 1,
      headroom: 3,
      blockAt: blockReader(map),
      isProtected: () => false,
      ...opts,
    });
    assert.equal(result.ok, false, label);
  }
  const protectedResult = planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: null,
    depth: 2,
    shape: 'ramp',
    direction: 'east',
    blockAt: blockReader(base),
    isProtected: (p) => p.x === 1 && p.y === 64,
  });
  assert.equal(protectedResult.ok, false, 'protected carve cell rejects route');
  assert.equal(protectedResult.rejections.some((r) => r.reason === 'PROTECTED_ZONE'), true);

  const unknownMap = new Map(base);
  unknownMap.delete('1,64,0');
  const unknownRead = (x: number, y: number, z: number): RouteTestBlock | null => (
    x === 1 && y === 64 ? null : blockReader(base)(x, y, z)
  );
  const unknownResult = planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: null,
    depth: 2,
    shape: 'ramp',
    direction: 'east',
    blockAt: unknownRead,
    isProtected: () => false,
  });
  assert.equal(unknownResult.ok, false, 'unknown/unloaded cells are never treated as air');
  assert.equal(unknownResult.rejections.some((r) => r.reason === 'BLOCKED_UNKNOWN'), true);

  const noSafe = planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: null,
    depth: 4,
    shape: 'auto',
    blockAt: () => null,
    isProtected: () => false,
  });
  assert.equal(noSafe.ok, false);
  assert.equal(noSafe.reason, 'NO_SAFE_ROUTE');
  assert.ok(noSafe.rejections.length > 0);
});

void test('route planner keeps harvest targets/veins and remembered open corridors safe, and honors strategy choice', () => {
  const blocks = flatWorld();
  const entrance = { x: 0, y: 65, z: 0 };
  const target = { x: 0, y: 60, z: 5 };
  blocks.set('0,60,5', { name: 'demo:ore', solid: true });
  const options = { entrance, target, shape: 'ramp', direction: 'south', blockAt: blockReader(blocks) };
  const direct = planAccessRoute(options);
  assert.equal(direct.ok, false);
  assert.equal(direct.rejections[0]?.reason, 'WOULD_CARVE_HARVEST_TARGET');
  const alternate = planAccessRoute({ ...options, direction: 'east' });
  assert.equal(alternate.ok, true);
  blocks.set('1,63,0', { name: 'demo:ore', solid: true });
  const risky = planAccessRoute({ ...options, direction: 'east', harvestMaterial: 'demo:ore' });
  assert.equal(risky.ok, false);
  assert.equal(risky.rejections[0]?.reason, 'HARVEST_WOULD_REMOVE_SUPPORT');

  const corridorBlocks = flatWorld();
  const corridorOptions = {
    entrance: { x: 0, y: 65, z: 0 },
    target: { x: 4, y: 65, z: 0 },
    shape: 'corridor',
    targetMode: 'stand',
    blockAt: blockReader(corridorBlocks),
    isProtected: () => true,
  };
  const reuse = expectRoute(planAccessRoute(corridorOptions));
  assert.equal(reuse.carveCells.length, 0);
  corridorBlocks.set('2,65,0', { name: 'stone', boundingBox: 'block', solid: true });
  assert.equal(planAccessRoute(corridorOptions).ok, false);

  const strategy = expectRoute(planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: null,
    depth: 9,
    shape: 'auto',
    blockAt: blockReader(flatWorld()),
    isProtected: () => false,
    chooseShape: (shapes) => {
      assert.ok(shapes.includes('ramp'));
      assert.ok(shapes.includes('spiral'));
      return { selected: 'spiral', note: 'strategy-history' };
    },
  }));
  assert.equal(strategy.strategyDecision?.selected, 'spiral');
  assert.equal(strategy.shape, 'spiral');
  assert.equal(strategy.alternatives.length >= 2, true);
  assert.equal(strategy.selected.direction, null);
});

void test('route planner exports classifyRouteBlock, validation, key helpers and defaults', () => {
  assert.equal(DEFAULT_ROUTE_OPTIONS.shape, 'auto');
  assert.equal(DEFAULT_ROUTE_OPTIONS.protectStructures, true);
  assert.equal(DIRS.length, 4);
  assert.equal(SPIRAL_RING.length, 8);
  assert.equal(routeBlockKey({ x: 1.9, y: 2.1, z: -0.5 }), '1,2,-1');
  assert.equal(DEFAULT_NAV_CONFIG.routeShape, 'auto');

  const cases: [unknown, RouteBlockKind][] = [
    [null, 'unknown'],
    [{ name: 'stone', loaded: false }, 'unknown'],
    [{ name: 'air', isAir: true }, 'air'],
    [{ name: 'minecraft:water' }, 'fluid'],
    [{ name: 'lava' }, 'fluid'],
    [{ name: 'cactus' }, 'hazard'],
    [{ name: 'tnt' }, 'hazard'],
    [{ name: 'bedrock' }, 'unbreakable'],
    [{ name: 'custom_block', hardness: -1 }, 'unbreakable'],
    [{ name: 'gravel' }, 'falling'],
    [{ name: 'oak_planks' }, 'structure'],
    [{ name: 'short_grass', isAir: false, boundingBox: 'empty', solid: false }, 'passable'],
    [{ name: 'stone' }, 'solid'],
  ];
  for (const [block, kind] of cases) {
    assert.equal(classifyRouteBlock(block).kind, kind, JSON.stringify(block));
  }

  const plan = expectRoute(planAccessRoute({
    entrance: { x: 0, y: 65, z: 0 },
    target: null,
    depth: 3,
    shape: 'ramp',
    direction: 'east',
    blockAt: blockReader(flatWorld()),
  }));
  assert.equal(routePreserveKeys(plan).size, plan.preserveCells.length);
  assert.equal(routeCarveKeys(plan).size, new Set(plan.carveCells.map((c) => routeBlockKey(c))).size);
  assert.equal(routePreserveKeys(null).size, 0);
  assert.equal(routeCarveKeys(null).size, 0);

  const nonAdjacent: unknown = {
    ...plan,
    steps: [
      ...plan.steps,
      { kind: 'ramp', stand: { x: 99, y: 60, z: 99 }, clear: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }], carve: [], preserve: [] },
    ],
  };
  assert.equal(validateRoutePlan(nonAdjacent).ok, false);
  const shallow: unknown = {
    ...plan,
    steps: [{ ...plan.steps[0], clear: [{ x: 1, y: 64, z: 0 }] }],
  };
  assert.equal(validateRoutePlan(shallow).ok, false);
  assert.equal(validateRoutePlan({ entrance: plan.entrance, steps: [] }).ok, false);

  const candidates = generateRouteCandidates({
    entrance: { x: 0, y: 65, z: 0 },
    depth: 3,
    shape: 'ramp',
    direction: 'east',
    blockAt: blockReader(flatWorld()),
  });
  assert.equal(candidates.ok, true);
  assert.equal(candidates.candidates.length > 0, true);
  assert.equal(candidates.rejections.length, 0);
  const invalidDirection = generateRouteCandidates({
    entrance: { x: 0, y: 65, z: 0 },
    depth: 3,
    shape: 'ramp',
    direction: 'sideways',
    blockAt: blockReader(flatWorld()),
  });
  assert.equal(invalidDirection.rejections[0]?.reason, 'INVALID_DIRECTION');
  const unknownShape = generateRouteCandidates({
    entrance: { x: 0, y: 65, z: 0 },
    depth: 3,
    shape: 'shaft',
    blockAt: blockReader(flatWorld()),
  });
  assert.equal(unknownShape.rejections[0]?.reason, 'UNKNOWN_SHAPE');
  const missingArgs = generateRouteCandidates({ entrance: { x: 0, y: 65, z: 0 } });
  assert.equal(missingArgs.rejections[0]?.reason, 'INVALID_ARGUMENTS');
});

/* ------------------------------- guard ----------------------------------- */

void test('guard evaluates death, lava, drowning, water avoidance, low health and damage spikes', () => {
  assert.equal(evaluateDanger({ health: 20, oxygen: 20 }), null);
  assert.equal(evaluateDanger({ dead: true })?.reason, NAV_REASONS.DEATH);
  assert.equal(evaluateDanger({ health: 0 })?.reason, NAV_REASONS.DEATH);
  assert.equal(evaluateDanger({ inLava: true })?.reason, NAV_REASONS.DANGER_LAVA);
  assert.equal(evaluateDanger({ feetBlock: 'lava' })?.reason, NAV_REASONS.DANGER_LAVA);
  assert.equal(evaluateDanger({ headBlock: 'flowing_lava' })?.reason, NAV_REASONS.DANGER_LAVA);
  assert.equal(evaluateDanger({ inWater: true, oxygen: 4 })?.reason, NAV_REASONS.DANGER_DROWNING);
  assert.equal(evaluateDanger({ feetBlock: 'water', oxygen: 3 })?.reason, NAV_REASONS.DANGER_DROWNING);
  assert.equal(evaluateDanger({ inWater: true, oxygen: 18 }), null);
  assert.equal(evaluateDanger({ health: 5 })?.reason, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(evaluateDanger({ health: 11 }), null);
  assert.equal(evaluateDanger({ health: 12, damageWindow: { lost: 11 } })?.reason, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(evaluateDanger({ health: 12, damageWindow: { lost: 2 } }), null);
  assert.equal(evaluateDanger({ health: 9 }, { dangerHealth: 10 })?.reason, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(DEFAULT_GUARD.dangerHealth, DANGER_HEALTH);

  const drowning = evaluateDanger({ feetBlock: 'water', oxygen: null }, { ...DEFAULT_GUARD, avoidWater: true });
  assert.ok(drowning);
  assert.equal(drowning.reason, NAV_REASONS.DANGER_DROWNING);
  assert.equal(drowning.details?.['avoidWater'], true);
  const boat = evaluateDanger({ feetBlock: 'water', oxygen: 20, vehicle: { name: 'oak_boat' } }, { ...DEFAULT_GUARD, avoidWater: true });
  assert.equal(boat, null);
  assert.equal(evaluateDanger({ feetBlock: 'water', oxygen: 18, vehicle: { name: 'oak_chest_boat' } }, { ...DEFAULT_GUARD, avoidWater: true }), null);

  assert.equal(isLavaBlockName('minecraft:lava'), true);
  assert.equal(isLavaBlockName('modid:lavastone'), false);
  assert.equal(isLavaBlockName('lava'), true);
  assert.equal(isWaterBlockName('water'), true);
  assert.equal(isWaterBlockName('bubble_column'), true);
  assert.equal(isWaterBlockName('stone'), false);
  assert.equal(isWaterVehicleName('acacia_chest_boat'), true);
  assert.equal(isWaterVehicleName('mangrove_raft'), true);
  assert.equal(isWaterVehicleName('minecart'), false);
});

void test('guard lifts only low-health and damage-spike aborts for explicit flee goals', () => {
  const flee = { kind: 'flee', x: 0, z: 0, distance: 8 };
  assert.equal(isEmergencyEscapeGoal(flee), true);
  assert.equal(isEmergencyEscapeGoal({ kind: 'xz', x: 0, z: 0 }), false);
  assert.equal(isEmergencyEscapeGoal(null), false);

  const regular = guardForGoal({ kind: 'xz' }, { dangerHealth: 10 });
  assert.equal(regular.dangerHealth, 10);
  assert.equal(evaluateDanger({ health: 5 }, regular)?.reason, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(evaluateDanger({ health: 12, damageWindow: { lost: 11 } }, regular)?.reason, NAV_REASONS.DANGER_LOW_HEALTH);

  const escape = guardForGoal(flee, { dangerHealth: 10 });
  assert.equal(escape.dangerHealth, 0);
  assert.equal(escape.damageWindowMax, Number.POSITIVE_INFINITY);
  assert.equal(evaluateDanger({ health: 5 }, escape), null);
  assert.equal(evaluateDanger({ health: 0.2 }, escape), null);
  assert.equal(evaluateDanger({ health: 12, damageWindow: { lost: 11 } }, escape), null);
  assert.equal(evaluateDanger({ health: 0 }, escape)?.reason, NAV_REASONS.DEATH);
  assert.equal(evaluateDanger({ dead: true, health: 5 }, escape)?.reason, NAV_REASONS.DEATH);
  assert.equal(evaluateDanger({ health: 5, inLava: true }, escape)?.reason, NAV_REASONS.DANGER_LAVA);
  assert.equal(evaluateDanger({ health: 5, inWater: true, oxygen: 3 }, escape)?.reason, NAV_REASONS.DANGER_DROWNING);
  assert.equal(
    evaluateDanger({ health: 5, feetBlock: 'water', oxygen: null }, guardForGoal(flee, { dangerHealth: 10, avoidWater: true }))?.reason,
    NAV_REASONS.DANGER_DROWNING,
  );
});

void test('guard stuck tracker reports moving/busy/at_goal/waiting/recover/limit with injected time', () => {
  const tracker = createStuckTracker();
  let now = 1000;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 0, y: 64, z: 0 }, now }).status, 'moving');
  now += 500;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now }).status, 'moving');
  now += 500;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now, busy: true }).status, 'busy');
  now += 500;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now, atGoal: true }).status, 'at_goal');
  now += 500;
  const waiting = updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now });
  assert.equal(waiting.status, 'waiting');
  now += DEFAULT_GUARD.stuckMs;
  const r1 = updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now });
  assert.equal(r1.status, 'stuck_recover');
  assert.equal(r1.attempts, 1);
  now += DEFAULT_GUARD.stuckMs;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now }).status, 'stuck_recover');
  now += DEFAULT_GUARD.stuckMs;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now }).status, 'stuck_recover');
  now += DEFAULT_GUARD.stuckMs;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 1, y: 64, z: 0 }, now }).status, 'stuck_limit');
  now += 100;
  assert.equal(updateStuckTracker(tracker, { pos: { x: 3, y: 64, z: 0 }, now }).status, 'moving');
  assert.equal(tracker.attempts, 0);
  resetStuckTracker(tracker, now);
  assert.equal(tracker.attempts, 0);
  assert.equal(tracker.lastPos, null);
  assert.equal(updateStuckTracker(tracker, { pos: null, now }).status, 'unknown');
  assert.equal(updateStuckTracker(tracker, { pos: { x: Number.NaN, y: 64, z: 0 }, now }).status, 'unknown');
  assert.equal(tracker.lastPos, null);

  // Repeated small jumps in place must not reset the stuck tracker.
  const jumper: StuckTracker = createStuckTracker();
  const guard = { stuckMs: 3000, maxStuckRecoveries: 2, progressEpsilon: 0.4 };
  assert.equal(updateStuckTracker(jumper, { pos: { x: 138.5, y: 56.0, z: -103.5 }, now: 0, guard }).status, 'moving');
  assert.equal(updateStuckTracker(jumper, { pos: { x: 138.5, y: 57.2, z: -103.5 }, now: 1000, guard }).status, 'waiting');
  assert.equal(updateStuckTracker(jumper, { pos: { x: 138.5, y: 56.0, z: -103.5 }, now: 2000, guard }).status, 'waiting');
  assert.equal(updateStuckTracker(jumper, { pos: { x: 138.5, y: 57.1, z: -103.5 }, now: 3500, guard }).status, 'stuck_recover');
  assert.equal(updateStuckTracker(jumper, { pos: { x: 139.5, y: 56.0, z: -103.5 }, now: 4000, guard }).status, 'moving');
});

void test('guard damage window aggregates damage and forgets samples outside the window', () => {
  let window = updateDamageWindow(null, { health: 20, now: 0 });
  assert.equal(window.lost, 0);
  window = updateDamageWindow(window, { health: 17, now: 1000 });
  assert.equal(window.lost, 3);
  window = updateDamageWindow(window, { health: 17, now: 1200 });
  assert.equal(window.lost, 3);
  window = updateDamageWindow(window, { health: 12, now: 2000 });
  assert.equal(window.lost, 8);
  window = updateDamageWindow(window, { health: 20, now: 2600 });
  assert.equal(window.lost, 8, 'healing does not add damage');
  window = updateDamageWindow(window, { health: 19, now: 9000 });
  assert.equal(window.lost, 1, 'samples older than damageWindowMs are dropped');
  assert.equal(updateDamageWindow(window, { health: undefined, now: 9100 }).lost, 1);
  assert.equal(updateDamageWindow(undefined, { health: 'not-a-number' }).lost, 0);
});

/* ------------------------------- config ---------------------------------- */

void test('config defaults, merging, clamping, boolean parsing and Baritone translation', () => {
  assert.equal(NAV_ENGINE, 'mcagent-a-star');
  const base = createNavConfig();
  assert.equal(base.allowBreak, true);
  assert.equal(base.maxFallHeight, 3);
  assert.equal(base.routeShape, 'auto');
  assert.equal(base.routeWidth, 1);
  assert.equal(base.routeHeadroom, 3);
  assert.equal(base.routeSearchRadius, 24);
  assert.equal(base.dangerHealth, DANGER_HEALTH);
  assert.deepEqual(base.blocksToAvoidBreaking, []);
  assert.deepEqual(base, { ...DEFAULT_NAV_CONFIG });

  const { config, changed } = mergeNavConfig(base, {
    allowBreak: false,
    allowParkour: false,
    maxFallHeight: 99,
    legitMine: true,
    avoidHostileMobs: false,
    blocksToAvoidBreaking: ['minecraft:chest', 'spawner', 'chest', ''],
  });
  assert.equal(config.allowBreak, false);
  assert.equal(config.maxFallHeight, 20, 'clamped to upper bound');
  assert.deepEqual(config.blocksToAvoidBreaking, ['chest', 'spawner']);
  assert.equal(changed.allowBreak, false);
  assert.equal(changed.maxFallHeight, 20);
  const cmds = toBaritoneSetCommands(changed);
  assert.ok(cmds.includes('#set allowBreak false'));
  assert.ok(cmds.includes('#set allowParkour false'));
  assert.ok(cmds.includes('#set maxFallHeightNoWater 20'));
  assert.ok(cmds.includes('#set legitMine true'));
  assert.ok(cmds.includes('#set avoidance false'));

  const parsed = mergeNavConfig(DEFAULT_NAV_CONFIG, { allowBreak: 'false', allowPlace: '0', allowSprint: 'true' });
  assert.equal(parsed.config.allowBreak, false);
  assert.equal(parsed.config.allowPlace, false);
  assert.equal(parsed.config.allowSprint, true);
  const parsedMore = mergeNavConfig(DEFAULT_NAV_CONFIG, { allowBreak: 'off', allowPlace: 'yes', allowSprint: 'garbage', allowParkour: '' });
  assert.equal(parsedMore.config.allowBreak, false);
  assert.equal(parsedMore.config.allowPlace, true);
  assert.equal(parsedMore.config.allowSprint, true);
  assert.equal(parsedMore.config.allowParkour, false);

  const shaped = mergeNavConfig(DEFAULT_NAV_CONFIG, { routeShape: ' SPIRAL ', digCost: 1000, placeCost: 0, hazard: true });
  assert.equal(shaped.config.routeShape, 'spiral');
  assert.equal(shaped.config.digCost, 100);
  assert.equal(shaped.config.placeCost, 0.1);
  assert.equal('hazard' in shaped.config, false);
  assert.equal(mergeNavConfig(DEFAULT_NAV_CONFIG, { routeShape: 'shaft' }).config.routeShape, 'auto');
  assert.equal(mergeNavConfig(DEFAULT_NAV_CONFIG, { maxFallHeight: 'not-a-number' }).config.maxFallHeight, 3);
  assert.equal(mergeNavConfig(DEFAULT_NAV_CONFIG, { allowBreak: undefined }).config.allowBreak, true);
  assert.deepEqual(mergeNavConfig(null, null).config, DEFAULT_NAV_CONFIG);

  const commands = toBaritoneSetCommands({
    allowPlace: false,
    allowSprint: false,
    digCost: 5,
    placeCost: 20,
    autoTool: false,
  });
  assert.deepEqual(commands, [
    '#set allowPlace false',
    '#set allowSprint false',
    '#set autoTool false',
    '#set blockBreakAdditionalPenalty 20',
    '#set blockPlacementPenalty 400',
  ]);
});

/* ------------------------------- actions --------------------------------- */

void test('tunnelSpec derives clamped boxes from the player view and crop metadata validates maturity', () => {
  const state: TunnelState = { position: { x: 10.7, y: 64.2, z: -3.9 }, yawDeg: 0 };
  const args: TunnelArgs = {
    height: 3,
    width: 2,
    depth: 4,
    timeoutMs: 1500,
    waitMs: 0,
    allowPlace: true,
    allowBreak: false,
    collect: true,
  };
  const spec = tunnelSpec(state, args);
  assert.deepEqual(spec.from, { x: 11, y: 64, z: -3 });
  assert.deepEqual(spec.to, { x: 10, y: 66, z: 0 });
  assert.equal(spec.all, true);
  assert.equal(spec.max, 24);
  assert.equal(spec.timeoutMs, 1500);
  assert.equal(spec.waitMs, 0);
  assert.equal(spec.allowPlace, true);
  assert.equal(spec.allowBreak, false);
  assert.equal(spec.collect, true);

  const west = tunnelSpec(state, { direction: 'west', height: 2, width: 1, depth: 1 });
  assert.deepEqual(west.from, { x: 9, y: 64, z: -4 });
  assert.deepEqual(west.to, { x: 9, y: 65, z: -4 });

  const yawFacing = tunnelSpec({ position: { x: 0, y: 64, z: 0 }, yawDeg: 90 }, { height: 2, width: 1, depth: 2 });
  assert.deepEqual(yawFacing.from, { x: -1, y: 64, z: 0 });
  const clamped = tunnelSpec({ position: { x: 0, y: 64, z: 0 }, yawDeg: -90 }, { height: 99, width: 5, depth: 64 });
  assert.equal(clamped.max, 512);
  const fallback = tunnelSpec({ position: { x: 0, y: 64, z: 0 } }, { height: 'x', width: undefined, depth: '3' });
  assert.equal(fallback.max, 2 * 1 * 3);
  assert.deepEqual(fallback.from, { x: 0, y: 64, z: 1 });

  assert.equal(CROP_METADATA.get('wheat')?.seedItem, 'wheat_seeds');
  assert.equal(CROP_METADATA.get('nether_wart')?.matureAge, 3);
  assert.equal(cropMetadataFor('minecraft:wheat')?.seedItem, 'wheat_seeds');
  assert.equal(cropMetadataFor({ name: 'carrots' })?.matureAge, 7);
  assert.equal(cropMetadataFor('demo:tomato'), null);
  assert.equal(isMatureCrop({ name: 'wheat', properties: { age: 7 } }), true);
  assert.equal(isMatureCrop({ name: 'wheat', properties: { age: 6 } }), false);
  assert.equal(isMatureCrop({ name: 'carrots', metadata: 7 }), true);
  assert.equal(isMatureCrop({ name: 'beetroots', properties: { age: '3' } }), true);
  assert.equal(isMatureCrop({ name: 'minecraft:potatoes', properties: { age: 7 } }), true);
  assert.equal(isMatureCrop({ name: 'stone', properties: { age: 7 } }), false);
});

/* ----------------------------- block search ------------------------------ */

function syntheticBlockState(x: number, y: number, z: number): number {
  if (x === 16 && y === 0 && z === 0) return 2;
  return (x * 3 + y * 7 - z) % 4 === 0 ? 1 : 0;
}

function makeSearchBot(): BlockSearchBotLike {
  const position = {
    x: 15,
    y: -1,
    z: -2,
    floored: (): { x: number; y: number; z: number } => ({ x: 15, y: -1, z: -2 }),
  };
  return {
    entity: { position },
    registry: { blocksByStateId: [{ id: 0 }, { id: 1 }, { id: 12 }] },
    world: {
      getColumn: (cx: number, cz: number) => ({
        minY: -64,
        sections: Array.from({ length: 8 }, (_unused, sy) => ({
          palette: [0, 1, 2],
          get: (p: { readonly x: number; readonly y: number; readonly z: number }): number => (
            syntheticBlockState(cx * 16 + p.x, sy * 16 - 64 + p.y, cz * 16 + p.z)
          ),
        })),
      }),
    },
  };
}

void test('block search pure spatial helpers order sections and candidates deterministically', () => {
  assert.deepEqual(axisSections(0, 16), [
    { base: 0, d2: 0 },
    { base: -16, d2: 1 },
    { base: 16, d2: 256 },
  ]);
  const hits = [
    { x: 2, y: 0, z: 0, d2: 4 },
    { x: 0, y: 0, z: 1, d2: 1 },
    { x: 1, y: 0, z: 0, d2: 1 },
  ];
  assert.deepEqual([...hits].sort(compareBlockSearchHits), [
    { x: 0, y: 0, z: 1, d2: 1 },
    { x: 1, y: 0, z: 0, d2: 1 },
    { x: 2, y: 0, z: 0, d2: 4 },
  ]);
});

void test('block search matches a brute-force sphere across chunk edges, negative Y and boundaries', () => {
  const bot = makeSearchBot();
  assert.deepEqual(searchLoadedBlocks(bot, [12], 6, 1).positions, [{ x: 16, y: 0, z: 0 }]);

  const expected: { x: number; y: number; z: number; d2: number }[] = [];
  for (let offsetX = -18; offsetX <= 18; offsetX++) {
    for (let offsetY = -18; offsetY <= 18; offsetY++) {
      for (let offsetZ = -18; offsetZ <= 18; offsetZ++) {
        const d2 = offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ;
        if (d2 > 18 * 18) continue;
        const x = 15 + offsetX;
        const y = -1 + offsetY;
        const z = -2 + offsetZ;
        const state = syntheticBlockState(x, y, z);
        if (state === 1 || state === 2) expected.push({ x, y, z, d2 });
      }
    }
  }
  expected.sort(compareBlockSearchHits);
  const result = searchLoadedBlocks(bot, [1, 12], 18, 25, { exactTotal: true });
  assert.equal(result.total, expected.length);
  assert.deepEqual(result.positions, expected.slice(0, 25).map(({ x, y, z }) => ({ x, y, z })));
  assert.deepEqual(searchLoadedBlocks(bot, [1, 12], 18, 25).positions, result.positions);
  const coverage = result.coverage;
  assert.ok(coverage);
  assert.equal(coverage.complete, true);
  assert.equal(coverage.loaded, coverage.requested);
  assert.ok(coverage.loaded > 1);
});

void test('block search survey reports incomplete coverage without loading missing chunks and yields via scheduler', async () => {
  const bot: BlockSearchBotLike = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    registry: { blocksByStateId: [{ id: 0 }, { id: 22 }] },
    world: {
      getColumn: (cx: number, cz: number) => (cx === -8 && cz === 0
        ? {
          minY: 64,
          sections: [{
            palette: [0, 1],
            get: (p: { readonly x: number; readonly y: number; readonly z: number }): number => (
              Number(p.x === 0 && p.y === 0 && p.z === 0)
            ),
          }],
        }
        : null),
    },
  };
  const survey = await surveyLoadedBlocks(bot, [22], 160, 4, { exactTotal: true });
  assert.deepEqual(survey.positions, [{ x: -128, y: 64, z: 0 }]);
  const coverage = survey.coverage;
  assert.ok(coverage);
  assert.equal(coverage.loaded, 1);
  assert.equal(coverage.complete, false);
  assert.ok(coverage.requested > 100);

  let yields = 0;
  let ticks = 0;
  const scheduler: BlockSearchScheduler = {
    nowMs: (): number => {
      ticks++;
      return ticks * 100;
    },
    scheduleYield: async (): Promise<void> => {
      yields++;
      await Promise.resolve();
    },
  };
  const cooperative = await surveyLoadedBlocks(bot, [22], 160, 4, { exactTotal: true }, scheduler);
  assert.ok(yields > 0);
  assert.deepEqual(cooperative.positions, survey.positions);
  assert.equal(cooperative.total, survey.total);
});

void test('block search falls back to findBlocks with normalized plain positions', () => {
  const queries: { matching: readonly number[]; maxDistance: number; count: number }[] = [];
  const bot: BlockSearchBotLike = {
    findBlocks: (query) => {
      queries.push(query);
      return [{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }, { x: 7, y: 8, z: 9 }];
    },
  };
  const result = searchLoadedBlocks(bot, [12], 6, 2);
  assert.deepEqual(result.positions, [{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }]);
  assert.equal(result.total, 3);
  assert.equal(result.coverage, undefined);
  assert.deepEqual(queries, [{ matching: [12], maxDistance: 6, count: 3 }]);
  assert.deepEqual(searchLoadedBlocks({}, [12], 6, 2), { positions: [], total: 0 });
});

/* ---------------------------- legacy parity ------------------------------ */

interface LegacyActionsModule {
  tunnelSpec(state: unknown, args: unknown): unknown;
}

interface LegacyConfigModule {
  mergeNavConfig(current: unknown, patch: unknown): { config: unknown; changed: unknown };
  toBaritoneSetCommands(patch: unknown): string[];
}

interface LegacyBlockSearchModule {
  searchLoadedBlocks(
    bot: unknown,
    ids: readonly number[],
    radius: number,
    limit: number,
    options?: unknown,
  ): { positions: readonly { x: number; y: number; z: number }[]; total: number };
}

void test('parity: migrated TS output matches legacy JS modules on the same inputs', async () => {
  const legacyActions = await import('../../src/legacy/core/navigation-actions.js') as unknown as LegacyActionsModule;
  const legacyConfig = await import('../../src/legacy/core/nav-config.js') as unknown as LegacyConfigModule;
  const legacySearch = await import('../../src/legacy/backends/block-search.js') as unknown as LegacyBlockSearchModule;

  const state: TunnelState = { position: { x: 10.7, y: 64.2, z: -3.9 }, yawDeg: 0 };
  for (const args of [
    { height: 3, width: 2, depth: 4, timeoutMs: 1500, waitMs: 0, allowPlace: true, allowBreak: false, collect: true },
    { direction: 'west', height: 2, width: 1, depth: 1 },
    { direction: 'north', height: 99, width: 5, depth: 64 },
  ]) {
    assert.deepEqual(tunnelSpec(state, args), legacyActions.tunnelSpec(state, args));
  }

  const patch = {
    allowBreak: 'false',
    maxFallHeight: 99,
    blocksToAvoidBreaking: ['minecraft:chest', 'spawner'],
    routeShape: 'SPIRAL',
    digCost: 5,
    placeCost: 20,
    legitMine: true,
  };
  const merged = mergeNavConfig(DEFAULT_NAV_CONFIG, patch);
  const legacyMerged = legacyConfig.mergeNavConfig(DEFAULT_NAV_CONFIG, patch);
  assert.deepEqual(merged.config, legacyMerged.config);
  assert.deepEqual(merged.changed, legacyMerged.changed);
  assert.deepEqual(toBaritoneSetCommands(merged.changed), legacyConfig.toBaritoneSetCommands(legacyMerged.changed));
  assert.deepEqual(toBaritoneSetCommands(merged.changed), legacyConfig.toBaritoneSetCommands(merged.changed));

  const bot = makeSearchBot();
  for (const [ids, radius, limit, options] of [
    [[12], 6, 1, undefined],
    [[1, 12], 18, 25, { exactTotal: true }],
  ] as const) {
    const migrated = searchLoadedBlocks(bot, ids, radius, limit, options);
    const legacy = options === undefined
      ? legacySearch.searchLoadedBlocks(bot, ids, radius, limit)
      : legacySearch.searchLoadedBlocks(bot, ids, radius, limit, options);
    assert.equal(migrated.total, legacy.total);
    assert.deepEqual(migrated.positions, legacy.positions.map(({ x, y, z }) => ({ x, y, z })));
  }
});

/* ------------------------ legacy A* parity via JSON ---------------------- */

void test('parity: migrated A* returns the same path, cost and failure reason as legacy JS', async () => {
  const legacyPathfinder = await import('../../src/legacy/core/unified-pathfinder.js') as unknown as {
    planUnifiedPath(options: unknown): {
      ok: boolean;
      reason: string;
      path: readonly { x: number; y: number; z: number }[];
      cost?: number;
      expanded?: number;
    };
  };
  const walls: PathPosition[] = [];
  for (let y = 64; y <= 65; y++) {
    for (let z = -2; z <= 2; z++) walls.push({ x: 3, y, z });
  }
  const scenarios: Record<string, unknown>[] = [
    {
      start: { x: 0, y: 64, z: 0 },
      goal: { kind: 'xz', x: 7, y: 64, z: 0, range: 0.5 },
      blocks: makeWorld({ walls }),
      bounds: { minX: -6, maxX: 12, minY: 60, maxY: 67, minZ: -6, maxZ: 6 },
    },
    {
      start: { x: 0, y: 64, z: 0 },
      goal: { kind: 'block', x: 5, y: 64, z: 0 },
      blocks: makeWorld({ hazards: [{ x: 2, y: 64, z: 0 }] }),
      bounds: { minX: -6, maxX: 12, minY: 60, maxY: 67, minZ: -6, maxZ: 6 },
    },
    {
      start: { x: 0, y: 64, z: 0 },
      goal: { kind: 'block', x: 10, y: 64, z: 0 },
      blocks: makeWorld({ minX: 0, maxX: 7, minY: 63, maxY: 65, minZ: 0, maxZ: 0 }),
      config: { survey: true, allowBreak: false },
    },
  ];
  for (const scenario of scenarios) {
    const migrated = planUnifiedPath(scenario);
    const legacy = legacyPathfinder.planUnifiedPath(scenario);
    assert.equal(migrated.ok, legacy.ok);
    assert.equal(migrated.reason, legacy.reason);
    assert.equal(migrated.cost, legacy.cost);
    assert.deepEqual(migrated.path.map(({ x, y, z }) => ({ x, y, z })), legacy.path.map(({ x, y, z }) => ({ x, y, z })));
  }
});
