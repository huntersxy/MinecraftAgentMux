import test from 'node:test';
import assert from 'node:assert/strict';

import type { ActionContext, ClockPort } from '../../src/ports/index.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import {
  bestEquipmentItem,
  createInventoryService,
  foodCandidateNames,
  hasEnoughItem,
  inventoryCountOf,
  inventoryCounts,
  inventoryItems,
  isRecord,
  planDrop,
  resolveDroppedChunk,
  summarizeItems,
  transferItems,
  type ApproachBlockOptions,
  type ApproachBlockResult,
  type BlockInfo,
  type BlockPos,
  type BlocksAtParams,
  type BlocksAtResult,
  type ChestMemoryFindItemInput,
  type ChestMemoryFindItemResult,
  type ChestMemoryGetInput,
  type ChestMemoryRecordInput,
  type ChestMemoryRecordView,
  type ClickParams,
  type ContainerSlotView,
  type ContainerView,
  type EquipParams,
  type FindBlocksParams,
  type FindBlocksResult,
  type FoodChoiceRequest,
  type FoodDecision,
  type FoodEntry,
  type InteractParams,
  type InteractResult,
  type InventoryBackendPort,
  type InventoryDeps,
  type InventoryItemView,
  type InventoryResult,
  type InventoryService,
  type InventorySnapshot,
  type MemoryChestPort,
  type NearbyEntityView,
  type NavigationApproachPort,
  type ObserveParams,
  type ObserveResult,
  type SleepPort,
  type Vec3,
} from '../../src/modules/inventory/index.ts';

const CTX: ActionContext = {
  identity: {
    serverKey: 'test-server',
    host: '127.0.0.1',
    port: 25565,
    dimension: 'overworld',
    worldId: 'world-1',
  },
  traceId: 'trace-inventory',
};

async function expectAgentError(
  operation: Promise<unknown>,
  code: string,
  pattern: RegExp,
): Promise<AgentError> {
  let caught: unknown;
  try {
    await operation;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AgentError, 'expected an AgentError');
  assert.equal(caught.code, code);
  assert.match(caught.message, pattern);
  return caught;
}

/* ------------------------------ pure item helpers ------------------------------ */

void test('inventory pure helpers: counts, sufficiency, equipment and food rules', () => {
  assert.equal(hasEnoughItem({ counts: { dirt: 12 } }, 'dirt', 12), true);
  assert.equal(hasEnoughItem({ items: [{ name: 'dirt', count: 3 }] }, 'dirt', 4), false);
  assert.equal(hasEnoughItem({ counts: {} }, 'dirt', 0), true);
  assert.equal(inventoryCountOf(null, 'dirt'), null);
  assert.equal(inventoryCountOf({ counts: { dirt: 12 }, items: [{ name: 'dirt', count: 99 }] }, 'dirt'), 12);
  assert.equal(inventoryCountOf({ counts: {} }, 'dirt'), 0);
  assert.equal(
    inventoryCountOf({
      items: [
        { name: 'minecraft:dirt', count: 3 },
        { name: 'dirt', count: 4 },
        { name: 'stone', count: 5 },
      ],
    }, 'dirt'),
    7,
  );
  assert.equal(inventoryCountOf({ items: [{ name: 'stone', count: 5 }] }, 'dirt'), null);
  assert.equal(inventoryCountOf({ counts: null, items: [{ name: 'dirt', count: 2 }] }, 'dirt'), 2);

  assert.deepEqual(inventoryItems({
    items: [
      { name: 'minecraft:torch', count: 4, slot: 36, displayName: 'Torch' },
      { name: 'dirt', count: 'nope' },
      { count: 2 },
    ],
  }), [
    { name: 'minecraft:torch', count: 4, displayName: 'Torch', slot: 36 },
    { name: 'dirt', count: 0 },
  ]);
  assert.deepEqual(inventoryCounts({ counts: { dirt: 3, bad: 'x' } }), { dirt: 3 });
  assert.deepEqual(inventoryCounts({ items: [{ name: 'dirt', count: 3 }] }), {});

  const items: readonly InventoryItemView[] = [
    { name: 'iron_pickaxe', count: 1 },
    { name: 'diamond_pickaxe', count: 1 },
    { name: 'stone_sword', count: 1 },
    { name: 'cooked_beef', count: 3 },
    { name: 'golden_apple', count: 1 },
    { name: 'apple', count: 4 },
    { name: 'oak_log', count: 10 },
  ];
  const summary = summarizeItems(items);
  assert.equal(summary.bestTools['pickaxe'], 'diamond_pickaxe');
  assert.equal(summary.bestTools['sword'], 'stone_sword');
  assert.equal(summary.bestTools['shovel'], undefined);
  assert.deepEqual(summary.foods.map((entry) => entry.name), ['golden_apple', 'cooked_beef', 'apple']);
  assert.deepEqual(summary.foods[1], { name: 'cooked_beef', count: 3, score: 80 } satisfies FoodEntry);
  assert.equal(bestEquipmentItem(items, 'pickaxe')?.name, 'diamond_pickaxe');
  assert.equal(bestEquipmentItem(items, 'shovel'), null);

  assert.deepEqual(foodCandidateNames(items, 20), ['cooked_beef', 'apple']);
  assert.deepEqual(foodCandidateNames(items, 10), ['golden_apple', 'cooked_beef', 'apple']);
  assert.deepEqual(foodCandidateNames(items, 8), ['golden_apple', 'cooked_beef', 'apple']);
  assert.deepEqual(foodCandidateNames([{ name: 'golden_apple', count: 1 }], 20), ['golden_apple']);
  assert.deepEqual(foodCandidateNames(items, 20), ['cooked_beef', 'apple']);

  const explicit = planDrop({ count: 10 }, 100);
  assert.deepEqual(explicit, {
    hasExplicitCount: true,
    requestedCount: 10,
    dropAll: false,
    targetCount: 10,
    maxIterations: 10,
  });
  const all = planDrop({}, 40);
  assert.deepEqual(all, {
    hasExplicitCount: false,
    requestedCount: null,
    dropAll: true,
    targetCount: null,
    maxIterations: 1,
  });
  assert.equal(planDrop({ count: 1, all: true }, 64).dropAll, false);
  assert.equal(planDrop({ count: 500 }, 90).targetCount, 90);
  assert.equal(planDrop({ count: 500 }, 90).maxIterations, 64);
  assert.equal(planDrop({ count: 1, all: false }, 64).targetCount, 1);
  assert.equal(planDrop({}, 40).targetCount, null);
  assert.equal(resolveDroppedChunk({
    reportedDropped: 0,
    observedDelta: 0,
    resultOk: false,
    resultDropped: false,
    hasExplicitCount: true,
    chunkRequest: 10,
    dropAll: false,
    beforeKnown: 100,
  }), 0);
});

/* ------------------------------ in-memory test backends ------------------------------ */

interface Stack {
  name: string;
  count: number;
}

