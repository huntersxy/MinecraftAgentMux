import test from 'node:test';
import assert from 'node:assert/strict';

import type { ActionContext } from '../../src/ports/session.ts';
import { AgentError } from '../../src/shared/errors.ts';
import {
  createAcquisitionService,
  type AcquisitionDeps,
  type AcquisitionEvent,
  type AcquisitionService,
  type ContainerEntry,
  type ContainerWithdrawPort,
  type CraftAtMenuRequest,
  type CraftBackendPort,
  type CraftExecuteResult,
  type CraftPlanResult,
  type CraftResult,
  type CraftingRecipe,
  type DropCollectorPort,
  type MemoryPort,
  type MiningPort,
  type ObtainExecuteResult,
  type ObtainPlanResult,
  type ObtainPort,
  type ObtainResult,
  type ObtainStep,
  type OpenContainerPort,
  type OpenContainerRequest,
  type RecipeLookup,
  type SmeltBackendPort,
  type SmeltCollectResult,
  type SmeltMoveToSlotRequest,
  type SmeltResult,
  type SmeltStartResult,
  type SmeltStatusResult,
  type SmeltTakeOutputRequest,
  type Vec3,
  type WithdrawRequest,
  type WorkstationApproachOptions,
  type WorkstationPort,
} from '../../src/modules/acquisition/index.ts';

const APP: ActionContext = {
  identity: {
    serverKey: 'test-server',
    host: '127.0.0.1',
    port: 25565,
    dimension: 'overworld',
    worldId: 'test-world',
  },
  traceId: 'acquisition-service-test',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');
}

function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) throw new Error(`expected index ${index} to exist`);
  return value;
}

function posKey(pos: Vec3): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function isAgentErrorWith(error: unknown, code: string, reason?: string): boolean {
  if (!(error instanceof AgentError) || error.code !== code) return false;
  if (reason === undefined) return true;
  return isRecord(error.details) && error.details['reason'] === reason;
}

function recipeOf(
  item: string,
  resultCount: number,
  requiresTable: boolean,
  ingredients: readonly { readonly choices: readonly string[]; readonly count: number }[],
): CraftingRecipe {
  return {
    id: `test:${item}`,
    result: item,
    resultCount,
    requiresTable,
    ingredients,
  };
}

function lookupOf(recipe: CraftingRecipe): RecipeLookup {
  return { crafting: [recipe], smelting: [] };
}

function craftPlanOf(result: CraftResult): CraftPlanResult {
  if (result.mode !== 'plan') throw new Error(`expected craft plan, got ${result.mode}`);
  return result;
}

function craftExecuteOf(result: CraftResult): CraftExecuteResult {
  if (result.mode !== 'execute') throw new Error('expected craft execute result');
  return result;
}

function obtainPlanOf(result: ObtainResult): ObtainPlanResult {
  if (result.mode !== 'plan') throw new Error('expected obtain plan result');
  return result;
}

function obtainExecuteOf(result: ObtainResult): ObtainExecuteResult {
  if (result.mode !== 'execute') throw new Error('expected obtain execute result');
  return result;
}

function smeltStartOf(result: SmeltResult): SmeltStartResult {
  if (result.action !== 'start') throw new Error(`expected smelt start, got ${result.action}`);
  return result;
}

function smeltStatusOf(result: SmeltResult): SmeltStatusResult {
  if (result.action !== 'status') throw new Error(`expected smelt status, got ${result.action}`);
  return result;
}

function smeltCollectOf(result: SmeltResult): SmeltCollectResult {
  if (result.action !== 'collect') throw new Error(`expected smelt collect, got ${result.action}`);
  return result;
}

const OAK_PLANKS_RECIPE = recipeOf('oak_planks', 4, false, [
  { choices: ['oak_log'], count: 1 },
]);
const STICK_RECIPE = recipeOf('stick', 4, false, [
  { choices: ['oak_planks'], count: 2 },
]);
const GOLDEN_APPLE_RECIPE = recipeOf('golden_apple', 1, true, [
  { choices: ['apple'], count: 1 },
  { choices: ['gold_ingot'], count: 8 },
]);
const WOODEN_PICKAXE_RECIPE = recipeOf('wooden_pickaxe', 1, true, [
  { choices: ['oak_planks'], count: 3 },
  { choices: ['stick'], count: 2 },
]);
const FURNACE_RECIPE = recipeOf('furnace', 1, true, [
  { choices: ['cobblestone', 'cobbled_deepslate'], count: 8 },
]);

const BASE_RECIPES: Readonly<Record<string, RecipeLookup>> = {
  oak_planks: lookupOf(OAK_PLANKS_RECIPE),
  stick: lookupOf(STICK_RECIPE),
  golden_apple: lookupOf(GOLDEN_APPLE_RECIPE),
  wooden_pickaxe: lookupOf(WOODEN_PICKAXE_RECIPE),
  furnace: lookupOf(FURNACE_RECIPE),
};
const SMELT_FURNACE = { x: 10, y: 64, z: 10 };

interface FakeBlockRow {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
}

interface FakeStack {
  readonly name: string;
  readonly count: number;
}

interface FakeFurnaceSlots {
  input: FakeStack | null;
  fuel: FakeStack | null;
  output: FakeStack | null;
}

interface FakeCalls {
  readonly craft: CraftAtMenuRequest[];
  readonly withdraw: WithdrawRequest[];
  readonly place: string[];
  readonly approach: { readonly pos: Vec3; readonly options: WorkstationApproachOptions }[];
  readonly lineOfSight: Vec3[];
  readonly inspectOpen: OpenContainerRequest[];
  readonly smeltOpen: { readonly pos: Vec3; readonly block?: string | undefined }[];
  readonly closeCalls: number[];
  readonly moveToSlot: SmeltMoveToSlotRequest[];
  readonly takeOutput: SmeltTakeOutputRequest[];
  readonly mine: Readonly<Record<string, unknown>>[];
  readonly memoryRemoved: Vec3[];
  readonly sleep: number[];
  readonly events: AcquisitionEvent[];
  readonly collectDrops: { readonly radius: number; readonly max: number }[];
}

