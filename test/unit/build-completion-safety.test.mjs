import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessStructuralMaterial,
  generateBuildPreset,
  validateBlueprint,
} from '../../src/legacy/core/skills/build-presets.js';
import { StructureBuilder } from '../../src/legacy/core/skills/builder.js';

const ORIGIN = { x: -275, y: 62, z: -22 };
const SHELTER = Object.freeze({
  preset: 'starter_shelter',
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
});
const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const airBlock = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), name: 'air', isAir: true, solid: false, properties: {} });

function actualBlock(block, overrides = {}) {
  const name = overrides.name || block.name;
  return {
    x: block.x, y: block.y, z: block.z, name,
    isAir: name === 'air', solid: name !== 'air',
    properties: { ...(block.properties || {}), ...(overrides.properties || {}) },
  };
}

function blueprintFor(args) {
  if (args.preset) return generateBuildPreset(args.preset, { ...args });
  return { blocks: args.blocks, preset: null };
}

function makeWorld(blueprint, { complete = false } = {}) {
  const world = new Map();
  const solid = blueprint.blocks.filter((block) => block.name !== 'air');
  const minY = Math.min(...solid.map((block) => block.y));
  const minX = Math.min(...solid.map((block) => block.x));
  const maxX = Math.max(...solid.map((block) => block.x));
  const minZ = Math.min(...solid.map((block) => block.z));
  const maxZ = Math.max(...solid.map((block) => block.z));
  for (let x = minX - 1; x <= maxX + 1; x++) {
    for (let z = minZ - 1; z <= maxZ + 1; z++) {
      const pos = { x, y: minY - 1, z };
      world.set(key(pos), { ...pos, name: 'stone', isAir: false, solid: true, properties: {} });
    }
  }
  if (complete) {
    for (const block of solid) world.set(key(block), actualBlock(block));
  }
  return world;
}

function cloneWorld(world) {
  return new Map([...world.entries()].map(([k, v]) => [k, { ...v, properties: { ...v.properties } }]));
}

function makeHarness(options = {}) {
  const blueprintArgs = options.blueprintArgs || SHELTER;
  const blueprint = blueprintFor(blueprintArgs);
  const world = options.world ? cloneWorld(options.world) : makeWorld(blueprint);
  const inv = { ...(options.inventory || {}) };
  const remembered = [];
  const events = [];
  const dugPositions = [];
  const placementCalls = [];
  const control = { failAtAttempt: options.failAtAttempt ?? null };
  const harness = { control, remembered, events, dugPositions, placementCalls, world, inv };

  const backend = {
    state: async () => ({
      inWorld: true,
      position: { x: ORIGIN.x - 2.5, y: ORIGIN.y, z: ORIGIN.z + 1.5 },
      game: { dimension: 'overworld', gameMode: 'survival' },
    }),
    inventory: async () => ({ counts: { ...inv }, items: [] }),
    blocksAt: async ({ positions }) => ({
      blocks: positions.map((p) => world.get(key(p)) || airBlock(p)),
    }),
    interact: async (args) => {
      if (args.action === 'dig_block') {
        dugPositions.push(key(args));
        world.delete(key(args));
        return { ok: true, broken: true };
      }
      return { ok: true };
    },
    goto: async () => ({ ok: false }),
  };

  const agent = {
    config: { stateDir: '.' },
    session: { host: '127.0.0.1', port: 25565 },
    events: { emitEvent: (type, data) => events.push({ type, data }) },
    memory: {
      scopeFromAgent: () => ({ serverKey: '127.0.0.1:25565', dimension: 'overworld' }),
      rememberStructure: (entry) => { remembered.push(entry); return { entry }; },
      rememberPlacement: () => {},
    },
    _requireCapability: () => backend,
  };

  const skills = {
    agent,
    world: async (args) => {
      if (args.action !== 'place_block') return { ok: true };
      placementCalls.push({ ...args });
      placementCalls.count = (placementCalls.count || 0) + 1;
      if (control.failAtAttempt !== null && placementCalls.count === control.failAtAttempt) {
        return { ok: false, placed: false, reason: 'MOCK_PLACEMENT_FAILED' };
      }
      const item = args.item;
      if ((inv[item] || 0) <= 0) throw new Error(`missing inventory for ${item}`);
      inv[item] -= 1;
      const pos = { x: args.x, y: args.y, z: args.z };
      const props = args.facing ? { facing: args.facing } : {};
      if (/_door$/.test(item)) {
        world.set(key(pos), { ...pos, name: item, isAir: false, solid: true, properties: { ...props, half: 'lower' } });
        const upper = { x: pos.x, y: pos.y + 1, z: pos.z };
        world.set(key(upper), { ...upper, name: item, isAir: false, solid: true, properties: { ...props, half: 'upper' } });
      } else {
        world.set(key(pos), { ...pos, name: item, isAir: false, solid: true, properties: props });
      }
      return { ok: true, placed: true };
    },
  };

  harness.builder = new StructureBuilder(skills);
  harness.blueprint = blueprint;
  return harness;
}

