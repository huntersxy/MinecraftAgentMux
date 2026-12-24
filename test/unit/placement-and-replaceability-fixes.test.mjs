import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import Vec3 from 'vec3';

import {
  isReplaceableBlock,
  isSoftObstructionBlock,
  isSolidSupportBlock,
} from '../../src/legacy/core/block-taxonomy.js';
import {
  doesBlockCollideOnPlacement,
  placementFootprint,
  playerAabbIntersectsBlock,
  playerOverlapsFootprint,
  rankStandCandidates,
  selectPlacementFace,
} from '../../src/legacy/core/placement-geometry.js';
import { GoalAvoidingBlocks, MineflayerNavigator } from '../../src/legacy/backends/mineflayer-nav.js';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { planUnifiedPath } from '../../src/legacy/core/unified-pathfinder.js';
import { StructureBuilder } from '../../src/legacy/core/skills/builder.js';
import { AgentSkills } from '../../src/legacy/core/skills/shortcuts.js';
import { analyzeStandingColumn } from '../../src/legacy/core/world-perception.js';
import pathfinderPkg from 'mineflayer-pathfinder';

const { goals } = pathfinderPkg;

test('block-taxonomy distinguishes directly replaceable blocks, soft ground cover, and solid floor supports', () => {
  // Directly replaceable in Minecraft (canBeReplaced)
  for (const b of [
    { name: 'air', isAir: true, boundingBox: 'empty', solid: false },
    { name: 'short_grass', boundingBox: 'empty', solid: false },
    { name: 'tall_grass', boundingBox: 'empty', solid: false },
    { name: 'fern', boundingBox: 'empty', solid: false },
    { name: 'large_fern', boundingBox: 'empty', solid: false },
    { name: 'dead_bush', boundingBox: 'empty', solid: false },
    { name: 'vine', boundingBox: 'empty', solid: false },
    { name: 'snow', properties: { layers: '1' }, boundingBox: 'empty', solid: false },
    { name: 'water', boundingBox: 'empty', solid: false },
    { name: 'seagrass', boundingBox: 'empty', solid: false },
    { name: 'modid:wild_grass', boundingBox: 'empty', solid: false },
    { name: 'modid:custom_replaceable', replaceable: true },
  ]) {
    assert.equal(isReplaceableBlock(b), true, `expected ${b.name} to be replaceable`);
    assert.equal(isSolidSupportBlock(b), false, `expected ${b.name} NOT to be a solid floor support`);
  }

  // Soft natural ground cover that is NOT natively replaceable on right-click (must be dug first)
  for (const b of [
    { name: 'dandelion', boundingBox: 'empty', solid: false },
    { name: 'poppy', boundingBox: 'empty', solid: false },
    { name: 'pink_petals', boundingBox: 'empty', solid: false },
    { name: 'snow', properties: { layers: '3' }, boundingBox: 'block', solid: true },
    { name: 'moss_carpet', boundingBox: 'block', solid: true },
    { name: 'leaf_litter', boundingBox: 'empty', solid: false },
    { name: 'red_mushroom', boundingBox: 'empty', solid: false },
    { name: 'oak_sapling', boundingBox: 'empty', solid: false },
    { name: 'modid:clover_patch', boundingBox: 'empty', solid: false },
    { name: 'modid:custom_flower', replaceable: false, boundingBox: 'empty', solid: false },
  ]) {
    assert.equal(isReplaceableBlock(b), false, `expected ${b.name} NOT to be directly replaceable`);
    assert.equal(isSoftObstructionBlock(b), true, `expected ${b.name} to be a clearable soft obstruction`);
    assert.equal(isSolidSupportBlock(b), false, `expected ${b.name} NOT to be a solid floor support`);
  }

  // Real solid blocks, structures, hazards, and crops must NOT be treated as soft obstructions
  for (const b of [
    { name: 'grass_block', boundingBox: 'block', solid: true },
    { name: 'snow_block', boundingBox: 'block', solid: true },
    { name: 'cobblestone', boundingBox: 'block', solid: true },
    { name: 'oak_planks', boundingBox: 'block', solid: true },
    { name: 'chest', boundingBox: 'block', solid: true },
    { name: 'torch', boundingBox: 'empty', solid: false },
    { name: 'rail', boundingBox: 'empty', solid: false },
    { name: 'oak_button', boundingBox: 'empty', solid: false },
    { name: 'wheat', properties: { age: 5 }, boundingBox: 'empty', solid: false },
    { name: 'lava', boundingBox: 'empty', solid: false },
  ]) {
    assert.equal(isSoftObstructionBlock(b), false, `expected ${b.name} NOT to be a soft obstruction`);
  }

  // Solid support works even when HeadlessMC omits boundingBox
  assert.equal(isSolidSupportBlock({ name: 'grass_block', solid: true }), true);
  assert.equal(isSolidSupportBlock({ name: 'cobblestone', solid: true, boundingBox: 'block' }), true);
  assert.equal(isSolidSupportBlock({ name: 'short_grass' }), false);
  assert.equal(isSolidSupportBlock({ name: 'dandelion' }), false);
});

