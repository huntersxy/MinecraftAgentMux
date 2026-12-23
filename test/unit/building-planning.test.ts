import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentError, CODES } from '../../src/shared/errors.ts';
import {
  BUILD_PRESETS,
  PLACEMENT_FACE_OFFSETS,
  STRUCTURAL_ROLES,
  analyzeBlueprint,
  asBlueprint,
  assessStructuralMaterial,
  blockPosKey,
  buildExecutionTargets,
  buildHelp,
  calculateMaterialNeeds,
  doesBlockCollideOnPlacement,
  enclosureSummary,
  eyeDistanceToBlock,
  findDoorPartner,
  findUnsupportedBasePositions,
  formatPlan,
  generateBuildPreset,
  isBlueprintComplete,
  isDoorCell,
  isInsideEnclosureFootprint,
  listBuildPresets,
  materialNeeds,
  normalizeBlockPos,
  normalizeBlueprint,
  normalizeProperties,
  placementFootprint,
  planBaseSupport,
  playerAabbIntersectsBlock,
  playerOverlapsFootprint,
  preflightMaterials,
  preflightTools,
  rankStandCandidates,
  renderStructureSvg,
  requiredToolFor,
  resolvePresetId,
  sameBlock,
  selectFillMaterial,
  selectPlacementFace,
  standingNodeOverlapsFootprint,
  summarizeCompletion,
  summarizeRoles,
  validateBlueprint,
  type BlueprintBlock,
  type BlueprintValidationIssue,
  type StructureFeature,
  type Vec3,
} from '../../src/modules/building/index.ts';

const ORIGIN: Vec3 = { x: -275, y: 62, z: -22 };
const HOUSE_ARGS = {
  origin: ORIGIN,
  width: 5,
  depth: 5,
  wall: 'spruce_planks',
  roof: 'spruce_planks',
  floor: 'cobblestone',
  door: 'spruce_door',
  facing: 'west',
  includeStations: false,
  includeBed: false,
} as const;

function keyOf(pos: Vec3): string {
  return `${pos.x},${pos.y},${pos.z}`;
}

function actualBlock(block: BlueprintBlock, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    x: block.x,
    y: block.y,
    z: block.z,
    name: overrides['name'] ?? block.name,
    isAir: (overrides['name'] ?? block.name) === 'air',
    solid: (overrides['name'] ?? block.name) !== 'air',
    properties: { ...(block.properties ?? {}), ...(isRecordValue(overrides['properties']) ? overrides['properties'] : {}) },
  };
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function snapshotOf(blocks: readonly BlueprintBlock[]): Map<string, unknown> {
  const world = new Map<string, unknown>();
  for (const block of blocks) world.set(keyOf(block), actualBlock(block));
  return world;
}

function findBlock(
  blocks: readonly BlueprintBlock[],
  predicate: (block: BlueprintBlock) => boolean,
): BlueprintBlock {
  const found = blocks.find(predicate);
  if (!found) throw new Error('expected blueprint block was not found');
  return found;
}

function findFeature(
  features: readonly StructureFeature[],
  predicate: (feature: StructureFeature) => boolean,
): StructureFeature {
  const found = features.find(predicate);
  if (!found) throw new Error('expected rendered feature was not found');
  return found;
}

function issueCodes(issues: readonly BlueprintValidationIssue[]): Set<string> {
  return new Set(issues.map((issue) => issue.code));
}

function requiredValue<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new Error(message);
  return value;
}

function itemAt<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error(`expected item at index ${index}`);
  return value;
}

function mapValue<T>(record: Readonly<Record<string, T>>, key: string): T {
  const value = record[key];
  if (value === undefined) throw new Error(`expected record entry ${key}`);
  return value;
}

function expectAgentReason(action: () => unknown, reason: string): void {
  assert.throws(action, (error: unknown) => {
    return error instanceof AgentError
      && error.code === CODES.INVALID_ARGS
      && isRecordValue(error.details)
      && error.details['reason'] === reason;
  });
}

void test('building presets registry, aliases and help data match legacy catalog', () => {
  const presets = listBuildPresets();
  assert.deepEqual(presets.map((preset) => preset.id), [
    'starter_shelter',
    'animal_pen',
    'crop_farm',
    'workstation_hub',
    'bridge',
    'staircase_entrance',
  ]);
  assert.equal(presets.length, 6);
  assert.deepEqual(presets.find((preset) => preset.id === 'starter_shelter')?.aliases, ['house', 'shelter', 'cabin']);
  assert.deepEqual(presets.find((preset) => preset.id === 'animal_pen')?.aliases, ['ranch', 'pen', 'pasture']);
  assert.equal(presets.find((preset) => preset.id === 'bridge')?.protectionMargin, 3);
  assert.equal(resolvePresetId(' House '), 'starter_shelter');
  assert.equal(resolvePresetId('mine entrance'), 'staircase_entrance');
  assert.equal(resolvePresetId('MINE-ENTRANCE'), 'staircase_entrance');
  assert.equal(resolvePresetId('pasture'), 'animal_pen');
  assert.equal(resolvePresetId('unknown'), null);
  assert.equal(STRUCTURAL_ROLES.has('wall'), true);
  assert.equal(STRUCTURAL_ROLES.has('deck'), true);
  assert.equal(STRUCTURAL_ROLES.has('door'), false);
  assert.equal(BUILD_PRESETS.starter_shelter.defaults.width, 7);
  assert.equal(BUILD_PRESETS.bridge.protectionMargin, 3);

  const help = buildHelp();
  assert.equal(help.ok, true);
  assert.equal(help.action, 'help');
  assert.equal(help.presets.length, 6);
  assert.equal(help.actions.length, 5);
  assert.equal(help.actions.some((entry) => entry.action === 'plan' && entry.aliases?.includes('verify') === true), true);
  assert.equal(help.actions.some((entry) => entry.action === 'execute' && entry.aliases?.includes('repair') === true), true);
  assert.equal(help.guidance.length, 4);
  assert.match(help.guidance[1] ?? '', /allowUnsuitableMaterials=true/);
  assert.equal(help.examples.some((example) => example['action'] === 'execute'), true);
});

