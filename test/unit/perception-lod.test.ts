import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSemanticScene,
  classifyBlock,
  createContextPacket,
  createMapScene,
  createSemanticLod,
  createSemanticRules,
  deriveAffiliation,
  isWorldSignalFresh,
  mergePlaceEvidence,
  perceptionScopeKey,
  placeFromFeature,
  placeHotspot,
  summarize,
  WorldModel,
  type BlockProperties,
  type BlockSample,
  type Bounds3D,
  type ContextItem,
  type MapHotspot,
  type OwnershipEvidence,
  type PerceivedFeature,
  type ThreatSignal,
  type WorldSignal,
} from '../../src/modules/perception/index.ts';

interface BlockExtra {
  readonly properties?: BlockProperties;
  readonly state?: Readonly<Record<string, unknown>>;
  readonly tags?: readonly string[];
}

function block(x: number, y: number, z: number, name: string, extra: BlockExtra = {}): BlockSample {
  return {
    position: { x, y, z },
    name,
    ...(extra.properties !== undefined ? { properties: extra.properties } : {}),
    ...(extra.state !== undefined ? { state: extra.state } : {}),
    ...(extra.tags !== undefined ? { tags: extra.tags } : {}),
  };
}

function at<T>(items: readonly T[], index = 0): T {
  const value = items[index];
  assert.ok(value !== undefined, `missing item at index ${index}`);
  return value;
}

function addTree(samples: BlockSample[], cx: number, baseY: number, cz: number, species: string, namespace?: string): void {
  const prefix = namespace === undefined ? '' : `${namespace}:`;
  for (let dy = 0; dy < 3; dy += 1) {
    samples.push(block(cx, baseY + dy, cz, `${prefix}${species}_log`));
  }
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dz = -1; dz <= 1; dz += 1) {
      if (dx === 0 && dz === 0) {
        samples.push(block(cx, baseY + 3, cz, `${prefix}${species}_leaves`));
        continue;
      }
      samples.push(block(cx + dx, baseY + 2, cz + dz, `${prefix}${species}_leaves`));
      samples.push(block(cx + dx, baseY + 3, cz + dz, `${prefix}${species}_leaves`));
    }
  }
}

/**
 * 3x3 hut at (originX, baseY, originZ): 9 floor + 9 roof, 2-high walls with
 * log corners, a 2-block door in the x=originX wall and a 2-block window in
 * the x=originX+2 wall. Total shell = 22 wall + 8 log + 2 door + 2 glass = 34.
 */
function addHut(
  samples: BlockSample[],
  originX: number,
  baseY: number,
  originZ: number,
  wall: string,
  log: string,
  glass: string,
  door: string,
): void {
  const placed = new Map<string, BlockSample>();
  const put = (x: number, y: number, z: number, name: string): void => {
    placed.set(`${x},${y},${z}`, block(x, y, z, name));
  };
  for (let dx = 0; dx <= 2; dx += 1) {
    for (let dz = 0; dz <= 2; dz += 1) {
      put(originX + dx, baseY, originZ + dz, wall);
      put(originX + dx, baseY + 3, originZ + dz, wall);
    }
  }
  for (let dy = 1; dy <= 2; dy += 1) {
    for (let dx = 0; dx <= 2; dx += 1) {
      for (let dz = 0; dz <= 2; dz += 1) {
        const perimeter = dx === 0 || dx === 2 || dz === 0 || dz === 2;
        if (!perimeter) continue;
        const corner = (dx === 0 || dx === 2) && (dz === 0 || dz === 2);
        put(originX + dx, baseY + dy, originZ + dz, corner ? log : wall);
      }
    }
  }
  put(originX, baseY + 1, originZ + 1, door);
  put(originX, baseY + 2, originZ + 1, door);
  put(originX + 2, baseY + 1, originZ + 1, glass);
  put(originX + 2, baseY + 2, originZ + 1, glass);
  for (const sample of placed.values()) samples.push(sample);
}