function createSlots(items: Record<string, number>, size: number): (Stack | null)[] {
  const slots: (Stack | null)[] = Array<Stack | null>(size).fill(null);
  let index = 0;
  for (const [name, total] of Object.entries(items)) {
    let remaining = total;
    while (remaining > 0 && index < size) {
      const count = Math.min(64, remaining);
      slots[index] = { name, count };
      remaining -= count;
      index += 1;
    }
  }
  return slots;
}

function sumSlots(slots: readonly (Stack | null)[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const stack of slots) {
    if (!stack) continue;
    counts[stack.name] = (counts[stack.name] ?? 0) + stack.count;
  }
  return counts;
}

interface BackendConfig {
  maxDropPerCall: number | null;
  useItemNoOpsRemaining: number;
  foodGain: number;
  rejectDrop: boolean;
  readOnlyClicks: boolean;
}

interface FakeBackend extends InventoryBackendPort {
  readonly stateData: { health: number; food: number; position: Vec3 };
  readonly config: BackendConfig;
  readonly calls: {
    readonly equip: EquipParams[];
    readonly interact: InteractParams[];
    readonly click: ClickParams[];
    readonly findBlocks: FindBlocksParams[];
    readonly observe: ObserveParams[];
    closeContainer: number;
  };
  readonly held: { name: string | null };
  readonly chestContents: Map<string, Record<string, number>>;
  readonly findBlocksList: BlockPos[];
  readonly blockMap: Map<string, BlockInfo>;
  readonly knownBlockNames: Map<string, string>;
  readonly nonOpeningKeys: Set<string>;
  readonly entities: NearbyEntityView[];
  setPlayerItems(items: Record<string, number>): void;
  setChestItems(key: string, items: Record<string, number>): void;
  openChestForTest(key: string): void;
  getChestCount(key: string, name: string): number;
  addPlayerItem(name: string, count: number): void;
  playerCount(name: string): number;
}