test('5x5x3 shelter derives exact material counts from the blueprint and rejects dirt structural roles unless explicitly allowed', async () => {
  const h = makeHarness({ inventory: {} });
  const plan = await h.builder.handle({ action: 'plan', ...SHELTER });

  assert.equal(plan.ok, true);
  assert.equal(plan.total, 125, '25 floor + 25 roof + 48 wall-layer cells + 26 interior air + 1 torch');
  assert.equal(plan.missing, 99);
  assert.equal(plan.matched, 26, 'only interior air cells already match');
  assert.equal(plan.complete, false);
  assert.equal(plan.completed, false);
  assert.equal(plan.status, 'incomplete');
  assert.equal(plan.partial, true);
  // Material counts are derived from the blueprint, with paired door cells
  // (lower + upper) collapsing to one door item.
  assert.deepEqual(plan.materialsNeeded, {
    cobblestone: 25,
    spruce_planks: 71, // 46 wall + 25 roof
    spruce_door: 1,
    torch: 1,
  });
  assert.deepEqual(
    { wall: plan.roles.wall.total, roof: plan.roles.roof.total, floor: plan.roles.floor.total, door: plan.roles.door.total },
    { wall: 46, roof: 25, floor: 25, door: 2 },
  );
  assert.deepEqual(plan.enclosure, {
    floorComplete: false,
    wallsComplete: false,
    roofComplete: false,
    doorsComplete: false,
  });
  assert.equal(plan.gaps.roof.missing, 25);
  assert.equal(plan.gaps.wall.missing, 46);
  assert.equal(plan.gaps.door.missing, 2);
  assert.equal(plan.gaps.floor.missing, 25);

  // The generated blueprint contains no dirt and every structural block passes
  // the shared material classifier.
  const structural = h.blueprint.blocks.filter((block) => ['wall', 'roof', 'floor'].includes(block.role));
  assert.ok(structural.length === 96);
  for (const block of structural) {
    assert.notEqual(block.name, 'dirt');
    assert.equal(assessStructuralMaterial(block.name).suitable, true, `${block.role}=${block.name} must be suitable`);
  }
  assert.ok(h.blueprint.blocks.some((block) => block.role === 'roof' && block.y === 66 && block.name === 'spruce_planks'));
  assert.ok(!h.blueprint.blocks.some((block) => block.name === 'dirt'));

  // Preset defaults are durable structural materials, never dirt.
  const defaults = generateBuildPreset('starter_shelter', { origin: ORIGIN });
  assert.notEqual(defaults.preset, undefined);
  for (const block of defaults.blocks.filter((b) => ['wall', 'roof', 'floor'].includes(b.role))) {
    assert.equal(assessStructuralMaterial(block.name).suitable, true, `default ${block.role}=${block.name}`);
  }

  // Explicit dirt for any structural role is rejected before any placement.
  for (const role of ['wall', 'roof', 'floor']) {
    assert.throws(
      () => generateBuildPreset('starter_shelter', { ...SHELTER, [role]: 'dirt' }),
      (error) => error.code === 'INVALID_ARGS'
        && error.details?.reason === 'UNSUITABLE_STRUCTURAL_MATERIAL'
        && error.details.issues.some((issue) => issue.role === role && issue.material === 'dirt'),
    );
  }
  const rejectedPlan = await h.builder.handle({ action: 'plan', ...SHELTER, roof: 'dirt' });
  assert.equal(rejectedPlan.ok, false);
  assert.equal(rejectedPlan.error.reason, 'UNSUITABLE_STRUCTURAL_MATERIAL');
  assert.equal(rejectedPlan.executed, 0);
  const rejectedExec = await h.builder.handle({ action: 'execute', ...SHELTER, roof: 'dirt' });
  assert.equal(rejectedExec.ok, false);
  assert.equal(rejectedExec.error.reason, 'UNSUITABLE_STRUCTURAL_MATERIAL');
  assert.equal(rejectedExec.completed, false);
  assert.equal(rejectedExec.status, 'incomplete');
  assert.equal(rejectedExec.executed, 0);
  assert.equal(h.placementCalls.length, 0, 'unsafe material must not place anything');

  // A custom blueprint that uses dirt as a structural block is flagged by the
  // generic validator and rejected by execute unless explicitly allowed.
  const dirtBlueprint = [
    { x: 0, y: 64, z: 0, name: 'dirt' },
    { x: 1, y: 64, z: 0, name: 'dirt' },
    { x: 0, y: 65, z: 0, name: 'dirt' },
    { x: 1, y: 65, z: 0, name: 'dirt' },
  ];
  const dirtValidation = validateBlueprint(dirtBlueprint);
  assert.equal(dirtValidation.ok, false);
  assert.ok(dirtValidation.issues.some((issue) => issue.code === 'UNSUITABLE_STRUCTURAL_MATERIAL' && issue.material === 'dirt'));
  const dirtHarness = makeHarness({ blueprintArgs: { blocks: dirtBlueprint }, inventory: { dirt: 4 } });
  const dirtExec = await dirtHarness.builder.handle({ action: 'execute', blocks: dirtBlueprint, requireMaterials: true });
  assert.equal(dirtExec.ok, false);
  assert.equal(dirtExec.error.reason, 'UNSUITABLE_STRUCTURAL_MATERIAL');
  assert.equal(dirtHarness.placementCalls.length, 0);

  // Explicit opt-in preserves the caller's chosen material and records a warning.
  const allowedDirt = generateBuildPreset('starter_shelter', { ...SHELTER, roof: 'dirt', allowUnsuitableMaterials: true });
  assert.ok(allowedDirt.blocks.some((block) => block.role === 'roof' && block.name === 'dirt'));
  assert.equal(allowedDirt.validation.ok, true);
  assert.ok(allowedDirt.validation.issues.some((issue) => issue.code === 'UNSUITABLE_STRUCTURAL_MATERIAL_ALLOWED' && issue.severity === 'warning'));
  const allowedPlan = await h.builder.handle({ action: 'plan', ...SHELTER, roof: 'dirt', allowUnsuitableMaterials: true });
  assert.equal(allowedPlan.ok, true);
  assert.equal(allowedPlan.validation.errorCount, 0);
  assert.ok(allowedPlan.gaps.roof.missing >= 25);
});