void test('LOD: single oak tree clusters with bounds, anchor, species and lazy levels', () => {
  const samples: BlockSample[] = [];
  addTree(samples, 2, 64, 2, 'oak');
  const withMeta: BlockSample[] = samples.map((sample) => {
    if (sample.position.x === 2 && sample.position.y === 64 && sample.position.z === 2) {
      return {
        ...sample,
        properties: { axis: 'y' },
        state: { custom: 'kept' },
      };
    }
    return sample;
  });
  const snapshot = structuredClone(withMeta);

  const index = createSemanticLod(withMeta);
  assert.equal(index.materialized, false);
  assert.deepEqual(index.stats, {
    inputCount: 20,
    sampleCount: 20,
    skippedCount: 0,
    truncated: false,
    bounds: { min: { x: 1, y: 64, z: 1 }, max: { x: 3, y: 67, z: 3 } },
  });

  const l0 = index.summarize('landmark');
  assert.equal(index.materialized, true);
  assert.equal(l0.level, 'landmark');
  assert.equal(l0.label, 'forest: oak forest');
  assert.equal(l0.featureCount, 1);
  assert.equal(l0.sampleCount, 20);
  assert.equal(l0.samplingTruncated, false);
  const region = at(l0.regions);
  assert.equal(region.kind, 'forest');
  assert.equal(region.label, 'oak forest');
  assert.deepEqual(region.bounds, { min: { x: 1, y: 64, z: 1 }, max: { x: 3, y: 67, z: 3 } });
  assert.deepEqual(region.featureIds, ['feature:tree:1,64,1']);
  assert.deepEqual(region.attributes['featureKinds'], { tree: 1 });
  assert.equal(JSON.stringify(l0).includes('"positions"'), false);

  const l1 = summarize(index, 'feature');
  assert.equal(l1.level, 'feature');
  const feature = at(l1.features);
  assert.equal(feature.id, 'feature:tree:1,64,1');
  assert.equal(feature.kind, 'tree');
  assert.equal(feature.label, 'oak tree');
  assert.deepEqual(feature.bounds, region.bounds);
  assert.deepEqual(feature.anchor, { x: 2, y: 66, z: 2 });
  assert.equal(feature.sampleCount, 20);
  assert.deepEqual(feature.blockCounts, { oak_leaves: 17, oak_log: 3 });
  assert.deepEqual(feature.attributes['species'], ['oak']);
  assert.equal(feature.attributes['treeCount'], 1);
  assert.equal(feature.attributes['logCount'], 3);
  assert.equal(feature.attributes['leafCount'], 17);
  assert.deepEqual(feature.attributes['trunkBase'], { x: 2, y: 64, z: 2 });
  assert.equal(feature.regionId, region.id);
  assert.equal('positions' in feature, false);
  assert.equal('state' in feature, false);

  const l2 = index.summarize('block', { featureId: feature.id });
  assert.equal(l2.level, 'block');
  assert.equal(l2.total, 20);
  assert.equal(l2.blocks.length, 20);
  assert.equal(l2.truncated, false);
  assert.equal(l2.samplingTruncated, false);
  const baseLog = l2.blocks.find((item) => item.position.x === 2 && item.position.y === 64 && item.position.z === 2);
  assert.ok(baseLog !== undefined);
  assert.equal(baseLog.name, 'oak_log');
  assert.deepEqual(baseLog.properties, { axis: 'y' });
  assert.deepEqual(baseLog.state, { custom: 'kept' });
  assert.ok(baseLog.roles.includes('log'));
  assert.equal(baseLog.species, 'oak');
  assert.equal(baseLog.featureId, feature.id);
  assert.equal(baseLog.regionId, region.id);
  const leaf = l2.blocks.find((item) => item.name === 'oak_leaves');
  assert.ok(leaf !== undefined);
  assert.deepEqual(leaf.roles, ['leaves']);
  assert.equal(leaf.species, 'oak');
  assert.equal('properties' in leaf, false);

  const scene = buildSemanticScene(withMeta);
  assert.deepEqual(scene.regions.map((item) => item.id), [region.id]);
  assert.deepEqual(scene.features.map((item) => item.id), [feature.id]);
  assert.equal(scene.stats.sampleCount, 20);
  assert.deepEqual(withMeta, snapshot);
});

void test('LOD: connected mixed-species grove becomes a forest with both species', () => {
  const samples: BlockSample[] = [];
  addTree(samples, 0, 64, 0, 'oak');
  addTree(samples, 2, 64, 0, 'birch');
  const index = createSemanticLod(samples);
  const features = index.features();
  assert.equal(features.length, 1);
  const forest = at(features);
  assert.equal(forest.kind, 'forest');
  assert.equal(forest.label, 'mixed forest');
  assert.deepEqual(forest.bounds, { min: { x: -1, y: 64, z: -1 }, max: { x: 3, y: 67, z: 1 } });
  assert.deepEqual(forest.attributes['species'], ['birch', 'oak']);
  assert.equal(forest.attributes['treeCount'], 2);
  assert.equal(forest.attributes['logCount'], 6);
  assert.equal(forest.regionId, at(index.regions()).id);
  const region = at(index.summarize('landmark').regions);
  assert.equal(region.kind, 'forest');
  assert.equal(region.label, 'mixed forest');
  assert.deepEqual(region.featureIds, [forest.id]);
});

void test('LOD: nearby separate trees group into one region only with a sufficient link distance', () => {
  const samples: BlockSample[] = [];
  addTree(samples, 0, 64, 0, 'oak');
  addTree(samples, 12, 64, 0, 'birch');
  const spaced = createSemanticLod(samples);
  const spacedFeatures = spaced.features();
  assert.deepEqual(spacedFeatures.map((item) => item.kind), ['tree', 'tree']);
  assert.deepEqual(spacedFeatures.map((item) => item.attributes['species']), [['oak'], ['birch']]);
  const spacedRegions = spaced.regions();
  assert.equal(spacedRegions.length, 2);
  assert.deepEqual(spacedRegions.map((item) => item.kind), ['forest', 'forest']);
  assert.deepEqual(spacedRegions.map((item) => item.label), ['oak forest', 'birch forest']);

  const grouped = createSemanticLod(samples, { region: { linkDistance: 10 } });
  assert.equal(grouped.features().length, 2);
  const groupedRegions = grouped.regions();
  assert.equal(groupedRegions.length, 1);
  const merged = at(groupedRegions);
  assert.equal(merged.kind, 'forest');
  assert.equal(merged.label, 'mixed forest');
  assert.equal(merged.featureIds.length, 2);
  assert.equal(merged.sampleCount, 40);
});