void test('all presets generate validated absolute blueprints with legacy material and role counts', () => {
  const house = generateBuildPreset('house', HOUSE_ARGS);
  assert.equal(house.preset, 'starter_shelter');
  assert.equal(house.name, 'starter_shelter_-275_-22');
  assert.equal(house.validation.ok, true);
  assert.equal(house.validation.warningCount, 0);
  assert.equal(house.blocks.length, 125);
  assert.equal(house.bounds.minY, ORIGIN.y);
  assert.equal(house.bounds.maxY, ORIGIN.y + 4);
  assert.deepEqual(materialNeeds(house.blocks), {
    cobblestone: 25,
    spruce_planks: 71,
    spruce_door: 1,
    torch: 1,
  });
  assert.deepEqual(calculateMaterialNeeds(house.blocks), materialNeeds(house.blocks));
  const doorBlocks = house.blocks.filter((block) => block.role === 'door');
  assert.equal(doorBlocks.length, 2);
  assert.deepEqual(new Set(doorBlocks.map((block) => block.properties?.['half'])), new Set(['lower', 'upper']));
  assert.equal(doorBlocks.every((block) => block.properties?.['facing'] === 'west'), true);
  assert.equal(house.blocks.filter((block) => block.name === 'air').length, 26);
  assert.equal(house.stations.length, 0);
  assert.equal(house.blocks.some((block) => block.name === 'dirt'), false);

  const defaultHouse = generateBuildPreset('starter_shelter', { origin: { x: 10, y: 64, z: 20 }, wall: 'spruce_planks', floor: 'stone_bricks' });
  assert.equal(defaultHouse.validation.ok, true);
  assert.equal(defaultHouse.validation.warningCount, 0);
  assert.equal(defaultHouse.bounds.maxY - defaultHouse.bounds.minY + 1 >= 5, true);
  for (const station of ['crafting_table', 'furnace', 'chest']) {
    assert.equal(defaultHouse.stations.some((entry) => entry.name === station), true);
  }
  assert.equal(defaultHouse.stations.some((entry) => entry.name.endsWith('_bed')), true);
  assert.equal(defaultHouse.protectionMargin, 8);
  assert.equal(defaultHouse.stations.some((entry) => entry.name === 'chest'), true);
  const chest = findBlock(defaultHouse.blocks, (block) => block.name === 'chest');
  const chestLid = findBlock(defaultHouse.blocks, (block) =>
    block.x === chest.x && block.y === chest.y + 1 && block.z === chest.z && block.name === 'air');
  assert.equal(chestLid.role, 'interior_air');
  for (const block of defaultHouse.blocks.filter((entry) => ['wall', 'roof', 'floor'].includes(entry.role ?? ''))) {
    assert.equal(assessStructuralMaterial(block.name).suitable, true, `${block.role}=${block.name} must be durable`);
  }

  const pen = generateBuildPreset('ranch', { origin: { x: 30, y: 64, z: 20 }, width: 7, depth: 7, facing: 'east' });
  assert.equal(pen.preset, 'animal_pen');
  assert.equal(pen.validation.ok, true);
  const gate = findBlock(pen.blocks, (block) => block.name.endsWith('_fence_gate'));
  assert.equal(gate.properties?.['facing'], 'east');
  assert.equal(requiredValue(gate.properties, 'gate properties missing')['open'], 'false');
  assert.equal(gate.x, 36);
  assert.equal(pen.blocks.filter((block) => block.role === 'fence').length, 23);
  assert.equal(pen.blocks.filter((block) => block.role === 'torch').length, 4);
  assert.deepEqual(materialNeeds(pen.blocks), {
    oak_fence: 23,
    oak_fence_gate: 1,
    torch: 4,
  });

  const farm = generateBuildPreset('crop_farm', { origin: { x: 50, y: 63, z: 20 }, radius: 3 });
  assert.equal(farm.validation.ok, true);
  assert.equal(farm.blocks.filter((block) => block.name === 'water').length, 1);
  assert.equal(farm.blocks.filter((block) => block.name === 'farmland').length, 48);
  assert.equal(farm.blocks.filter((block) => block.role === 'fence').length, 31);
  assert.equal(farm.blocks.filter((block) => block.role === 'gate').length, 1);
  assert.equal(farm.blocks.filter((block) => block.role === 'torch').length, 4);
  assert.deepEqual(materialNeeds(farm.blocks), {
    water: 1,
    farmland: 48,
    oak_fence: 31,
    oak_fence_gate: 1,
    torch: 4,
  });
  const unfenced = generateBuildPreset('farm', { origin: { x: 50, y: 63, z: 20 }, radius: 2, fenced: false });
  assert.equal(unfenced.blocks.length, 25);
  assert.equal(unfenced.blocks.some((block) => block.role === 'fence' || block.role === 'gate' || block.role === 'torch'), false);
  assert.equal(unfenced.validation.ok, true);

  const hub = generateBuildPreset('camp', { origin: { x: 0, y: 64, z: 0 } });
  assert.equal(hub.validation.ok, true);
  assert.equal(hub.blocks.filter((block) => block.role === 'floor').length, 25);
  assert.equal(hub.stations.length, 5);
  assert.equal(hub.stations.some((station) => station.name === 'crafting_table'), true);
  assert.equal(hub.stations.some((station) => station.name === 'furnace'), true);
  assert.equal(hub.stations.some((station) => station.name === 'chest'), true);
  assert.deepEqual(materialNeeds(hub.blocks), {
    cobblestone: 25,
    crafting_table: 1,
    furnace: 1,
    chest: 1,
    red_bed: 1,
    torch: 2,
  });
  const hubNoBed = generateBuildPreset('hub', { origin: { x: 0, y: 64, z: 0 }, includeBed: false });
  assert.equal(hubNoBed.blocks.some((block) => block.role === 'bed'), false);
  assert.equal(hubNoBed.validation.ok, true);

  const bridge = generateBuildPreset('bridge', { origin: { x: 0, y: 64, z: 0 }, length: 8, width: 3, direction: 'east' });
  assert.equal(bridge.validation.ok, true);
  assert.deepEqual(materialNeeds(bridge.blocks), { oak_planks: 24, oak_fence: 16, torch: 4 });
  assert.equal(bridge.bounds.maxX, 7);
  assert.equal(bridge.bounds.minZ, -1);
  assert.equal(bridge.bounds.maxZ, 1);
  const openBridge = generateBuildPreset('bridge', { origin: { x: 0, y: 64, z: 0 }, length: 3, width: 3, includeRailing: false });
  assert.equal(openBridge.blocks.length, 9);
  assert.equal(openBridge.blocks.some((block) => block.role === 'railing' || block.role === 'torch'), false);

  const stairs = generateBuildPreset('mine_entrance', { origin: { x: -20, y: 64, z: -20 }, length: 4, direction: 'south' });
  assert.equal(stairs.validation.ok, true);
  assert.equal(stairs.blocks.length, 44);
  assert.equal(stairs.blocks.filter((block) => block.role === 'torch').length, 1);
  assert.equal(stairs.blocks.filter((block) => block.role === 'floor').length, 4);
  assert.equal(stairs.blocks.filter((block) => block.role === 'roof').length, 4);
  assert.equal(stairs.blocks.filter((block) => block.role === 'wall').length, 24);
  assert.deepEqual(materialNeeds(stairs.blocks), {
    cobblestone: 32,
    torch: 1,
  });

  assert.throws(
    () => generateBuildPreset('nope', { origin: { x: 0, y: 64, z: 0 } }),
      (error: unknown) => error instanceof AgentError
      && error.code === CODES.INVALID_ARGS
      && error.message.includes('Supported: starter_shelter, animal_pen, crop_farm, workstation_hub, bridge, staircase_entrance'),
  );
  assert.throws(
    () => generateBuildPreset('house', { origin: { x: 0, y: Number.NaN, z: 0 } }),
    (error: unknown) => error instanceof AgentError
      && error.code === CODES.INVALID_ARGS
      && error.message === 'Build preset requires finite origin {x, y, z}',
  );
});