interface HarnessOptions {
  readonly inventory?: Readonly<Record<string, number>>;
  readonly blocks?: readonly FakeBlockRow[];
  readonly recipes?: Readonly<Record<string, RecipeLookup>>;
  readonly chests?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly memoryContainers?: readonly ContainerEntry[];
  readonly statePosition?: Vec3;
  readonly furnaceSlots?: FakeFurnaceSlots;
  readonly dropCollection?: Readonly<Record<string, unknown>>;
  readonly executor?: ObtainPort;
  readonly clockNow?: number;
}

interface Harness {
  readonly service: AcquisitionService;
  readonly inventory: Record<string, number>;
  readonly blocks: FakeBlockRow[];
  readonly furnaceSlots: FakeFurnaceSlots;
  readonly indexedPositions: Set<string>;
  readonly calls: FakeCalls;
  readonly clockControl: { nowMs: number };
  readonly memory: MemoryPort;
  readonly backend: CraftBackendPort & SmeltBackendPort;
  readonly deps: AcquisitionDeps;
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const inventory: Record<string, number> = { ...(options.inventory ?? {}) };
  const blocks: FakeBlockRow[] = (options.blocks ?? []).map((block) => ({ ...block }));
  const recipes: Readonly<Record<string, RecipeLookup>> = options.recipes ?? {};
  const statePosition: Vec3 = options.statePosition ?? { x: 0, y: 64, z: 0 };
  const furnaceSlots: FakeFurnaceSlots = options.furnaceSlots ?? {
    input: null,
    fuel: null,
    output: null,
  };
  const indexedPositions = new Set<string>();
  const containerEntries: ContainerEntry[] = (options.memoryContainers ?? []).map((entry) => ({
    ...entry,
    counts: entry.counts ? { ...entry.counts } : entry.counts,
  }));
  const chests = new Map<string, Record<string, number>>();
  for (const [key, counts] of Object.entries(options.chests ?? {})) {
    chests.set(key, { ...counts });
  }
  const clockControl = { nowMs: options.clockNow ?? 0 };
  let openFurnacePos: Vec3 | null = null;

  const calls: FakeCalls = {
    craft: [],
    withdraw: [],
    place: [],
    approach: [],
    lineOfSight: [],
    inspectOpen: [],
    smeltOpen: [],
    closeCalls: [],
    moveToSlot: [],
    takeOutput: [],
    mine: [],
    memoryRemoved: [],
    sleep: [],
    events: [],
    collectDrops: [],
  };

  const inventorySnapshot = (): unknown => {
    const items = Object.entries(inventory)
      .filter(([, count]) => count > 0)
      .map(([name, count], index) => ({ name, count, slot: index }));
    return {
      ok: true,
      counts: { ...inventory },
      items,
      emptySlots: Math.max(0, 36 - items.length),
    };
  };

  const blockAt = (pos: Vec3): FakeBlockRow | null => {
    const key = posKey(pos);
    return blocks.find((block) => posKey(block) === key) ?? null;
  };

  const pushSlot = (slot: FakeStack | null, item: string, count: number): FakeStack | null => {
    if (slot !== null && slot.name !== item) return slot;
    if (slot === null) return { name: item, count };
    return { name: slot.name, count: slot.count + count };
  };