test('missing materials reject the whole build before any placement and return a clear shortfall list', async () => {
  const h = makeHarness({
    inventory: { spruce_planks: 70, cobblestone: 25, spruce_door: 1, torch: 1 },
  });
  const result = await h.builder.handle({ action: 'execute', ...SHELTER, requireMaterials: true });

  assert.equal(result.ok, false);
  assert.equal(result.error.reason, 'MATERIALS_MISSING');
  assert.deepEqual(result.error.details.missingMaterials, [
    { item: 'spruce_planks', need: 71, have: 70, missing: 1 },
  ]);
  assert.equal(result.executed, 0);
  assert.equal(result.placed, 0);
  assert.equal(result.verified, false);
  assert.equal(result.completed, false);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.complete, false);
  assert.equal(result.missing, 99);
  assert.equal(result.progress.total, 125);
  assert.equal(result.progress.verified, 26);
  assert.equal(result.progress.remaining, 99);
  assert.equal(h.placementCalls.length, 0, 'no placement attempt may happen when materials are short');
  assert.equal(h.dugPositions.length, 0);
  assert.equal(h.remembered.length, 0);
  // Only the ground prepared by the test harness exists; no blueprint cell was touched.
  const placedBlueprintCells = [...h.world.values()].filter((block) => block.name !== 'air' && block.y >= ORIGIN.y);
  assert.equal(placedBlueprintCells.length, 0);

  // The same strictness applies to a batch: the complete remaining project is
  // checked, so a partial batch cannot hide a missing material for later blocks.
  const tiny = [
    { x: 0, y: 64, z: 0, name: 'cobblestone' },
    { x: 1, y: 64, z: 0, name: 'cobblestone' },
  ];
  const batchHarness = makeHarness({ blueprintArgs: { blocks: tiny }, inventory: { cobblestone: 1 } });
  const batch = await batchHarness.builder.handle({ action: 'execute', blocks: tiny, maxBlocks: 1, requireMaterials: true });
  assert.equal(batch.ok, false);
  assert.equal(batch.error.reason, 'MATERIALS_MISSING');
  assert.equal(batch.error.details.missingMaterials[0].need, 2);
  assert.equal(batchHarness.placementCalls.length, 0);
});