void test('preset material and component rules reject unsafe structures while honouring explicit overrides', () => {
  for (const role of ['wall', 'roof', 'floor']) {
    expectAgentReason(
      () => generateBuildPreset('starter_shelter', { ...HOUSE_ARGS, [role]: 'dirt' }),
      'UNSUITABLE_STRUCTURAL_MATERIAL',
    );
  }
  expectAgentReason(
    () => generateBuildPreset('hub', { origin: { x: 0, y: 64, z: 0 }, floor: 'sand' }),
    'UNSUITABLE_STRUCTURAL_MATERIAL',
  );
  for (const door of [false, null, 'air', 'spruce_planks']) {
    expectAgentReason(
      () => generateBuildPreset('starter_shelter', { ...HOUSE_ARGS, door }),
      'INVALID_COMPONENT_MATERIAL',
    );
  }
  expectAgentReason(
    () => generateBuildPreset('animal_pen', { origin: { x: 30, y: 64, z: 20 }, gate: 'oak_planks' }),
    'INVALID_COMPONENT_MATERIAL',
  );
  for (const disable of [{ bed: false }, { bed: 'air' }, { includeBed: false }]) {
    const disabled = generateBuildPreset('starter_shelter', { origin: ORIGIN, ...disable });
    assert.equal(disabled.blocks.some((block) => block.name.endsWith('_bed')), false);
    assert.equal(disabled.blocks.some((block) => block.role === 'bed'), false);
  }
  for (const args of [{ torch: 'air' }, { includeTorches: false }]) {
    const dark = generateBuildPreset('starter_shelter', { origin: ORIGIN, ...args });
    assert.equal(dark.blocks.some((block) => block.role === 'torch'), false);
  }
  expectAgentReason(
    () => generateBuildPreset('starter_shelter', { origin: ORIGIN, bed: 'cobblestone' }),
    'INVALID_COMPONENT_MATERIAL',
  );

  const allowed = generateBuildPreset('starter_shelter', { ...HOUSE_ARGS, roof: 'dirt', allowUnsuitableMaterials: true });
  assert.equal(allowed.blocks.some((block) => block.role === 'roof' && block.name === 'dirt'), true);
  assert.equal(allowed.validation.ok, true);
  assert.equal(allowed.validation.errorCount, 0);
  assert.equal(allowed.validation.issues.some((issue) =>
    issue.code === 'UNSUITABLE_STRUCTURAL_MATERIAL_ALLOWED' && issue.severity === 'warning'), true);

  const planks = assessStructuralMaterial('minecraft:oak_planks');
  assert.equal(planks.material, 'oak_planks');
  assert.equal(planks.suitable, true);
  assert.deepEqual(planks.reasons, []);
  assert.equal(assessStructuralMaterial('dirt').suitable, false);
  assert.equal(assessStructuralMaterial('dirt').reasons.includes('loose_or_fragile'), true);
  assert.equal(assessStructuralMaterial('water').reasons.includes('liquid'), true);
  assert.equal(assessStructuralMaterial('').reasons.includes('empty_material'), true);
  assert.equal(assessStructuralMaterial('red_bed').reasons.includes('not_structural'), true);
});

void test('blueprint validator catches blocked lids, unusable beds, misaligned gates and shelter warnings', () => {
  const broken = [
    { x: 0, y: 1, z: 0, name: 'chest' },
    { x: 0, y: 2, z: 0, name: 'stone' },
    { x: 5, y: 1, z: 5, name: 'red_bed' },
    { x: 5, y: 2, z: 5, name: 'oak_planks' },
    { x: 6, y: 1, z: 5, name: 'oak_planks' },
    { x: 4, y: 1, z: 5, name: 'oak_planks' },
    { x: 5, y: 1, z: 6, name: 'oak_planks' },
    { x: 5, y: 1, z: 4, name: 'oak_planks' },
    { x: 10, y: 1, z: 0, name: 'oak_fence' },
    { x: 11, y: 1, z: 0, name: 'oak_fence_gate', properties: { facing: 'east' } },
    { x: 12, y: 1, z: 0, name: 'oak_fence' },
  ];
  const result = validateBlueprint(broken);
  assert.equal(result.ok, false);
  assert.equal(result.errorCount >= 4, true);
  const codes = issueCodes(result.issues);
  assert.equal(codes.has('CHEST_BLOCKED_ABOVE'), true);
  assert.equal(codes.has('BED_NO_HEADROOM'), true);
  assert.equal(codes.has('BED_NO_STANDING_SPACE'), true);
  assert.equal(codes.has('GATE_MISALIGNED'), true);
  const gateIssue = result.issues.find((issue) => issue.code === 'GATE_MISALIGNED');
  const foundGateIssue = requiredValue(gateIssue, 'gate issue missing');
  assert.equal(foundGateIssue.pos?.x, 11);
  assert.match(foundGateIssue.message, /parallel to the east-west fence wall/);

  const dirtBlueprint = [
    { x: 0, y: 64, z: 0, name: 'dirt' },
    { x: 1, y: 64, z: 0, name: 'dirt' },
    { x: 0, y: 65, z: 0, name: 'dirt' },
    { x: 1, y: 65, z: 0, name: 'dirt' },
  ];
  const dirtValidation = validateBlueprint(dirtBlueprint);
  assert.equal(dirtValidation.ok, false);
  const dirtIssue = dirtValidation.issues.find((issue) => issue.code === 'UNSUITABLE_STRUCTURAL_MATERIAL');
  const foundDirtIssue = requiredValue(dirtIssue, 'dirt issue missing');
  assert.equal(foundDirtIssue.material, 'dirt');
  assert.equal(foundDirtIssue.count, 4);
  assert.deepEqual(foundDirtIssue.reasons, ['loose_or_fragile']);
  const allowedDirt = validateBlueprint(dirtBlueprint, { allowUnsuitableMaterials: true });
  assert.equal(allowedDirt.ok, true);
  assert.equal(allowedDirt.errorCount, 0);
  assert.equal(allowedDirt.warningCount, 1);
  assert.equal(itemAt(allowedDirt.issues, 0).code, 'UNSUITABLE_STRUCTURAL_MATERIAL_ALLOWED');
  assert.equal(itemAt(allowedDirt.issues, 0).severity, 'warning');

  const forgivingRole = validateBlueprint([
    { x: 0, y: 64, z: 0, name: 'farmland', role: 'farmland' },
    { x: 1, y: 64, z: 0, name: 'water', role: 'water' },
    { x: 2, y: 64, z: 0, name: 'oak_fence', role: 'fence' },
    { x: 3, y: 64, z: 0, name: 'crafting_table', role: 'station' },
  ]);
  assert.equal(forgivingRole.ok, true);
  assert.equal(forgivingRole.issues.length, 0);

  const lowRoom: Record<string, unknown>[] = [];
  for (let x = 0; x <= 4; x++) {
    for (let z = 0; z <= 2; z++) lowRoom.push({ x, y: 0, z, name: 'stone_bricks' });
  }
  lowRoom.push({ x: 2, y: 1, z: 1, name: 'red_bed' });
  lowRoom.push({ x: 2, y: 0, z: 0, name: 'oak_door' });
  const lowResult = validateBlueprint(lowRoom, { kind: 'starter_shelter' });
  assert.equal(lowResult.ok, true);
  assert.equal(lowResult.errorCount, 0);
  assert.equal(lowResult.warningCount >= 2, true);
  assert.equal(issueCodes(lowResult.issues).has('INTERIOR_TOO_LOW'), true);
  assert.equal(issueCodes(lowResult.issues).has('NO_LIGHT_SOURCE'), true);
});