  const backend: CraftBackendPort & SmeltBackendPort = {
    inventory: () => Promise.resolve(inventorySnapshot()),
    state: () =>
      Promise.resolve({
        blockPosition: { ...statePosition },
        position: { x: statePosition.x + 0.5, y: statePosition.y, z: statePosition.z + 0.5 },
      }),
    recipes: (input) =>
      Promise.resolve(recipes[input.item] ?? { crafting: [], smelting: [] }),
    findBlocks: (query) => {
      const matches = blocks
        .filter((block) => query.blocks.includes(block.name))
        .map((block) => ({
          ...block,
          distance: Math.hypot(
            block.x - statePosition.x,
            block.y - statePosition.y,
            block.z - statePosition.z,
          ),
        }))
        .filter((block) => block.distance <= query.radius)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, query.maxCount);
      return Promise.resolve({ ok: true, blocks: matches, truncated: false });
    },
    blocksAt: (query) => {
      const result = query.positions.map((pos) => {
        const existing = blockAt(pos);
        if (existing !== null) {
          return {
            ...existing,
            distance: Math.hypot(
              existing.x - statePosition.x,
              existing.y - statePosition.y,
              existing.z - statePosition.z,
            ),
          };
        }
        return { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z), name: 'air' };
      });
      return Promise.resolve({ ok: true, blocks: result });
    },
    craftAtMenu: (request) => {
      calls.craft.push({ ...request });
      const lookup = recipes[request.item];
      const candidates = lookup?.crafting ?? [];
      const recipe = candidates.find((entry) => request.recipeId !== null && entry.id === request.recipeId)
        ?? candidates.find((entry) => entry.result === request.item);
      if (!recipe) return Promise.reject(new Error(`no recipe for ${request.item}`));
      if (recipe.requiresTable === true && request.tablePos === null) {
        return Promise.reject(new Error(`crafting table required for ${request.item}`));
      }
      const ops = Math.max(1, request.count);
      for (const ingredient of recipe.ingredients ?? []) {
        const need = (ingredient.count ?? 1) * ops;
        let chosen: string | null = null;
        for (const choice of ingredient.choices ?? []) {
          if (typeof choice !== 'string') continue;
          if ((inventory[choice] ?? 0) >= need) {
            chosen = choice;
            break;
          }
        }
        if (chosen === null) return Promise.reject(new Error(`missing ingredients for ${request.item}`));
        inventory[chosen] = (inventory[chosen] ?? 0) - need;
      }
      const resultCount = recipe.resultCount ?? 1;
      inventory[request.item] = (inventory[request.item] ?? 0) + resultCount * ops;
      return Promise.resolve({
        ok: true,
        item: request.item,
        craftOperations: ops,
        craftedCount: resultCount * ops,
      });
    },
    openContainerAt: (pos, openOptions) => {
      calls.smeltOpen.push({ pos: { ...pos }, block: openOptions.block });
      openFurnacePos = { ...pos };
      return Promise.resolve({ ok: true, open: true });
    },
    container: () => {
      if (openFurnacePos === null) return Promise.resolve({ open: false, slots: [] });
      const slots: {
        readonly index: number;
        readonly isPlayerSlot: boolean;
        readonly item: { readonly name: string; readonly count: number } | null;
      }[] = [];
      const raw = (stack: FakeStack | null): { readonly name: string; readonly count: number } | null =>
        stack === null ? null : { name: stack.name, count: stack.count };
      slots.push({ index: 0, isPlayerSlot: false, item: raw(furnaceSlots.input) });
      slots.push({ index: 1, isPlayerSlot: false, item: raw(furnaceSlots.fuel) });
      slots.push({ index: 2, isPlayerSlot: false, item: raw(furnaceSlots.output) });
      let index = 3;
      for (const [name, count] of Object.entries(inventory)) {
        if (count > 0) slots.push({ index: index++, isPlayerSlot: true, item: { name, count } });
      }
      return Promise.resolve({ open: true, windowId: 1, title: 'Furnace', carried: null, slots });
    },
    closeContainer: () => {
      calls.closeCalls.push(1);
      openFurnacePos = null;
      return Promise.resolve({ ok: true });
    },
    moveToSlot: (request) => {
      calls.moveToSlot.push({ ...request });
      const available = inventory[request.item] ?? 0;
      const moved = Math.min(available, request.count);
      if (moved <= 0) return Promise.resolve({ moved: 0 });
      inventory[request.item] = available - moved;
      if (request.slot === 0) {
        furnaceSlots.input = pushSlot(furnaceSlots.input, request.item, moved);
      } else {
        furnaceSlots.fuel = pushSlot(furnaceSlots.fuel, request.item, moved);
      }
      return Promise.resolve({ moved });
    },
    takeOutput: (request) => {
      calls.takeOutput.push({ ...request });
      const output = furnaceSlots.output;
      if (output === null) return Promise.resolve({ moved: 0 });
      if (request.item !== undefined && output.name !== request.item) {
        return Promise.resolve({ moved: 0 });
      }
      inventory[output.name] = (inventory[output.name] ?? 0) + output.count;
      furnaceSlots.output = null;
      return Promise.resolve({ moved: output.count });
    },
  };

  const memory: MemoryPort = {
    get: (query) => {
      const key = posKey(query.pos);
      if (indexedPositions.has(key)) return { counts: {} };
      const entry = containerEntries.find((item) => posKey(item.pos) === key);
      return entry ? { counts: entry.counts ?? {} } : null;
    },
    listNearby: (query) => containerEntries
      .map((entry) => ({
        ...entry,
        distance: entry.distance ?? Math.hypot(
          entry.pos.x - query.origin.x,
          entry.pos.y - query.origin.y,
          entry.pos.z - query.origin.z,
        ),
      }))
      .filter((entry) => entry.distance <= query.radius),
    remove: (query) => {
      calls.memoryRemoved.push({ ...query.pos });
      const index = containerEntries.findIndex((entry) => posKey(entry.pos) === posKey(query.pos));
      if (index >= 0) containerEntries.splice(index, 1);
      indexedPositions.delete(posKey(query.pos));
      return { ok: index >= 0 };
    },
  };

  const openContainer: OpenContainerPort = {
    openContainerAt: (request) => {
      calls.inspectOpen.push({ ...request });
      indexedPositions.add(posKey(request.pos));
      return Promise.resolve({ recorded: { pos: request.pos } });
    },
  };

  const container: ContainerWithdrawPort = {
    withdraw: (request) => {
      calls.withdraw.push({ pos: { ...request.pos }, items: request.items.map((item) => ({ ...item })) });
      const key = posKey(request.pos);
      const chest = chests.get(key);
      if (!chest) return Promise.reject(new Error(`no chest at ${key}`));
      const withdrawn: Record<string, number> = {};
      for (const item of request.items) {
        const available = chest[item.item] ?? 0;
        const taken = Math.min(available, item.count);
        if (taken <= 0) continue;
        chest[item.item] = available - taken;
        inventory[item.item] = (inventory[item.item] ?? 0) + taken;
        withdrawn[item.item] = (withdrawn[item.item] ?? 0) + taken;
      }
      return Promise.resolve({
        ok: Object.keys(withdrawn).length > 0,
        action: 'withdraw',
        pos: request.pos,
        withdrawn,
      });
    },
  };

  const workstations: WorkstationPort = {
    placeNearby: (name) => {
      calls.place.push(name);
      const pos = { x: 1, y: 64, z: 1 };
      if (!blocks.some((block) => posKey(block) === posKey(pos))) {
        blocks.push({ ...pos, name });
      }
      if ((inventory[name] ?? 0) > 0) inventory[name] = (inventory[name] ?? 0) - 1;
      return Promise.resolve({ ...pos, name });
    },
    approachBlock: (pos, approachOptions) => {
      calls.approach.push({ pos: { ...pos }, options: approachOptions });
      return Promise.resolve({ ok: true });
    },
    async withLineOfSightRetry<T>(
      pos: Vec3,
      interact: () => Promise<T>,
    ): Promise<T> {
      calls.lineOfSight.push({ ...pos });
      return await interact();
    },
  };

  const collectDrops: DropCollectorPort = {
    collectDropped: (request) => {
      calls.collectDrops.push({ radius: request.radius, max: request.max });
      return Promise.resolve(options.dropCollection ?? null);
    },
  };

  const mining: MiningPort = {
    mine: (args) => {
      calls.mine.push({ ...args });
      const rawBlock = args['block'];
      const blockName = typeof rawBlock === 'string'
        ? rawBlock
        : isStringArray(rawBlock)
          ? rawBlock[0] ?? ''
          : '';
      if (!blockName) {
        return Promise.resolve({
          ok: false,
          error: { code: 'ACTION_FAILED', message: 'mine step did not name a block' },
        });
      }
      const item = blockName === 'stone' ? 'cobblestone' : blockName;
      const rawCount = args['count'];
      const count = typeof rawCount === 'number' && Number.isFinite(rawCount)
        ? Math.max(0, Math.floor(rawCount))
        : 1;
      inventory[item] = (inventory[item] ?? 0) + count;
      return Promise.resolve({ ok: true, block: blockName, mined: count });
    },
  };

  const clock = {
    nowMs: (): number => clockControl.nowMs,
    nowIso: (): string => '2026-01-01T00:00:00.000Z',
  };
  let idSequence = 0;

  const deps: AcquisitionDeps = {
    backend,
    clock,
    ids: { uuid: (): string => `op-${String(++idSequence)}` },
    memory,
    openContainer,
    container,
    workstations,
    wait: {
      sleep: (ms) => {
        calls.sleep.push(ms);
        return Promise.resolve();
      },
    },
    events: {
      emit: (event) => {
        calls.events.push(event);
      },
    },
    collectDrops,
    mining,
    ...(options.executor ? { executor: options.executor } : {}),
  };

  return {
    service: createAcquisitionService(deps),
    inventory,
    blocks,
    furnaceSlots,
    indexedPositions,
    calls,
    clockControl,
    memory,
    backend,
    deps,
  };
}