test('mid-build failure leaves a verified partial structure, resume continues without double counting, and only completion is remembered', async () => {
  const h = makeHarness({
    inventory: { spruce_planks: 71, cobblestone: 25, spruce_door: 1, torch: 1 },
    failAtAttempt: 40,
  });

  const first = await h.builder.handle({ action: 'execute', ...SHELTER, requireMaterials: true });
  assert.equal(first.ok, false);
  assert.equal(first.status, 'incomplete');
  assert.equal(first.completed, false);
  assert.equal(first.verified, false);
  assert.equal(first.failed.length, 1);
  assert.equal(first.failed[0].reason, 'PLACEMENT_NOT_VERIFIED');
  assert.equal(first.placed, 39, '39 successful placements before the injected failure');
  assert.equal(first.alreadyPresent, 0);
  assert.equal(first.progress.total, 125, 'progress denominator stays the full blueprint');
  assert.equal(first.plan.matched, 66);
  assert.equal(first.progress.verified, 66, '26 interior air cells + 25 floor + 13 wall planks + 2 door cells');
  assert.equal(first.remaining, 59);
  assert.equal(first.progress.remaining, 59);
  assert.equal(first.gaps.roof.missing, 25);
  assert.equal(first.gaps.wall.missing, 33);
  assert.equal(first.gaps.wall.total, 46);
  assert.equal(first.gaps.door, undefined, 'both door halves were installed as one pair');
  assert.equal(first.gaps.floor, undefined);
  assert.deepEqual(first.enclosure, {
    floorComplete: true,
    wallsComplete: false,
    roofComplete: false,
    doorsComplete: true,
  });
  assert.equal(first.plan.roles.door.matched, 2);
  assert.equal(first.plan.roles.door.total, 2);
  assert.equal(h.remembered.length, 0, 'an incomplete shell must never be registered as a shelter');
  // Every progress event uses blueprint-space totals, never the shrinking per-call target count.
  const progressEvents = h.events.filter((event) => event.type === 'build_progress');
  assert.ok(progressEvents.length > 0);
  assert.ok(progressEvents.every((event) => event.data.total === 125));
  assert.equal(progressEvents.at(-1).data.verified, 66);
  assert.equal(h.world.get(key({ x: -275, y: 63, z: -20 })).properties.half, 'lower');
  assert.equal(h.world.get(key({ x: -275, y: 64, z: -20 })).properties.half, 'upper');
  // Material ledger: exactly what the 39 successful placements consumed.
  assert.deepEqual(h.inv, { spruce_planks: 58, cobblestone: 0, spruce_door: 0, torch: 1 });

  // Resume after the failure: no demolition, only the remaining work is required.
  h.control.failAtAttempt = null;
  const second = await h.builder.handle({ action: 'execute', ...SHELTER, requireMaterials: true });
  assert.equal(second.ok, true, JSON.stringify(second.error || second.failed));
  assert.equal(second.status, 'complete');
  assert.equal(second.completed, true);
  assert.equal(second.verified, true);
  assert.equal(second.placed, 59, '58 remaining planks + 1 torch; earlier 39 placements are not repeated');
  assert.equal(second.alreadyPresent, 0);
  assert.equal(second.failed.length, 0);
  assert.equal(second.remaining, 0);
  assert.equal(second.progress.total, 125);
  assert.equal(second.progress.verified, 125);
  assert.equal(second.progress.remaining, 0);
  assert.equal(second.plan.complete, true);
  assert.equal(second.plan.matched, 125);
  assert.deepEqual(second.enclosure, {
    floorComplete: true,
    wallsComplete: true,
    roofComplete: true,
    doorsComplete: true,
  });
  assert.deepEqual(second.materials.required, { spruce_planks: 58, torch: 1 });
  assert.deepEqual(h.inv, { spruce_planks: 0, cobblestone: 0, spruce_door: 0, torch: 0 });
  assert.equal(h.remembered.length, 1, 'only the fully verified structure is registered');
  assert.equal(h.remembered[0].kind, 'starter_shelter');
  assert.equal(h.remembered[0].bounds.maxY, 66);
  assert.ok(second.rememberedStructure);

  // The blueprint cells in the simulated world all match, including both halves of the door and the roof.
  for (const block of h.blueprint.blocks) {
    if (block.name === 'air') continue;
    const actual = h.world.get(key(block));
    assert.equal(actual?.name, block.name, `blueprint cell ${key(block)} should hold ${block.name}`);
    for (const [prop, value] of Object.entries(block.properties || {})) {
      assert.equal(actual.properties[prop], value, `blueprint cell ${key(block)} property ${prop}`);
    }
  }
  assert.ok(![...h.world.values()].some((block) => block.y >= ORIGIN.y && block.name === 'dirt'));

  // Calling execute again on the complete structure is idempotent.
  const third = await h.builder.handle({ action: 'execute', ...SHELTER, requireMaterials: true });
  assert.equal(third.ok, true);
  assert.equal(third.status, 'complete');
  assert.equal(third.placed, 0);
  assert.equal(third.alreadyPresent, 0);
  assert.equal(third.progress.verified, 125);
  assert.equal(third.verified, true);
  assert.equal(h.remembered.length, 1);
});