void test('placement geometry preserves AABB, footprint, stand ranking and face selection rules', () => {
  const target = { x: 5, y: 64, z: 5 };
  assert.deepEqual(normalizeBlockPos({ x: 5.9, y: '64.2', z: -0.1 }), { x: 5, y: 64, z: -1 });
  assert.deepEqual(normalizeBlockPos({ x: 1, y: 2, z: 3 }), { x: 1, y: 2, z: 3 });
  assert.equal(normalizeBlockPos({ x: Number.NaN, y: 2, z: 3 }), null);
  assert.equal(normalizeBlockPos(null), null);
  assert.equal(blockPosKey({ x: 1, y: 2, z: 3 }), '1,2,3');
  assert.equal(blockPosKey({}), '');
  assert.equal(PLACEMENT_FACE_OFFSETS.length, 6);
  assert.equal(PLACEMENT_FACE_OFFSETS[0]?.face, 'up');

  assert.equal(playerAabbIntersectsBlock({ x: 5.5, y: 64, z: 5.5 }, target), true);
  assert.equal(playerAabbIntersectsBlock({ x: 5.5, y: 63, z: 5.5 }, target), true);
  assert.equal(playerAabbIntersectsBlock({ x: 5.5, y: 65, z: 5.5 }, target), false);
  assert.equal(playerAabbIntersectsBlock({ x: 6.15, y: 64, z: 5.5 }, target), true);
  assert.equal(playerAabbIntersectsBlock({ x: 6.5, y: 64, z: 5.5 }, target), false);
  assert.equal(playerAabbIntersectsBlock(null, target), false);
  assert.equal(playerAabbIntersectsBlock({ x: 5.5, y: 64, z: 5.5 }, null), false);

  const doorFootprint = placementFootprint(target, 'oak_door', 'south');
  assert.deepEqual(doorFootprint, [target, { x: 5, y: 65, z: 5 }]);
  assert.equal(playerOverlapsFootprint({ x: 5.5, y: 65, z: 5.5 }, doorFootprint), true);
  assert.deepEqual(placementFootprint(target, 'red_bed', 'east'), [target, { x: 6, y: 64, z: 5 }]);
  assert.deepEqual(placementFootprint(target, 'red_bed', 'north', { part: 'head' }), [target, { x: 5, y: 64, z: 6 }]);
  assert.equal(playerOverlapsFootprint({ x: 6.5, y: 64, z: 5.5 }, placementFootprint(target, 'red_bed', 'east')), true);
  assert.equal(playerOverlapsFootprint({ x: 5.5, y: 64, z: 5.5 }, []), false);
  assert.deepEqual(placementFootprint({ x: Number.NaN, y: 0, z: 0 }, 'oak_planks'), []);
  assert.equal(standingNodeOverlapsFootprint({ x: 5, y: 65, z: 5 }, doorFootprint), true);
  assert.equal(standingNodeOverlapsFootprint({ x: 5, y: 66, z: 5 }, doorFootprint), false);
  assert.equal(Math.round(eyeDistanceToBlock({ x: 5.5, y: 64, z: 5.5 }, target) * 100) / 100, 1.12);
  assert.equal(eyeDistanceToBlock(null, target), Infinity);

  assert.equal(doesBlockCollideOnPlacement('cobblestone'), true);
  assert.equal(doesBlockCollideOnPlacement('oak_door'), true);
  assert.equal(doesBlockCollideOnPlacement('modid:custom_block'), true);
  assert.equal(doesBlockCollideOnPlacement('torch'), false);
  assert.equal(doesBlockCollideOnPlacement('oak_button'), false);
  assert.equal(doesBlockCollideOnPlacement('air'), false);
  assert.equal(doesBlockCollideOnPlacement(''), true);

  const blocksMap = new Map<string, unknown>();
  const put = (x: number, y: number, z: number, name: string): void => {
    blocksMap.set(`${x},${y},${z}`, {
      x,
      y,
      z,
      name,
      isAir: name === 'air',
      solid: name !== 'air',
      boundingBox: name === 'air' ? 'empty' : 'block',
    });
  };
  for (let x = 2; x <= 8; x++) {
    for (let z = 2; z <= 8; z++) {
      put(x, 63, z, 'grass_block');
      put(x, 64, z, 'air');
      put(x, 65, z, 'air');
      put(x, 66, z, 'air');
    }
  }
  put(6, 64, 5, 'cobblestone');
  put(4, 63, 5, 'short_grass');
  const candidates = rankStandCandidates(target, {
    footprint: [target],
    currentPos: { x: 5.5, y: 64, z: 5.5 },
    maxReach: 4,
    blocksMap,
  });
  assert.equal(candidates.length > 0, true);
  assert.equal(candidates.some((candidate) => candidate.x === 5 && candidate.z === 5 && (candidate.y === 64 || candidate.y === 63)), false);
  assert.equal(candidates.some((candidate) => candidate.x === 6 && candidate.y === 65 && candidate.z === 5), true);
  assert.equal(candidates.some((candidate) => candidate.x === 4 && candidate.y === 64 && candidate.z === 5), false);
  assert.equal(candidates.every((candidate) => candidate.score >= 0 && Number.isFinite(candidate.eyeDist)), true);
  assert.deepEqual(rankStandCandidates(null), []);

  const face = selectPlacementFace(
    target,
    [
      { name: 'short_grass', solid: false, boundingBox: 'empty' },
      { name: 'water', solid: false, boundingBox: 'empty' },
      { name: 'stone', solid: true, boundingBox: 'block' },
      { name: 'air', isAir: true, solid: false },
      { name: 'stone', solid: true, boundingBox: 'block' },
      { name: 'air', isAir: true, solid: false },
    ],
    { eyePos: { x: 4.5, y: 65.6, z: 5.5 } },
  );
  assert.equal(face, 'west');
  assert.equal(selectPlacementFace(target, []), null);
  assert.equal(selectPlacementFace(null, []), null);
});