/* ---------------------------------- craft --------------------------------- */

void test('craft plan reuses the planner, inspects unindexed chests and reports shortfall', async () => {
  const chest = { x: 5, y: 64, z: 0 };
  const harness = makeHarness({
    inventory: { apple: 1, gold_ingot: 8 },
    recipes: BASE_RECIPES,
    blocks: [
      { ...chest, name: 'chest' },
      { x: 2, y: 64, z: 0, name: 'crafting_table' },
    ],
  });
  const plan = craftPlanOf(await harness.service.craft({
    item: 'golden_apple',
    count: 1,
    mode: 'plan',
    inspectChests: true,
  }, APP));

  assert.equal(plan.ok, true);
  assert.equal(plan.action, 'plan');
  assert.equal(plan.mode, 'plan');
  assert.equal(plan.item, 'golden_apple');
  assert.equal(plan.requestedCount, 1);
  assert.equal(plan.recommendedOption, 'craft_direct');
  assert.equal(plan.inventory.readyCount, 0);
  assert.equal(plan.inventory.shortfall, 1);
  assert.equal(plan.inspectedChestsNow, 1);
  assert.equal(harness.calls.inspectOpen.length, 1);
  assert.equal(at(harness.calls.inspectOpen, 0).block, 'chest');
  assert.deepEqual(at(harness.calls.inspectOpen, 0).pos, chest);
});

void test('craft execute crafts directly from inventory and verifies the acquired delta', async () => {
  const harness = makeHarness({
    inventory: { oak_planks: 4 },
    recipes: BASE_RECIPES,
  });
  const result = craftExecuteOf(await harness.service.craft({
    item: 'stick',
    count: 8,
    mode: 'execute',
    strategy: 'craft_direct',
  }, APP));

  assert.equal(result.ok, true);
  assert.equal(result.action, 'execute');
  assert.equal(result.strategy, 'craft_direct');
  assert.equal(result.requestedCount, 8);
  assert.equal(result.beforeCount, 0);
  assert.equal(result.afterCount, 8);
  assert.equal(result.acquiredCount, 8);
  assert.equal(result.remaining, 0);
  assert.equal(result.shortfall, 0);
  assert.equal(harness.inventory['oak_planks'], 0);
  assert.equal(harness.inventory['stick'], 8);
  assert.equal(harness.calls.craft.length, 1);
  const request = at(harness.calls.craft, 0);
  assert.equal(request.item, 'stick');
  assert.equal(request.count, 2);
  assert.equal(request.tablePos, null);
  assert.equal(request.recipeId, 'test:stick');
  const craftStep = at(result.steps, result.steps.length - 1);
  assert.equal(craftStep['step'], 'craft');
  assert.equal(craftStep['item'], 'stick');
  assert.equal(craftStep['actualOps'], 2);
  assert.equal(craftStep['craftedCount'], 8);
  assert.equal(craftStep['tablePos'], null);
});