function createBackend(): FakeBackend {
  const stateData = { health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } };
  const config: BackendConfig = {
    maxDropPerCall: null,
    useItemNoOpsRemaining: 0,
    foodGain: 8,
    rejectDrop: false,
    readOnlyClicks: false,
  };
  const calls = {
    equip: [] as EquipParams[],
    interact: [] as InteractParams[],
    click: [] as ClickParams[],
    findBlocks: [] as FindBlocksParams[],
    observe: [] as ObserveParams[],
    closeContainer: 0,
  };
  const held: { name: string | null } = { name: null };
  const chestContents = new Map<string, Record<string, number>>();
  const findBlocksList: BlockPos[] = [];
  const blockMap = new Map<string, BlockInfo>();
  const knownBlockNames = new Map<string, string>();
  const nonOpeningKeys = new Set<string>();
  const entities: NearbyEntityView[] = [];

  let playerStacks: (Stack | null)[] = Array<Stack | null>(36).fill(null);
  let chestStacks: (Stack | null)[] = Array<Stack | null>(27).fill(null);
  let openChestKey: string | null = null;
  let carried: Stack | null = null;

  const getStack = (slotIndex: number): Stack | null => {
    if (slotIndex < 27) return chestStacks[slotIndex] ?? null;
    return playerStacks[slotIndex - 27] ?? null;
  };
  const setStack = (slotIndex: number, stack: Stack | null): void => {
    if (slotIndex < 27) chestStacks[slotIndex] = stack;
    else playerStacks[slotIndex - 27] = stack;
  };
  const playerCount = (name: string): number => sumSlots(playerStacks)[name] ?? 0;
  const removeFromPlayer = (name: string, requested: number): number => {
    let remaining = requested;
    let removed = 0;
    for (let i = 0; i < playerStacks.length && remaining > 0; i++) {
      const stack = playerStacks[i];
      if (stack?.name !== name) continue;
      const take = Math.min(stack.count, remaining);
      stack.count -= take;
      remaining -= take;
      removed += take;
      if (stack.count <= 0) playerStacks[i] = null;
    }
    return removed;
  };
  const addToPlayer = (name: string, total: number): void => {
    let remaining = total;
    for (let i = 0; i < playerStacks.length && remaining > 0; i++) {
      const stack = playerStacks[i];
      if (stack?.name !== name || stack.count >= 64) continue;
      const add = Math.min(64 - stack.count, remaining);
      stack.count += add;
      remaining -= add;
    }
    for (let i = 0; i < playerStacks.length && remaining > 0; i++) {
      if (playerStacks[i]) continue;
      const add = Math.min(64, remaining);
      playerStacks[i] = { name, count: add };
      remaining -= add;
    }
  };
  const buildContainer = (): ContainerView => {
    if (!openChestKey) return { open: false, slots: [] };
    const slots: ContainerSlotView[] = [];
    for (let i = 0; i < 27; i++) {
      const stack = chestStacks[i] ?? null;
      slots.push({
        index: i,
        isPlayerSlot: false,
        empty: !stack,
        item: stack ? { name: stack.name, count: stack.count } : null,
      });
    }
    for (let i = 0; i < 36; i++) {
      const stack = playerStacks[i] ?? null;
      slots.push({
        index: 27 + i,
        isPlayerSlot: true,
        empty: !stack,
        item: stack ? { name: stack.name, count: stack.count } : null,
      });
    }
    return {
      open: true,
      windowId: 1,
      carried: carried ? { name: carried.name, count: carried.count } : null,
      slots,
      title: 'Chest',
    };
  };
  const persistChest = (): void => {
    if (!openChestKey) return;
    chestContents.set(openChestKey, sumSlots(chestStacks));
  };
  const applyQuickMove = (slotIndex: number): void => {
    const stack = getStack(slotIndex);
    if (!stack) return;
    const targetIndexes: number[] = [];
    if (slotIndex < 27) {
      for (let i = 27; i < 63; i++) targetIndexes.push(i);
    } else {
      for (let i = 0; i < 27; i++) targetIndexes.push(i);
    }
    let remaining = stack.count;
    for (const index of targetIndexes) {
      if (remaining <= 0) break;
      const target = getStack(index);
      if (target?.name !== stack.name || target.count >= 64) continue;
      const move = Math.min(64 - target.count, remaining);
      target.count += move;
      remaining -= move;
    }
    for (const index of targetIndexes) {
      if (remaining <= 0) break;
      if (getStack(index)) continue;
      const move = Math.min(64, remaining);
      setStack(index, { name: stack.name, count: move });
      remaining -= move;
    }
    setStack(slotIndex, remaining > 0 ? { name: stack.name, count: remaining } : null);
  };
  const applyClick = (params: ClickParams): void => {
    const stack = getStack(params.slot);
    if (params.mode === 'quick_move') {
      applyQuickMove(params.slot);
      return;
    }
    if (params.mode === 'left') {
      if (!carried) {
        if (stack) {
          carried = { name: stack.name, count: stack.count };
          setStack(params.slot, null);
        }
        return;
      }
      if (!stack) {
        setStack(params.slot, { name: carried.name, count: carried.count });
        carried = null;
        return;
      }
      if (stack.name === carried.name) {
        const move = Math.min(64 - stack.count, carried.count);
        stack.count += move;
        carried.count -= move;
        if (carried.count <= 0) carried = null;
      }
      return;
    }
    if (!carried) return;
    if (!stack) {
      setStack(params.slot, { name: carried.name, count: 1 });
      carried.count -= 1;
    } else if (stack.name === carried.name && stack.count < 64) {
      stack.count += 1;
      carried.count -= 1;
    }
    if (carried.count <= 0) carried = null;
  };

  const backend: FakeBackend = {
    stateData,
    config,
    calls,
    held,
    chestContents,
    findBlocksList,
    blockMap,
    knownBlockNames,
    nonOpeningKeys,
    entities,
    setPlayerItems(items: Record<string, number>): void {
      playerStacks = createSlots(items, 36);
    },
    setChestItems(key: string, items: Record<string, number>): void {
      chestContents.set(key, { ...items });
    },
    openChestForTest(key: string): void {
      openChestKey = key;
      chestStacks = createSlots(chestContents.get(key) ?? {}, 27);
      carried = null;
    },
    getChestCount(key: string, name: string): number {
      return chestContents.get(key)?.[name] ?? 0;
    },
    addPlayerItem(name: string, count: number): void {
      addToPlayer(name, count);
    },
    playerCount(name: string): number {
      return playerCount(name);
    },
    inventory(): Promise<InventorySnapshot> {
      const counts = sumSlots(playerStacks);
      return Promise.resolve({
        items: Object.entries(counts).map(([name, count]) => ({ name, count })),
        counts,
      });
    },
    state(): Promise<{ health: number; food: number; position: Vec3; blockPosition: Vec3 }> {
      const position = stateData.position;
      return Promise.resolve({
        health: stateData.health,
        food: stateData.food,
        position: { ...position },
        blockPosition: {
          x: Math.floor(position.x),
          y: Math.floor(position.y),
          z: Math.floor(position.z),
        },
      });
    },
    equip(params: EquipParams): Promise<InventoryResult> {
      calls.equip.push(params);
      if (params.item !== undefined) held.name = params.item;
      return Promise.resolve({
        ok: true,
        ...(params.item !== undefined ? { item: params.item } : {}),
        ...(params.slot !== undefined ? { slot: params.slot } : {}),
        ...(params.destination !== undefined ? { destination: params.destination } : {}),
      });
    },
    interact(params: InteractParams): Promise<InteractResult> {
      calls.interact.push(params);
      if (params.action === 'use_item') {
        if (config.useItemNoOpsRemaining > 0) {
          config.useItemNoOpsRemaining -= 1;
          return Promise.resolve({ ok: true });
        }
        const name = held.name;
        if (name && removeFromPlayer(name, 1) > 0) {
          stateData.food = Math.min(20, stateData.food + config.foodGain);
          return Promise.resolve({ ok: true, interactionResult: 'consumed' });
        }
        return Promise.resolve({ ok: true });
      }
      if (params.action === 'drop_item') {
        const name = held.name;
        if (!name) return Promise.resolve({ ok: true, dropped: false });
        if (config.rejectDrop) return Promise.resolve({ ok: false, dropped: false });
        const available = playerCount(name);
        let wanted = params.all ? available : Math.min(params.count ?? 1, available);
        if (config.maxDropPerCall !== null) wanted = Math.min(wanted, config.maxDropPerCall);
        const dropped = Math.max(0, Math.min(wanted, available));
        if (dropped > 0) removeFromPlayer(name, dropped);
        return Promise.resolve({ ok: true, dropped: true, droppedCount: dropped, count: dropped });
      }
      const key = `${params.x},${params.y},${params.z}`;
      if (!nonOpeningKeys.has(key)) {
        openChestKey = key;
        chestStacks = createSlots(chestContents.get(key) ?? {}, 27);
        carried = null;
      }
      return Promise.resolve({ ok: true, block: knownBlockNames.get(key) ?? 'chest' });
    },
    click(params: ClickParams): Promise<unknown> {
      calls.click.push(params);
      if (!config.readOnlyClicks) applyClick(params);
      return Promise.resolve({ ok: true, clicked: true, slot: params.slot });
    },
    container(): Promise<ContainerView> {
      return Promise.resolve(buildContainer());
    },
    closeContainer(): Promise<unknown> {
      calls.closeContainer += 1;
      persistChest();
      openChestKey = null;
      chestStacks = Array<Stack | null>(27).fill(null);
      carried = null;
      return Promise.resolve({ ok: true, closed: true });
    },
    findBlocks(params: FindBlocksParams): Promise<FindBlocksResult> {
      calls.findBlocks.push(params);
      const max = params.maxCount ?? 32;
      return Promise.resolve({
        blocks: findBlocksList
          .filter((block) => params.blocks.includes(block.name ?? ''))
          .slice(0, max),
      });
    },
    blocksAt(params: BlocksAtParams): Promise<BlocksAtResult> {
      return Promise.resolve({
        blocks: params.positions.map((pos) => blockMap.get(`${pos.x},${pos.y},${pos.z}`)
          ?? { name: 'air', isAir: true, boundingBox: 'empty' }),
      });
    },
    observe(params: ObserveParams): Promise<ObserveResult> {
      calls.observe.push(params);
      return Promise.resolve({
        nearbyEntities: { entities: entities.map((entity) => ({ ...entity })) },
      });
    },
  };
  return backend;
}

interface FakeMemory extends MemoryChestPort {
  readonly records: ChestMemoryRecordInput[];
  readonly findCalls: ChestMemoryFindItemInput[];
  seed(entry: {
    pos: Vec3;
    counts: Record<string, number>;
    lastInspectedAt: string;
    totalItems?: number;
  }): void;
  entryCount(): number;
}

function createMemory(clock: ClockPort): FakeMemory {
  const entries = new Map<string, ChestMemoryRecordView>();
  const records: ChestMemoryRecordInput[] = [];
  const findCalls: ChestMemoryFindItemInput[] = [];
  const keyOf = (pos: Vec3): string => `${pos.x},${pos.y},${pos.z}`;
  const memory: FakeMemory = {
    records,
    findCalls,
    seed(entry): void {
      entries.set(keyOf(entry.pos), {
        counts: { ...entry.counts },
        totalItems: entry.totalItems ?? Object.values(entry.counts).reduce((sum, count) => sum + count, 0),
        lastInspectedAt: entry.lastInspectedAt,
      });
    },
    entryCount(): number {
      return entries.size;
    },
    record(input: ChestMemoryRecordInput): Promise<unknown> {
      records.push(input);
      const counts: Record<string, number> = {};
      for (const item of input.items) {
        counts[item.name] = (counts[item.name] ?? 0) + item.count;
      }
      const view: ChestMemoryRecordView = {
        counts,
        totalItems: input.items.reduce((sum, item) => sum + item.count, 0),
        lastInspectedAt: clock.nowIso(),
      };
      entries.set(keyOf(input.pos), view);
      return Promise.resolve(view);
    },
    get(input: ChestMemoryGetInput): Promise<ChestMemoryRecordView | null> {
      return Promise.resolve(entries.get(keyOf(input.pos)) ?? null);
    },
    findItem(input: ChestMemoryFindItemInput): Promise<ChestMemoryFindItemResult> {
      findCalls.push(input);
      const matches: { pos: Vec3 }[] = [];
      let totalCount = 0;
      for (const [key, view] of entries) {
        const coordinates = key.split(',').map((part) => Number(part));
        const pos = { x: coordinates[0] ?? 0, y: coordinates[1] ?? 0, z: coordinates[2] ?? 0 };
        if (input.origin && input.radius !== undefined) {
          const distance = Math.hypot(
            pos.x - input.origin.x,
            pos.y - input.origin.y,
            pos.z - input.origin.z,
          );
          if (distance > input.radius) continue;
        }
        const count = view.counts?.[input.item] ?? 0;
        if (count > 0) {
          totalCount += count;
          matches.push({ pos });
        }
      }
      return Promise.resolve({ totalCount, matches });
    },
  };
  return memory;
}