void test('structure renderer preserves plan, gate state, line art and entity output', () => {
  const blocks = [
    { x: 0, y: 0, z: 0, name: 'oak_fence', isAir: false, solid: true, properties: { north: false, south: false, east: true, west: false } },
    { x: 1, y: 0, z: 0, name: 'oak_fence_gate', isAir: false, solid: true, properties: { open: false, facing: 'west', powered: false, in_wall: false } },
    { x: 0, y: 0, z: 1, name: 'oak_fence', isAir: false, solid: true, properties: {} },
    { x: 1, y: 0, z: 1, name: 'oak_fence', isAir: false, solid: true, properties: {} },
    { x: 2, y: 1, z: 0, name: 'stone_bricks', isAir: false, solid: true, properties: {} },
  ];
  const rendered = renderStructureSvg({
    blocks,
    center: { x: 0, y: 0, z: 0 },
    radius: 2,
    minY: 0,
    maxY: 1,
  });
  assert.equal(rendered.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), true);
  assert.match(rendered.svg, /STRUCTURE PLAN 0,0,0/);
  assert.match(rendered.svg, /top layer 0\.\.1/);
  assert.match(rendered.svg, /ELEVATION x=0/);
  assert.deepEqual(rendered.center, { x: 0, y: 0, z: 0 });
  assert.deepEqual({ radius: rendered.radius, minY: rendered.minY, maxY: rendered.maxY }, { radius: 2, minY: 0, maxY: 1 });
  assert.equal(rendered.blockCount, 5);
  assert.equal(rendered.features.filter((feature) => feature.name === 'oak_fence').length, 3);
  const gate = findFeature(rendered.features, (feature) => feature.name === 'oak_fence_gate');
  assert.equal(gate.properties['facing'], 'west');
  assert.equal(gate.properties['open'], false);
  assert.equal(rendered.svg.includes('medieval:'), false);

  const lineArt = renderStructureSvg({
    style: 'line3d',
    blocks: [
      ...blocks,
      { x: 2, y: 0, z: 2, name: 'farmland', isAir: false, solid: true, properties: {} },
      { x: 3, y: 0, z: 2, name: 'wheat', isAir: false, solid: true, properties: { age: '7' } },
    ],
    entities: [
      { name: 'player', type: 'player', position: { x: 0.5, y: 1, z: 0.5 } },
      { name: 'cow', position: { x: 1.5, y: 1, z: 1.5 } },
    ],
    center: { x: 0, y: 0, z: 0 },
    radius: 4,
    minY: 0,
    maxY: 2,
  });
  assert.match(lineArt.svg, /LINE ART WORLD 0,0,0/);
  assert.match(lineArt.svg, /fill="#ef9fbd"/);
  assert.match(lineArt.svg, />@<\/text>/);
  assert.match(lineArt.svg, />C<\/text>/);
  assert.equal(lineArt.blockCount, 7);
  assert.equal(lineArt.features.length, 4);
  assert.equal(lineArt.features.every((feature) => feature.name === 'oak_fence' || feature.name === 'oak_fence_gate'), true);
  assert.equal(renderStructureSvg().svg.startsWith('<svg'), true);
});

void test('blueprint normalization handles origin, relative coordinates, dedupe and properties', () => {
  const normalized = normalizeBlueprint({
    origin: { x: 10, y: 64, z: -2 },
    relative: true,
    blocks: [
      { x: 0, y: 0, z: 0, name: 'minecraft:oak_planks', properties: { facing: 'NORTH', open: true } },
      { x: 1, y: 0, z: 0, name: 'stone_bricks', facing: 'EAST' },
      { x: 0, y: 0, z: 0, name: 'cobblestone', role: 'floor' },
    ],
  });
  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized[0], {
    x: 10,
    y: 64,
    z: -2,
    name: 'cobblestone',
    properties: {},
    index: 2,
    role: 'floor',
  });
  assert.deepEqual(normalized[1], {
    x: 11,
    y: 64,
    z: -2,
    name: 'stone_bricks',
    properties: { facing: 'east' },
    index: 1,
  });
  assert.deepEqual(normalizeProperties({ Facing: 'SOUTH', Open: true, Layers: 2 }), {
    Facing: 'south',
    Open: 'true',
    Layers: '2',
  });
  assert.deepEqual(normalizeProperties(null), {});
  assert.deepEqual(normalizeProperties([]), {});
  assert.deepEqual(asBlueprint({ blocks: [{ x: 1.9, y: 2.1, z: -0.2, type: 'minecraft:stone' }] }).map((block) => ({
    x: block.x,
    y: block.y,
    z: block.z,
    name: block.name,
  })), [{ x: 1, y: 2, z: -1, name: 'stone' }]);
  assert.throws(
    () => normalizeBlueprint({ blocks: [{ x: 0, y: 0, z: 0 }] }),
    (error: unknown) => error instanceof AgentError && error.message === 'Blueprint block 0 has no name',
  );
  assert.throws(
    () => normalizeBlueprint({ blocks: [{ x: 0, y: 'bad', z: 0, name: 'stone' }] }),
    (error: unknown) => error instanceof AgentError && error.message === 'Blueprint block 0 has invalid coordinates',
  );
  assert.throws(
    () => normalizeBlueprint({ blocks: [] }),
    (error: unknown) => error instanceof AgentError && error.message === 'build requires blueprint.blocks[] with x,y,z,name',
  );
});