void test('craft withdraw_and_craft withdraws materials and approaches the nearby table with LOS retry', async () => {
  const chest = { x: 5, y: 64, z: 0 };
  const table = { x: 2, y: 64, z: 0 };
  const harness = makeHarness({
    inventory: { apple: 1, gold_ingot: 2 },
    recipes: BASE_RECIPES,
    blocks: [
      { ...chest, name: 'chest' },
      { ...table, name: 'crafting_table' },
    ],
    memoryContainers: [{
      pos: chest,
      block: 'chest',
      distance: 5,
      counts: { gold_ingot: 6 },
    }],
    chests: { [posKey(chest)]: { gold_ingot: 6 } },
  });
  const result = craftExecuteOf(await harness.service.craft({
    item: 'golden_apple',
    count: 1,
    mode: 'execute',
    strategy: 'withdraw_and_craft',
  }, APP));

  assert.equal(result.ok, true);
  assert.equal(result.strategy, 'withdraw_and_craft');
  assert.equal(result.acquiredCount, 1);
  assert.equal(result.remaining, 0);
  assert.equal(harness.inventory['golden_apple'], 1);
  assert.equal(harness.inventory['apple'], 0);
  assert.equal(harness.inventory['gold_ingot'], 0);
  assert.equal(harness.calls.withdraw.length, 1);
  const withdraw = at(harness.calls.withdraw, 0);
  assert.deepEqual(withdraw.pos, chest);
  assert.deepEqual(withdraw.items, [{ item: 'gold_ingot', count: 6 }]);
  assert.equal(harness.calls.approach.length, 1);
  assert.deepEqual(at(harness.calls.approach, 0).pos, table);
  assert.equal(at(harness.calls.approach, 0).options.reach, 3.8);
  assert.deepEqual(harness.calls.lineOfSight, [table]);
  assert.equal(harness.calls.craft.length, 1);
  const request = at(harness.calls.craft, 0);
  assert.equal(request.item, 'golden_apple');
  assert.deepEqual(request.tablePos, table);
  assert.equal(request.recipeId, 'test:golden_apple');
  assert.deepEqual(result.steps.map((step) => step['step']), ['withdraw_materials', 'craft']);
});

void test('craft places an inventory crafting table before using table recipes', async () => {
  const harness = makeHarness({
    inventory: { oak_planks: 3, stick: 2, crafting_table: 1 },
    recipes: BASE_RECIPES,
  });
  const result = craftExecuteOf(await harness.service.craft({
    item: 'wooden_pickaxe',
    count: 1,
    mode: 'execute',
    strategy: 'craft_direct',
  }, APP));

  assert.equal(result.ok, true);
  assert.equal(result.acquiredCount, 1);
  assert.equal(harness.inventory['wooden_pickaxe'], 1);
  assert.equal(harness.inventory['crafting_table'], 0);
  assert.deepEqual(harness.calls.place, ['crafting_table']);
  assert.equal(harness.calls.approach.length, 1);
  assert.deepEqual(at(harness.calls.approach, 0).pos, { x: 1, y: 64, z: 1 });
  const request = at(harness.calls.craft, 0);
  assert.equal(request.item, 'wooden_pickaxe');
  assert.deepEqual(request.tablePos, { x: 1, y: 64, z: 1 });
  const step = at(result.steps, 0);
  assert.equal(step['step'], 'place_crafting_table');
  assert.equal(at(result.steps, 1)['step'], 'craft');
});

void test('craft reports missing materials and missing workstation errors', async () => {
  const missingMaterials = makeHarness({
    inventory: { apple: 1, gold_ingot: 1 },
    recipes: BASE_RECIPES,
  });
  await assert.rejects(
    missingMaterials.service.craft({
      item: 'golden_apple',
      count: 1,
      mode: 'execute',
      strategy: 'craft_direct',
    }, APP),
    (error: unknown): boolean => isAgentErrorWith(error, 'ACTION_FAILED', 'MISSING_MATERIALS'),
  );
  assert.equal(missingMaterials.calls.craft.length, 0);

  const noTable = makeHarness({
    inventory: { apple: 1, gold_ingot: 8 },
    recipes: BASE_RECIPES,
  });
  await assert.rejects(
    noTable.service.craft({
      item: 'golden_apple',
      count: 1,
      mode: 'execute',
      strategy: 'craft_direct',
    }, APP),
    (error: unknown): boolean => {
      if (!isAgentErrorWith(error, 'ACTION_FAILED', 'CRAFTING_TABLE_REQUIRED')) return false;
      return error instanceof Error && error.message.includes('crafting_table');
    },
  );
  assert.equal(noTable.calls.craft.length, 0);
});

void test('craft honours explicit cancel plus abort-signal and deadline errors', async () => {
  const harness = makeHarness({
    inventory: { oak_planks: 4 },
    recipes: BASE_RECIPES,
  });
  const cancelled = craftExecuteOf(await harness.service.craft({
    item: 'stick',
    count: 4,
    mode: 'execute',
    strategy: 'cancel',
  }, APP));
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.strategy, 'cancel');
  assert.deepEqual(cancelled.steps, []);
  assert.equal(harness.calls.craft.length, 0);

  const aborted: ActionContext = { ...APP, signal: AbortSignal.abort() };
  await assert.rejects(
    harness.service.craft({ item: 'stick', count: 4, mode: 'plan' }, aborted),
    (error: unknown): boolean => isAgentErrorWith(error, 'CANCELLED'),
  );

  harness.clockControl.nowMs = 1000;
  const late: ActionContext = { ...APP, deadlineMs: 500 };
  await assert.rejects(
    harness.service.craft({ item: 'stick', count: 4, mode: 'plan' }, late),
    (error: unknown): boolean => isAgentErrorWith(error, 'TIMEOUT'),
  );
});