void test('LOD: crop field clusters with maturity attributes and per-block crop info', () => {
  const samples: BlockSample[] = [
    block(10, 64, 10, 'minecraft:wheat', { properties: { age: 7 } }),
    block(11, 64, 10, 'minecraft:wheat', { properties: { age: 7 } }),
    block(10, 64, 11, 'minecraft:wheat', { properties: { age: '3' } }),
    block(11, 64, 11, 'minecraft:wheat', { properties: { age: 3 } }),
    block(20, 64, 20, 'mymod:tomato_crop', { properties: { age: 2 }, state: { maxAge: 5 } }),
    block(30, 64, 30, 'minecraft:carrots'),
  ];
  const index = createSemanticLod(samples);
  const features = index.features();
  assert.equal(features.length, 3);
  const wheat = at(features);
  assert.equal(wheat.kind, 'crop_field');
  assert.equal(wheat.label, 'wheat field');
  assert.equal(wheat.sampleCount, 4);
  assert.deepEqual(wheat.bounds, { min: { x: 10, y: 64, z: 10 }, max: { x: 11, y: 64, z: 11 } });
  assert.deepEqual(wheat.blockCounts, { wheat: 4 });
  assert.deepEqual(wheat.attributes['crops'], { wheat: 4 });
  assert.deepEqual(wheat.attributes['stages'], { mature: 2, growing: 2, unknown: 0 });
  assert.equal(wheat.attributes['maturity'], 0.5);
  assert.equal(wheat.attributes['cropCount'], 4);

  const modded = at(features, 1);
  assert.equal(modded.kind, 'crop_field');
  assert.equal(modded.label, 'mymod:tomato_crop field');
  assert.deepEqual(modded.attributes['crops'], { 'mymod:tomato_crop': 1 });
  assert.deepEqual(modded.attributes['stages'], { mature: 0, growing: 1, unknown: 0 });
  assert.equal(modded.attributes['maturity'], 0);

  const carrots = at(features, 2);
  assert.equal(carrots.label, 'carrots field');
  assert.deepEqual(carrots.attributes['crops'], { carrots: 1 });
  assert.deepEqual(carrots.attributes['stages'], { mature: 0, growing: 0, unknown: 1 });
  assert.equal(carrots.attributes['maturity'], null);

  assert.deepEqual(index.regions().map((item) => item.kind), ['farmland', 'farmland', 'farmland']);
  assert.equal(at(index.regions()).label, 'wheat field');

  const wheatBlocks = index.summarize('block', { featureId: wheat.id }).blocks;
  assert.equal(wheatBlocks.length, 4);
  const matureBlock = wheatBlocks.find((item) => item.position.x === 10 && item.position.z === 10);
  assert.ok(matureBlock !== undefined);
  assert.deepEqual(matureBlock.crop, {
    crop: 'wheat',
    stage: 'mature',
    age: 7,
    maxAge: 7,
    maturity: 1,
  });
  assert.ok(matureBlock.roles.includes('crop'));
  const growingBlock = wheatBlocks.find((item) => item.position.x === 10 && item.position.z === 11);
  assert.ok(growingBlock !== undefined);
  assert.deepEqual(growingBlock.crop, {
    crop: 'wheat',
    stage: 'growing',
    age: 3,
    maxAge: 7,
    maturity: 0.429,
  });

  const moddedBlock = at(index.summarize('block', { featureId: modded.id }).blocks);
  assert.deepEqual(moddedBlock.crop, {
    crop: 'mymod:tomato_crop',
    stage: 'growing',
    age: 2,
    maxAge: 5,
    maturity: 0.4,
  });
  const carrotBlock = at(index.summarize('block', { featureId: carrots.id }).blocks);
  assert.deepEqual(carrotBlock.crop, {
    crop: 'carrots',
    stage: 'unknown',
    maxAge: 7,
  });
});

void test('LOD: workstation blocks cluster by proximity and are not mistaken for buildings', () => {
  const samples: BlockSample[] = [
    block(20, 64, 20, 'minecraft:crafting_table'),
    block(21, 64, 20, 'minecraft:furnace'),
    block(20, 64, 21, 'mymod:red_workbench'),
    block(22, 64, 20, 'minecraft:chest'),
    block(31, 64, 31, 'minecraft:smoker'),
  ];
  const index = createSemanticLod(samples);
  const features = index.features();
  assert.equal(features.length, 2);
  const cluster = at(features);
  assert.equal(cluster.kind, 'workstation_cluster');
  assert.equal(cluster.label, 'workstation cluster');
  assert.equal(cluster.sampleCount, 4);
  assert.deepEqual(cluster.blockCounts, {
    chest: 1,
    crafting_table: 1,
    furnace: 1,
    'mymod:red_workbench': 1,
  });
  assert.equal(cluster.attributes['stationCount'], 4);
  assert.deepEqual(cluster.attributes['workstations'], cluster.blockCounts);
  const single = at(features, 1);
  assert.equal(single.kind, 'workstation_cluster');
  assert.equal(single.label, 'workstation');
  assert.equal(single.sampleCount, 1);
  assert.deepEqual(single.blockCounts, { smoker: 1 });

  const blocks = index.summarize('block', { featureId: cluster.id }).blocks;
  assert.equal(blocks.length, 4);
  for (const item of blocks) assert.ok(item.roles.includes('workstation'));

  const regions = index.regions();
  assert.deepEqual(regions.map((item) => item.kind), ['work_area', 'work_area']);
  assert.deepEqual(regions.map((item) => item.label), ['workstation cluster', 'workstation cluster']);
});