interface FakeClock {
  readonly clock: ClockPort;
  advance(ms: number): void;
}

function createClock(start = Date.parse('2026-01-01T00:00:00.000Z')): FakeClock {
  let now = start;
  return {
    clock: {
      nowMs: (): number => now,
      nowIso: (): string => new Date(now).toISOString(),
    },
    advance(ms: number): void {
      now += ms;
    },
  };
}

interface FakeNavigation extends NavigationApproachPort {
  readonly approachCalls: { pos: Vec3; options: ApproachBlockOptions; ctx: ActionContext }[];
  readonly lineOfSightCalls: { pos: Vec3; ctx: ActionContext }[];
  readonly gotoDropCalls: Vec3[];
  onGotoDrop: ((pos: Vec3) => void) | undefined;
}

function createNavigation(): FakeNavigation {
  const approachCalls: { pos: Vec3; options: ApproachBlockOptions; ctx: ActionContext }[] = [];
  const lineOfSightCalls: { pos: Vec3; ctx: ActionContext }[] = [];
  const gotoDropCalls: Vec3[] = [];
  const navigation: FakeNavigation = {
    approachCalls,
    lineOfSightCalls,
    gotoDropCalls,
    onGotoDrop: undefined,
    approachBlock(
      pos: Vec3,
      options: ApproachBlockOptions,
      ctx: ActionContext,
    ): Promise<ApproachBlockResult | undefined> {
      approachCalls.push({ pos, options, ctx });
      return Promise.resolve({ ok: true });
    },
    withLineOfSightRetry<T>(
      pos: Vec3,
      interact: () => Promise<T>,
      ctx: ActionContext,
    ): Promise<T> {
      lineOfSightCalls.push({ pos, ctx });
      return interact();
    },
    gotoDrop(pos: Vec3, ctx: ActionContext): Promise<unknown> {
      assert.equal(ctx.identity.serverKey, CTX.identity.serverKey);
      gotoDropCalls.push(pos);
      navigation.onGotoDrop?.(pos);
      return Promise.resolve({ ok: true });
    },
  };
  return navigation;
}

interface HarnessOptions {
  chestMemory?: boolean;
  foodChoice?: (request: FoodChoiceRequest) => FoodDecision | null | undefined | Promise<FoodDecision | null | undefined>;
  retryFoodUse?: boolean;
}

interface Harness {
  readonly backend: FakeBackend;
  readonly memory: FakeMemory;
  readonly clock: FakeClock;
  readonly navigation: FakeNavigation;
  readonly waits: number[];
  readonly service: InventoryService;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const backend = createBackend();
  const clock = createClock();
  const memory = createMemory(clock.clock);
  const navigation = createNavigation();
  const waits: number[] = [];
  const wait: SleepPort = {
    sleep(ms: number): Promise<void> {
      waits.push(ms);
      return Promise.resolve();
    },
  };
  const foodChoice = options.foodChoice
    ? { chooseFood: options.foodChoice }
    : undefined;
  const deps: InventoryDeps = {
    backend,
    navigation,
    clock: clock.clock,
    wait,
    ...(options.chestMemory === false ? {} : { chestMemory: memory }),
    ...(foodChoice ? { foodChoice } : {}),
    ...(options.retryFoodUse ? { backendTraits: { retryFoodUse: true } } : {}),
  };
  return {
    backend,
    memory,
    clock,
    navigation,
    waits,
    service: createInventoryService(deps),
  };
}

/* ------------------------------ transfer primitives ------------------------------ */

void test('transferItems uses the smaller remainder and never counts rejected clicks', async () => {
  const backend = createBackend();
  backend.setChestItems('4,64,2', { tuff: 64 });
  backend.openChestForTest('4,64,2');

  const moved = await transferItems(backend, [{ item: 'tuff', count: 63 }], false);
  assert.deepEqual(moved, { tuff: 63 });
  assert.equal(backend.calls.click.length, 3);
  assert.equal(backend.playerCount('tuff'), 63);
  assert.equal(backend.getChestCount('4,64,2', 'tuff'), 64);
  const open = await backend.container();
  assert.ok(open);
  assert.equal(open.open, true);
  assert.equal(open.slots?.find((slot) => slot.isPlayerSlot === false && slot.item?.name === 'tuff')?.item?.count, 1);
  await backend.closeContainer();
  assert.equal(backend.getChestCount('4,64,2', 'tuff'), 1);

  backend.setChestItems('4,64,2', { tuff: 1 });
  backend.setPlayerItems({});
  backend.openChestForTest('4,64,2');
  backend.config.readOnlyClicks = true;
  const rejected = await transferItems(backend, [{ item: 'tuff', count: 1 }], false);
  assert.deepEqual(rejected, {});
  assert.equal(backend.calls.click.length, 4);
  assert.equal(backend.getChestCount('4,64,2', 'tuff'), 1);
});

/* ------------------------------ inventory service actions ------------------------------ */

