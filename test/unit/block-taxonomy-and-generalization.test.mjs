import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isHazardBlockName,
  isReplaceableBlock,
  isCropBlock,
  isOpenableBlock,
  isSafeBuildingBlockItem,
  isStructureBlockName,
  isUnbreakableBlock,
  stripMinecraftNamespace,
} from '../../src/legacy/core/block-taxonomy.js';
import { evaluateDanger, isLavaBlockName, isWaterBlockName, updateStuckTracker, createStuckTracker } from '../../src/legacy/core/nav-guard.js';
import { mergeNavConfig, DEFAULT_NAV_CONFIG } from '../../src/legacy/core/nav-config.js';
import { analyzeStandingColumn } from '../../src/legacy/core/world-perception.js';
import { planUnifiedPath } from '../../src/legacy/core/unified-pathfinder.js';

test('block-taxonomy avoids substring false positives and handles namespaces generically', () => {
  assert.equal(stripMinecraftNamespace('minecraft:stone'), 'stone');
  assert.equal(stripMinecraftNamespace('create:zinc_ore'), 'create:zinc_ore');

  // Hazards: real hazards match, decorative/mineral lookalikes do not
  assert.equal(isHazardBlockName('minecraft:lava'), true);
  assert.equal(isHazardBlockName('minecraft:cactus'), true);
  assert.equal(isHazardBlockName('modid:thorn_bush'), true);
  assert.equal(isHazardBlockName('minecraft:fire_coral'), false);
  assert.equal(isHazardBlockName('modid:lavastone_bricks'), false);

  // Replaceable: short_grass / air / water are replaceable; grass_block / snow_block are NOT
  assert.equal(isReplaceableBlock({ name: 'minecraft:short_grass', boundingBox: 'empty' }), true);
  assert.equal(isReplaceableBlock({ name: 'minecraft:grass_block', boundingBox: 'block' }), false);
  assert.equal(isReplaceableBlock({ name: 'minecraft:snow_block', boundingBox: 'block' }), false);

  // Generic crop & openable detection via block properties (works for modded blocks)
  assert.equal(isCropBlock({ name: 'immersiveengineering:hemp', properties: { age: 4 } }), true);
  assert.equal(isOpenableBlock({ name: 'modid:bamboo_gate', properties: { open: false } }), true);

  // Generic safe building block selection (not restricted to 5 hardcoded names)
  assert.equal(isSafeBuildingBlockItem('cobbled_deepslate'), true);
  assert.equal(isSafeBuildingBlockItem('oak_planks'), true);
  assert.equal(isSafeBuildingBlockItem('sand'), false);
  assert.equal(isSafeBuildingBlockItem('tnt'), false);
  assert.equal(isSafeBuildingBlockItem('lava'), false);

  // Unbreakable & structure checks
  assert.equal(isUnbreakableBlock({ name: 'modid:vault_wall', hardness: -1 }), true);
  assert.equal(isStructureBlockName({ name: 'modid:custom_pedestal', isBlockEntity: true }), true);
});

test('nav-guard handles minecraft: namespaces, zero health death, and NaN coordinates', () => {
  assert.equal(isWaterBlockName('minecraft:water'), true);
  assert.equal(isLavaBlockName('minecraft:flowing_lava'), true);

  const d = evaluateDanger({ health: 0, dead: false });
  assert.equal(d.reason, 'DEATH');

  const tracker = createStuckTracker();
  assert.equal(updateStuckTracker(tracker, { pos: { x: NaN, y: 64, z: 0 } }).status, 'unknown');
  assert.equal(tracker.lastPos, null);
});

test('nav-config parses boolean strings accurately', () => {
  const { config } = mergeNavConfig(DEFAULT_NAV_CONFIG, { allowBreak: 'false', allowPlace: '0', allowSprint: 'true' });
  assert.equal(config.allowBreak, false);
  assert.equal(config.allowPlace, false);
  assert.equal(config.allowSprint, true);
});

test('world-perception honors explicit maxDrop: 0 and ignores unloaded cells below found support', () => {
  const blocks = [
    { x: 0, y: 1, z: 0, name: 'air', isAir: true, solid: false },
    { x: 0, y: 2, z: 0, name: 'air', isAir: true, solid: false },
    { x: 0, y: 0, z: 0, name: 'stone', isAir: false, solid: true },
  ];
  const res = analyzeStandingColumn({ position: { x: 0, y: 1, z: 0 }, blocks, maxDrop: 0, scanBelow: 6 });
  assert.equal(res.ok, true);
  assert.equal(res.maxDrop, 0);
  assert.equal(res.verticalGap, 0);
});

test('unified-pathfinder checks climb headroom and drop vertical clearance', () => {
  const blocks = [];
  for (let x = 0; x <= 2; x++) {
    for (let y = 0; y <= 4; y++) {
      blocks.push({ x, y, z: 0, name: 'air', isAir: true, solid: false });
    }
  }
  const set = (x, y, z, name) => {
    const idx = blocks.findIndex((b) => b.x === x && b.y === y && b.z === z);
    const rec = { x, y, z, name, isAir: false, solid: true };
    if (idx >= 0) blocks[idx] = rec;
    else blocks.push(rec);
  };
  // Floor at y=0, step up at x=1 (y=1 solid), ceiling blocking jump at (0, 3, 0)
  set(0, 0, 0, 'stone');
  set(1, 0, 0, 'stone');
  set(1, 1, 0, 'stone');
  set(0, 3, 0, 'bedrock');
  const blocked = planUnifiedPath({
    start: { x: 0, y: 1, z: 0 },
    goal: { kind: 'block', x: 1, y: 2, z: 0 },
    blocks,
    config: { allowBreak: false },
  });
  assert.equal(blocked.ok, false);
});