void test('LOD: simple huts with vanilla and modded material namespaces become buildings', () => {
  const samples: BlockSample[] = [];
  addHut(samples, 10, 64, 10, 'minecraft:oak_planks', 'minecraft:oak_log', 'minecraft:glass', 'minecraft:oak_door');
  addHut(samples, -8, 64, -8, 'mymod:red_planks', 'mymod:red_log', 'mymod:red_glass', 'mymod:red_door');
  const index = createSemanticLod(samples);
  const features = index.features();
  assert.equal(features.length, 2);

  const modded = at(features);
  assert.equal(modded.kind, 'building');
  assert.equal(modded.label, 'building');
  assert.equal(modded.sampleCount, 34);
  assert.deepEqual(modded.bounds, { min: { x: -8, y: 64, z: -8 }, max: { x: -6, y: 67, z: -6 } });
  assert.deepEqual(modded.blockCounts, {
    'mymod:red_door': 2,
    'mymod:red_glass': 2,
    'mymod:red_log': 8,
    'mymod:red_planks': 22,
  });
  assert.equal(modded.attributes['shellBlockCount'], 34);
  assert.equal(modded.attributes['doorCount'], 2);
  assert.equal(modded.attributes['glassCount'], 2);
  assert.deepEqual(modded.attributes['materials'], {
    door: 2,
    glass: 2,
    log: 8,
    planks: 22,
    structure: 24,
  });

  const vanilla = at(features, 1);
  assert.equal(vanilla.kind, 'building');
  assert.equal(vanilla.sampleCount, 34);
  assert.deepEqual(vanilla.bounds, { min: { x: 10, y: 64, z: 10 }, max: { x: 12, y: 67, z: 12 } });
  assert.deepEqual(vanilla.blockCounts, {
    glass: 2,
    oak_door: 2,
    oak_log: 8,
    oak_planks: 22,
  });
  assert.deepEqual(vanilla.attributes['materials'], {
    door: 2,
    glass: 2,
    log: 8,
    planks: 22,
    structure: 26,
  });

  assert.deepEqual(index.regions().map((item) => item.kind), ['built_area', 'built_area']);
  assert.deepEqual(index.regions().map((item) => item.label), ['building', 'building']);
  const vanillaBlocks = index.summarize('block', { featureId: vanilla.id }).blocks;
  assert.equal(vanillaBlocks.length, 34);
  const door = vanillaBlocks.find((item) => item.name === 'oak_door' && item.position.y === 65);
  assert.ok(door !== undefined);
  assert.ok(door.roles.includes('door'));
  assert.equal(door.featureId, vanilla.id);

  // requireOpening is a data-driven rule: a closed plank shell needs an opening by default.
  const closed: BlockSample[] = [];
  for (let dx = 0; dx <= 2; dx += 1) {
    for (let dz = 0; dz <= 2; dz += 1) {
      closed.push(block(40 + dx, 64, 40 + dz, 'minecraft:oak_planks'));
      closed.push(block(40 + dx, 67, 40 + dz, 'minecraft:oak_planks'));
    }
  }
  for (let dy = 65; dy <= 66; dy += 1) {
    for (let dx = 0; dx <= 2; dx += 1) {
      for (let dz = 0; dz <= 2; dz += 1) {
        if (dx === 0 || dx === 2 || dz === 0 || dz === 2) {
          closed.push(block(40 + dx, dy, 40 + dz, 'minecraft:oak_planks'));
        }
      }
    }
  }
  assert.equal(createSemanticLod(closed).features().length, 0);
  const relaxed = createSemanticLod(closed, { building: { requireOpening: false } }).features();
  assert.equal(relaxed.length, 1);
  assert.equal(at(relaxed).kind, 'building');
  assert.equal(at(relaxed).sampleCount, 34);
});

void test('LOD: a tree touching a house stays a tree and does not inflate the building', () => {
  const samples: BlockSample[] = [];
  addHut(samples, 10, 64, 10, 'minecraft:oak_planks', 'minecraft:oak_log', 'minecraft:glass', 'minecraft:oak_door');
  addTree(samples, 15, 64, 11, 'oak');
  const index = createSemanticLod(samples);
  const features = index.features();
  assert.deepEqual(features.map((item) => item.kind), ['building', 'tree']);
  const building = at(features);
  assert.equal(building.sampleCount, 34);
  assert.deepEqual(building.bounds, { min: { x: 10, y: 64, z: 10 }, max: { x: 12, y: 67, z: 12 } });
  const tree = at(features, 1);
  assert.equal(tree.kind, 'tree');
  assert.equal(tree.sampleCount, 20);
  assert.deepEqual(tree.bounds, { min: { x: 14, y: 64, z: 10 }, max: { x: 16, y: 67, z: 12 } });
  const regions = index.regions();
  assert.equal(regions.length, 1);
  assert.equal(at(regions).kind, 'mixed');
  assert.equal(at(regions).label, 'mixed area (building+tree)');
  assert.deepEqual(at(regions).featureIds, [building.id, tree.id]);
});