void test('inventory summary, equip and eat follow legacy equipment/food rules', async () => {
  const harness = createHarness();
  const { backend, service } = harness;
  backend.setPlayerItems({
    diamond_pickaxe: 1,
    iron_pickaxe: 1,
    stone_sword: 1,
    shield: 1,
    iron_helmet: 1,
    diamond_chestplate: 1,
    cooked_beef: 3,
    apple: 2,
    golden_apple: 1,
  });

  const summary = await service.inventory({ action: 'summary' }, CTX);
  assert.equal(summary.ok, true);
  assert.equal(summary.action, 'summary');
  const bestTools = summary.bestTools;
  assert.ok(bestTools);
  assert.equal(bestTools['pickaxe'], 'diamond_pickaxe');
  assert.equal(bestTools['sword'], 'stone_sword');
  assert.equal(bestTools['shovel'], undefined);
  const foods = summary.foods;
  assert.ok(foods);
  assert.deepEqual(foods.map((entry) => entry.name), ['golden_apple', 'cooked_beef', 'apple']);
  const summaryCounts = summary.counts;
  assert.ok(summaryCounts);
  assert.equal(summaryCounts['cooked_beef'], 3);
  const summaryItems = summary.items;
  assert.ok(summaryItems);
  assert.equal(summaryItems.length, 9);
  const defaulted = await service.inventory(undefined, CTX);
  assert.equal(defaulted.action, 'summary');

  const pickaxe = await service.inventory({ action: 'equip', item: 'best_pickaxe' }, CTX);
  assert.equal(pickaxe.item, 'diamond_pickaxe');
  assert.equal(pickaxe.destination, 'hand');
  assert.equal(backend.held.name, 'diamond_pickaxe');
  assert.deepEqual(backend.calls.equip.at(-1), { item: 'diamond_pickaxe', destination: 'hand' });

  const shield = await service.inventory({ action: 'equip', item: 'shield' }, CTX);
  assert.equal(shield.item, 'shield');
  assert.equal(shield.destination, 'offhand');

  const explicit = await service.inventory(
    { action: 'equip', item: 'minecraft:iron_pickaxe', destination: 'offhand' },
    CTX,
  );
  assert.equal(explicit.item, 'iron_pickaxe');
  assert.equal(explicit.destination, 'offhand');

  await expectAgentError(
    service.inventory({ action: 'equip', item: 'best_hoe' }, CTX),
    CODES.ACTION_FAILED,
    /No hoe found in inventory/,
  );
  await expectAgentError(
    service.inventory({ action: 'equip' }, CTX),
    CODES.INVALID_ARGS,
    /equip requires item\/selector/,
  );

  const armor = await service.inventory({ action: 'equip', item: 'best_armor' }, CTX);
  assert.equal(armor.ok, true);
  assert.equal(armor.action, 'equip');
  assert.equal(armor.selector, 'best_armor');
  assert.deepEqual(armor.equipped, [
    { item: 'iron_helmet', destination: 'head' },
    { item: 'diamond_chestplate', destination: 'torso' },
  ]);
  assert.deepEqual(backend.calls.equip.slice(-2), [
    { item: 'iron_helmet', destination: 'head' },
    { item: 'diamond_chestplate', destination: 'torso' },
  ]);

  backend.stateData.health = 20;
  backend.stateData.food = 16;
  const ate = await service.inventory({ action: 'eat' }, CTX);
  assert.equal(ate.ok, true);
  assert.equal(ate.action, 'eat');
  assert.equal(ate.item, 'cooked_beef');
  assert.equal(ate.consumed, 1);
  assert.equal(ate.foodBefore, 16);
  assert.equal(ate.foodAfter, 20);
  assert.equal(ate.healthBefore, 20);
  assert.equal(ate.healthAfter, 20);
  assert.equal(ate.interactionResult, 'consumed');
  assert.equal(backend.playerCount('cooked_beef'), 2);
  assert.deepEqual(harness.waits, [350]);
  assert.deepEqual(backend.calls.interact.at(-1), { action: 'use_item', holdTicks: 38, offhand: false });

  backend.setPlayerItems({ golden_apple: 1, apple: 2 });
  backend.stateData.health = 20;
  backend.stateData.food = 10;
  const normal = await service.inventory({ action: 'eat' }, CTX);
  assert.equal(normal.item, 'apple');
  assert.equal(normal.consumed, 1);

  backend.setPlayerItems({ golden_apple: 1, apple: 2 });
  backend.stateData.health = 8;
  backend.stateData.food = 6;
  const lowHealth = await service.inventory({ action: 'eat' }, CTX);
  assert.equal(lowHealth.ok, true);
  assert.equal(lowHealth.item, 'golden_apple');
  assert.equal(lowHealth.healthBefore, 8);
  assert.equal(lowHealth.foodAfter, 14);

  backend.stateData.health = 20;
  backend.stateData.food = 10;
  await expectAgentError(
    service.inventory({ action: 'eat', item: 'bread' }, CTX),
    CODES.ACTION_FAILED,
    /Food item "bread" not in inventory/,
  );
  backend.setPlayerItems({});
  await expectAgentError(
    service.inventory({ action: 'eat' }, CTX),
    CODES.ACTION_FAILED,
    /No food items found in inventory/,
  );
});

void test('eat honors an injected food preference and retries unchanged use once', async () => {
  const requests: FoodChoiceRequest[] = [];
  const harness = createHarness({
    foodChoice: (request: FoodChoiceRequest): FoodDecision => {
      requests.push(request);
      return { selected: 'apple' };
    },
  });
  const { backend, service } = harness;
  backend.setPlayerItems({ cooked_beef: 2, apple: 2 });
  backend.stateData.health = 20;
  backend.stateData.food = 10;

  const chosen = await service.inventory({ action: 'eat' }, CTX);
  assert.equal(chosen.ok, true);
  assert.equal(chosen.item, 'apple');
  assert.deepEqual(chosen.strategyDecision, { selected: 'apple' });
  assert.equal(requests.length, 1);
  const firstRequest = requests[0];
  assert.ok(firstRequest);
  assert.equal(firstRequest.ctx, CTX);
  assert.deepEqual(firstRequest.candidates, ['cooked_beef', 'apple']);
  assert.equal(backend.playerCount('apple'), 1);

  const retryHarness = createHarness({ retryFoodUse: true });
  retryHarness.backend.setPlayerItems({ cooked_beef: 2 });
  retryHarness.backend.stateData.health = 20;
  retryHarness.backend.stateData.food = 15;
  retryHarness.backend.config.useItemNoOpsRemaining = 1;

  const retried = await retryHarness.service.inventory({ action: 'eat' }, CTX);
  assert.equal(retried.ok, true);
  assert.equal(retried.item, 'cooked_beef');
  assert.equal(retried.consumed, 1);
  assert.equal(retried.foodBefore, 15);
  assert.equal(retried.foodAfter, 20);
  assert.equal(retryHarness.backend.playerCount('cooked_beef'), 1);
  assert.equal(
    retryHarness.backend.calls.interact.filter((call) => call.action === 'use_item').length,
    2,
  );
  assert.deepEqual(retryHarness.waits, [350, 350]);
});