test('placement-geometry detects feet, head, multi-block, and edge-grazing player overlaps accurately', () => {
  const target = { x: 5, y: 64, z: 5 };
  // Standing directly inside target (feet)
  assert.equal(playerAabbIntersectsBlock({ x: 5.5, y: 64, z: 5.5 }, target), true);
  // Standing directly below target (head overlaps target)
  assert.equal(playerAabbIntersectsBlock({ x: 5.5, y: 63, z: 5.5 }, target), true);
  // Standing ON TOP of target (feet at 65.0) must NOT falsely overlap block at y=64
  assert.equal(playerAabbIntersectsBlock({ x: 5.5, y: 65, z: 5.5 }, target), false);
  // Standing in adjacent cell x=6, but near the west edge (x=6.15 -> minX=5.83 < 6.0)
  assert.equal(playerAabbIntersectsBlock({ x: 6.15, y: 64, z: 5.5 }, target), true);
  // Centered in adjacent cell x=6 (x=6.5 -> minX=6.18 > 6.0)
  assert.equal(playerAabbIntersectsBlock({ x: 6.5, y: 64, z: 5.5 }, target), false);

  // Multi-block footprints for doors and beds
  const doorFootprint = placementFootprint({ x: 5, y: 64, z: 5 }, 'oak_door', 'south');
  assert.equal(doorFootprint.length, 2);
  assert.equal(playerOverlapsFootprint({ x: 5.5, y: 65, z: 5.5 }, doorFootprint), true);

  const bedFootprint = placementFootprint({ x: 5, y: 64, z: 5 }, 'red_bed', 'east');
  assert.deepEqual(bedFootprint, [{ x: 5, y: 64, z: 5 }, { x: 6, y: 64, z: 5 }]);
  assert.equal(playerOverlapsFootprint({ x: 6.5, y: 64, z: 5.5 }, bedFootprint), true);

  // Colliding vs non-colliding placeables
  assert.equal(doesBlockCollideOnPlacement('cobblestone'), true);
  assert.equal(doesBlockCollideOnPlacement('oak_door'), true);
  assert.equal(doesBlockCollideOnPlacement('modid:custom_block'), true);
  assert.equal(doesBlockCollideOnPlacement('torch'), false);
  assert.equal(doesBlockCollideOnPlacement('oak_button'), false);

  // Stand candidate ranking excludes overlapping positions and includes adjacent elevated floor (dy=+1)
  const blocksMap = new Map();
  const put = (x, y, z, name, solid) => blocksMap.set(`${x},${y},${z}`, { x, y, z, name, isAir: name === 'air', solid, boundingBox: solid ? 'block' : 'empty' });
  for (let x = 2; x <= 8; x++) {
    for (let z = 2; z <= 8; z++) {
      put(x, 63, z, 'grass_block', true);
      put(x, 64, z, 'air', false);
      put(x, 65, z, 'air', false);
      put(x, 66, z, 'air', false);
    }
  }
  // Adjacent already-placed floor at (6, 64, 5) creates a valid dy=+1 stand at (6, 65, 5)
  put(6, 64, 5, 'cobblestone', true);
  // Grass at (4, 63, 5) is NOT solid floor support
  put(4, 63, 5, 'short_grass', false);

  const cands = rankStandCandidates(target, {
    footprint: [target],
    currentPos: { x: 5.5, y: 64, z: 5.5 },
    maxReach: 4.0,
    blocksMap,
  });
  assert.ok(cands.length > 0);
  assert.equal(cands.some((c) => c.x === 5 && (c.y === 64 || c.y === 63) && c.z === 5), false, 'must never pick overlapping stand');
  assert.equal(cands.some((c) => c.x === 6 && c.y === 65 && c.z === 5), true, 'must include standing on adjacent placed floor (dy=+1)');
  assert.equal(cands.some((c) => c.x === 4 && c.y === 64 && c.z === 5), false, 'must never treat short_grass as floor support');

  // Face selection skips grass/water and prefers visible solid support
  const face = selectPlacementFace(
    target,
    [
      { name: 'short_grass', solid: false, boundingBox: 'empty' }, // up (below is grass - invalid!)
      { name: 'water', solid: false, boundingBox: 'empty' },       // north
      { name: 'stone', solid: true, boundingBox: 'block' },        // south (z-1 = 4)
      { name: 'air', isAir: true, solid: false },                  // east
      { name: 'stone', solid: true, boundingBox: 'block' },        // west (x+1 = 6)
      { name: 'air', isAir: true, solid: false },                  // down
    ],
    { eyePos: { x: 4.5, y: 65.6, z: 5.5 } },
  );
  assert.equal(face, 'west');
});

