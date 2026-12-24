import test from 'node:test';
import assert from 'node:assert/strict';

import { isReplaceableBlock } from '../../src/modules/knowledge/index.ts';
import type { ActionContext } from '../../src/ports/session.ts';
import {
  createBuildingService,
  generateBuildPreset,
  type BlueprintBlock,
  type BuildApproachPort,
  type BuildBackendPort,
  type BuildExecuteResult,
  type BuildFailureError,
  type BuildFailureResult,
  type BuildFindBlocksQuery,
  type BuildGotoRequest,
  type BuildHandleResult,
  type BuildHelpData,
  type BuildInteractParams,
  type BuildingDeps,
  type BuildingService,
  type BuildMemoryPort,
  type BuildPlaceBlockAction,
  type BuildPrepareResult,
  type BuildPresetsResult,
  type ForgetPlacementInput,
  type RememberPlacementInput,
  type RememberStructureInput,
  type Vec3,
} from '../../src/modules/building/index.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';

type GameMode = 'survival' | 'creative';

interface FakeBlock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly isAir: boolean;
  readonly solid: boolean;
  readonly boundingBox: 'block' | 'empty';
  readonly loaded: boolean;
  readonly properties: Record<string, string>;
}

interface HarnessOptions {
  readonly inventory?: Record<string, number>;
  readonly world?: Map<string, FakeBlock>;
  readonly playerPos?: Vec3;
  readonly gameMode?: GameMode;
  readonly rememberedPlacements?: readonly RememberPlacementInput[];
  readonly findBlocks?: (query: BuildFindBlocksQuery) => unknown;
}

interface HarnessControl {
  failPlacementAt: number | null;
  skipWorldWrite: boolean;
  gotoBehavior: 'accept' | 'fail';
}

interface Harness {
  readonly service: BuildingService;
  readonly world: Map<string, FakeBlock>;
  readonly inventory: Record<string, number>;
  readonly control: HarnessControl;
  readonly state: { pos: Vec3; gameMode: GameMode };
  readonly placementCalls: BuildPlaceBlockAction[];
  readonly digCalls: Vec3[];
  readonly gotoRequests: BuildGotoRequest[];
  readonly remembered: RememberStructureInput[];
  readonly rememberedPlacements: RememberPlacementInput[];
  readonly forgottenPlacements: ForgetPlacementInput[];
  readonly memoryPlacements: RememberPlacementInput[];
  readonly events: { readonly type: string; readonly data: Readonly<Record<string, unknown>> }[];
  readonly sleepCalls: number[];
  readonly app: ActionContext;
}

const APP: ActionContext = {
  identity: {
    serverKey: 'test-server',
    host: '127.0.0.1',
    port: 25565,
    dimension: 'overworld',
    worldId: 'test-world',
  },
  traceId: 'building-service-test',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function keyOf(pos: Vec3): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) throw new Error(`test expected index ${index} to exist`);
  return value;
}

function isExecuteResult(result: BuildHandleResult): result is BuildExecuteResult {
  return result.action === 'execute' && 'status' in result;
}

function isFailureResult(result: BuildHandleResult): result is BuildFailureResult {
  return !result.ok && 'error' in result;
}

function errorOf(result: BuildExecuteResult): BuildFailureError {
  const error = result.error;
  if (!error) throw new Error('expected execute result to carry an error');
  return error;
}

function worldBlock(world: ReadonlyMap<string, FakeBlock>, pos: Vec3): FakeBlock {
  const block = world.get(keyOf(pos));
  if (!block) throw new Error(`expected world block at ${keyOf(pos)}`);
  return block;
}

function makeBlock(
  pos: Vec3,
  name: string,
  options: { readonly solid?: boolean; readonly properties?: Record<string, string> } = {},
): FakeBlock {
  const properties = options.properties ?? {};
  const softNames = new Set(['short_grass', 'dandelion', 'snow', 'water']);
  const solid = options.solid ?? (name !== 'air' && !softNames.has(name));
  return {
    x: Math.floor(pos.x),
    y: Math.floor(pos.y),
    z: Math.floor(pos.z),
    name,
    isAir: name === 'air',
    solid,
    boundingBox: solid ? 'block' : 'empty',
    loaded: true,
    properties,
  };
}

function airAt(pos: Vec3): FakeBlock {
  return makeBlock(pos, 'air', { solid: false });
}

function setBlock(
  world: Map<string, FakeBlock>,
  pos: Vec3,
  name: string,
  options: { readonly solid?: boolean; readonly properties?: Record<string, string> } = {},
): void {
  const block = makeBlock(pos, name, options);
  world.set(keyOf(block), block);
}