void test('drop drops exact requested counts, caps at stock and loops partial batches', async () => {
  const harness = createHarness();
  const { backend, service } = harness;
  backend.setPlayerItems({ dirt: 100, stone: 40 });

  const exact = await service.inventory({ action: 'drop', item: 'dirt', count: 10 }, CTX);
  assert.equal(exact.ok, true);
  assert.equal(exact.action, 'drop');
  assert.equal(exact.item, 'dirt');
  assert.equal(exact.all, false);
  assert.equal(exact.count, 10);
  assert.equal(exact.requestedCount, 10);
  assert.equal(exact.beforeCount, 100);
  assert.equal(exact.afterCount, 90);
  assert.equal(exact.droppedCount, 10);
  assert.equal(exact.remaining, 0);
  assert.equal(backend.playerCount('dirt'), 90);
  assert.deepEqual(backend.calls.interact[0], { action: 'drop_item', all: false, count: 10 });
  assert.deepEqual(backend.calls.equip[0], { item: 'dirt', destination: 'hand' });

  const oversized = await service.inventory({ action: 'drop', item: 'dirt', count: 500 }, CTX);
  assert.equal(oversized.ok, true);
  assert.equal(oversized.droppedCount, 90);
  assert.equal(oversized.remaining, 410);
  assert.equal(oversized.requestedCount, 500);
  assert.equal(oversized.beforeCount, 90);
  assert.equal(oversized.afterCount, 0);
  assert.equal(backend.playerCount('dirt'), 0);
  assert.deepEqual(backend.calls.interact.at(-1), { action: 'drop_item', all: false, count: 90 });

  const all = await service.inventory({ action: 'drop', item: 'stone' }, CTX);
  assert.equal(all.ok, true);
  assert.equal(all.all, true);
  assert.equal(all.droppedCount, 40);
  assert.equal(all.beforeCount, 40);
  assert.equal(all.afterCount, 0);
  assert.equal(all.requestedCount, 40);
  assert.equal(all.remaining, 0);
  assert.deepEqual(backend.calls.interact.at(-1), { action: 'drop_item', all: true });
  assert.equal(backend.playerCount('stone'), 0);

  const partialHarness = createHarness();
  partialHarness.backend.setPlayerItems({ dirt: 25 });
  partialHarness.backend.config.maxDropPerCall = 10;
  const partial = await partialHarness.service.inventory(
    { action: 'drop', item: 'dirt', count: 25 },
    CTX,
  );
  assert.equal(partial.ok, true);
  assert.equal(partial.droppedCount, 25);
  assert.equal(partial.afterCount, 0);
  assert.equal(partial.remaining, 0);
  assert.equal(partialHarness.backend.playerCount('dirt'), 0);
  const counts = partialHarness.backend.calls.interact.map((call) => (
    call.action === 'drop_item' ? call.count : undefined
  ));
  assert.deepEqual(counts, [25, 15, 5]);

  const rejectedHarness = createHarness();
  rejectedHarness.backend.setPlayerItems({ dirt: 5 });
  rejectedHarness.backend.config.rejectDrop = true;
  const rejected = await rejectedHarness.service.inventory(
    { action: 'drop', item: 'dirt', count: 5 },
    CTX,
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.droppedCount, 0);
  assert.equal(rejected.beforeCount, 5);
  assert.equal(rejected.afterCount, 5);
  assert.equal(rejectedHarness.backend.playerCount('dirt'), 5);
  assert.equal(rejectedHarness.backend.calls.interact.length, 1);

  await expectAgentError(
    service.inventory({ action: 'drop', item: 'obsidian' }, CTX),
    CODES.ACTION_FAILED,
    /Item "obsidian" is not in the inventory/,
  );
  await expectAgentError(
    service.inventory({ action: 'drop' }, CTX),
    CODES.INVALID_ARGS,
    /drop requires item/,
  );
  await expectAgentError(
    service.inventory({ action: 'teleport' }, CTX),
    CODES.INVALID_ARGS,
    /Unknown inventory action "teleport"/,
  );
});

void test('collect walks to nearby drops and reports inventory deltas', async () => {
  const harness = createHarness();
  const { backend, navigation, service } = harness;
  backend.setPlayerItems({});
  backend.entities.push(
    { id: 7, name: 'item', itemName: 'iron_ingot', itemCount: 2, position: { x: 2, y: 64, z: 0 } },
    { id: 8, name: 'zombie' },
    { id: 9, name: 'item', itemName: 'apple', position: null },
  );
  const walked: Vec3[] = [];
  navigation.onGotoDrop = (pos: Vec3): void => {
    walked.push(pos);
    backend.addPlayerItem('iron_ingot', 2);
  };

  const result = await service.inventory({ action: 'collect', radius: 10, max: 5 }, CTX);
  assert.equal(result.ok, true);
  assert.equal(result.action, 'collect');
  assert.equal(result.dropsFound, 2);
  assert.equal(result.visited, 1);
  assert.deepEqual(result.collected, { iron_ingot: 2 });
  assert.deepEqual(walked, [{ x: 2, y: 64, z: 0 }]);
  assert.deepEqual(navigation.gotoDropCalls, [{ x: 2, y: 64, z: 0 }]);
  const attempts = result.attempts;
  assert.ok(attempts);
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0], {
    id: 7,
    itemName: 'iron_ingot',
    itemCount: 2,
    position: { x: 2, y: 64, z: 0 },
  });
  assert.equal(result.inventory?.counts?.['iron_ingot'], 2);
  assert.deepEqual(backend.calls.observe[0], {
    includeBlocks: false,
    includeInventory: false,
    includeEntities: true,
    entityRadius: 10,
    chatLimit: 0,
  });
  assert.deepEqual(harness.waits, [150]);
});

/* ------------------------------ container actions ------------------------------ */