test('verification reports incomplete with per-role gaps for missing roof/wall/door and refuses success when only mismatched blocks remain', async () => {
  const probe = makeHarness({ inventory: {} });
  const blueprint = probe.blueprint;
  const emptyPlan = await probe.builder.handle({ action: 'verify', ...SHELTER, origin: ORIGIN });
  assert.equal(emptyPlan.ok, true);
  assert.equal(emptyPlan.complete, false, 'the empty harness world is not complete');

  const completeWorld = makeWorld(blueprint, { complete: true });
  const completeHarness = makeHarness({ inventory: {}, world: completeWorld });
  const verified = await completeHarness.builder.handle({ action: 'verify', ...SHELTER, origin: ORIGIN });
  assert.equal(verified.ok, true);
  assert.equal(verified.complete, true);
  assert.equal(verified.completed, true);
  assert.equal(verified.status, 'complete');
  assert.equal(verified.missing, 0);
  assert.equal(verified.mismatched, 0);
  assert.deepEqual(verified.gaps, {});
  assert.deepEqual(verified.enclosure, {
    floorComplete: true,
    wallsComplete: true,
    roofComplete: true,
    doorsComplete: true,
  });
  assert.equal(verified.roles.floor.complete, true);
  assert.equal(verified.roles.wall.complete, true);
  assert.equal(verified.roles.roof.complete, true);
  assert.equal(verified.roles.door.complete, true);

  // Missing entire roof.
  const noRoofWorld = cloneWorld(completeWorld);
  for (const roofBlock of blueprint.blocks.filter((block) => block.role === 'roof')) noRoofWorld.delete(key(roofBlock));
  const noRoofHarness = makeHarness({ inventory: {}, world: noRoofWorld });
  const noRoof = await noRoofHarness.builder.handle({ action: 'verify', ...SHELTER, origin: ORIGIN });
  assert.equal(noRoof.complete, false);
  assert.equal(noRoof.completed, false);
  assert.equal(noRoof.status, 'incomplete');
  assert.equal(noRoof.missing, 25);
  assert.equal(noRoof.gaps.roof.missing, 25);
  assert.equal(noRoof.gaps.roof.total, 25);
  assert.equal(noRoof.gaps.roof.blocks.length, 25);
  assert.ok(noRoof.gaps.roof.blocks.every((gap) => gap.expected === 'spruce_planks' && gap.status === 'missing'));
  assert.equal(noRoof.enclosure.roofComplete, false);
  assert.equal(noRoof.enclosure.wallsComplete, true);
  assert.equal(noRoof.enclosure.floorComplete, true);
  assert.equal(noRoof.enclosure.doorsComplete, true);

  // One lower wall block missing on one side.
  const missingWall = blueprint.blocks.find((block) => block.role === 'wall' && block.y === ORIGIN.y + 1);
  const wallWorld = cloneWorld(completeWorld);
  wallWorld.delete(key(missingWall));
  const wallHarness = makeHarness({ inventory: {}, world: wallWorld });
  const wallResult = await wallHarness.builder.handle({ action: 'verify', ...SHELTER, origin: ORIGIN });
  assert.equal(wallResult.complete, false);
  assert.equal(wallResult.status, 'incomplete');
  assert.equal(wallResult.missing, 1);
  assert.equal(wallResult.gaps.wall.missing, 1);
  assert.deepEqual(wallResult.gaps.wall.blocks[0], {
    x: missingWall.x, y: missingWall.y, z: missingWall.z,
    expected: missingWall.name, actual: 'air', status: 'missing',
  });
  assert.equal(wallResult.enclosure.wallsComplete, false);
  assert.equal(wallResult.enclosure.roofComplete, true);

  // Door never installed: both halves are reported as missing.
  const doorBlocks = blueprint.blocks.filter((block) => block.role === 'door');
  assert.equal(doorBlocks.length, 2);
  const noDoorWorld = cloneWorld(completeWorld);
  for (const doorBlock of doorBlocks) noDoorWorld.delete(key(doorBlock));
  const noDoorHarness = makeHarness({ inventory: {}, world: noDoorWorld });
  const noDoor = await noDoorHarness.builder.handle({ action: 'verify', ...SHELTER, origin: ORIGIN });
  assert.equal(noDoor.complete, false);
  assert.equal(noDoor.status, 'incomplete');
  assert.equal(noDoor.gaps.door.missing, 2);
  assert.ok(noDoor.gaps.door.blocks.every((gap) => gap.expected === 'spruce_door'));
  assert.equal(noDoor.enclosure.doorsComplete, false);
  assert.equal(noDoor.enclosure.wallsComplete, true);
  assert.equal(noDoor.enclosure.roofComplete, true);

  // Half-broken door: detected as a missing upper half, then rebuilt as a pair with one door item.
  const halfDoorWorld = cloneWorld(completeWorld);
  const upperDoor = doorBlocks.find((block) => block.properties?.half === 'upper');
  const lowerDoor = doorBlocks.find((block) => block.properties?.half === 'lower');
  halfDoorWorld.delete(key(upperDoor));
  const halfDoorHarness = makeHarness({ inventory: { spruce_door: 1 }, world: halfDoorWorld });
  const halfDoorPlan = await halfDoorHarness.builder.handle({ action: 'verify', ...SHELTER, origin: ORIGIN });
  assert.equal(halfDoorPlan.complete, false);
  assert.equal(halfDoorPlan.gaps.door.missing, 1);
  assert.equal(halfDoorPlan.enclosure.doorsComplete, false);
  const rebuilt = await halfDoorHarness.builder.handle({ action: 'execute', ...SHELTER, origin: ORIGIN, requireMaterials: true });
  assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt.error || rebuilt.failed));
  assert.equal(rebuilt.completed, true);
  assert.equal(rebuilt.status, 'complete');
  assert.equal(rebuilt.placed, 1);
  assert.equal(rebuilt.progress.verified, 125);
  assert.ok(halfDoorHarness.dugPositions.includes(key(lowerDoor)), 'the old lower half must be removed before re-placing the pair');
  assert.equal(halfDoorHarness.world.get(key(lowerDoor)).name, 'spruce_door');
  assert.equal(halfDoorHarness.world.get(key(upperDoor)).name, 'spruce_door');
  assert.equal(halfDoorHarness.world.get(key(upperDoor)).properties.half, 'upper');
  assert.deepEqual(halfDoorHarness.inv, { spruce_door: 0 });

  // Mismatched roof block with no missing cells: execute must not claim success or shrink the denominator to zero.
  const roofBlock = blueprint.blocks.find((block) => block.role === 'roof');
  const mismatchedWorld = cloneWorld(completeWorld);
  mismatchedWorld.set(key(roofBlock), actualBlock({ ...roofBlock, name: 'dirt' }));
  const mismatchHarness = makeHarness({ inventory: {}, world: mismatchedWorld });
  const mismatchPlan = await mismatchHarness.builder.handle({ action: 'verify', ...SHELTER, origin: ORIGIN });
  assert.equal(mismatchPlan.complete, false);
  assert.equal(mismatchPlan.status, 'incomplete');
  assert.equal(mismatchPlan.missing, 0);
  assert.equal(mismatchPlan.mismatched, 1);
  assert.equal(mismatchPlan.gaps.roof.mismatched, 1);
  assert.equal(mismatchPlan.gaps.roof.blocks[0].actual, 'dirt');
  assert.equal(mismatchPlan.enclosure.roofComplete, false);
  const mismatchExec = await mismatchHarness.builder.handle({ action: 'execute', ...SHELTER, origin: ORIGIN });
  assert.equal(mismatchExec.ok, false, 'zero missing blocks is not completion');
  assert.equal(mismatchExec.verified, false);
  assert.equal(mismatchExec.completed, false);
  assert.equal(mismatchExec.status, 'incomplete');
  assert.equal(mismatchExec.placed, 0);
  assert.equal(mismatchExec.remaining, 1);
  assert.equal(mismatchExec.progress.verified, 124);
  assert.equal(mismatchExec.progress.total, 125);
  assert.equal(mismatchExec.error.reason, 'MISMATCHED_BLOCKS_REQUIRE_REPAIR');
  assert.equal(mismatchHarness.placementCalls.length, 0);
  assert.equal(mismatchHarness.remembered.length, 0);

  // Repair fixes the mismatch; completion is reported only after every cell matches again.
  mismatchHarness.inv.spruce_planks = 1;
  const repaired = await mismatchHarness.builder.handle({ action: 'repair', ...SHELTER, origin: ORIGIN, requireMaterials: true });
  assert.equal(repaired.ok, true, JSON.stringify(repaired.error || repaired.failed));
  assert.equal(repaired.completed, true);
  assert.equal(repaired.status, 'complete');
  assert.equal(repaired.placed, 1);
  assert.equal(repaired.remaining, 0);
  assert.equal(mismatchHarness.world.get(key(roofBlock)).name, 'spruce_planks');
  assert.equal(mismatchHarness.remembered.length, 1);
});