function ground(
  world: Map<string, FakeBlock>,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  y: number,
  name = 'stone',
): void {
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      setBlock(world, { x, y, z }, name);
    }
  }
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const world = options.world ?? new Map<string, FakeBlock>();
  const inventory: Record<string, number> = { ...(options.inventory ?? {}) };
  const state = {
    pos: options.playerPos ?? { x: -2.5, y: 64, z: 1.5 },
    gameMode: options.gameMode ?? 'survival',
  };
  const control: HarnessControl = {
    failPlacementAt: null,
    skipWorldWrite: false,
    gotoBehavior: 'accept',
  };
  const placementCalls: BuildPlaceBlockAction[] = [];
  const digCalls: Vec3[] = [];
  const gotoRequests: BuildGotoRequest[] = [];
  const remembered: RememberStructureInput[] = [];
  const rememberedPlacements: RememberPlacementInput[] = [];
  const forgottenPlacements: ForgetPlacementInput[] = [];
  const memoryPlacements: RememberPlacementInput[] = [...(options.rememberedPlacements ?? [])];
  const events: { readonly type: string; readonly data: Readonly<Record<string, unknown>> }[] = [];
  const sleepCalls: number[] = [];
  let placeAttempts = 0;
  let idCounter = 0;
  let heldItem = '';

  const backend: BuildBackendPort = {
    state: () => Promise.resolve({
      inWorld: true,
      position: { x: state.pos.x, y: state.pos.y, z: state.pos.z },
      blockPosition: {
        x: Math.floor(state.pos.x),
        y: Math.floor(state.pos.y),
        z: Math.floor(state.pos.z),
      },
      game: { dimension: 'overworld', gameMode: state.gameMode },
    }),
    blocksAt: (positions) => Promise.resolve({
      blocks: positions.map((pos) => world.get(keyOf(pos)) ?? airAt(pos)),
    }),
    inventory: () => Promise.resolve({ counts: { ...inventory }, items: [] }),
    equip: (item) => {
      heldItem = item;
      return Promise.resolve({ ok: true, item });
    },
    look: () => Promise.resolve({ ok: true }),
    findBlocks: (query) => Promise.resolve(options.findBlocks ? options.findBlocks(query) : null),
    interact: (params: BuildInteractParams) => {
      if (params.action === 'dig_block') {
        digCalls.push({ x: params.x, y: params.y, z: params.z });
        world.delete(keyOf(params));
        return Promise.resolve({ ok: true, broken: true });
      }
      placeAttempts += 1;
      placementCalls.push({ ...params });
      if (control.failPlacementAt !== null && placeAttempts === control.failPlacementAt) {
        return Promise.resolve({ ok: false, placed: false, reason: 'MOCK_PLACEMENT_FAILED' });
      }
      const item = params.item ?? heldItem;
      const target = { x: params.x, y: params.y, z: params.z };
      const existing = world.get(keyOf(target));
      if (existing && !existing.isAir && !isReplaceableBlock(existing)) {
        return Promise.reject(new Error(`occupied by ${existing.name}`));
      }
      if (control.skipWorldWrite) {
        return Promise.resolve({ ok: true, placed: true, blockAfter: item });
      }
      if ((inventory[item] ?? 0) <= 0) {
        return Promise.reject(new Error(`missing inventory for ${item}`));
      }
      inventory[item] = (inventory[item] ?? 0) - 1;
      const props: Record<string, string> = {};
      if (params.facing !== undefined) props['facing'] = params.facing;
      if (item.endsWith('_door')) {
        const upper = { x: params.x, y: params.y + 1, z: params.z };
        const occupiedUpper = world.get(keyOf(upper));
        if (occupiedUpper && !occupiedUpper.isAir && !isReplaceableBlock(occupiedUpper)) {
          return Promise.reject(new Error(`occupied upper half by ${occupiedUpper.name}`));
        }
        setBlock(world, target, item, { properties: { ...props, half: 'lower' } });
        setBlock(world, upper, item, { properties: { ...props, half: 'upper' } });
      } else {
        setBlock(world, target, item, { properties: props });
      }
      return Promise.resolve({ ok: true, placed: true, blockAfter: item });
    },
  };

  const approach: BuildApproachPort = {
    approachBlock: () => Promise.resolve({ ok: true }),
    goto: (request: BuildGotoRequest) => {
      gotoRequests.push(request);
      if (control.gotoBehavior === 'fail') return Promise.resolve({ ok: false });
      state.pos = { x: request.x + 0.5, y: request.y, z: request.z + 0.5 };
      return Promise.resolve({ ok: true, taskId: 'mock-move' });
    },
  };

  const memory: BuildMemoryPort = {
    rememberStructure: (input: RememberStructureInput) => {
      remembered.push(input);
      return Promise.resolve({ entry: input });
    },
    rememberPlacement: (input: RememberPlacementInput) => {
      rememberedPlacements.push(input);
      memoryPlacements.push(input);
      return Promise.resolve({ entry: input });
    },
    forgetPlacementAt: (input: ForgetPlacementInput) => {
      forgottenPlacements.push(input);
      const index = memoryPlacements.findIndex(
        (entry) => keyOf(entry.pos) === keyOf(input.pos) && entry.blockName === input.blockName,
      );
      if (index >= 0) memoryPlacements.splice(index, 1);
      return Promise.resolve({ ok: index >= 0, removed: index >= 0 ? 1 : 0 });
    },
    findPlacements: (query) => Promise.resolve(
      memoryPlacements
        .filter((entry) => query.names.includes(entry.blockName))
        .filter((entry) => Math.hypot(
          entry.pos.x - query.near.x,
          entry.pos.y - query.near.y,
          entry.pos.z - query.near.z,
        ) <= query.maxDistance)
        .map((entry) => ({
          x: entry.pos.x,
          y: entry.pos.y,
          z: entry.pos.z,
          name: entry.blockName,
          pos: entry.pos,
        })),
    ),
  };

  let now = 1_000;
  const deps: BuildingDeps = {
    backend,
    approach,
    memory,
    clock: {
      nowMs: () => now,
      nowIso: () => new Date(now).toISOString(),
    },
    ids: {
      uuid: () => {
        idCounter += 1;
        return `id-${idCounter}`;
      },
    },
    events: {
      emit: (event) => {
        events.push(event);
      },
    },
    wait: {
      sleep: (ms) => {
        sleepCalls.push(ms);
        now += ms;
        return Promise.resolve();
      },
    },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };

  return {
    service: createBuildingService(deps),
    world,
    inventory,
    control,
    state,
    placementCalls,
    digCalls,
    gotoRequests,
    remembered,
    rememberedPlacements,
    forgottenPlacements,
    memoryPlacements,
    events,
    sleepCalls,
    app: APP,
  };
}

function block(name: string, x: number, y: number, z: number, role?: string): BlueprintBlock {
  return { name, x, y, z, ...(role !== undefined ? { role } : {}) };
}