void test('container inspect records chest slots, scan reports ages and search totals', async () => {
  const harness = createHarness();
  const { backend, memory, clock, navigation, service } = harness;
  backend.stateData.position = { x: 0.5, y: 64, z: 0.5 };
  backend.setPlayerItems({ dirt: 5 });
  backend.setChestItems('4,64,2', { torch: 3, oak_planks: 16 });
  backend.setChestItems('8,64,0', { torch: 2 });
  backend.findBlocksList.push(
    { x: 4, y: 64, z: 2, name: 'chest', distance: 4.47 },
    { x: 8, y: 64, z: 0, name: 'barrel', distance: 8 },
  );

  const inspected = await service.container({ action: 'inspect', radius: 24, limit: 4 }, CTX);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.action, 'inspect');
  assert.equal(inspected.inspectedCount, 2);
  assert.deepEqual(inspected.errors, []);
  assert.equal(memory.records.length, 2);
  const firstRecord = memory.records[0];
  assert.ok(firstRecord);
  assert.equal(firstRecord.serverKey, 'test-server');
  assert.equal(firstRecord.dimension, 'overworld');
  assert.equal(firstRecord.worldId, 'world-1');
  assert.deepEqual(firstRecord.pos, { x: 4, y: 64, z: 2 });
  assert.equal(firstRecord.block, 'chest');
  assert.equal(firstRecord.title, 'Chest');
  assert.deepEqual(firstRecord.items, [
    { slot: 0, name: 'torch', count: 3 },
    { slot: 1, name: 'oak_planks', count: 16 },
  ]);
  assert.equal(firstRecord.items.some((item) => item.name === 'dirt'), false);
  assert.equal(navigation.approachCalls.length, 2);
  const firstApproach = navigation.approachCalls[0];
  assert.ok(firstApproach);
  assert.equal(firstApproach.options.reach, 3.8);
  assert.equal(firstApproach.options.timeoutMs, 45000);
  assert.equal(navigation.lineOfSightCalls.length, 2);
  assert.equal(backend.calls.closeContainer >= 4, true);
  const openCalls = backend.calls.interact.filter((call) => call.action === 'use_block');
  assert.equal(openCalls.length, 2);
  assert.deepEqual(backend.calls.observe.length, 0);

  clock.advance(5000);
  backend.findBlocksList.push({ x: 12, y: 64, z: 0, name: 'shulker_box', distance: 12 });
  const scanned = await service.container({ action: 'scan', radius: 24 }, CTX);
  assert.equal(scanned.ok, true);
  assert.equal(scanned.action, 'scan');
  assert.equal(scanned.radius, 24);
  assert.equal(scanned.total, 3);
  assert.equal(scanned.indexedCount, 2);
  assert.equal(scanned.unindexedCount, 1);
  const entries = scanned.containers ?? [];
  const firstEntry = entries[0];
  const secondEntry = entries[1];
  const thirdEntry = entries[2];
  assert.ok(firstEntry);
  assert.ok(secondEntry);
  assert.ok(thirdEntry);
  assert.equal(firstEntry.indexed, true);
  assert.equal(firstEntry.block, 'chest');
  assert.equal(firstEntry.ageMs, 5000);
  assert.equal(firstEntry.lastInspectedAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(firstEntry.counts, { torch: 3, oak_planks: 16 });
  assert.equal(firstEntry.totalItems, 19);
  assert.equal(secondEntry.indexed, true);
  assert.deepEqual(secondEntry.counts, { torch: 2 });
  assert.equal(thirdEntry.indexed, false);
  assert.equal(thirdEntry.ageMs, null);
  assert.equal(thirdEntry.lastInspectedAt, null);
  assert.equal(thirdEntry.counts, null);
  assert.equal(thirdEntry.totalItems, null);

  backend.setPlayerItems({ torch: 5, dirt: 1 });
  const searched = await service.container({ action: 'search', items: ['torch', 'diamond'] }, CTX);
  assert.equal(searched.ok, true);
  assert.equal(searched.action, 'search');
  const results = searched.results;
  assert.ok(results);
  const torchResult = results['torch'];
  const diamondResult = results['diamond'];
  assert.ok(torchResult);
  assert.ok(diamondResult);
  assert.equal(torchResult.inInventory, 5);
  assert.equal(torchResult.inContainers, 5);
  assert.equal(torchResult.total, 10);
  assert.equal(torchResult.containers.length, 2);
  assert.equal(diamondResult.inInventory, 0);
  assert.equal(diamondResult.total, 0);
  assert.deepEqual(diamondResult.containers, []);
  const findCall = memory.findCalls[0];
  assert.ok(findCall);
  assert.equal(findCall.serverKey, 'test-server');
  assert.equal(findCall.worldId, 'world-1');
  assert.deepEqual(findCall.origin, { x: 0, y: 64, z: 0 });
  assert.equal(findCall.radius, 24);

  await expectAgentError(
    service.container({ action: 'search' }, CTX),
    CODES.INVALID_ARGS,
    /search requires item or items\[\]/,
  );
  await expectAgentError(
    service.container({ action: 'brew' }, CTX),
    CODES.INVALID_ARGS,
    /Unknown container action "brew"/,
  );
});

void test('container withdraw selects remembered chests, moves requested stacks and refreshes memory', async () => {
  const harness = createHarness();
  const { backend, memory, service } = harness;
  backend.stateData.position = { x: 0.5, y: 64, z: 0.5 };
  backend.setChestItems('4,64,2', { tuff: 64, cobblestone: 32 });
  backend.findBlocksList.push({ x: 4, y: 64, z: 2, name: 'chest', distance: 4.47 });

  const explicit = await service.container(
    { action: 'withdraw', x: 4, y: 64, z: 2, item: 'tuff', count: 63 },
    CTX,
  );
  assert.equal(explicit.ok, true);
  assert.equal(explicit.action, 'withdraw');
  assert.deepEqual(explicit.pos, { x: 4, y: 64, z: 2 });
  assert.deepEqual(explicit.requested, [{ item: 'tuff', count: 63 }]);
  assert.deepEqual(explicit.withdrawn, { tuff: 63 });
  assert.deepEqual(explicit.takenClicks, { tuff: 63 });
  assert.equal(explicit.inventory?.counts?.['tuff'], 63);
  assert.equal(backend.playerCount('tuff'), 63);
  assert.equal(backend.calls.click.length, 3);
  assert.equal(memory.records.length, 2);
  assert.deepEqual(memory.records[0]?.items, [
    { slot: 0, name: 'tuff', count: 64 },
    { slot: 1, name: 'cobblestone', count: 32 },
  ]);
  assert.deepEqual(memory.records[1]?.items, [
    { slot: 0, name: 'tuff', count: 1 },
    { slot: 1, name: 'cobblestone', count: 32 },
  ]);
  const containerAfter = await backend.container();
  assert.ok(containerAfter);
  assert.equal(containerAfter.open, false);

  const remembered = await service.container({ action: 'withdraw', item: 'tuff' }, CTX);
  assert.equal(remembered.ok, true);
  assert.deepEqual(remembered.pos, { x: 4, y: 64, z: 2 });
  assert.deepEqual(remembered.requested, [{ item: 'tuff', count: 1 }]);
  assert.deepEqual(remembered.withdrawn, { tuff: 1 });
  assert.deepEqual(remembered.takenClicks, { tuff: 1 });
  assert.equal(remembered.inventory?.counts?.['tuff'], 64);
  assert.equal(backend.playerCount('tuff'), 64);
  assert.equal(backend.calls.click.length, 4);
  assert.equal(memory.records.length, 4);
  assert.deepEqual(memory.records[2]?.items, [
    { slot: 0, name: 'tuff', count: 1 },
    { slot: 1, name: 'cobblestone', count: 32 },
  ]);
  assert.deepEqual(memory.records[3]?.items, [
    { slot: 1, name: 'cobblestone', count: 32 },
  ]);

  const beforeInteractions = backend.calls.interact.length;
  await expectAgentError(
    service.container({ action: 'withdraw', item: 'diamond' }, CTX),
    CODES.ACTION_FAILED,
    /No known nearby container contains "diamond"/,
  );
  assert.equal(backend.calls.interact.length, beforeInteractions);
  await expectAgentError(
    service.container({ action: 'withdraw' }, CTX),
    CODES.INVALID_ARGS,
    /withdraw requires item/,
  );
});