void test('craft smelt strategy delegates start to the acquisition smelt service', async () => {
  const furnaceSlots: FakeFurnaceSlots = { input: null, fuel: null, output: null };
  const harness = makeHarness({
    inventory: { raw_iron: 2, coal: 1 },
    recipes: { iron_ingot: smeltRecipeLookup() },
    blocks: [{ ...SMELT_FURNACE, name: 'furnace' }],
    furnaceSlots,
  });
  const result = craftExecuteOf(await harness.service.craft({
    item: 'iron_ingot',
    count: 1,
    mode: 'execute',
    strategy: 'smelt',
  }, APP));

  assert.equal(result.ok, true);
  assert.equal(result.strategy, 'smelt');
  assert.equal(result.acquiredCount, 0);
  assert.equal(result.remaining, 1);
  assert.equal(result.shortfall, 1);
  const smeltResult = result.smelt;
  assert.ok(isRecord(smeltResult));
  assert.equal(smeltResult['action'], 'start');
  assert.equal(smeltResult['ok'], true);
  assert.deepEqual(furnaceSlots.input, { name: 'raw_iron', count: 1 });
  assert.deepEqual(furnaceSlots.fuel, { name: 'coal', count: 1 });
  assert.equal(harness.calls.craft.length, 0);
  assert.equal(harness.calls.moveToSlot.length, 2);
});

/* ---------------------------------- smelt --------------------------------- */

function smeltRecipeLookup(): RecipeLookup {
  return {
    crafting: [],
    smelting: [{
      id: 'test:iron_ingot',
      result: 'iron_ingot',
      resultCount: 1,
      station: 'furnace',
      inputs: ['raw_iron', 'iron_ore'],
    }],
  };
}

void test('smelt plan discovers compatible furnaces, recipes and fuels', async () => {
  const harness = makeHarness({
    inventory: { raw_iron: 4, coal: 2 },
    recipes: { iron_ingot: smeltRecipeLookup() },
    blocks: [{ ...SMELT_FURNACE, name: 'furnace' }],
  });
  const result = await harness.service.smelt({ action: 'plan', item: 'iron_ingot' }, APP);
  assert.equal(result.ok, true);
  assert.equal(result.action, 'plan');
  assert.ok('item' in result && result.item === 'iron_ingot');
  assert.ok('furnacesFound' in result && result.furnacesFound === 1);
  assert.ok('nearestFurnace' in result && result.nearestFurnace !== null);
  assert.equal(result.smeltingRecipes.length, 1);
  assert.deepEqual(result.fuelsInInventory, [{ item: 'coal', count: 2 }]);
  assert.ok(result.nearestFurnace);
  assert.equal(result.nearestFurnace.x, SMELT_FURNACE.x);
  assert.equal(result.nearestFurnace.name, 'furnace');

  const aborted: ActionContext = { ...APP, signal: AbortSignal.abort() };
  await assert.rejects(
    harness.service.smelt({ action: 'plan', item: 'iron_ingot' }, aborted),
    (error: unknown): boolean => isAgentErrorWith(error, 'CANCELLED'),
  );
});

void test('smelt start discovers a furnace and loads input and fuel through menu moves', async () => {
  const furnaceSlots: FakeFurnaceSlots = { input: null, fuel: null, output: null };
  const harness = makeHarness({
    inventory: { raw_iron: 4, coal: 2 },
    recipes: { iron_ingot: smeltRecipeLookup() },
    blocks: [{ ...SMELT_FURNACE, name: 'furnace' }],
    furnaceSlots,
  });
  const result = smeltStartOf(await harness.service.smelt({
    action: 'start',
    item: 'iron_ingot',
    input: 'raw_iron',
    count: 3,
    fuel: 'coal',
    fuelCount: 1,
  }, APP));

  assert.equal(result.ok, true);
  assert.equal(result.action, 'start');
  assert.equal(result.inputItem, 'raw_iron');
  assert.equal(result.fuelItem, 'coal');
  assert.equal(result.loadedInput, true);
  assert.equal(result.loadedFuel, true);
  assert.equal(result.inputLoaded, 3);
  assert.equal(result.fuelLoaded, 1);
  assert.deepEqual(result.furnace?.input, { name: 'raw_iron', count: 3 });
  assert.deepEqual(result.furnace.fuel, { name: 'coal', count: 1 });
  assert.equal(result.furnace.output, null);
  assert.equal(result.pos.name, 'furnace');
  assert.equal(result.pos.x, SMELT_FURNACE.x);
  assert.equal(harness.inventory['raw_iron'], 1);
  assert.equal(harness.inventory['coal'], 1);
  assert.deepEqual(furnaceSlots.input, { name: 'raw_iron', count: 3 });
  assert.deepEqual(furnaceSlots.fuel, { name: 'coal', count: 1 });
  assert.deepEqual(harness.calls.moveToSlot, [
    { slot: 0, item: 'raw_iron', count: 3 },
    { slot: 1, item: 'coal', count: 1 },
  ]);
  assert.deepEqual(at(harness.calls.smeltOpen, 0).pos, SMELT_FURNACE);
  assert.equal(at(harness.calls.smeltOpen, 0).block, 'furnace');
  assert.equal(harness.calls.closeCalls.length, 1);
});