test('GoalAvoidingBlocks and UnifiedPathfinder never end inside avoided placement targets or walk on grass as floor', () => {
  const target = { x: 10, y: 64, z: 10 };
  const goal = new GoalAvoidingBlocks(new goals.GoalNear(10, 64, 10, 3), [target], { target, maxReach: 4.0 });

  assert.equal(goal.isEnd(new Vec3(10, 64, 10)), false, 'feet in target must not satisfy goal');
  assert.equal(goal.isEnd(new Vec3(10, 63, 10)), false, 'head in target must not satisfy goal');
  assert.equal(goal.isEnd(new Vec3(11, 64, 10)), true, 'adjacent non-overlapping cell satisfies goal');
  assert.ok(goal.heuristic(new Vec3(10, 64, 10)) > 0, 'overlapping cell must not have zero heuristic');

  // MineflayerNavigator._isAtGoal and _goalSatisfied enforce exact AABB non-overlap
  const nav = Object.create(MineflayerNavigator.prototype);
  nav.bot = { entity: { position: new Vec3(10.5, 64, 10.5) } };
  const task = { type: 'goto', _goal: goal };
  assert.equal(nav._isAtGoal(task, new Vec3(10.5, 64, 10.5)), false, 'standing in target is not at goal');
  assert.equal(nav._isAtGoal(task, new Vec3(11.15, 64, 10.5)), false, 'edge-grazing target is not at goal');
  assert.equal(nav._isAtGoal(task, new Vec3(11.5, 64, 10.5)), true, 'centered adjacent cell is at goal');
  assert.equal(nav._goalSatisfied(goal), false);
  nav.bot.entity.position = new Vec3(11.5, 64, 10.5);
  assert.equal(nav._goalSatisfied(goal), true);

  // UnifiedPathfinder: starting at target A with avoidPositions:[A] steps OFF A to adjacent tile
  const blocks = [];
  for (let x = 8; x <= 12; x++) {
    for (let z = 8; z <= 12; z++) {
      blocks.push({ x, y: 63, z, name: 'stone', solid: true });
      blocks.push({ x, y: 64, z, name: 'air', isAir: true, solid: false });
      blocks.push({ x, y: 65, z, name: 'air', isAir: true, solid: false });
    }
  }
  const stepOff = planUnifiedPath({
    start: { x: 10, y: 64, z: 10 },
    goal: { kind: 'near', x: 10, y: 64, z: 10, range: 2, avoidPositions: [target] },
    blocks,
    config: { allowBreak: false },
  });
  assert.equal(stepOff.ok, true);
  const endNode = stepOff.path[stepOff.path.length - 1];
  assert.notDeepEqual({ x: endNode.x, y: endNode.y, z: endNode.z }, target, 'must step off target A');

  // UnifiedPathfinder: approaching from afar stops at a non-overlapping cell, NOT at A
  const approach = planUnifiedPath({
    start: { x: 8, y: 64, z: 10 },
    goal: { kind: 'near', x: 10, y: 64, z: 10, range: 2, avoidPositions: [target] },
    blocks,
    config: { allowBreak: false },
  });
  assert.equal(approach.ok, true);
  const approachEnd = approach.path[approach.path.length - 1];
  assert.notDeepEqual({ x: approachEnd.x, y: approachEnd.y, z: approachEnd.z }, target);

  // UnifiedPathfinder: short_grass without explicit `solid` must NOT be treated as solid floor
  const grassPit = [
    { x: 0, y: 63, z: 0, name: 'stone', solid: true },
    { x: 0, y: 64, z: 0, name: 'air', isAir: true, solid: false },
    { x: 0, y: 65, z: 0, name: 'air', isAir: true, solid: false },
    { x: 1, y: 63, z: 0, name: 'short_grass' }, // no explicit solid flag
    { x: 1, y: 64, z: 0, name: 'air', isAir: true, solid: false },
    { x: 1, y: 65, z: 0, name: 'air', isAir: true, solid: false },
  ];
  const overGrass = planUnifiedPath({
    start: { x: 0, y: 64, z: 0 },
    goal: { kind: 'block', x: 1, y: 64, z: 0 },
    blocks: grassPit,
    config: { allowBreak: false },
  });
  assert.equal(overGrass.ok, false, 'pathfinder must not walk across short_grass as solid floor');

  // world-perception analyzeStandingColumn must also reject short_grass as floor
  const col = analyzeStandingColumn({
    position: { x: 1, y: 64, z: 0 },
    blocks: [
      { x: 1, y: 64, z: 0, name: 'air', isAir: true, solid: false },
      { x: 1, y: 65, z: 0, name: 'air', isAir: true, solid: false },
      { x: 1, y: 63, z: 0, name: 'short_grass', isAir: false, solid: true }, // even if mis-flagged
      { x: 1, y: 62, z: 0, name: 'air', isAir: true, solid: false },
    ],
    maxDrop: 0,
    scanBelow: 2,
  });
  assert.equal(col.ok, false);
  assert.equal(col.reason, 'NO_SUPPORT_BLOCK');
});