void test('blueprint material counts, block comparison, role gaps and completion plans preserve legacy semantics', () => {
  const blocks = normalizeBlueprint({
    blocks: [
      { x: 0, y: 64, z: 0, name: 'oak_planks', role: 'floor' },
      { x: 1, y: 64, z: 0, name: 'oak_planks', role: 'floor' },
      { x: 0, y: 65, z: 0, name: 'oak_door', role: 'door', properties: { facing: 'south', half: 'lower' } },
      { x: 0, y: 66, z: 0, name: 'oak_door', role: 'door', properties: { facing: 'south', half: 'upper' } },
      { x: 2, y: 64, z: 0, name: 'red_bed', role: 'bed', properties: { facing: 'east', part: 'foot' } },
      { x: 3, y: 64, z: 0, name: 'red_bed', role: 'bed', properties: { facing: 'east', part: 'head' } },
      { x: 1, y: 65, z: 0, name: 'air', role: 'interior_air' },
    ],
  });
  assert.deepEqual(materialNeeds(blocks), { oak_planks: 2, oak_door: 1, red_bed: 1 });
  assert.deepEqual(calculateMaterialNeeds(blocks), materialNeeds(blocks));

  const expectedDoor = blocks[2];
  if (!expectedDoor) throw new Error('expected door block missing');
  assert.equal(sameBlock({ name: 'minecraft:oak_door', properties: { facing: 'south', half: 'lower', open: false } }, expectedDoor), true);
  assert.equal(sameBlock({ name: 'oak_door', properties: { facing: 'north', half: 'lower' } }, expectedDoor), false);
  assert.equal(sameBlock({ name: 'oak_planks' }, expectedDoor), false);
  assert.equal(sameBlock(undefined, { x: 0, y: 0, z: 0, name: 'air' }), true);
  assert.equal(sameBlock({ name: 'air' }, expectedDoor), false);
  assert.equal(sameBlock(undefined, expectedDoor), false);

  const softBlocks = normalizeBlueprint({
    blocks: [
      { x: 0, y: 64, z: 0, name: 'cobblestone', role: 'floor' },
      { x: 1, y: 64, z: 0, name: 'air', role: 'interior_air' },
      { x: 2, y: 64, z: 0, name: 'cobblestone', role: 'floor' },
    ],
  });
  const analysis = analyzeBlueprint(softBlocks, [
    { x: 0, y: 64, z: 0, name: 'short_grass', properties: {} },
    { x: 1, y: 64, z: 0, name: 'dandelion', properties: {} },
    { x: 2, y: 64, z: 0, name: 'dirt', properties: {} },
  ]);
  assert.equal(analysis.matched.length, 0);
  assert.equal(analysis.missing.length, 2);
  assert.equal(analysis.mismatched.length, 1);
  assert.deepEqual(itemAt(analysis.missing, 0).clearable, true);
  assert.deepEqual(itemAt(analysis.missing, 1).clearable, true);
  assert.equal(itemAt(analysis.missing, 0).replaceable, true);
  assert.equal(itemAt(analysis.missing, 1).replaceable, false);
  assert.equal(itemAt(analysis.mismatched, 0).actual instanceof Object, true);
  assert.deepEqual(analysis.palette, { cobblestone: 2, air: 1 });
  const formatted = formatPlan(analysis);
  assert.equal(mapValue(formatted.roles, 'floor').missing, 1);
  assert.equal(mapValue(formatted.roles, 'floor').mismatched, 1);
  assert.equal(mapValue(formatted.gaps, 'floor').blocks.length, 2);
  assert.equal(mapValue(formatted.gaps, 'interior_air').missing, 1);
  assert.deepEqual(formatted.materialsNeeded, { cobblestone: 1 });
  assert.equal(requiredValue(formatted.enclosure, 'enclosure summary missing').floorComplete, false);
  assert.equal(isBlueprintComplete(analysis), false);
  assert.deepEqual(summarizeCompletion(analysis), {
    total: 3,
    matched: 0,
    missing: 2,
    mismatched: 1,
    remaining: 3,
    percent: 0,
    complete: false,
  });

  const manyMissing: BlueprintBlock[] = [];
  for (let x = 0; x < 65; x++) {
    manyMissing.push({ x, y: 64, z: 0, name: 'oak_planks', role: 'wall' });
  }
  const gapSummary = summarizeRoles(
    manyMissing,
    [],
    manyMissing.map((block) => ({ expected: block, actual: null })),
    [],
  );
  assert.equal(mapValue(gapSummary.gaps, 'wall').blocks.length, 64);
  assert.equal(mapValue(gapSummary.gaps, 'wall').truncated, true);
  assert.deepEqual(enclosureSummary({ wall: { role: 'wall', total: 1, matched: 1, missing: 0, mismatched: 0, complete: true } }), {
    wallsComplete: true,
  });
  assert.equal(enclosureSummary({}), null);
});