void test('smelt status reads furnace slots and collect moves the output with verification', async () => {
  const furnaceSlots: FakeFurnaceSlots = {
    input: { name: 'raw_iron', count: 3 },
    fuel: { name: 'coal', count: 1 },
    output: { name: 'iron_ingot', count: 2 },
  };
  const harness = makeHarness({
    inventory: { raw_iron: 1, coal: 1 },
    blocks: [{ ...SMELT_FURNACE, name: 'furnace' }],
    furnaceSlots,
  });
  const status = smeltStatusOf(await harness.service.smelt({
    action: 'status',
    x: SMELT_FURNACE.x,
    y: SMELT_FURNACE.y,
    z: SMELT_FURNACE.z,
  }, APP));
  assert.equal(status.ok, true);
  assert.equal(status.action, 'status');
  assert.deepEqual(status.input, { name: 'raw_iron', count: 3 });
  assert.deepEqual(status.fuel, { name: 'coal', count: 1 });
  assert.deepEqual(status.output, { name: 'iron_ingot', count: 2 });
  assert.equal(status.pos.name, 'furnace');
  assert.equal(harness.calls.closeCalls.length, 1);

  const collected = smeltCollectOf(await harness.service.smelt({
    action: 'collect',
    item: 'iron_ingot',
    x: SMELT_FURNACE.x,
    y: SMELT_FURNACE.y,
    z: SMELT_FURNACE.z,
  }, APP));
  assert.equal(collected.ok, true);
  assert.equal(collected.action, 'collect');
  assert.deepEqual(collected.collected, { iron_ingot: 2 });
  assert.equal(collected.pos?.name, 'furnace');
  assert.equal(harness.inventory['iron_ingot'], 2);
  assert.equal(furnaceSlots.output, null);
  assert.deepEqual(harness.calls.takeOutput, [{ slot: 2, item: 'iron_ingot' }]);
  assert.equal(harness.calls.closeCalls.length, 2);
});

void test('smelt collect recovers dropped items from a remembered furnace that is gone', async () => {
  const rememberedPos = { x: 2, y: 64, z: 2 };
  const harness = makeHarness({
    memoryContainers: [{
      pos: rememberedPos,
      block: 'furnace',
      distance: 4,
      counts: { iron_ingot: 1 },
    }],
    dropCollection: {
      collected: { iron_ingot: 1, furnace: 1 },
      inventory: { counts: { iron_ingot: 1, furnace: 1 } },
    },
  });
  const result = smeltCollectOf(await harness.service.smelt({
    action: 'collect',
    item: 'iron_ingot',
    radius: 8,
  }, APP));

  assert.equal(result.ok, true);
  assert.equal(result.action, 'collect');
  assert.deepEqual(result.pos, rememberedPos);
  assert.deepEqual(result.collected, { iron_ingot: 1, furnace: 1 });
  assert.equal(result.recoveredFromDroppedStation, true);
  assert.equal(result.stationMissing, true);
  assert.deepEqual(result.inventory, { counts: { iron_ingot: 1, furnace: 1 } });
  assert.deepEqual(harness.calls.memoryRemoved, [rememberedPos]);
  assert.equal(harness.calls.collectDrops.length, 1);
  assert.equal(at(harness.calls.collectDrops, 0).max, 16);
});

void test('smelt auto-places a furnace and rejects missing furnaces or unknown actions', async () => {
  const furnaceSlots: FakeFurnaceSlots = { input: null, fuel: null, output: null };
  const placed = makeHarness({
    inventory: { raw_iron: 1, coal: 1 },
    recipes: { iron_ingot: smeltRecipeLookup() },
    furnaceSlots,
  });
  const started = smeltStartOf(await placed.service.smelt({
    action: 'start',
    item: 'iron_ingot',
    input: 'raw_iron',
    count: 1,
    fuel: 'coal',
    fuelCount: 1,
    allowPlaceFurnace: true,
  }, APP));
  assert.equal(started.ok, true);
  assert.deepEqual(placed.calls.place, ['furnace']);
  assert.deepEqual(at(placed.calls.smeltOpen, 0).pos, { x: 1, y: 64, z: 1 });
  assert.equal(at(placed.calls.smeltOpen, 0).block, 'furnace');

  const lonely = makeHarness({ inventory: { raw_iron: 1, coal: 1 } });
  await assert.rejects(
    lonely.service.smelt({ action: 'start', item: 'iron_ingot', input: 'raw_iron' }, APP),
    (error: unknown): boolean => isAgentErrorWith(error, 'ACTION_FAILED'),
  );
  await assert.rejects(
    lonely.service.smelt({ action: 'explode' }, APP),
    (error: unknown): boolean => isAgentErrorWith(error, 'INVALID_ARGS'),
  );
});

/* --------------------------------- obtain --------------------------------- */

void test('obtain plan returns recursive steps and already-have plans return immediately', async () => {
  const tableReady = makeHarness({
    inventory: { cobblestone: 8, crafting_table: 1 },
    recipes: BASE_RECIPES,
  });
  const plan = obtainPlanOf(await tableReady.service.obtain({
    item: 'furnace',
    count: 1,
    mode: 'plan',
  }, APP));
  assert.equal(plan.ok, true);
  assert.equal(plan.action, 'plan');
  assert.equal(plan.feasible, true);
  assert.equal(plan.strategy, 'craft');
  assert.equal(plan.stepCount, 1);
  assert.equal(at(plan.steps, 0).tool, 'craft');
  assert.equal(at(plan.steps, 0).args['item'], 'furnace');
  assert.equal(at(plan.steps, 0).args['strategy'], 'craft_direct');
  assert.equal(plan.unindexedChestsCount, 0);
  assert.ok(plan.suggestedExecute);
  assert.equal(plan.suggestedExecute.tool, 'mc_obtain');
  assert.equal(plan.suggestedExecute.args['mode'], 'execute');
  assert.ok(plan.workstations);

  const have = makeHarness({ inventory: { iron_ingot: 5 } });
  const alreadyPlan = obtainPlanOf(await have.service.obtain({
    item: 'iron_ingot',
    count: 2,
    mode: 'plan',
  }, APP));
  assert.equal(alreadyPlan.feasible, true);
  assert.equal(alreadyPlan.alreadyHave, true);
  assert.deepEqual(alreadyPlan.steps, []);
  assert.equal(alreadyPlan.suggestedExecute, null);

  const executed = obtainExecuteOf(await have.service.obtain({
    item: 'iron_ingot',
    count: 2,
    mode: 'execute',
  }, APP));
  assert.equal(executed.ok, true);
  assert.equal(executed.alreadyHave, true);
  assert.equal(executed.acquiredCount, 0);
  assert.equal(executed.executedSteps, 0);
  assert.deepEqual(executed.steps, []);
  assert.equal(have.calls.mine.length, 0);
  assert.equal(have.calls.craft.length, 0);
});