test('MineflayerBackend place_block rejects player overlap, rejects grass support, and never reports unchanged grass as placed', async () => {
  const world = new Map();
  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const put = (x, y, z, name, boundingBox = 'block', stateId = 1) => {
    world.set(`${x},${y},${z}`, {
      name,
      boundingBox,
      stateId,
      position: new Vec3(x, y, z),
    });
  };
  put(5, 63, 5, 'grass_block', 'block', 10);
  put(5, 64, 5, 'short_grass', 'empty', 20);
  put(5, 65, 5, 'air', 'empty', 0);

  let placeBlockCalls = 0;
  let shouldMutateOnPlace = false;
  const bot = {
    entity: { position: new Vec3(5.5, 64, 5.5), height: 1.8, yaw: 0, pitch: 0 },
    heldItem: { name: 'cobblestone', count: 16, slot: 36 },
    inventory: { slots: Array(46).fill(null), items: () => [] },
    registry: {},
    blockAt: (p) => world.get(key(p)) || { name: 'air', boundingBox: 'empty', stateId: 0, position: p.floored() },
    placeBlock: async () => {
      placeBlockCalls++;
      if (shouldMutateOnPlace) put(5, 64, 5, 'cobblestone', 'block', 30);
    },
    waitForTicks: async () => {},
  };
  const backend = new MineflayerBackend({ config: {}, logger: { info() {}, warn() {}, debug() {} } });
  backend.bot = bot;
  backend.connected = true;
  backend.inWorld = true;

  // 1) Standing inside target A=(5,64,5) fails fast with PLACEMENT_OVERLAPS_PLAYER
  await assert.rejects(
    backend.interact({ action: 'place_block', x: 5, y: 64, z: 5, face: 'up' }),
    (err) => err.details?.reason === 'PLACEMENT_OVERLAPS_PLAYER',
  );
  assert.equal(placeBlockCalls, 0);

  // 2) Standing beneath target (head in target) also fails fast
  bot.entity.position = new Vec3(5.5, 63, 5.5);
  await assert.rejects(
    backend.interact({ action: 'place_block', x: 5, y: 64, z: 5, face: 'up' }),
    (err) => err.details?.reason === 'PLACEMENT_OVERLAPS_PLAYER',
  );
  assert.equal(placeBlockCalls, 0);

  // 3) Reject short_grass as support block (placing at (5,65,5) with face='up' -> reference is short_grass at (5,64,5))
  bot.entity.position = new Vec3(7.5, 64, 5.5);
  await assert.rejects(
    backend.interact({ action: 'place_block', x: 5, y: 65, z: 5, face: 'up' }),
    (err) => err.details?.reason === 'SUPPORT_BLOCK_MISSING',
  );

  // 4) If placement on short_grass does NOT actually change the block, placed MUST be false!
  shouldMutateOnPlace = false;
  const unchanged = await backend.interact({ action: 'place_block', x: 5, y: 64, z: 5, face: 'up' });
  assert.equal(unchanged.placed, false, 'unchanged short_grass must NEVER report placed=true');
  assert.equal(unchanged.blockAfter, 'short_grass');

  // 5) When placement genuinely replaces short_grass with cobblestone, placed is true!
  shouldMutateOnPlace = true;
  const replaced = await backend.interact({ action: 'place_block', x: 5, y: 64, z: 5, face: 'up' });
  assert.equal(replaced.placed, true);
  assert.equal(replaced.blockAfter, 'cobblestone');
});