void test('complete shelter plan verifies every role and reporter refuses mismatched-only completion', () => {
  const blueprint = generateBuildPreset('starter_shelter', HOUSE_ARGS);
  const world = snapshotOf(blueprint.blocks);
  const fullAnalysis = analyzeBlueprint(blueprint.blocks, world, {
    meta: { preset: blueprint.preset, name: blueprint.name, kind: blueprint.kind },
  });
  assert.equal(fullAnalysis.validation.ok, true);
  const fullPlan = formatPlan(fullAnalysis);
  assert.equal(fullPlan.complete, true);
  assert.equal(fullPlan.completed, true);
  assert.equal(fullPlan.status, 'complete');
  assert.equal(fullPlan.matched, blueprint.blocks.length);
  assert.deepEqual(fullPlan.gaps, {});
  assert.deepEqual(fullPlan.enclosure, {
    floorComplete: true,
    wallsComplete: true,
    roofComplete: true,
    doorsComplete: true,
  });
  assert.equal(isBlueprintComplete(fullAnalysis), true);
  const completion = summarizeCompletion(fullAnalysis);
  assert.equal(completion.complete, true);
  assert.equal(completion.remaining, 0);
  assert.equal(completion.percent, 100);

  const roofBlocks = blueprint.blocks.filter((block) => block.role === 'roof');
  const wallBlocks = blueprint.blocks.filter((block) => block.role === 'wall');
  const interiorAir = blueprint.blocks.find((block) => block.name === 'air');
  const missingRoof = roofBlocks[0];
  const mismatchRoof = roofBlocks[1];
  const missingWall = wallBlocks[0];
  if (!missingRoof || !mismatchRoof || !missingWall || !interiorAir) throw new Error('shelter fixture incomplete');
  const damagedWorld = new Map(world);
  damagedWorld.delete(keyOf(missingRoof));
  damagedWorld.set(keyOf(mismatchRoof), actualBlock(mismatchRoof, { name: 'dirt' }));
  damagedWorld.delete(keyOf(missingWall));
  damagedWorld.set(keyOf(interiorAir), { x: interiorAir.x, y: interiorAir.y, z: interiorAir.z, name: 'short_grass', properties: {} });
  const damaged = analyzeBlueprint(blueprint.blocks, damagedWorld, { meta: { kind: 'starter_shelter' } });
  assert.equal(damaged.matched.length, blueprint.blocks.length - 4);
  assert.equal(damaged.missing.length, 3);
  assert.equal(damaged.mismatched.length, 1);
  assert.equal(damaged.missing.filter((entry) => entry.clearable === true).length, 1);
  const damagedPlan = formatPlan(damaged);
  assert.equal(damagedPlan.complete, false);
  assert.equal(damagedPlan.status, 'incomplete');
  assert.equal(damagedPlan.partial, true);
  assert.equal(mapValue(damagedPlan.gaps, 'roof').missing, 1);
  assert.equal(mapValue(damagedPlan.gaps, 'roof').mismatched, 1);
  assert.equal(mapValue(damagedPlan.gaps, 'wall').missing, 1);
  assert.equal(mapValue(damagedPlan.gaps, 'interior_air').missing, 1);
  assert.equal(damagedPlan.materialsNeeded['spruce_planks'], 2);
  const damagedEnclosure = requiredValue(damagedPlan.enclosure, 'damaged enclosure missing');
  assert.equal(damagedEnclosure.floorComplete, true);
  assert.equal(damagedEnclosure.wallsComplete, false);
  assert.equal(damagedEnclosure.roofComplete, false);
  assert.equal(damagedEnclosure.doorsComplete, true);

  const mismatchWorld = new Map(world);
  mismatchWorld.set(keyOf(mismatchRoof), actualBlock(mismatchRoof, { name: 'dirt' }));
  const mismatchOnly = analyzeBlueprint(blueprint.blocks, mismatchWorld);
  const mismatchPlan = formatPlan(mismatchOnly);
  assert.equal(mismatchPlan.missing, 0);
  assert.equal(mismatchPlan.mismatched, 1);
  assert.equal(mismatchPlan.complete, false);
  assert.equal(mismatchPlan.status, 'incomplete');
  assert.equal(mismatchPlan.partial, true);
  assert.equal(buildExecutionTargets(mismatchOnly).length, 0);
  const repairTargets = buildExecutionTargets(mismatchOnly, { replaceMismatched: true });
  assert.equal(repairTargets.length, 1);
  const repairTarget = itemAt(repairTargets, 0);
  assert.equal(repairTarget.fromMismatched, true);
  assert.equal(repairTarget.expected.name, 'spruce_planks');
});

void test('paired doors fold into one target, rebuild half-broken pairs and preflight all remaining materials', () => {
  const blueprint = generateBuildPreset('starter_shelter', HOUSE_ARGS);
  const world = snapshotOf(blueprint.blocks);
  const doorBlocks = blueprint.blocks.filter((block) => block.role === 'door');
  const lower = findBlock(doorBlocks, (block) => block.properties?.['half'] === 'lower');
  const upper = findBlock(doorBlocks, (block) => block.properties?.['half'] === 'upper');
  assert.equal(isDoorCell(lower, 'lower'), true);
  assert.equal(isDoorCell(upper, 'upper'), true);
  assert.equal(isDoorCell(lower, 'upper'), false);
  const index = new Map(blueprint.blocks.map((block) => [keyOf(block), block]));
  assert.equal(requiredValue(findDoorPartner(lower, index), 'door partner missing').name, 'spruce_door');

  const halfDoorWorld = new Map(world);
  halfDoorWorld.delete(keyOf(upper));
  const halfAnalysis = analyzeBlueprint(blueprint.blocks, halfDoorWorld);
  assert.equal(halfAnalysis.missing.length, 1);
  assert.equal(itemAt(halfAnalysis.missing, 0).expected.properties?.['half'], 'upper');
  const halfTargets = buildExecutionTargets(halfAnalysis);
  assert.equal(halfTargets.length, 1);
  const halfTarget = itemAt(halfTargets, 0);
  assert.equal(halfTarget.expected.x, lower.x);
  assert.equal(halfTarget.expected.y, lower.y);
  assert.equal(requiredValue(halfTarget.partner, 'half door partner missing').y, upper.y);
  assert.equal(halfTarget.pairRebuild, true);
  assert.equal(halfTarget.fromMismatched, true);
  assert.deepEqual(materialNeeds(halfTargets.map((entry) => entry.expected)), { spruce_door: 1 });
  const doorPreflight = preflightMaterials(halfTargets.map((entry) => entry.expected), { spruce_door: 1 });
  assert.equal(doorPreflight.ok, true);
  assert.deepEqual(doorPreflight.missingMaterials, []);

  const noDoorWorld = new Map(world);
  noDoorWorld.delete(keyOf(lower));
  noDoorWorld.delete(keyOf(upper));
  const noDoorAnalysis = analyzeBlueprint(blueprint.blocks, noDoorWorld);
  const noDoorTargets = buildExecutionTargets(noDoorAnalysis);
  assert.equal(noDoorTargets.length, 1);
  const noDoorTarget = itemAt(noDoorTargets, 0);
  assert.equal(noDoorTarget.expected.properties?.['half'], 'lower');
  assert.equal(requiredValue(noDoorTarget.partner, 'full door partner missing').name, 'spruce_door');
  assert.equal(noDoorTarget.fromMismatched, false);
  assert.equal(noDoorTarget.pairRebuild, undefined);

  const missingEverything = preflightMaterials(blueprint.blocks, {
    spruce_planks: 70,
    cobblestone: 25,
    spruce_door: 1,
    torch: 1,
  });
  assert.equal(missingEverything.ok, false);
  assert.deepEqual(missingEverything.required, {
    cobblestone: 25,
    spruce_planks: 71,
    spruce_door: 1,
    torch: 1,
  });
  assert.deepEqual(missingEverything.missingMaterials, [
    { item: 'spruce_planks', need: 71, have: 70, missing: 1 },
  ]);
  assert.equal(missingEverything.items.length, 4);
  assert.equal(missingEverything.checked, true);
  assert.equal(missingEverything.creative, false);
  assert.equal(preflightMaterials(blueprint.blocks, {}).missingMaterials.length, 4);
  assert.equal(preflightMaterials(blueprint.blocks, { spruce_planks: 70, cobblestone: 25, spruce_door: 1, torch: 1 }, { creative: true }).ok, true);
  assert.equal(preflightMaterials(blueprint.blocks, {}, { requireMaterials: false }).checked, false);
  assert.equal(preflightMaterials(blueprint.blocks, {}, { requireMaterials: false }).ok, true);

  const allowedDirtAnalysis = analyzeBlueprint(
    normalizeBlueprint({ blocks: [{ x: 0, y: 64, z: 0, name: 'dirt', role: 'floor' }] }),
    [],
    { allowUnsuitableMaterials: true },
  );
  assert.equal(allowedDirtAnalysis.validation.ok, true);
  assert.equal(allowedDirtAnalysis.validation.warningCount, 1);
  const rejectedDirtAnalysis = analyzeBlueprint(
    normalizeBlueprint({ blocks: [{ x: 0, y: 64, z: 0, name: 'dirt', role: 'floor' }] }),
    [],
  );
  assert.equal(rejectedDirtAnalysis.validation.ok, false);
  assert.equal(rejectedDirtAnalysis.validation.errorCount, 1);
});