void test('LOD: tolerates empty/noisy input, skips air/liquid, handles negative coords and unknown blocks', () => {
  const empty = createSemanticLod([]);
  const emptyLandmark = empty.summarize('landmark');
  assert.deepEqual(emptyLandmark.regions, []);
  assert.equal(emptyLandmark.label, 'no notable regions');
  assert.equal(emptyLandmark.sampleCount, 0);
  assert.equal(emptyLandmark.samplingTruncated, false);
  assert.equal(empty.summarize('feature').features.length, 0);
  const emptyBlocks = empty.summarize('block');
  assert.deepEqual(emptyBlocks.blocks, []);
  assert.equal(emptyBlocks.total, 0);
  assert.equal(emptyBlocks.truncated, false);
  assert.equal(empty.stats.bounds, null);

  const noisy: unknown[] = [
    null,
    42,
    'oak_log',
    {},
    { position: { x: Number.NaN, y: 64, z: 0 }, name: 'minecraft:stone' },
    { position: { x: 0, y: 64 }, name: 'minecraft:stone' },
    { position: { x: 0, y: 64, z: 0 }, name: 'minecraft:air' },
    { position: { x: 0, y: 64, z: 0 }, name: 'minecraft:cave_air' },
    { position: { x: 0, y: 64, z: 0 }, name: 'minecraft:water' },
    { position: { x: 0, y: 64, z: 0 }, name: 'minecraft:flowing_lava' },
    { position: { x: 3, y: 4, z: 5 }, name: 'minecraft:mystery_block' },
    { position: { x: -5.2, y: 63.9, z: -7.1 }, name: 'minecraft:crafting_table' },
    { position: { x: 7, y: 70, z: 7 }, name: 'minecraft:stone' },
    { position: { x: 7, y: 70, z: 7 }, name: 'minecraft:dirt' },
  ];
  const samples = noisy as unknown as readonly BlockSample[];
  const index = createSemanticLod(samples);
  assert.equal(index.stats.inputCount, noisy.length);
  assert.equal(index.stats.sampleCount, 3);
  assert.equal(index.stats.skippedCount, noisy.length - 3);
  assert.equal(index.stats.truncated, false);
  const features = index.features();
  assert.equal(features.length, 1);
  const station = at(features);
  assert.equal(station.kind, 'workstation_cluster');
  assert.deepEqual(station.bounds, { min: { x: -6, y: 63, z: -8 }, max: { x: -6, y: 63, z: -8 } });
  assert.deepEqual(station.anchor, { x: -6, y: 63, z: -8 });
  assert.deepEqual(station.blockCounts, { crafting_table: 1 });

  const allBlocks = index.blocks().blocks;
  assert.equal(allBlocks.length, 3);
  const unknown = allBlocks.find((item) => item.name === 'mystery_block');
  assert.ok(unknown !== undefined);
  assert.deepEqual(unknown.roles, ['other']);
  assert.equal(unknown.featureId, undefined);
  const negative = allBlocks.find((item) => item.name === 'crafting_table');
  assert.ok(negative !== undefined);
  assert.deepEqual(negative.position, { x: -6, y: 63, z: -8 });
  const deduped = allBlocks.find((item) => item.position.x === 7);
  assert.ok(deduped !== undefined);
  assert.equal(deduped.name, 'dirt');
});

void test('LOD: enforces sample budget, block limits and bbox/id filters deterministically', () => {
  const samples: BlockSample[] = [];
  for (let offset = 0; offset < 6; offset += 1) {
    samples.push(block(40 + offset, 64, 40, 'minecraft:wheat', { properties: { age: offset % 2 === 0 ? 7 : 2 } }));
  }
  for (let offset = 0; offset < 3; offset += 1) {
    samples.push(block(-20 + offset, 64, -20, 'minecraft:carrots', { properties: { age: 1 } }));
  }

  const capped = createSemanticLod(samples, { clustering: { maxSamples: 4 } });
  assert.equal(capped.stats.sampleCount, 4);
  assert.equal(capped.stats.truncated, true);
  const cappedLandmark = capped.summarize('landmark');
  assert.equal(cappedLandmark.samplingTruncated, true);
  assert.equal(cappedLandmark.sampleCount, 4);
  assert.equal(cappedLandmark.regions.length, 2);
  const cappedFeatures = capped.summarize('feature').features;
  assert.equal(cappedFeatures.length, 2);
  assert.deepEqual(cappedFeatures.map((item) => item.label), ['carrots field', 'wheat field']);
  assert.equal(at(cappedFeatures, 0).sampleCount, 3);
  assert.equal(at(cappedFeatures, 1).sampleCount, 1);
  assert.deepEqual(at(cappedFeatures, 1).attributes['stages'], { mature: 1, growing: 0, unknown: 0 });

  const full = createSemanticLod(samples);
  const limited = full.summarize('block', { maxBlocks: 2 });
  assert.equal(limited.total, 9);
  assert.equal(limited.blocks.length, 2);
  assert.equal(limited.truncated, true);
  assert.equal(limited.samplingTruncated, false);
  assert.deepEqual(limited.blocks.map((item) => item.position.x), [-20, -19]);

  const carrotBbox: Bounds3D = { min: { x: -20, y: 64, z: -20 }, max: { x: -18, y: 64, z: -20 } };
  const carrotSummary = summarize(full, 'feature', { bbox: carrotBbox });
  assert.equal(carrotSummary.features.length, 1);
  const carrotFeature = at(carrotSummary.features);
  assert.equal(carrotFeature.kind, 'crop_field');
  const nearRegions = full.summarize('landmark', { bbox: carrotBbox }).regions;
  assert.equal(nearRegions.length, 1);
  assert.equal(at(nearRegions).label, 'carrots field');

  const wheatBboxBlocks = full.summarize('block', {
    bbox: { min: { x: 40, y: 64, z: 40 }, max: { x: 41, y: 64, z: 40 } },
  });
  assert.equal(wheatBboxBlocks.total, 2);
  assert.equal(wheatBboxBlocks.blocks.length, 2);
  assert.ok(wheatBboxBlocks.blocks.every((item) => item.position.x === 40 || item.position.x === 41));

  const byFeature = full.summarize('block', { featureId: carrotFeature.id });
  assert.equal(byFeature.total, 3);
  assert.ok(byFeature.blocks.every((item) => item.featureId === carrotFeature.id));
  const byRegion = full.summarize('feature', { regionId: at(nearRegions).id });
  assert.equal(byRegion.features.length, 1);
  assert.equal(at(byRegion.features).id, carrotFeature.id);
});