void test('obtain execute from zero mines materials, crafts and verifies the net inventory gain', async () => {
  const harness = makeHarness({
    inventory: {},
    recipes: BASE_RECIPES,
  });
  const result = obtainExecuteOf(await harness.service.obtain({
    item: 'oak_planks',
    count: 4,
    mode: 'execute',
  }, APP));

  assert.equal(result.ok, true);
  assert.equal(result.action, 'execute');
  assert.equal(result.feasible, true);
  assert.equal(result.strategy, 'craft');
  assert.equal(result.requestedCount, 4);
  assert.equal(result.beforeCount, 0);
  assert.equal(result.afterCount, 4);
  assert.equal(result.acquiredCount, 4);
  assert.equal(result.remaining, 0);
  assert.equal(result.shortfall, 0);
  assert.equal(result.plannedSteps, 2);
  assert.equal(result.executedSteps, 2);
  assert.deepEqual(result.steps.map((step) => step['tool']), ['mine', 'craft']);
  assert.equal(harness.inventory['oak_planks'], 4);
  assert.equal(harness.calls.mine.length, 1);
  assert.equal(at(harness.calls.mine, 0)['block'], 'oak_log');
  assert.equal(at(harness.calls.mine, 0)['count'], 1);
  assert.equal(harness.calls.craft.length, 1);
  assert.equal(at(harness.calls.craft, 0).item, 'oak_planks');
  assert.equal(at(harness.calls.craft, 0).count, 1);
  assert.equal(result.operationId, 'op-1');
  assert.ok(harness.calls.events.some((event) => event.type === 'obtain_progress'));
});

void test('obtain returns blockers for infeasible plans in both plan and execute modes', async () => {
  const harness = makeHarness({ inventory: {} });
  const plan = obtainPlanOf(await harness.service.obtain({
    item: 'unobtainable_widget',
    count: 1,
    mode: 'plan',
  }, APP));
  assert.equal(plan.ok, false);
  assert.equal(plan.feasible, false);
  assert.equal(plan.suggestedExecute, null);
  assert.equal(at(plan.blockers, 0).reason, 'NO_SOURCE');

  const executed = obtainExecuteOf(await harness.service.obtain({
    item: 'unobtainable_widget',
    count: 1,
    mode: 'execute',
  }, APP));
  assert.equal(executed.ok, false);
  assert.equal(executed.feasible, false);
  assert.equal(executed.executedSteps, 0);
  assert.equal(executed.acquiredCount, 0);
  assert.deepEqual(executed.steps, []);
  assert.equal(at(executed.blockers, 0).reason, 'NO_SOURCE');
  assert.equal(harness.calls.mine.length, 0);
  assert.equal(harness.calls.craft.length, 0);
});

void test('obtain execute delegates to the injected ObtainPort and rejects unverified shortfalls', async () => {
  const executed: ObtainStep[] = [];
  const executor: ObtainPort = {
    executeStep: (step) => {
      executed.push(step);
      return Promise.resolve({ ok: true });
    },
  };
  const unchanged = makeHarness({ recipes: BASE_RECIPES, executor });
  const shortfall = obtainExecuteOf(await unchanged.service.obtain({
    item: 'oak_planks',
    count: 4,
    mode: 'execute',
  }, APP));
  assert.equal(shortfall.ok, false);
  assert.equal(shortfall.feasible, true);
  assert.equal(shortfall.executedSteps, 2);
  assert.equal(shortfall.acquiredCount, 0);
  assert.equal(shortfall.afterCount, 0);
  assert.equal(shortfall.error?.reason, 'OUTPUT_SHORTFALL');
  assert.deepEqual(executed.map((step) => step.tool), ['mine', 'craft']);
  assert.equal(unchanged.calls.mine.length, 0);
  assert.equal(unchanged.calls.craft.length, 0);

  const failing: ObtainPort = {
    executeStep: () => Promise.resolve({
      ok: false,
      error: { code: 'ACTION_FAILED', message: 'mock failure', details: { reason: 'MOCK_FAIL' } },
    }),
  };
  const failureHarness = makeHarness({ recipes: BASE_RECIPES, executor: failing });
  const failed = obtainExecuteOf(await failureHarness.service.obtain({
    item: 'oak_planks',
    count: 4,
    mode: 'execute',
  }, APP));
  assert.equal(failed.ok, false);
  assert.equal(failed.executedSteps, 0);
  assert.equal(failed.error?.reason, 'MOCK_FAIL');
  assert.equal(failed.failedStepId, 'obtain_1_mine');
  assert.equal(at(failed.steps, 0)['ok'], false);
});

void test('obtain execute cancels mid-run when the abort signal fires', async () => {
  const controller = new AbortController();
  let calls = 0;
  const executor: ObtainPort = {
    executeStep: () => {
      calls += 1;
      controller.abort();
      return Promise.resolve({ ok: true });
    },
  };
  const harness = makeHarness({ recipes: BASE_RECIPES, executor });
  const ctx: ActionContext = { ...APP, signal: controller.signal };
  await assert.rejects(
    harness.service.obtain({ item: 'oak_planks', count: 4, mode: 'execute' }, ctx),
    (error: unknown): boolean => isAgentErrorWith(error, 'CANCELLED'),
  );
  assert.equal(calls, 1);
});