test('AgentSkills place_block steps off overlapping target (feet, head, edge-graze) and clears non-replaceable flora', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-place-fix-'));
  try {
    const world = new Map();
    const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    const setBlock = (x, y, z, name, { solid = true, boundingBox = solid ? 'block' : 'empty', properties = {} } = {}) => {
      world.set(`${x},${y},${z}`, { x, y, z, name, isAir: name === 'air', solid, boundingBox, properties });
    };
    for (let x = 2; x <= 8; x++) {
      for (let z = 2; z <= 8; z++) {
        setBlock(x, 63, z, 'grass_block', { solid: true });
        setBlock(x, 64, z, 'air', { solid: false });
        setBlock(x, 65, z, 'air', { solid: false });
        setBlock(x, 66, z, 'air', { solid: false });
      }
    }
    setBlock(5, 64, 5, 'dandelion', { solid: false, boundingBox: 'empty' });

    const playerPos = { x: 5.5, y: 64, z: 5.5 }; // Standing directly ON target A=(5,64,5)!
    const gotoCalls = [];
    const digCalls = [];
    const placeCalls = [];
    let heldItem = null;

    const backend = {
      name: 'mineflayer',
      state: async () => ({
        inWorld: true,
        health: 20,
        position: { ...playerPos },
        blockPosition: { x: Math.floor(playerPos.x), y: Math.floor(playerPos.y), z: Math.floor(playerPos.z) },
        game: { dimension: 'overworld', gameMode: 'survival' },
      }),
      blocksAt: async ({ positions }) => ({
        blocks: positions.map((p) => world.get(key(p)) || { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' }),
      }),
      equip: async ({ item }) => { heldItem = item; return { ok: true }; },
      goto: async (args) => {
        gotoCalls.push(args);
        playerPos.x = Math.floor(args.x) + 0.5;
        playerPos.y = Math.floor(args.y);
        playerPos.z = Math.floor(args.z) + 0.5;
        return { ok: true, taskId: `t-${gotoCalls.length}` };
      },
      interact: async (args) => {
        if (args.action === 'dig_block') {
          digCalls.push({ x: args.x, y: args.y, z: args.z });
          setBlock(args.x, args.y, args.z, 'air', { solid: false });
          return { ok: true, broken: true };
        }
        if (args.action === 'place_block') {
          assert.equal(
            playerAabbIntersectsBlock(playerPos, args),
            false,
            `place_block must never execute while player (${JSON.stringify(playerPos)}) overlaps (${args.x},${args.y},${args.z})`,
          );
          const cur = world.get(key(args));
          assert.equal(isReplaceableBlock(cur), true, `target must be cleared before place_block (found ${cur?.name})`);
          placeCalls.push({ x: args.x, y: args.y, z: args.z, face: args.face, item: heldItem });
          setBlock(args.x, args.y, args.z, heldItem || 'cobblestone', { solid: true });
          return { ok: true, placed: true, blockAfter: heldItem || 'cobblestone' };
        }
        return { ok: true };
      },
    };

    const skills = new AgentSkills({
      config: { stateDir: dir, cacheDir: dir },
      session: { host: '127.0.0.1', port: 25565 },
      _requireCapability: () => backend,
    });

    const res = await skills.world({ action: 'place_block', x: 5, y: 64, z: 5, item: 'cobblestone' });
    assert.equal(res.placed, true);
    assert.equal(digCalls.length, 1, 'dandelion must be dug before placing floor block');
    assert.equal(placeCalls.length, 1);
    assert.ok(gotoCalls.length >= 1, 'bot must step off target A before placing');
    assert.equal(gotoCalls.every((g) => g.goal === 'block' && g.range === 0), true, 'repositioning must use exact range=0 stand');
    assert.notDeepEqual({ x: Math.floor(playerPos.x), y: playerPos.y, z: Math.floor(playerPos.z) }, { x: 5, y: 64, z: 5 });
    assert.equal(world.get('5,64,5').name, 'cobblestone');

    // Now test HEAD overlap: stand at (6, 64, 5) and place wall block at (6, 65, 5)
    playerPos.x = 6.5;
    playerPos.y = 64;
    playerPos.z = 5.5;
    const resHead = await skills.world({ action: 'place_block', x: 6, y: 65, z: 5, item: 'oak_planks' });
    assert.equal(resHead.placed, true);
    assert.equal(world.get('6,65,5').name, 'oak_planks');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('StructureBuilder builds floors over grass, tall_grass, ferns, flowers, snow, water, and modded flora without skipping them', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-builder-flora-'));
  try {
    const world = new Map();
    const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    const setBlock = (x, y, z, name, { solid = true, boundingBox = solid ? 'block' : 'empty', properties = {} } = {}) => {
      world.set(`${x},${y},${z}`, { x, y, z, name, isAir: name === 'air', solid, boundingBox, properties });
    };

    for (let x = -2; x <= 6; x++) {
      for (let z = -2; z <= 6; z++) {
        setBlock(x, 63, z, 'grass_block', { solid: true });
        setBlock(x, 64, z, 'air', { solid: false });
        setBlock(x, 65, z, 'air', { solid: false });
        setBlock(x, 66, z, 'air', { solid: false });
      }
    }

    // Cover the 3x3 floor (0..2, 64, 0..2) with EVERY class of natural ground cover!
    setBlock(0, 64, 0, 'short_grass', { solid: false });
    setBlock(1, 64, 0, 'tall_grass', { solid: false });
    setBlock(1, 65, 0, 'tall_grass', { solid: false }); // upper half in interior air!
    setBlock(2, 64, 0, 'fern', { solid: false });
    setBlock(0, 64, 1, 'dandelion', { solid: false });
    setBlock(1, 64, 1, 'poppy', { solid: false });
    setBlock(2, 64, 1, 'snow', { solid: true, boundingBox: 'block', properties: { layers: '3' } });
    setBlock(0, 64, 2, 'moss_carpet', { solid: true, boundingBox: 'block' });
    setBlock(1, 64, 2, 'water', { solid: false });
    setBlock(2, 64, 2, 'modid:meadow_clover', { solid: false });

    // Start the bot standing right in the middle of the floor footprint!
    const playerPos = { x: 1.5, y: 64, z: 1.5 };
    let heldItem = null;
    const dugPositions = [];

    const backend = {
      name: 'mineflayer',
      state: async () => ({
        inWorld: true,
        health: 20,
        position: { ...playerPos },
        blockPosition: { x: Math.floor(playerPos.x), y: Math.floor(playerPos.y), z: Math.floor(playerPos.z) },
        game: { dimension: 'overworld', gameMode: 'survival' },
      }),
      inventory: async () => ({ counts: { cobblestone: 32 }, items: [] }),
      blocksAt: async ({ positions }) => ({
        blocks: positions.map((p) => world.get(key(p)) || { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' }),
      }),
      equip: async ({ item }) => { heldItem = item; return { ok: true }; },
      goto: async (args) => {
        // Respect avoidPositions if provided
        const avoid = args.avoidPositions || [];
        const dest = { x: Math.floor(args.x), y: Math.floor(args.y), z: Math.floor(args.z) };
        if (avoid.some((a) => a.x === dest.x && a.z === dest.z && (a.y === dest.y || a.y === dest.y + 1))) {
          return { ok: false, error: { reason: 'OVERLAPS_AVOID' } };
        }
        playerPos.x = dest.x + 0.5;
        playerPos.y = dest.y;
        playerPos.z = dest.z + 0.5;
        return { ok: true, taskId: 'mock-go' };
      },
      interact: async (args) => {
        if (args.action === 'dig_block') {
          dugPositions.push(`${args.x},${args.y},${args.z}`);
          setBlock(args.x, args.y, args.z, 'air', { solid: false });
          return { ok: true, broken: true };
        }
        if (args.action === 'place_block') {
          assert.equal(playerAabbIntersectsBlock(playerPos, args), false, 'must never overlap player during build');
          const cur = world.get(key(args));
          if (cur && !isReplaceableBlock(cur)) {
            throw new Error(`Occupied by non-replaceable ${cur.name}`);
          }
          setBlock(args.x, args.y, args.z, heldItem, { solid: true });
          return { ok: true, placed: true, blockAfter: heldItem };
        }
        return { ok: true };
      },
    };

    const agent = {
      config: { stateDir: dir, cacheDir: dir },
      session: { host: '127.0.0.1', port: 25565 },
      events: { emitEvent() {} },
      _requireCapability: () => backend,
    };
    const skills = new AgentSkills(agent);
    const builder = new StructureBuilder(skills);

    const blocks = [];
    for (let x = 0; x <= 2; x++) {
      for (let z = 0; z <= 2; z++) {
        blocks.push({ x, y: 64, z, name: 'cobblestone' });
        blocks.push({ x, y: 65, z, name: 'air' });
      }
    }

    // 1) Plan MUST classify all 9 floor tiles + 1 interior tall_grass as missing (NOT mismatched!)
    const plan = await builder.plan({ blocks });
    assert.equal(plan.mismatched, 0, `none of the natural ground cover should be mismatched: ${JSON.stringify(plan.mismatchedBlocks)}`);
    assert.equal(plan.missing, 10, '9 floor tiles + 1 upper tall_grass in interior air');
    assert.equal(plan.materialsNeeded.cobblestone, 9, 'materialsNeeded must count all 9 floor tiles covered in grass/flowers');

    // 2) Execute with default replaceMismatched=false MUST build the entire floor and clear interior grass!
    const exec = await builder.execute({ blocks, requireMaterials: true });
    assert.equal(exec.ok, true, `build failed: ${JSON.stringify(exec.failed)}`);
    assert.equal(exec.verified, true);
    assert.equal(exec.failed.length, 0);
    assert.equal(exec.remaining, 0);

    for (let x = 0; x <= 2; x++) {
      for (let z = 0; z <= 2; z++) {
        assert.equal(world.get(`${x},64,${z}`).name, 'cobblestone', `floor (${x},64,${z}) must be cobblestone`);
        assert.equal(world.get(`${x},65,${z}`).name, 'air', `interior (${x},65,${z}) must be air`);
      }
    }
    // Non-replaceable clutter (dandelion, poppy, snow[3], moss_carpet, modded clover, interior tall_grass) were dug
    assert.ok(dugPositions.includes('0,64,1'), 'dandelion dug');
    assert.ok(dugPositions.includes('1,64,1'), 'poppy dug');
    assert.ok(dugPositions.includes('2,64,1'), 'snow[layers=3] dug');
    assert.ok(dugPositions.includes('0,64,2'), 'moss_carpet dug');
    assert.ok(dugPositions.includes('2,64,2'), 'modded clover dug');
    assert.ok(dugPositions.includes('1,65,0'), 'interior tall_grass cleared');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('StructureBuilder repair / replaceMismatched digs solid mismatched blocks before placing and prepareSite rejects grass as support', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-builder-repair-'));
  try {
    const world = new Map();
    const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    const setBlock = (x, y, z, name, { solid = true, boundingBox = solid ? 'block' : 'empty' } = {}) => {
      world.set(`${x},${y},${z}`, { x, y, z, name, isAir: name === 'air', solid, boundingBox });
    };
    for (let x = -2; x <= 4; x++) {
      for (let z = -2; z <= 4; z++) {
        setBlock(x, 62, z, 'stone', { solid: true });
        setBlock(x, 63, z, 'grass_block', { solid: true });
        setBlock(x, 64, z, 'air', { solid: false });
        setBlock(x, 65, z, 'air', { solid: false });
      }
    }
    // Solid dirt at (0, 64, 0) where cobblestone floor is desired
    setBlock(0, 64, 0, 'dirt', { solid: true });
    // Hole in support at (1, 63, 0) filled only with short_grass (must be detected as hole!)
    setBlock(1, 63, 0, 'short_grass', { solid: false });

    const playerPos = { x: -1.5, y: 64, z: 0.5 };
    let heldItem = null;
    const backend = {
      name: 'mineflayer',
      state: async () => ({
        inWorld: true,
        health: 20,
        position: { ...playerPos },
        blockPosition: { x: Math.floor(playerPos.x), y: Math.floor(playerPos.y), z: Math.floor(playerPos.z) },
        game: { dimension: 'overworld', gameMode: 'survival' },
      }),
      inventory: async () => ({ counts: { cobblestone: 16, dirt: 16 }, items: [] }),
      blocksAt: async ({ positions }) => ({
        blocks: positions.map((p) => world.get(key(p)) || { ...p, name: 'air', isAir: true, solid: false, boundingBox: 'empty' }),
      }),
      equip: async ({ item }) => { heldItem = item; return { ok: true }; },
      goto: async (args) => {
        playerPos.x = Math.floor(args.x) + 0.5;
        playerPos.y = Math.floor(args.y);
        playerPos.z = Math.floor(args.z) + 0.5;
        return { ok: true, taskId: 'mock-go' };
      },
      interact: async (args) => {
        if (args.action === 'dig_block') {
          setBlock(args.x, args.y, args.z, 'air', { solid: false });
          return { ok: true, broken: true };
        }
        if (args.action === 'place_block') {
          const cur = world.get(key(args));
          if (cur && !isReplaceableBlock(cur)) throw new Error(`Occupied by ${cur.name}`);
          setBlock(args.x, args.y, args.z, heldItem, { solid: true });
          return { ok: true, placed: true, blockAfter: heldItem };
        }
        return { ok: true };
      },
    };
    const skills = new AgentSkills({
      config: { stateDir: dir, cacheDir: dir },
      session: { host: '127.0.0.1', port: 25565 },
      events: { emitEvent() {} },
      _requireCapability: () => backend,
    });
    const builder = new StructureBuilder(skills);

    const blocks = [
      { x: 0, y: 64, z: 0, name: 'cobblestone' },
      { x: 1, y: 64, z: 0, name: 'cobblestone' },
    ];

    // prepareSite must detect short_grass at (1,63,0) as a hole and fill it
    const prep = await builder.prepareSite({ blocks, fillMaterial: 'dirt' });
    assert.equal(prep.holesDetected, 1);
    assert.equal(prep.filled, 1);
    assert.equal(world.get('1,63,0').name, 'dirt');

    // repair / replaceMismatched must dig the solid dirt at (0,64,0) and place cobblestone
    const repaired = await builder.handle({ action: 'repair', blocks, requireMaterials: true });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.verified, true);
    assert.equal(world.get('0,64,0').name, 'cobblestone');
    assert.equal(world.get('1,64,0').name, 'cobblestone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