void test('container deposit moves explicit items and supports allExcept', async () => {
  const harness = createHarness();
  const { backend, memory, service } = harness;
  backend.stateData.position = { x: 0.5, y: 64, z: 0.5 };
  backend.setChestItems('4,64,2', { cobblestone: 32 });
  backend.setPlayerItems({ tuff: 64 });
  backend.findBlocksList.push({ x: 4, y: 64, z: 2, name: 'chest', distance: 4.47 });

  const explicit = await service.container(
    { action: 'deposit', x: 4, y: 64, z: 2, items: [{ item: 'tuff', count: 10 }] },
    CTX,
  );
  assert.equal(explicit.ok, true);
  assert.equal(explicit.action, 'deposit');
  assert.deepEqual(explicit.pos, { x: 4, y: 64, z: 2 });
  assert.deepEqual(explicit.deposited, { tuff: 10 });
  assert.equal(explicit.inventory?.counts?.['tuff'], 54);
  assert.equal(backend.playerCount('tuff'), 54);
  assert.equal(memory.records.length, 2);
  assert.deepEqual(memory.records[0]?.items, [
    { slot: 0, name: 'cobblestone', count: 32 },
  ]);
  assert.deepEqual(memory.records[1]?.items, [
    { slot: 0, name: 'cobblestone', count: 32 },
    { slot: 1, name: 'tuff', count: 10 },
  ]);
  const view = await backend.container();
  assert.ok(view);
  assert.equal(view.open, false);

  const allHarness = createHarness();
  const allBackend = allHarness.backend;
  allBackend.setPlayerItems({ dirt: 7, torch: 4, cooked_beef: 2 });
  allBackend.setChestItems('4,64,2', {});
  allBackend.findBlocksList.push({ x: 4, y: 64, z: 2, name: 'chest', distance: 4.47 });
  const all = await allHarness.service.container(
    { action: 'deposit', radius: 8, allExcept: ['minecraft:dirt'] },
    CTX,
  );
  assert.equal(all.ok, true);
  assert.deepEqual(all.deposited, { torch: 4, cooked_beef: 2 });
  const allInventory = all.inventory;
  assert.ok(allInventory);
  const allCounts = allInventory.counts;
  assert.ok(allCounts);
  assert.equal(allCounts['dirt'], 7);
  assert.equal(allCounts['torch'], undefined);
  assert.equal(allCounts['cooked_beef'], undefined);
  assert.equal(allBackend.getChestCount('4,64,2', 'torch'), 4);
  assert.equal(allBackend.getChestCount('4,64,2', 'cooked_beef'), 2);
  assert.equal(allBackend.getChestCount('4,64,2', 'dirt'), 0);
  assert.equal(allHarness.memory.records.length, 2);
  assert.deepEqual(allHarness.memory.records[1]?.items, [
    { slot: 0, name: 'torch', count: 4 },
    { slot: 1, name: 'cooked_beef', count: 2 },
  ]);

  const emptyHarness = createHarness();
  await expectAgentError(
    emptyHarness.service.container({ action: 'deposit', radius: 8 }, CTX),
    CODES.ACTION_FAILED,
    /No container found within 8 blocks/,
  );
});

void test('openContainerAt explains lid blockage and supports non-lid containers', async () => {
  const harness = createHarness();
  const { backend, navigation, service } = harness;
  backend.setChestItems('4,64,2', {});
  backend.nonOpeningKeys.add('4,64,2');
  backend.blockMap.set('4,65,2', { name: 'oak_planks', isAir: false, boundingBox: 'block' });

  const blockedError = await expectAgentError(
    service.openContainerAt({ x: 4, y: 64, z: 2 }, { block: 'chest', timeoutMs: 1234 }, CTX),
    CODES.ACTION_FAILED,
    /Container at \(4,64,2\) is blocked above by oak_planks/,
  );
  const blockedDetails = blockedError.details;
  assert.ok(isRecord(blockedDetails));
  assert.equal(blockedDetails['reason'], 'CONTAINER_BLOCKED_ABOVE');
  assert.equal(blockedDetails['pos'] !== undefined, true);
  assert.equal(Array.isArray(blockedDetails['blockersAbove']), true);
  assert.equal(navigation.approachCalls[0]?.options.timeoutMs, 1234);
  assert.equal(navigation.lineOfSightCalls.length, 1);

  backend.nonOpeningKeys.add('6,64,0');
  backend.knownBlockNames.set('6,64,0', 'barrel');
  backend.blockMap.set('6,65,0', { name: 'oak_planks', isAir: false, boundingBox: 'block' });
  const barrelError = await expectAgentError(
    service.openContainerAt({ x: 6, y: 64, z: 0 }, { block: 'barrel' }, CTX),
    CODES.ACTION_FAILED,
    /Container at \(6,64,0\) did not open \(block=barrel\)/,
  );
  const barrelDetails = barrelError.details;
  assert.ok(isRecord(barrelDetails));
  assert.equal(barrelDetails['reason'], 'CONTAINER_NOT_OPENED');
  assert.equal('blockersAbove' in barrelDetails, false);

  backend.nonOpeningKeys.delete('6,64,0');
  backend.knownBlockNames.set('6,64,0', 'barrel');
  const opened = await service.openContainerAt({ x: 6, y: 64, z: 0 }, { block: 'barrel' }, CTX);
  assert.equal(opened.cont.open, true);
  assert.ok(opened.recorded);
  assert.equal(harness.memory.records.length, 1);
  assert.equal(harness.memory.records[0]?.block, 'barrel');
  await backend.closeContainer();

  backend.knownBlockNames.set('4,64,2', 'chest');
  backend.nonOpeningKeys.add('4,64,2');
  const inspected = await service.container({ action: 'inspect', x: 4, y: 64, z: 2 }, CTX);
  assert.equal(inspected.ok, false);
  assert.equal(inspected.inspectedCount, 0);
  const inspectedErrors = inspected.errors;
  assert.ok(inspectedErrors);
  assert.equal(inspectedErrors.length, 1);
  assert.match(inspectedErrors[0]?.error ?? '', /blocked above by oak_planks/);
});

void test('ActionContext cancellation, deadlines and optional chest memory remain explicit', async () => {
  const harness = createHarness({ chestMemory: false });
  const { backend, service } = harness;
  backend.findBlocksList.push({ x: 4, y: 64, z: 2, name: 'chest', distance: 4.47 });
  backend.setChestItems('4,64,2', { torch: 2 });

  const aborted: ActionContext = { ...CTX, signal: AbortSignal.abort() };
  await expectAgentError(
    service.inventory({ action: 'summary' }, aborted),
    CODES.CANCELLED,
    /cancelled/,
  );
  const expired: ActionContext = { ...CTX, deadlineMs: 1 };
  await expectAgentError(
    service.container({ action: 'scan' }, expired),
    CODES.TIMEOUT,
    /deadline/,
  );

  const scanned = await service.container({ action: 'scan', radius: 24 }, CTX);
  assert.equal(scanned.total, 1);
  assert.equal(scanned.indexedCount, 0);
  assert.equal(scanned.unindexedCount, 1);
  const offlineEntry = scanned.containers?.[0];
  assert.ok(offlineEntry);
  assert.equal(offlineEntry.indexed, false);
  assert.equal(offlineEntry.counts, null);

  const searched = await service.container({ action: 'search', item: 'torch' }, CTX);
  const searchResults = searched.results;
  assert.ok(searchResults);
  const torchSearch = searchResults['torch'];
  assert.ok(torchSearch);
  assert.equal(torchSearch.inInventory, 0);
  assert.equal(torchSearch.inContainers, 0);

  await expectAgentError(
    service.container({ action: 'withdraw', item: 'torch' }, CTX),
    CODES.ACTION_FAILED,
    /No known nearby container contains "torch"/,
  );

  const inspected = await service.container({ action: 'inspect', limit: 1 }, CTX);
  assert.equal(inspected.inspectedCount, 1);
  assert.deepEqual(inspected.inspected, [null]);
});