void test('classification uses taxonomy/tags and supports extra data-driven role rules', () => {
  const log = classifyBlock(block(0, 0, 0, 'minecraft:stripped_spruce_log'));
  assert.deepEqual(log.roles, ['log']);
  assert.equal(log.species, 'spruce');
  assert.equal(log.name, 'stripped_spruce_log');
  assert.equal(log.namespace, 'minecraft');

  const modLog = classifyBlock(block(0, 0, 0, 'mymod:redwood_log'));
  assert.ok(modLog.roles.includes('log'));
  assert.equal(modLog.species, 'mymod:redwood');

  const tagLog = classifyBlock(block(0, 0, 0, 'mymod:eldritch_stem_block', { tags: ['#mymod:logs'] }));
  assert.ok(tagLog.roles.includes('log'));
  assert.equal(tagLog.species, 'mymod:eldritch_stem_block');
  assert.deepEqual(tagLog.tags, ['mymod:logs']);

  const leaf = classifyBlock(block(0, 0, 0, 'mymod:redwood_leaves'));
  assert.deepEqual(leaf.roles, ['leaves']);
  assert.equal(leaf.species, 'mymod:redwood');
  assert.deepEqual(classifyBlock(block(0, 0, 0, 'mymod:red_planks')).roles, ['planks', 'structure']);
  assert.deepEqual(classifyBlock(block(0, 0, 0, 'minecraft:glass')).roles, ['glass', 'structure']);
  assert.deepEqual(classifyBlock(block(0, 0, 0, 'mymod:red_door')).roles, ['door', 'structure']);
  assert.deepEqual(classifyBlock(block(0, 0, 0, 'minecraft:crafting_table')).roles, ['workstation', 'structure']);
  assert.deepEqual(classifyBlock(block(0, 0, 0, 'mymod:mystery_widget')).roles, ['other']);

  const crop = classifyBlock(block(0, 0, 0, 'mymod:tomato_crop', { properties: { age: 4, max_age: 4 } }));
  assert.ok(crop.roles.includes('crop'));
  assert.deepEqual(crop.crop, {
    crop: 'mymod:tomato_crop',
    stage: 'mature',
    age: 4,
    maxAge: 4,
    maturity: 1,
  });

  const customSamples: BlockSample[] = [
    block(0, 64, 0, 'mymod:rotwood'),
    block(0, 65, 0, 'mymod:rotwood'),
    block(1, 64, 0, 'mymod:frond'),
    block(1, 65, 0, 'mymod:frond'),
  ];
  assert.equal(createSemanticLod(customSamples).features().length, 0);
  const extraRoleRules = [
    { role: 'log' as const, pathPatterns: [/^rotwood$/] },
    { role: 'leaves' as const, pathPatterns: [/^frond$/] },
  ];
  const rules = createSemanticRules({ extraRoleRules });
  const rotwood = classifyBlock(block(0, 0, 0, 'mymod:rotwood'), rules);
  assert.ok(rotwood.roles.includes('log'));
  assert.equal(rotwood.species, 'mymod:rotwood');
  const frond = classifyBlock(block(0, 0, 0, 'mymod:frond'), rules);
  assert.ok(frond.roles.includes('leaves'));
  assert.equal(frond.species, 'mymod:frond');

  const customFeatures = createSemanticLod(customSamples, { extraRoleRules }).features();
  assert.equal(customFeatures.length, 1);
  const tree = at(customFeatures);
  assert.equal(tree.kind, 'tree');
  assert.equal(tree.attributes['logCount'], 2);
  assert.equal(tree.attributes['leafCount'], 2);
  assert.deepEqual(tree.attributes['species'], ['mymod:frond', 'mymod:rotwood']);
});

void test('builders and scope helpers produce complete immutable defaults', () => {
  const scope = { serverKey: 'LocalHost:25565', dimension: 'minecraft:Overworld', worldId: 'save-1' };
  const memoryScope = { serverKey: 'localhost:25565', dimension: 'overworld', worldId: 'save-1' };
  assert.equal(perceptionScopeKey(scope), 'localhost:25565|overworld|save-1');
  assert.equal(perceptionScopeKey(scope), perceptionScopeKey(memoryScope));
  assert.equal(perceptionScopeKey(undefined), 'local|overworld');

  const signal: WorldSignal = {
    source: 'protocol-observed',
    at: 1000,
    confidence: 0.9,
    freshnessMs: 500,
    payload: { health: 20 },
  };
  assert.equal(isWorldSignalFresh(signal, 1499), true);
  assert.equal(isWorldSignalFresh(signal, 1500), false);
  const expiring: WorldSignal = { ...signal, expiresAt: 2000 };
  assert.equal(isWorldSignalFresh(expiring, 1600), true);
  assert.equal(isWorldSignalFresh(expiring, 2000), false);

  const packet = createContextPacket({ audience: 'chat', generatedAt: 5000, scope });
  assert.equal(packet.audience, 'chat');
  assert.equal(packet.generatedAt, 5000);
  assert.deepEqual(packet.items, []);
  assert.equal(packet.truncated, false);
  assert.deepEqual(packet.scope, scope);
  assert.equal('budget' in packet, false);
  const item: ContextItem = {
    kind: 'place',
    summary: 'home',
    provenance: { source: 'runtime', confidence: 0.9, observedAt: 5000 },
  };
  const workerPacket = createContextPacket({
    audience: 'worker',
    generatedAt: 6000,
    items: [item],
    budget: { maxItems: 1, truncated: true },
  });
  assert.equal(workerPacket.truncated, true);
  assert.equal(workerPacket.items.length, 1);
  assert.equal(workerPacket.budget?.maxItems, 1);

  const placeHotspotItem: MapHotspot = {
    id: 'place:home',
    type: 'place',
    subtype: 'home',
    label: 'Home',
    layer: 'places',
    position: { x: 10, y: 64, z: 20 },
    confidence: 0.9,
  };
  const threatHotspotItem: MapHotspot = {
    id: 'threat:1',
    type: 'threat',
    subtype: 'hostile-entity',
    label: 'zombie',
    layer: 'threats',
    position: { x: 14, y: 64, z: 24 },
    priority: 3,
    confidence: 0.8,
  };
  const scene = createMapScene({
    generatedAt: 7000,
    hotspots: [placeHotspotItem, threatHotspotItem],
    scope,
  });
  assert.equal(scene.generatedAt, 7000);
  assert.deepEqual(scene.bounds, { min: { x: 10, y: 64, z: 20 }, max: { x: 14, y: 64, z: 24 } });
  assert.deepEqual(scene.center, { x: 12, z: 22 });
  assert.equal(scene.zoom, 1);
  assert.deepEqual(scene.layers.map((layer) => layer.kind), ['places', 'threats']);
  assert.equal(at(scene.layers).hotspots.length, 1);
  assert.equal(at(scene.layers, 1).hotspots.length, 1);
  assert.equal(at(scene.layers, 1).visible, true);
  assert.equal(scene.hotspots.length, 2);
  assert.deepEqual(scene.legend, []);
  assert.deepEqual(scene.scope, scope);
  const emptyScene = createMapScene({ generatedAt: 7001 });
  assert.equal(emptyScene.bounds, null);
  assert.deepEqual(emptyScene.center, { x: 0, z: 0 });
  assert.deepEqual(emptyScene.layers, []);
});