function rowBlueprint(count: number, y = 64, z = 0): BlueprintBlock[] {
  const blocks: BlueprintBlock[] = [];
  for (let x = 0; x < count; x++) blocks.push(block('cobblestone', x, y, z));
  return blocks;
}
void test('help, presets and plan are read-only and return legacy-shaped fields', async () => {
  const h = makeHarness();
  const help = await h.service.handle({ action: 'help' }, APP) as BuildHelpData;
  assert.equal(help.ok, true);
  assert.equal(help.action, 'help');
  assert.ok(help.actions.some((entry) => entry.action === 'plan'));
  assert.ok(help.actions.some((entry) => entry.action === 'execute'));
  assert.ok(help.presets.some((preset) => preset.id === 'starter_shelter'));
  assert.ok(help.examples.some((example) => example['action'] === 'execute'));

  const presets = await h.service.handle({ action: 'presets' }, APP) as BuildPresetsResult;
  assert.equal(presets.ok, true);
  assert.equal(presets.action, 'presets');
  assert.ok(presets.presets.some((preset) => preset.id === 'starter_shelter'));
  assert.ok(presets.presets.some((preset) => preset.id === 'animal_pen'));

  const blocks = [
    block('cobblestone', 0, 64, 0),
    block('cobblestone', 1, 64, 0),
    block('air', 0, 65, 0),
  ];
  const plan = await h.service.plan({ blocks }, APP);
  assert.equal(plan.ok, true);
  assert.equal(plan.action, 'plan');
  assert.equal(plan.total, 3);
  assert.equal(plan.matched, 1, 'the already-air cell is verified, not missing');
  assert.equal(plan.missing, 2);
  assert.equal(plan.mismatched, 0);
  assert.equal(plan.complete, false);
  assert.equal(plan.status, 'incomplete');
  assert.equal(plan.materialsNeeded['cobblestone'], 2);
  assert.equal(plan.materialsNeeded['air'], undefined);
  assert.equal(h.placementCalls.length, 0);
  assert.equal(h.digCalls.length, 0);
  assert.equal(h.world.size, 0);

  // Custom blueprint offsets relative blocks by origin.
  const relativePlan = await h.service.plan({
    origin: { x: 10, y: 64, z: -5 },
    blocks: [{ x: 1, y: 2, z: 3, name: 'cobblestone', relative: true }],
  }, APP);
  assert.equal(relativePlan.total, 1);
  const relativeBlock = at(relativePlan.blocks, 0);
  assert.equal(relativeBlock.x, 11);
  assert.equal(relativeBlock.y, 66);
  assert.equal(relativeBlock.z, -2);
});
void test('invalid component options are returned as structured failure results', async () => {
  const h = makeHarness();
  const rejected = await h.service.handle({
    action: 'plan',
    preset: 'starter_shelter',
    origin: { x: 0, y: 64, z: 0 },
    door: false,
  }, APP);
  assert.ok(isFailureResult(rejected));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.action, 'plan');
  assert.equal(rejected.status, 'incomplete');
  assert.equal(rejected.verified, false);
  assert.equal(rejected.executed, 0);
  assert.equal(rejected.error.code, CODES.INVALID_ARGS);
  assert.equal(rejected.error.reason, 'INVALID_COMPONENT_MATERIAL');
  assert.equal(h.placementCalls.length, 0);
});
void test('strictValidation rejects structurally invalid blueprints before any placement', async () => {
  const h = makeHarness({ inventory: { stone: 2, chest: 1 } });
  const result = await h.service.handle({
    action: 'execute',
    strictValidation: true,
    blocks: [
      { x: 0, y: 64, z: 0, name: 'chest' },
      { x: 0, y: 65, z: 0, name: 'stone' },
    ],
  }, APP);
  assert.ok(isExecuteResult(result));
  assert.equal(result.ok, false);
  assert.equal(result.status, 'incomplete');
  const strictError = errorOf(result);
  assert.equal(strictError.code, CODES.INVALID_ARGS);
  assert.equal(strictError.reason, 'BLUEPRINT_VALIDATION_FAILED');
  assert.equal(result.placed, 0);
  assert.equal(result.executed, 0);
  assert.equal(h.placementCalls.length, 0);
  assert.equal(h.world.size, 0);
  assert.equal(h.remembered.length, 0);
});
void test('missing materials reject the complete remaining project with a full shortfall list', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -1, 6, -1, 1, 63);
  const h = makeHarness({ world, inventory: { cobblestone: 4 } });
  const blocks = rowBlueprint(5);
  const result = await h.service.execute({ blocks, requireMaterials: true }, APP);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.completed, false);
  assert.equal(result.verified, false);
  assert.equal(result.executed, 0);
  assert.equal(result.placed, 0);
  assert.equal(result.complete, false);
  assert.equal(result.missing, 5);
  assert.equal(result.total, 5);
  const error = errorOf(result);
  assert.equal(error.code, CODES.ACTION_FAILED);
  assert.equal(error.reason, 'MATERIALS_MISSING');
  const details = asRecord(error.details);
  assert.deepEqual(details['missingMaterials'], [
    { item: 'cobblestone', need: 5, have: 4, missing: 1 },
  ]);
  assert.deepEqual(details['materials'], [{ item: 'cobblestone', need: 5, have: 4, missing: 1 }]);
  const materials = result.materials;
  assert.ok(materials);
  assert.deepEqual(materials.required, { cobblestone: 5 });
  assert.deepEqual(materials.missingMaterials, [
    { item: 'cobblestone', need: 5, have: 4, missing: 1 },
  ]);
  assert.deepEqual(result.progress, {
    total: 5,
    verified: 0,
    remaining: 5,
    percent: 0,
  });
  assert.equal(h.placementCalls.length, 0);
  assert.equal(h.digCalls.length, 0);
  assert.equal(h.remembered.length, 0);
  for (let x = 0; x < 5; x++) {
    assert.equal(h.world.get(keyOf({ x, y: 64, z: 0 }))?.name, undefined);
  }

  // A batch still preflights the COMPLETE remaining work: maxBlocks=1 cannot
  // hide the missing second block of a two-block project.
  const batchWorld = new Map<string, FakeBlock>();
  const batchHarness = makeHarness({ world: batchWorld, inventory: { cobblestone: 1 } });
  const tiny = [block('cobblestone', 0, 64, 0), block('cobblestone', 1, 64, 0)];
  const batch = await batchHarness.service.execute({ blocks: tiny, maxBlocks: 1, requireMaterials: true }, APP);
  const batchError = errorOf(batch);
  assert.equal(batchError.reason, 'MATERIALS_MISSING');
  const batchDetails = asRecord(batchError.details);
  const missing = at(batchDetails['missingMaterials'] as readonly Record<string, unknown>[], 0);
  assert.equal(missing['need'], 2);
  assert.equal(missing['have'], 1);
  assert.equal(batchHarness.placementCalls.length, 0);
});
void test('missing tools and unsupported bases fail preflight without touching the world', async () => {
  const toolWorld = new Map<string, FakeBlock>();
  setBlock(toolWorld, { x: 0, y: 64, z: 0 }, 'stone');
  const toolHarness = makeHarness({
    world: toolWorld,
    inventory: { cobblestone: 1 },
    playerPos: { x: -2.5, y: 64, z: 0.5 },
  });
  const toolArgs = { blocks: [block('cobblestone', 0, 64, 0)], requireMaterials: true };
  const noTool = await toolHarness.service.handle({ action: 'repair', ...toolArgs }, APP);
  assert.ok(isExecuteResult(noTool));
  assert.equal(noTool.ok, false);
  assert.equal(noTool.status, 'incomplete');
  assert.equal(noTool.placed, 0);
  assert.equal(noTool.verified, false);
  const toolError = errorOf(noTool);
  assert.equal(toolError.reason, 'TOOLS_MISSING');
  const toolDetails = asRecord(toolError.details);
  assert.deepEqual(toolDetails['missingTools'], ['pickaxe']);
  assert.equal(toolHarness.placementCalls.length, 0);
  assert.equal(toolHarness.digCalls.length, 0);
  assert.equal(toolHarness.world.get(keyOf({ x: 0, y: 64, z: 0 }))?.name, 'stone');

  // Adding a pickaxe satisfies preflight; repair digs and replaces the stone.
  toolHarness.inventory['wooden_pickaxe'] = 1;
  const repaired = await toolHarness.service.handle({ action: 'repair', ...toolArgs }, APP);
  assert.ok(isExecuteResult(repaired));
  assert.equal(repaired.ok, true);
  assert.equal(repaired.status, 'complete');
  assert.equal(repaired.placed, 1);
  assert.equal(repaired.verified, true);
  assert.equal(toolHarness.world.get(keyOf({ x: 0, y: 64, z: 0 }))?.name, 'cobblestone');
  assert.ok(toolHarness.digCalls.some((pos) => keyOf(pos) === keyOf({ x: 0, y: 64, z: 0 })));

  // Four corner blocks form a perimeter-like base; missing ground is rejected
  // with the complete unsupported position list before any placement.
  const supportWorld = new Map<string, FakeBlock>();
  const supportHarness = makeHarness({
    world: supportWorld,
    inventory: { cobblestone: 4 },
  });
  const corners = [
    block('cobblestone', 0, 64, 0),
    block('cobblestone', 2, 64, 0),
    block('cobblestone', 0, 64, 2),
    block('cobblestone', 2, 64, 2),
  ];
  const unsupported = await supportHarness.service.execute({ blocks: corners, requireMaterials: true }, APP);
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.status, 'incomplete');
  const supportError = errorOf(unsupported);
  assert.equal(supportError.reason, 'BUILD_SUPPORT_MISSING');
  const supportDetails = asRecord(supportError.details);
  assert.equal((supportDetails['unsupported'] as readonly unknown[]).length, 4);
  assert.equal(supportHarness.placementCalls.length, 0);
  assert.equal(supportHarness.digCalls.length, 0);
  assert.equal(supportHarness.remembered.length, 0);
  assert.equal(supportWorld.size, 0);
});
void test('an enclosed build refuses to start when the player cannot escape, then builds after escape', async () => {
  const blocks: BlueprintBlock[] = [];
  for (let x = 0; x <= 2; x++) {
    for (let z = 0; z <= 2; z++) blocks.push(block('stone', x, 64, z, 'floor'));
  }
  const trappedWorld = new Map<string, FakeBlock>();
  ground(trappedWorld, 0, 2, 0, 2, 63);
  const trapped = makeHarness({
    world: trappedWorld,
    inventory: { stone: 9 },
    playerPos: { x: 1.5, y: 64, z: 1.5 },
  });
  trapped.control.gotoBehavior = 'fail';
  const blocked = await trapped.service.execute({ blocks, name: 'floor_pad', requireMaterials: true }, APP);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'incomplete');
  assert.equal(blocked.error?.reason, 'BUILD_WOULD_TRAP_AGENT');
  assert.equal(blocked.placed, 0);
  assert.equal(trapped.gotoRequests.length, 4);
  assert.ok(trapped.gotoRequests.every((request) => request.allowBreak === false && request.range === 0));
  assert.equal(trapped.placementCalls.length, 0);
  assert.equal(trapped.digCalls.length, 0);
  assert.equal(trapped.remembered.length, 0);
  assert.equal(trapped.world.get(keyOf({ x: 0, y: 64, z: 0 }))?.name, undefined);

  const escapeWorld = new Map<string, FakeBlock>();
  ground(escapeWorld, 0, 2, 0, 2, 63);
  const escapable = makeHarness({
    world: escapeWorld,
    inventory: { stone: 9 },
    playerPos: { x: 1.5, y: 64, z: 1.5 },
  });
  const built = await escapable.service.execute({ blocks, name: 'floor_pad', requireMaterials: true }, APP);
  assert.equal(built.ok, true);
  assert.equal(built.status, 'complete');
  assert.equal(built.placed, 9);
  assert.equal(built.verified, true);
  assert.equal(escapable.gotoRequests.length, 1);
  assert.equal(escapable.remembered.length, 1);
  const entry = at(escapable.remembered, 0);
  assert.equal(entry.name, 'floor_pad');
  assert.deepEqual(entry.bounds, { minX: 0, maxX: 2, minY: 64, maxY: 64, minZ: 0, maxZ: 2 });
  assert.deepEqual(entry.scope, {
    serverKey: 'test-server',
    dimension: 'overworld',
    worldId: 'test-world',
  });
  assert.equal(escapable.state.pos.x, -0.5, 'escape move relocated the player outside the footprint');
});
void test('execute places low-to-high, verifies read-back, remembers once and is idempotent', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -1, 5, -1, 1, 63);
  const h = makeHarness({
    world,
    inventory: { cobblestone: 5 },
    playerPos: { x: -1.5, y: 64, z: 0.5 },
  });
  const blocks = [
    block('cobblestone', 3, 64, 0),
    block('cobblestone', 0, 64, 0),
    block('cobblestone', 4, 64, 0),
    block('cobblestone', 1, 64, 0),
    block('cobblestone', 2, 64, 0),
  ];
  const result = await h.service.execute({ blocks, name: 'verified_row', requireMaterials: true }, APP);
  assert.equal(result.ok, true);
  assert.equal(result.action, 'execute');
  assert.equal(result.status, 'complete');
  assert.equal(result.completed, true);
  assert.equal(result.verified, true);
  assert.equal(result.placed, 5);
  assert.equal(result.alreadyPresent, 0);
  assert.equal(result.attempted, 5);
  assert.equal(result.remaining, 0);
  assert.equal(result.moreWork, false);
  assert.equal(result.batched, false);
  assert.equal(result.batchLimit, 256);
  assert.deepEqual(result.failed, []);
  assert.equal(result.progress.total, 5);
  assert.equal(result.progress.verified, 5);
  assert.equal(result.progress.remaining, 0);
  assert.equal(result.progress.percent, 100);
  assert.deepEqual(result.progress.thisCall, { targets: 5, attempted: 5, placed: 5, alreadyPresent: 0 });
  const materials = result.materials;
  assert.ok(materials);
  assert.deepEqual(materials.required, { cobblestone: 5 });
  assert.equal(materials.creative, false);
  assert.deepEqual(
    h.placementCalls.map((call) => [call.x, call.y, call.z]),
    [[0, 64, 0], [1, 64, 0], [2, 64, 0], [3, 64, 0], [4, 64, 0]],
  );
  assert.ok(h.placementCalls.every((call) => call.item === 'cobblestone'));
  assert.ok(h.placementCalls.every((call) => typeof call.face === 'string'));
  for (let x = 0; x < 5; x++) {
    assert.equal(world.get(keyOf({ x, y: 64, z: 0 }))?.name, 'cobblestone');
  }
  assert.equal(h.inventory['cobblestone'], 0, 'every placed block consumed exactly one item');
  assert.equal(h.remembered.length, 1);
  const entry = at(h.remembered, 0);
  assert.equal(entry.name, 'verified_row');
  assert.equal(entry.kind, 'structure');
  assert.equal(entry.margin, 6);
  assert.deepEqual(entry.origin, { x: 0, y: 64, z: 0 });
  assert.deepEqual(entry.bounds, { minX: 0, maxX: 4, minY: 64, maxY: 64, minZ: 0, maxZ: 0 });
  assert.deepEqual(entry.stations, []);
  assert.equal(result.rememberedStructure, entry);
  assert.ok(result.plan?.complete);

  // Progress events use blueprint-space totals and carry injected ids.
  const progressEvents = h.events.filter((event) => event.type === 'build_progress');
  assert.equal(progressEvents.length, 5);
  assert.ok(progressEvents.every((event) => event.data['total'] === 5));
  assert.deepEqual(
    progressEvents.map((event) => event.data['verified']),
    [1, 2, 3, 4, 5],
  );
  assert.ok(progressEvents.every((event) => typeof event.data['eventId'] === 'string'));

  // Re-running on a fully verified structure is a no-op and does not re-register.
  const again = await h.service.execute({ blocks, name: 'verified_row', requireMaterials: true }, APP);
  assert.equal(again.ok, true);
  assert.equal(again.status, 'complete');
  assert.equal(again.placed, 0);
  assert.equal(again.alreadyPresent, 0);
  assert.equal(again.attempted, 0);
  assert.equal(again.remaining, 0);
  assert.equal(again.progress.verified, 5);
  assert.equal(again.verified, true);
  assert.equal(h.remembered.length, 1);
  assert.equal(h.placementCalls.length, 5);
});
void test('a read-back failure stays incomplete and never registers a protection zone', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -1, 5, -1, 1, 63);
  const failAtThird = makeHarness({
    world,
    inventory: { cobblestone: 4 },
  });
  failAtThird.control.failPlacementAt = 3;
  failAtThird.control.gotoBehavior = 'fail';
  const blocks = rowBlueprint(4);
  const first = await failAtThird.service.execute({ blocks, name: 'partial_row', requireMaterials: true }, APP);
  assert.equal(first.ok, false);
  assert.equal(first.status, 'incomplete');
  assert.equal(first.completed, false);
  assert.equal(first.verified, false);
  assert.equal(first.placed, 2);
  assert.equal(first.alreadyPresent, 0);
  assert.equal(first.failed.length, 1);
  assert.equal(first.failed[0]?.['reason'], 'PLACEMENT_NOT_VERIFIED');
  assert.equal(first.remaining, 2);
  assert.equal(first.moreWork, true);
  assert.equal(first.complete, false);
  assert.equal(first.progress.total, 4);
  assert.equal(first.progress.verified, 2);
  assert.equal(first.progress.remaining, 2);
  assert.equal(first.progress.percent, 50);
  assert.equal(failAtThird.remembered.length, 0, 'incomplete structures must never be protected');
  assert.equal(first.rememberedStructure, undefined);
  assert.equal(world.get(keyOf({ x: 0, y: 64, z: 0 }))?.name, 'cobblestone');
  assert.equal(world.get(keyOf({ x: 1, y: 64, z: 0 }))?.name, 'cobblestone');
  assert.equal(world.get(keyOf({ x: 2, y: 64, z: 0 }))?.name, undefined);
  assert.ok(failAtThird.events.some((event) => event.type === 'build_block_failed'));

  // Resume: verified cells are skipped, only remaining work is required and placed.
  failAtThird.control.failPlacementAt = null;
  failAtThird.inventory['cobblestone'] = 2;
  const resumed = await failAtThird.service.execute({ blocks, name: 'partial_row', requireMaterials: true }, APP);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.status, 'complete');
  assert.equal(resumed.completed, true);
  assert.equal(resumed.verified, true);
  assert.equal(resumed.placed, 2, 'only the two missing blocks are placed');
  assert.equal(resumed.alreadyPresent, 0);
  assert.equal(resumed.remaining, 0);
  assert.deepEqual(resumed.materials?.required, { cobblestone: 2 });
  assert.equal(resumed.progress.verified, 4);
  assert.equal(failAtThird.placementCalls.length, 5, '2 ok + 1 failed + 2 resumed = 5 place calls');
  assert.equal(failAtThird.remembered.length, 1);
  assert.equal(resumed.rememberedStructure, at(failAtThird.remembered, 0));
  for (let x = 0; x < 4; x++) {
    assert.equal(world.get(keyOf({ x, y: 64, z: 0 }))?.name, 'cobblestone');
  }
  assert.deepEqual(failAtThird.inventory, { cobblestone: 0 });

  // Shadow-write backend: placement reports success but read-back never changes.
  const shadowWorld = new Map<string, FakeBlock>();
  ground(shadowWorld, -1, 5, -1, 1, 63);
  const shadow = makeHarness({ world: shadowWorld, inventory: { cobblestone: 4 } });
  shadow.control.skipWorldWrite = true;
  shadow.control.gotoBehavior = 'fail';
  const shadowResult = await shadow.service.execute({ blocks, name: 'shadow', requireMaterials: true }, APP);
  assert.equal(shadowResult.ok, false);
  assert.equal(shadowResult.status, 'incomplete');
  assert.equal(shadowResult.verified, false);
  assert.equal(shadowResult.placed, 0);
  assert.equal(shadowResult.failed[0]?.['reason'], 'PLACEMENT_NOT_VERIFIED');
  assert.equal(shadowResult.remaining, 4);
  assert.equal(shadow.remembered.length, 0);
  assert.equal(shadow.world.get(keyOf({ x: 0, y: 64, z: 0 }))?.name, undefined);
});
void test('repair only replaces mismatched cells, and a half-broken door is rebuilt as one pair', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -1, 5, -1, 1, 63);
  const blocks = rowBlueprint(4);
  for (const pos of blocks) setBlock(world, pos, 'cobblestone');
  setBlock(world, { x: 2, y: 64, z: 0 }, 'dirt');
  const h = makeHarness({
    world,
    inventory: { cobblestone: 1 },
    playerPos: { x: -1.5, y: 64, z: 0.5 },
  });
  const mismatch = await h.service.execute({ blocks, requireMaterials: true }, APP);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, 'incomplete');
  assert.equal(mismatch.verified, false);
  assert.equal(mismatch.placed, 0);
  assert.equal(mismatch.remaining, 1);
  assert.equal(mismatch.missing, 0);
  assert.equal(mismatch.mismatched, 1);
  assert.equal(mismatch.error?.reason, 'MISMATCHED_BLOCKS_REQUIRE_REPAIR');
  assert.equal(mismatch.skipped, 3);
  assert.equal(mismatch.progress.verified, 3);
  assert.equal(h.placementCalls.length, 0);
  assert.equal(h.digCalls.length, 0);
  assert.equal(h.remembered.length, 0);
  assert.equal(world.get(keyOf({ x: 2, y: 64, z: 0 }))?.name, 'dirt');

  const repaired = await h.service.handle({
    action: 'repair',
    blocks,
    name: 'repaired_row',
    requireMaterials: true,
  }, APP);
  assert.ok(isExecuteResult(repaired));
  assert.equal(repaired.ok, true);
  assert.equal(repaired.status, 'complete');
  assert.equal(repaired.placed, 1, 'only the mismatched block is replaced');
  assert.equal(repaired.remaining, 0);
  assert.equal(repaired.verified, true);
  assert.equal(world.get(keyOf({ x: 2, y: 64, z: 0 }))?.name, 'cobblestone');
  assert.ok(h.digCalls.some((pos) => keyOf(pos) === keyOf({ x: 2, y: 64, z: 0 })));
  assert.equal(h.remembered.length, 1);
  assert.equal(repaired.rememberedStructure, at(h.remembered, 0));

  // Door pair: both halves exist, the upper half is missing. One door item
  // removes the old lower half, places a fresh pair and verifies both cells.
  const doorWorld = new Map<string, FakeBlock>();
  setBlock(doorWorld, { x: 0, y: 64, z: 0 }, 'oak_door', {
    properties: { facing: 'east', half: 'lower' },
  });
  const doorBlocks: BlueprintBlock[] = [
    {
      name: 'oak_door',
      x: 0,
      y: 64,
      z: 0,
      properties: { facing: 'east', half: 'lower' },
      role: 'door',
    },
    {
      name: 'oak_door',
      x: 0,
      y: 65,
      z: 0,
      properties: { facing: 'east', half: 'upper' },
      role: 'door',
    },
  ];
  const doorPlan = await makeHarness({ world: doorWorld }).service.plan({ blocks: doorBlocks }, APP);
  assert.equal(doorPlan.complete, false);
  assert.equal(doorPlan.missing, 1);
  assert.equal(doorPlan.gaps['door']?.missing, 1);
  const doorHarness = makeHarness({
    world: doorWorld,
    inventory: { oak_door: 1 },
    playerPos: { x: -2.5, y: 64, z: 0.5 },
  });
  const rebuilt = await doorHarness.service.execute({ blocks: doorBlocks, requireMaterials: true }, APP);
  assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt.failed));
  assert.equal(rebuilt.status, 'complete');
  assert.equal(rebuilt.placed, 1, 'one door item rebuilds both halves');
  assert.equal(rebuilt.progress.verified, 2);
  assert.deepEqual(rebuilt.materials?.required, { oak_door: 1 });
  assert.ok(doorHarness.digCalls.some((pos) => keyOf(pos) === keyOf({ x: 0, y: 64, z: 0 })));
  assert.equal(doorWorld.get(keyOf({ x: 0, y: 64, z: 0 }))?.properties['half'], 'lower');
  assert.equal(doorWorld.get(keyOf({ x: 0, y: 65, z: 0 }))?.properties['half'], 'upper');
  assert.equal(doorWorld.get(keyOf({ x: 0, y: 65, z: 0 }))?.properties['facing'], 'east');
  assert.equal(doorHarness.inventory['oak_door'], 0);
});
void test('soft ground cover and non-replaceable flora are classified missing and cleared before placing', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -1, 5, -1, 1, 63);
  setBlock(world, { x: 0, y: 64, z: 0 }, 'short_grass');
  setBlock(world, { x: 1, y: 64, z: 0 }, 'dandelion');
  setBlock(world, { x: 2, y: 64, z: 0 }, 'snow', { solid: true, properties: { layers: '3' } });
  setBlock(world, { x: 3, y: 64, z: 0 }, 'water', { solid: false });
  const blocks = rowBlueprint(4).map((entry) => ({ ...entry, role: 'floor' }));
  const h = makeHarness({
    world,
    inventory: { cobblestone: 4 },
    playerPos: { x: -1.5, y: 64, z: 1.5 },
  });
  const plan = await h.service.plan({ blocks }, APP);
  assert.equal(plan.mismatched, 0, 'natural cover is never a mismatched structural block');
  assert.equal(plan.missing, 4);
  assert.equal(plan.materialsNeeded['cobblestone'], 4);
  assert.equal(plan.truncated, false);
  const result = await h.service.execute({ blocks, requireMaterials: true }, APP);
  assert.equal(result.ok, true, JSON.stringify(result.failed));
  assert.equal(result.status, 'complete');
  assert.equal(result.placed, 4);
  assert.equal(result.failed.length, 0);
  for (let x = 0; x < 4; x++) {
    assert.equal(world.get(keyOf({ x, y: 64, z: 0 }))?.name, 'cobblestone');
  }
  assert.ok(h.digCalls.some((pos) => keyOf(pos) === keyOf({ x: 1, y: 64, z: 0 })), 'dandelion dug');
  assert.ok(h.digCalls.some((pos) => keyOf(pos) === keyOf({ x: 2, y: 64, z: 0 })), 'multi-layer snow dug');
  assert.equal(h.remembered.length, 1);
});
void test('a failed placement is retried from a ranked side viewpoint outside the footprint', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -1, 5, -1, 1, 63);
  const h = makeHarness({
    world,
    inventory: { cobblestone: 4 },
    playerPos: { x: -2.5, y: 64, z: 2.5 },
  });
  h.control.failPlacementAt = 1;
  const blocks = rowBlueprint(4);
  const result = await h.service.execute({ blocks, requireMaterials: true }, APP);
  assert.equal(result.ok, true, JSON.stringify(result.failed));
  assert.equal(result.status, 'complete');
  assert.equal(result.placed, 4);
  assert.equal(result.failed.length, 0);
  assert.equal(result.progress.verified, 4);
  assert.equal(h.gotoRequests.length, 1);
  const move = at(h.gotoRequests, 0);
  assert.equal(move.goal, 'block');
  assert.equal(move.noFallback, true);
  assert.equal(move.allowBreak, false);
  assert.equal(move.allowPlace, false);
  assert.deepEqual(move.avoidPositions, [{ x: 0, y: 64, z: 0 }]);
  assert.equal(h.placementCalls.length, 5, '1 failed attempt + 1 side retry + 3 remaining blocks');
  const retryCall = at(h.placementCalls, 1);
  assert.equal(retryCall.skipApproach, true);
  assert.equal(retryCall.x, 0);
  assert.equal(retryCall.y, 64);
  assert.equal(retryCall.z, 0);
  assert.equal(world.get(keyOf({ x: 0, y: 64, z: 0 }))?.name, 'cobblestone');
  assert.ok(h.events.some((event) => event.type === 'build_progress' && event.data['recovered'] === true));
  assert.equal(h.remembered.length, 1);
});
void test('prepare_site fills foundation holes with safe filler and clears soft obstructions', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -1, 3, -1, 1, 63);
  setBlock(world, { x: 1, y: 63, z: 0 }, 'short_grass', { solid: false });
  setBlock(world, { x: 0, y: 64, z: 0 }, 'dandelion');
  const blocks = [block('cobblestone', 0, 64, 0), block('cobblestone', 1, 64, 0)];
  const h = makeHarness({
    world,
    inventory: { dirt: 1, cobblestone: 2 },
    playerPos: { x: -1.5, y: 64, z: 0.5 },
  });
  const prepared = await h.service.handle({
    action: 'prepare_site',
    blocks,
    fillMaterial: 'dirt',
  }, APP) as BuildPrepareResult;
  assert.equal(prepared.ok, true);
  assert.equal(prepared.action, 'prepare_site');
  assert.equal(prepared.holesDetected, 1);
  assert.equal(prepared.filled, 1);
  assert.equal(prepared.cleared, 1);
  assert.deepEqual(prepared.fillErrors, []);
  assert.equal(world.get(keyOf({ x: 1, y: 63, z: 0 }))?.name, 'dirt');
  assert.equal(world.get(keyOf({ x: 0, y: 64, z: 0 }))?.name, undefined);
  assert.ok(h.digCalls.some((pos) => keyOf(pos) === keyOf({ x: 0, y: 64, z: 0 })));
  assert.equal(h.placementCalls.length, 1);
  assert.equal(at(h.placementCalls, 0).item, 'dirt');

  // Without an explicit filler the most plentiful safe building block is used.
  const fallbackWorld = new Map<string, FakeBlock>();
  ground(fallbackWorld, -1, 3, -1, 1, 63);
  setBlock(fallbackWorld, { x: 1, y: 63, z: 0 }, 'short_grass', { solid: false });
  const fallback = makeHarness({
    world: fallbackWorld,
    inventory: { dirt: 3, stone: 8 },
    playerPos: { x: -1.5, y: 64, z: 0.5 },
  });
  const preparedFallback = await fallback.service.prepareSite({ blocks }, APP);
  assert.equal(preparedFallback.holesDetected, 1);
  assert.equal(preparedFallback.filled, 1);
  assert.equal(fallbackWorld.get(keyOf({ x: 1, y: 63, z: 0 }))?.name, 'stone');
  assert.equal(at(fallback.placementCalls, 0).item, 'stone');
});
void test('execute batches large blueprints, preflights the whole project and resumes cleanly', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -1, 6, -1, 1, 63);
  const h = makeHarness({
    world,
    inventory: { cobblestone: 5 },
    playerPos: { x: -1.5, y: 64, z: 0.5 },
  });
  const blocks = rowBlueprint(6);
  const short = await h.service.execute({ blocks, maxBlocks: 2, requireMaterials: true }, APP);
  assert.equal(short.ok, false);
  const shortError = errorOf(short);
  assert.equal(shortError.reason, 'MATERIALS_MISSING');
  const shortDetails = asRecord(shortError.details);
  const shortMissing = shortDetails['missingMaterials'] as readonly Record<string, unknown>[];
  assert.equal(at(shortMissing, 0)['missing'], 1);
  assert.equal(h.placementCalls.length, 0);

  h.inventory['cobblestone'] = 6;
  const first = await h.service.execute({ blocks, maxBlocks: 2, requireMaterials: true }, APP);
  assert.equal(first.ok, false);
  assert.equal(first.error?.reason, undefined, 'a partial batch is not an error');
  assert.equal(first.status, 'incomplete');
  assert.equal(first.completed, false);
  assert.equal(first.verified, false);
  assert.equal(first.placed, 2);
  assert.equal(first.remaining, 4);
  assert.equal(first.moreWork, true);
  assert.equal(first.batched, true);
  assert.equal(first.batchLimit, 2);
  assert.equal(first.attempted, 2);
  assert.equal(first.progress.total, 6);
  assert.equal(first.progress.verified, 2);
  assert.equal(first.progress.remaining, 4);
  assert.deepEqual(first.progress.thisCall, { targets: 6, attempted: 2, placed: 2, alreadyPresent: 0 });
  assert.equal(h.remembered.length, 0);

  const second = await h.service.execute({ blocks, maxBlocks: 4, requireMaterials: true }, APP);
  assert.equal(second.ok, true);
  assert.equal(second.status, 'complete');
  assert.equal(second.verified, true);
  assert.equal(second.placed, 4);
  assert.equal(second.remaining, 0);
  assert.equal(second.moreWork, false);
  assert.equal(second.batched, false);
  assert.equal(second.progress.verified, 6);
  assert.equal(world.size, 24 + 6, '9x3 ground layer plus six placed blocks');
  assert.equal(h.remembered.length, 1);
});
void test('a full starter_shelter preset builds, verifies, uses one door item and protects the result', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -1, 5, -1, 5, 63);
  const origin = { x: 0, y: 64, z: 0 };
  const h = makeHarness({
    world,
    inventory: { oak_planks: 71, cobblestone: 25, oak_door: 1, torch: 1 },
    playerPos: { x: -2.5, y: 64, z: 1.5 },
  });
  const args = {
    action: 'execute',
    preset: 'starter_shelter',
    origin,
    width: 5,
    depth: 5,
    wall: 'oak_planks',
    roof: 'oak_planks',
    floor: 'cobblestone',
    door: 'oak_door',
    facing: 'south',
    includeStations: false,
    includeBed: false,
    includeTorches: true,
    requireMaterials: true,
  };
  const result = await h.service.handle(args, APP);
  assert.ok(isExecuteResult(result));
  assert.equal(result.ok, true, JSON.stringify(result.error ?? result.failed));
  assert.equal(result.status, 'complete');
  assert.equal(result.completed, true);
  assert.equal(result.verified, true);
  assert.equal(result.complete, true);
  assert.equal(result.total, 125);
  assert.equal(result.matched, 125);
  assert.equal(result.missing, 0);
  assert.equal(result.mismatched, 0);
  assert.equal(result.placed, 98, '25 floor + 46 walls + 25 roof + 1 door + 1 torch; 26 interior air cells are pre-verified');
  assert.equal(result.failed.length, 0);
  assert.equal(result.remaining, 0);
  assert.equal(result.progress.total, 125);
  assert.equal(result.progress.verified, 125);
  assert.equal(result.progress.remaining, 0);
  assert.equal(result.progress.percent, 100);
  const materials = result.materials;
  assert.ok(materials);
  assert.deepEqual(materials.required, {
    oak_planks: 71,
    cobblestone: 25,
    oak_door: 1,
    torch: 1,
  });
  assert.deepEqual(materials.missingMaterials, []);
  assert.deepEqual(h.inventory, { oak_planks: 0, cobblestone: 0, oak_door: 0, torch: 0 });
  assert.equal(h.remembered.length, 1);
  const entry = at(h.remembered, 0);
  assert.equal(entry.kind, 'starter_shelter');
  assert.equal(entry.margin, 8, 'the preset protection margin is honored on registration');
  assert.deepEqual(entry.bounds, { minX: 0, maxX: 4, minY: 64, maxY: 68, minZ: 0, maxZ: 4 });
  assert.equal(entry.name, 'starter_shelter_0_0');
  assert.deepEqual(entry.stations, []);
  assert.equal(result.rememberedStructure, entry);
  const doorLower = worldBlock(world, { x: 2, y: 65, z: 4 });
  const doorUpper = worldBlock(world, { x: 2, y: 66, z: 4 });
  assert.equal(doorLower.name, 'oak_door');
  assert.equal(doorUpper.name, 'oak_door');
  assert.equal(doorLower.properties['half'], 'lower');
  assert.equal(doorUpper.properties['half'], 'upper');
  // 26 interior air cells were already air and are pre-verified; no clear is needed.
  assert.equal(h.digCalls.length, 0);
  assert.equal(h.placementCalls.length, 98, '25 floor + 46 walls + 25 roof + 1 door + 1 torch');
  const finalPlan = await h.service.plan(args, APP);
  assert.equal(finalPlan.complete, true);
  assert.equal(finalPlan.gaps['wall'], undefined);
  assert.equal(finalPlan.gaps['roof'], undefined);
  assert.equal(finalPlan.gaps['door'], undefined);
  const enclosure = finalPlan.enclosure;
  assert.ok(enclosure);
  assert.equal(enclosure.wallsComplete, true);
  assert.equal(enclosure.roofComplete, true);
  assert.equal(enclosure.doorsComplete, true);
});
void test('workstation placement reuses memory, scans the world, or builds on a safe supported cell', async () => {
  // 1) Memory reuse: remembered and still present -> no placement/interact.
  const memoryWorld = new Map<string, FakeBlock>();
  setBlock(memoryWorld, { x: 12, y: 64, z: 10 }, 'crafting_table');
  const fromMemory = makeHarness({
    world: memoryWorld,
    playerPos: { x: 10.5, y: 64, z: 10.5 },
    rememberedPlacements: [{
      scope: { serverKey: 'test-server', dimension: 'overworld', worldId: 'test-world' },
      blockName: 'crafting_table',
      pos: { x: 12, y: 64, z: 10 },
      kind: 'station',
    }],
  });
  const reused = await fromMemory.service.placeWorkstation('crafting_table', { reuseRadius: 24 }, APP);
  assert.equal(reused.reused, true);
  assert.equal(reused.source, 'memory');
  assert.deepEqual([reused.x, reused.y, reused.z, reused.name], [12, 64, 10, 'crafting_table']);
  assert.equal(fromMemory.placementCalls.length, 0);

  // 2) Stale remembered cell (block is gone/different) is forgotten, then
  //    world scanning finds an existing station without placing a new one.
  const scanWorld = new Map<string, FakeBlock>();
  setBlock(scanWorld, { x: 12, y: 64, z: 10 }, 'stone');
  const fromWorld = makeHarness({
    world: scanWorld,
    playerPos: { x: 10.5, y: 64, z: 10.5 },
    rememberedPlacements: [{
      scope: { serverKey: 'test-server', dimension: 'overworld', worldId: 'test-world' },
      blockName: 'crafting_table',
      pos: { x: 12, y: 64, z: 10 },
      kind: 'station',
    }],
    findBlocks: (query) => {
      assert.deepEqual(query.blocks, ['crafting_table']);
      assert.equal(query.radius, 24);
      return { blocks: [{ x: 15, y: 64, z: 10, name: 'crafting_table' }] };
    },
  });
  const scanned = await fromWorld.service.placeWorkstation('crafting_table', { reuseRadius: 24 }, APP);
  assert.equal(scanned.reused, true);
  assert.equal(scanned.source, 'world');
  assert.deepEqual([scanned.x, scanned.y, scanned.z], [15, 64, 10]);
  assert.equal(fromWorld.forgottenPlacements.length, 1);
  assert.deepEqual(fromWorld.forgottenPlacements[0]?.pos, { x: 12, y: 64, z: 10 });
  assert.equal(fromWorld.placementCalls.length, 0);
  assert.deepEqual(fromWorld.rememberedPlacements.map((entry) => entry.pos), [{ x: 15, y: 64, z: 10 }]);

  // 3) Fresh placement on the nearest supported free ring cell.
  const freshWorld = new Map<string, FakeBlock>();
  ground(freshWorld, 7, 13, 7, 13, 63);
  const fresh = makeHarness({
    world: freshWorld,
    inventory: { crafting_table: 1 },
    playerPos: { x: 10.5, y: 64, z: 10.5 },
  });
  const placed = await fresh.service.placeWorkstation('crafting_table', { reuseRadius: 8 }, APP);
  assert.equal(placed.name, 'crafting_table');
  assert.equal(placed.reused, undefined);
  assert.equal(placed.x, 9);
  assert.equal(placed.z, 9);
  assert.equal(placed.y, 64);
  assert.equal(freshWorld.get(keyOf(placed))?.name, 'crafting_table');
  assert.equal(fresh.placementCalls.length, 1);
  assert.equal(at(fresh.placementCalls, 0).face, 'up');
  assert.equal(fresh.sleepCalls.length, 0, 'confirmed on the first read-back; no timer needed');
  assert.equal(fresh.rememberedPlacements.length, 1);
  const stationEntry = at(fresh.rememberedPlacements, 0);
  assert.equal(stationEntry.kind, 'station');
  assert.equal(stationEntry.blockName, 'crafting_table');
  assert.deepEqual(stationEntry.pos, { x: 9, y: 64, z: 9 });

  // 4) No supported cell available -> structured AgentError, zero placements.
  const empty = makeHarness({
    inventory: { crafting_table: 1 },
    playerPos: { x: 10.5, y: 64, z: 10.5 },
  });
  await assert.rejects(
    () => empty.service.placeWorkstation('crafting_table', { reuseRadius: 8 }, APP),
    (error: unknown) => error instanceof AgentError && error.code === CODES.ACTION_FAILED
      && error.message.includes('Could not find a free adjacent spot'),
  );
  assert.equal(empty.placementCalls.length, 0);
});
void test('cancellation and deadline checks stop work before using any port', async () => {
  const h = makeHarness();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => h.service.execute({ blocks: rowBlueprint(1) }, { ...APP, signal: controller.signal }),
    (error: unknown) => error instanceof AgentError && error.code === CODES.CANCELLED,
  );
  await assert.rejects(
    () => h.service.plan({ blocks: rowBlueprint(1) }, { ...APP, deadlineMs: 999 }),
    (error: unknown) => error instanceof AgentError && error.code === CODES.TIMEOUT,
  );
  assert.equal(h.placementCalls.length, 0);
  assert.equal(h.digCalls.length, 0);
});
void test('preset generation via execute resolves the default origin near the player', async () => {
  const world = new Map<string, FakeBlock>();
  ground(world, -3, 7, -3, 7, 63);
  const h = makeHarness({
    world,
    inventory: { oak_planks: 200, cobblestone: 60, oak_door: 2, torch: 4 },
    playerPos: { x: 0.5, y: 64, z: 0.5 },
  });
  const preset = generateBuildPreset('starter_shelter', {
    origin: { x: 2, y: 64, z: 2 },
    width: 5,
    depth: 5,
    wall: 'oak_planks',
    roof: 'oak_planks',
    floor: 'cobblestone',
    door: 'oak_door',
    facing: 'south',
    includeStations: false,
    includeBed: false,
    includeTorches: true,
  });
  const result = await h.service.execute({
    preset: 'starter_shelter',
    width: 5,
    depth: 5,
    wall: 'oak_planks',
    roof: 'oak_planks',
    floor: 'cobblestone',
    door: 'oak_door',
    facing: 'south',
    includeStations: false,
    includeBed: false,
    includeTorches: true,
    requireMaterials: true,
  }, APP);
  assert.equal(result.ok, true, JSON.stringify(result.error ?? result.failed));
  assert.equal(result.total, preset.blocks.length);
  assert.equal(result.progress.verified, preset.blocks.length);
  assert.equal(result.plan?.complete, true);
  assert.equal(h.placementCalls.length > 0, true);
  const firstPlacement = at(h.placementCalls, 0);
  assert.ok(firstPlacement.x >= 2 && firstPlacement.x <= 6, 'default origin is player + 2 in x');
  assert.ok(firstPlacement.z >= 2 && firstPlacement.z <= 6, 'default origin is player + 2 in z');
});