void test('tool preflight, fill selection, base support and enclosure containment stay pure', () => {
  assert.equal(requiredToolFor('stone'), 'pickaxe');
  assert.equal(requiredToolFor('cobblestone'), 'pickaxe');
  assert.equal(requiredToolFor('deepslate_iron_ore'), 'pickaxe');
  assert.equal(requiredToolFor('oak_planks'), null);
  assert.equal(requiredToolFor('dirt'), null);
  assert.equal(requiredToolFor('oak_door'), null);
  assert.equal(requiredToolFor('water'), null);

  const stonePos = { x: 0, y: 64, z: 0 };
  const stoneTarget = normalizeBlueprint({ blocks: [{ ...stonePos, name: 'cobblestone' }] });
  const stoneAnalysis = analyzeBlueprint(stoneTarget, [{ ...stonePos, name: 'stone', properties: {} }]);
  assert.equal(stoneAnalysis.mismatched.length, 1);
  const repairTargets = buildExecutionTargets(stoneAnalysis, { replaceMismatched: true });
  const missingTool = preflightTools(repairTargets, { cobblestone: 1 });
  assert.equal(missingTool.ok, false);
  assert.deepEqual(missingTool.requiredTools, ['pickaxe']);
  assert.deepEqual(missingTool.missingTools, ['pickaxe']);
  assert.deepEqual(missingTool.blocks, [{ pos: { x: 0, y: 64, z: 0 }, block: 'stone', tool: 'pickaxe' }]);
  const withTool = preflightTools(repairTargets, { cobblestone: 1, wooden_pickaxe: 1 });
  assert.equal(withTool.ok, true);
  assert.deepEqual(withTool.missingTools, []);
  assert.equal(preflightTools([], {}).ok, true);

  assert.equal(selectFillMaterial({ dirt: 64, cobblestone: 8 }, 'Stone'), 'stone');
  assert.equal(selectFillMaterial({ dirt: 64, cobblestone: 8, torch: 100 }), 'dirt');
  assert.equal(selectFillMaterial({ torch: 100, water: 99 }), null);
  assert.equal(selectFillMaterial({ cobblestone: 8, oak_planks: 12 }), 'oak_planks');
  assert.equal(selectFillMaterial(null), null);

  const house = generateBuildPreset('starter_shelter', HOUSE_ARGS);
  const basePlan = planBaseSupport(house.blocks);
  assert.equal(basePlan.applicable, true);
  assert.equal(basePlan.checkWholeBase, true);
  assert.equal(basePlan.baseLayer.length, 25);
  assert.equal(basePlan.supportPositions.length, 25);
  assert.equal(basePlan.supportPositions.every((pos) => pos.y === ORIGIN.y - 1), true);
  assert.deepEqual(basePlan.bounds, {
    minX: ORIGIN.x,
    maxX: ORIGIN.x + 4,
    minZ: ORIGIN.z,
    maxZ: ORIGIN.z + 4,
    minY: ORIGIN.y,
  });
  const supports = new Map<string, unknown>();
  for (const pos of basePlan.supportPositions) {
    supports.set(keyOf(pos), { ...pos, name: 'stone', solid: true, boundingBox: 'block' });
  }
  assert.deepEqual(findUnsupportedBasePositions(basePlan, supports), []);
  const hole = basePlan.supportPositions[0];
  if (!hole) throw new Error('expected support position');
  supports.set(keyOf(hole), { ...hole, name: 'short_grass', solid: false, boundingBox: 'empty' });
  assert.deepEqual(findUnsupportedBasePositions(basePlan, supports), [hole]);
  assert.equal(planBaseSupport(house.blocks, { checkSupport: false }).applicable, false);
  assert.equal(planBaseSupport(house.blocks.slice(0, 3)).applicable, false);

  const pen = generateBuildPreset('animal_pen', { origin: { x: 30, y: 64, z: 20 }, includeTorches: false });
  const penSupport = planBaseSupport(pen.blocks);
  assert.equal(penSupport.applicable, true);
  assert.equal(penSupport.checkWholeBase, false);
  assert.equal(penSupport.perimeterLike, true);
  assert.deepEqual(findUnsupportedBasePositions(penSupport, []).length, penSupport.supportPositions.length);

  const bounds = basePlan.bounds;
  assert.equal(isInsideEnclosureFootprint({ x: ORIGIN.x + 2.5, y: ORIGIN.y, z: ORIGIN.z + 2.5 }, bounds), true);
  assert.equal(isInsideEnclosureFootprint({ x: ORIGIN.x + 0.5, y: ORIGIN.y, z: ORIGIN.z + 2.5 }, bounds), false);
  assert.equal(isInsideEnclosureFootprint({ x: ORIGIN.x + 4.5, y: ORIGIN.y, z: ORIGIN.z + 2.5 }, bounds), false);
  assert.equal(isInsideEnclosureFootprint({ x: ORIGIN.x + 2.5, y: ORIGIN.y, z: ORIGIN.z - 2.5 }, bounds), false);
  assert.equal(isInsideEnclosureFootprint({ x: Number.NaN, y: ORIGIN.y, z: ORIGIN.z }, bounds), false);
  assert.equal(isInsideEnclosureFootprint(null, bounds), false);
  assert.equal(isInsideEnclosureFootprint({ x: 0, y: 0, z: 0 }, null), false);
});