void test('places derive affiliation from evidence and merge ownership updates', () => {
  const samples: BlockSample[] = [];
  addTree(samples, 2, 64, 2, 'oak');
  const feature: PerceivedFeature = at(createSemanticLod(samples).features());
  const discovered = placeFromFeature({ feature, id: 'place:oak', nowMs: 1000 });
  assert.equal(discovered.type, 'landmark');
  assert.equal(discovered.affiliation, 'discovered');
  assert.deepEqual(discovered.evidence, []);
  assert.deepEqual(discovered.centroid, feature.anchor);
  assert.deepEqual(discovered.bounds, feature.bounds);
  assert.notEqual(discovered.bounds, feature.bounds);
  assert.equal(discovered.firstSeenAt, 1000);
  assert.equal(discovered.lastSeenAt, 1000);
  assert.deepEqual(discovered.featureIds, [feature.id]);
  assert.equal(discovered.attributes?.['featureKind'], 'tree');

  const selfEvidence: OwnershipEvidence = {
    id: 'ev-1',
    at: 1100,
    source: 'runtime',
    action: 'plant',
    actorRole: 'self',
    confidence: 0.95,
    position: { x: 2, y: 64, z: 2 },
  };
  const ownerEvidence: OwnershipEvidence = {
    id: 'ev-2',
    at: 1200,
    source: 'adapter-mod',
    action: 'place',
    actorRole: 'owner',
    actorRef: 'owner-uuid',
    actorName: 'Owner',
    confidence: 0.9,
  };
  assert.equal(deriveAffiliation([selfEvidence]), 'self');
  assert.equal(deriveAffiliation([ownerEvidence]), 'owner');
  assert.equal(deriveAffiliation([selfEvidence, ownerEvidence]), 'shared');
  assert.equal(deriveAffiliation([{ ...selfEvidence, id: 'ev-3', action: 'break' }]), 'discovered');
  assert.equal(
    deriveAffiliation([{ at: 1, source: 'memory-prior', action: 'remember', affiliation: 'owner', confidence: 0.7 }]),
    'owner',
  );
  assert.equal(
    deriveAffiliation([{ at: 2, source: 'protocol-observed', action: 'place', actorRole: 'other', confidence: 0.7 }]),
    'discovered',
  );

  const selfPlace = mergePlaceEvidence(discovered, [selfEvidence], 1150);
  assert.equal(selfPlace.affiliation, 'self');
  assert.equal(selfPlace.evidence.length, 1);
  assert.equal(selfPlace.firstSeenAt, 1000);
  assert.equal(selfPlace.lastSeenAt, 1150);
  assert.equal(selfPlace.confidence, 0.95);
  assert.equal(discovered.affiliation, 'discovered');
  assert.equal(discovered.evidence.length, 0);

  const sharedPlace = mergePlaceEvidence(selfPlace, [ownerEvidence], 1250);
  assert.equal(sharedPlace.affiliation, 'shared');
  assert.equal(sharedPlace.ownerRef, 'owner-uuid');
  assert.equal(sharedPlace.evidence.length, 2);
  assert.deepEqual(sharedPlace.evidence.map((item) => item.id), ['ev-1', 'ev-2']);
  assert.equal(sharedPlace.lastSeenAt, 1250);
  const deduped = mergePlaceEvidence(sharedPlace, [selfEvidence], 1300);
  assert.equal(deduped.evidence.length, 2);
  assert.equal(deduped.lastSeenAt, 1300);
  assert.equal(deduped.affiliation, 'shared');

  const ownerPlace = placeFromFeature({ feature, id: 'place:hut', nowMs: 2000, evidence: [ownerEvidence] });
  assert.equal(ownerPlace.affiliation, 'owner');
  assert.equal(ownerPlace.ownerRef, 'owner-uuid');
  assert.equal(ownerPlace.confidence, 0.9);
  assert.equal(ownerPlace.firstSeenAt, 1200);
  assert.equal(ownerPlace.lastSeenAt, 2000);
  const hotspot = placeHotspot(ownerPlace);
  assert.equal(hotspot.type, 'place');
  assert.equal(hotspot.layer, 'places');
  assert.equal(hotspot.affiliation, 'owner');
  assert.equal(hotspot.placeId, ownerPlace.id);
  assert.deepEqual(hotspot.position, feature.anchor);
  assert.deepEqual(hotspot.bounds, ownerPlace.bounds);
  assert.equal(hotspot.observedAt, ownerPlace.lastSeenAt);
});