test('component options and tool preflight fail clearly without silencing the problem', async () => {
  const h = makeHarness({ inventory: {} });
  for (const disable of [{ bed: false }, { bed: 'air' }, { includeBed: false }]) {
    const preset = generateBuildPreset('starter_shelter', { origin: ORIGIN, ...disable });
    assert.ok(!preset.blocks.some((block) => /_bed$/.test(block.name)), `bed should be disabled for ${JSON.stringify(disable)}`);
    assert.ok(!preset.blocks.some((block) => block.role === 'bed'));
  }
  const noTorch = generateBuildPreset('starter_shelter', { origin: ORIGIN, torch: 'air' });
  assert.ok(!noTorch.blocks.some((block) => block.role === 'torch'));
  for (const badDoor of [{ door: false }, { door: 'air' }, { door: 'spruce_planks' }]) {
    assert.throws(
      () => generateBuildPreset('starter_shelter', { origin: ORIGIN, ...badDoor }),
      (error) => error.details?.reason === 'INVALID_COMPONENT_MATERIAL',
      `door override ${JSON.stringify(badDoor)} must be rejected, not silently accepted or defaulted`,
    );
    const rejected = await h.builder.handle({ action: 'plan', preset: 'starter_shelter', origin: ORIGIN, ...badDoor });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.reason, 'INVALID_COMPONENT_MATERIAL');
  }

  // Tool preflight: replacing a stone-family mismatched block requires a pickaxe.
  const stoneWorld = new Map();
  const stonePos = { x: 0, y: 64, z: 0 };
  stoneWorld.set(key(stonePos), { ...stonePos, name: 'stone', isAir: false, solid: true, properties: {} });
  const toolArgs = { blocks: [{ ...stonePos, name: 'cobblestone' }] };
  const toolHarness = makeHarness({ blueprintArgs: toolArgs, inventory: { cobblestone: 1 }, world: stoneWorld });
  const missingTool = await toolHarness.builder.handle({ action: 'repair', ...toolArgs, requireMaterials: true });
  assert.equal(missingTool.ok, false);
  assert.equal(missingTool.error.reason, 'TOOLS_MISSING');
  assert.deepEqual(missingTool.error.details.missingTools, ['pickaxe']);
  assert.equal(missingTool.placed, 0);
  assert.equal(missingTool.completed, false);
  assert.equal(toolHarness.placementCalls.length, 0);
  assert.equal(toolHarness.world.get(key(stonePos)).name, 'stone');

  toolHarness.inv.wooden_pickaxe = 1;
  const withTool = await toolHarness.builder.handle({ action: 'repair', ...toolArgs, requireMaterials: true });
  assert.equal(withTool.ok, true, JSON.stringify(withTool.error || withTool.failed));
  assert.equal(withTool.completed, true);
  assert.equal(withTool.status, 'complete');
  assert.equal(toolHarness.world.get(key(stonePos)).name, 'cobblestone');
});
