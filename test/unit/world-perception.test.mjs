import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeEntrance, analyzeStandingColumn } from '../../src/legacy/core/world-perception.js';

const block = (x, y, z, name, { isAir = false, solid = false } = {}) => ({ x, y, z, name, isAir, solid });

test('analyzeEntrance detects a two-block elevation gap at a doorway', () => {
  const blocks = [
    block(0, 10, 0, 'jungle_door'),
    block(0, 11, 0, 'jungle_door'),
    block(0, 8, -1, 'grass_block', { solid: true }),
    block(0, 9, -1, 'air', { isAir: true }),
    block(0, 10, -1, 'air', { isAir: true }),
    block(0, 11, -1, 'air', { isAir: true }),
    block(0, 9, 1, 'air', { isAir: true }),
    block(0, 10, 1, 'oak_planks', { solid: true }),
    block(0, 11, 1, 'air', { isAir: true }),
    block(0, 12, 1, 'air', { isAir: true }),
  ];
  const result = analyzeEntrance({ door: { x: 0, y: 10, z: 0 }, blocks });
  assert.equal(result.isDoor, true);
  assert.equal(result.levelGap, 2);
  assert.equal(result.requiredSteps, 1);
  assert.equal(result.reason, 'LEVEL_GAP_TOO_HIGH');
  assert.match(result.recommendation, /Add 1 step/);
});

test('analyzeEntrance accepts a normal one-block jump and reports that a door must be opened', () => {
  const blocks = [
    block(0, 10, 0, 'oak_door'),
    block(0, 11, 0, 'oak_door'),
    block(0, 9, -1, 'grass_block', { solid: true }),
    block(0, 10, -1, 'air', { isAir: true }),
    block(0, 11, -1, 'air', { isAir: true }),
    block(0, 10, 1, 'oak_planks', { solid: true }),
    block(0, 11, 1, 'air', { isAir: true }),
    block(0, 12, 1, 'air', { isAir: true }),
  ];
  const result = analyzeEntrance({ door: { x: 0, y: 10, z: 0 }, blocks });
  assert.equal(result.ok, true);
  assert.equal(result.levelGap, 1);
  assert.equal(result.requiredSteps, 0);
  assert.equal(result.requiresDoorOpen, true);
});

test('analyzeEntrance never treats water as a walkable doorway column', () => {
  const blocks = [
    block(0, 10, 0, 'oak_door'),
    block(0, 11, 0, 'oak_door'),
    block(0, 9, -1, 'grass_block', { solid: true }),
    block(0, 10, -1, 'water', { solid: false }),
    block(0, 11, -1, 'air', { isAir: true }),
    block(0, 9, 1, 'grass_block', { solid: true }),
    block(0, 10, 1, 'air', { isAir: true }),
    block(0, 11, 1, 'air', { isAir: true }),
  ];
  const result = analyzeEntrance({ door: { x: 0, y: 10, z: 0 }, blocks });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ONE_SIDE_NOT_WALKABLE');
});

test('analyzeStandingColumn distinguishes a stale high target from an unloaded chunk', () => {
  const loaded = [
    block(4, 71, 8, 'air', { isAir: true }),
    block(4, 72, 8, 'air', { isAir: true }),
    block(4, 70, 8, 'air', { isAir: true }),
    block(4, 69, 8, 'air', { isAir: true }),
    block(4, 68, 8, 'grass_block', { solid: true }),
  ];
  const stale = analyzeStandingColumn({ position: { x: 4, y: 71, z: 8 }, blocks: loaded, maxDrop: 1, scanBelow: 3 });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'STANDING_GAP_TOO_HIGH');
  assert.equal(stale.verticalGap, 2);

  const unloaded = analyzeStandingColumn({ position: { x: 4, y: 71, z: 8 }, blocks: [] });
  assert.equal(unloaded.ok, false);
  assert.equal(unloaded.reason, 'TARGET_CHUNK_NOT_LOADED');
});

test('analyzeEntrance uses the door facing to ignore perpendicular pillar tops', () => {
  const blocks = [
    { ...block(0, 10, 0, 'oak_door'), properties: { facing: 'south', half: 'lower' } },
    { ...block(0, 11, 0, 'oak_door'), properties: { facing: 'south', half: 'upper' } },
    block(0, 9, -1, 'grass_block', { solid: true }),
    block(0, 10, -1, 'air', { isAir: true }),
    block(0, 11, -1, 'air', { isAir: true }),
    block(0, 9, 1, 'grass_block', { solid: true }),
    block(0, 10, 1, 'air', { isAir: true }),
    block(0, 11, 1, 'air', { isAir: true }),
    block(-1, 12, 0, 'oak_planks', { solid: true }),
    block(-1, 13, 0, 'air', { isAir: true }),
    block(-1, 14, 0, 'air', { isAir: true }),
    block(1, 12, 0, 'oak_planks', { solid: true }),
    block(1, 13, 0, 'air', { isAir: true }),
    block(1, 14, 0, 'air', { isAir: true }),
  ];
  const result = analyzeEntrance({ door: { x: 0, y: 10, z: 0 }, blocks });
  assert.equal(result.ok, true);
  assert.equal(result.doorFacing, 'south');
  assert.deepEqual(result.passageSides, ['north', 'south']);
  assert.equal(result.levelGap, 0);
});