void test('WorldModel applies signals, places, ownership updates, LOD queries and hotspots', () => {
  let now = 1000;
  const clock = {
    nowMs: (): number => now,
    nowIso: (): string => new Date(now).toISOString(),
  };
  const model = new WorldModel({ clock, maxSignals: 2, semantic: { building: { minBlocks: 8 } } });
  const emptyLandmark = model.query('landmark');
  assert.equal(emptyLandmark.regions.length, 0);
  assert.equal(emptyLandmark.sampleCount, 0);

  const first: WorldSignal = {
    id: 'sig-1',
    kind: 'self-state',
    source: 'protocol-self',
    at: 1000,
    confidence: 0.9,
    expiresAt: 2000,
    payload: { health: 20 },
  };
  const second: WorldSignal = {
    id: 'sig-2',
    kind: 'owner-move',
    source: 'adapter-mod',
    at: 1100,
    confidence: 0.8,
    freshnessMs: 500,
    payload: { name: 'Owner' },
  };
  const third: WorldSignal = {
    id: 'sig-3',
    kind: 'chat',
    source: 'protocol-observed',
    at: 1200,
    confidence: 0.7,
    payload: 'hello',
  };
  assert.equal(model.applySignal(first), true);
  assert.equal(model.applySignal({ ...first, id: 'expired', at: 100, expiresAt: 500 }), false);
  assert.equal(model.applySignal(second), true);
  assert.equal(model.applySignal(third), true);
  assert.deepEqual(model.signals(1200).map((signal) => signal.id), ['sig-2', 'sig-3']);
  now = 1600;
  assert.deepEqual(model.signals().map((signal) => signal.id), ['sig-3']);
  assert.equal(model.applySignal('nope' as unknown as WorldSignal), false);

  const samples: BlockSample[] = [];
  addHut(samples, 10, 64, 10, 'minecraft:oak_planks', 'minecraft:oak_log', 'minecraft:glass', 'minecraft:oak_door');
  const scene = model.ingestBlockSamples(samples);
  assert.equal(scene.features.length, 1);
  assert.equal(at(scene.features).kind, 'building');
  assert.equal(scene.regions.length, 1);
  assert.equal(at(scene.regions).kind, 'built_area');
  const feature = at(model.query('feature').features);
  const landmark = model.query('landmark');
  assert.equal(landmark.label, 'built_area: building');
  const queryBlocks = model.query('block', { maxBlocks: 5 });
  assert.equal(queryBlocks.total, 34);
  assert.equal(queryBlocks.blocks.length, 5);
  assert.equal(queryBlocks.truncated, true);

  const place = placeFromFeature({ feature, id: 'place:home', nowMs: 2000, label: 'Home', type: 'home' });
  assert.deepEqual(model.upsertPlace(place), place);
  assert.equal(model.getPlace('place:home'), place);
  assert.equal(
    model.applyOwnership('missing', {
      id: 'missing-ev',
      at: 2100,
      source: 'runtime',
      action: 'place',
      actorRole: 'self',
      confidence: 0.9,
    }),
    undefined,
  );
  const ownerEvidence: OwnershipEvidence = {
    id: 'owner-1',
    at: 2100,
    source: 'adapter-mod',
    action: 'place',
    actorRole: 'owner',
    actorRef: 'owner-uuid',
    confidence: 0.9,
  };
  const claimed = model.applyOwnership('place:home', ownerEvidence, 2100);
  assert.ok(claimed !== undefined);
  assert.equal(claimed.affiliation, 'owner');
  assert.equal(claimed.ownerRef, 'owner-uuid');
  assert.equal(claimed.evidence.length, 1);
  assert.equal(model.getPlace('place:home')?.affiliation, 'owner');
  const selfEvidence: OwnershipEvidence = {
    id: 'self-1',
    at: 2200,
    source: 'runtime',
    action: 'build',
    actorRole: 'self',
    confidence: 0.95,
  };
  const shared = model.applyOwnership('place:home', [selfEvidence], 2200);
  assert.equal(shared?.affiliation, 'shared');
  assert.equal(shared.evidence.length, 2);

  const threat: ThreatSignal = {
    id: 'threat-1',
    kind: 'hostile-entity',
    priority: 'high',
    target: { id: 'entity-1', name: 'zombie', category: 'hostile' },
    position: { x: 15, y: 65, z: 12 },
    distance: 4.2,
    relativeTo: 'home',
    confidence: 0.85,
    observedAt: 2200,
    expiresAt: 3000,
    source: 'protocol-observed',
  };
  assert.equal(model.observeThreat(threat), true);
  assert.equal(model.observeThreat({ ...threat, id: 'expired-threat', expiresAt: 100 }), false);
  now = 2500;
  const hotspots = model.hotspots();
  assert.equal(hotspots.length, 2);
  const homeHotspot = hotspots.find((item) => item.type === 'place');
  assert.ok(homeHotspot !== undefined);
  assert.equal(homeHotspot.layer, 'places');
  assert.equal(homeHotspot.affiliation, 'shared');
  assert.equal(homeHotspot.placeId, 'place:home');
  const threatSpot = hotspots.find((item) => item.type === 'threat');
  assert.ok(threatSpot !== undefined);
  assert.equal(threatSpot.layer, 'threats');
  assert.equal(threatSpot.priority, 3);
  assert.equal(threatSpot.subtype, 'hostile-entity');
  assert.deepEqual(threatSpot.position, { x: 15, y: 65, z: 12 });
  now = 3000;
  assert.equal(model.threats().length, 0);
  assert.equal(model.hotspots().length, 1);
  assert.equal(model.prune(), 2);
  assert.equal(model.signals().length, 1);
  assert.equal(model.threats().length, 0);

  model.clearBlockSamples();
  assert.equal(model.query('landmark').regions.length, 0);
  assert.equal(model.query('block').blocks.length, 0);
});
