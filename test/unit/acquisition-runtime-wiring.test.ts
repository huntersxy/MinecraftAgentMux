import test from 'node:test';
import assert from 'node:assert/strict';

import type { ActionContext, ClockPort, SessionIdentity } from '../../src/ports/index.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import { createSearchService } from '../../src/modules/acquisition/index.ts';
import type { GotoArgs, NavigationTaskResult } from '../../src/modules/navigation/index.ts';
import type {
  AtlasRepository,
  ContainerItemIndexRecord,
  ContainerItemSearchQuery,
} from '../../src/modules/perception/index.ts';
import {
  createAcquisitionRuntimeServices,
  type AcquisitionNavigationPort,
  type AcquisitionRuntimeServices,
} from '../../src/runtime/backends/acquisition-runtime-adapter.ts';
import type { RawBackendArgs } from '../../src/runtime/backends/index.ts';
import { createSessionRuntime, type SessionNavigationOverride } from '../../src/app/session-runtime.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';

/* -------------------------------------------------------------------------- */
/* Small helpers / clocks                                                     */
/* -------------------------------------------------------------------------- */

const NOW_MS = Date.UTC(2026, 11, 24, 12, 0, 0);

const IDENTITY: SessionIdentity = Object.freeze({
  serverKey: 'acq-test',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'minecraft:overworld',
  worldId: 'acq',
});

class TestClock implements ClockPort {
  private now: number;

  constructor(start = NOW_MS) {
    this.now = start;
  }

  nowMs(): number {
    return this.now;
  }

  nowIso(): string {
    return new Date(this.now).toISOString();
  }

  advance(ms: number): void {
    this.now += ms;
  }
}

function ctxOf(overrides: Partial<ActionContext> = {}): ActionContext {
  return { identity: IDENTITY, ...overrides };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value), 'expected object');
  return value as Record<string, unknown>;
}

function recordOf(value: unknown): Record<string, unknown> {
  return asRecord(value);
}

/* -------------------------------------------------------------------------- */
/* Fake raw backend: real inventory / container slot simulation               */
/* -------------------------------------------------------------------------- */

interface ItemStack {
  name: string;
  count: number;
}

interface BlockRef {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
}

interface RecordedCall {
  readonly method: string;
  readonly args: unknown;
}

interface CraftDef {
  readonly ingredient: string;
  readonly ingredientCount: number;
  readonly resultCount: number;
}

function stack(name: string, count: number): ItemStack {
  return { name, count };
}

function posKey(x: number, y: number, z: number): string {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

class FakeRawBackend {
  readonly calls: RecordedCall[] = [];
  private readonly player: (ItemStack | null)[] = Array.from({ length: 36 }, () => null);
  private readonly containers = new Map<string, (ItemStack | null)[]>();
  private readonly blocks: BlockRef[] = [];
  private readonly craftDefs = new Map<string, CraftDef>();
  private openKey: string | null = null;
  private windowIdValue: number | null = null;
  private nextWindowId = 10;
  private cursor: ItemStack | null = null;

  constructor() {
    this.craftDefs.set('oak_planks', { ingredient: 'oak_log', ingredientCount: 1, resultCount: 4 });
  }

  private record(method: string, args?: unknown): void {
    this.calls.push({ method, args });
  }

  callsOf(method: string): readonly unknown[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.args);
  }

  lastArgs(method: string): Record<string, unknown> {
    const values = this.callsOf(method);
    const last = values.at(-1);
    assert.ok(last !== undefined, `expected ${method} to be called`);
    return asRecord(last);
  }

  addItem(name: string, count: number): void {
    for (const slot of this.player) {
      if (slot?.name === name) {
        slot.count += count;
        return;
      }
    }
    const index = this.player.findIndex((slot) => slot === null);
    assert.ok(index >= 0, 'fake player inventory is full');
    this.player[index] = stack(name, count);
  }

  inventoryCount(name: string): number {
    let total = 0;
    for (const slot of this.player) {
      if (slot?.name === name) total += slot.count;
    }
    return total;
  }

  addBlock(x: number, y: number, z: number, name: string): void {
    this.blocks.push({ x, y, z, name });
  }

  addContainer(x: number, y: number, z: number, name: string, size: number): void {
    this.addBlock(x, y, z, name);
    this.containers.set(posKey(x, y, z), Array.from({ length: size }, () => null));
  }

  setContainerSlot(x: number, y: number, z: number, index: number, value: ItemStack | null): void {
    const slots = this.containers.get(posKey(x, y, z));
    assert.ok(slots !== undefined, 'fake container must exist');
    slots[index] = value;
  }

  containerSlot(x: number, y: number, z: number, index: number): ItemStack | null {
    const slots = this.containers.get(posKey(x, y, z));
    assert.ok(slots !== undefined, 'fake container must exist');
    return slots[index] ?? null;
  }

  isOpen(): boolean {
    return this.openKey !== null;
  }

  private activeSlots(): (ItemStack | null)[] {
    if (this.openKey === null) return [];
    return this.containers.get(this.openKey) ?? [];
  }

  private snapshotSlots(): Record<string, unknown>[] {
    const containerSlots = this.activeSlots();
    const out: Record<string, unknown>[] = [];
    for (let index = 0; index < containerSlots.length; index += 1) {
      const cell = containerSlots[index] ?? null;
      out.push({
        index,
        isPlayerSlot: false,
        ...(cell !== null ? { item: { name: cell.name, count: cell.count } } : { empty: true }),
      });
    }
    for (let index = 0; index < this.player.length; index += 1) {
      const cell = this.player[index] ?? null;
      out.push({
        index: containerSlots.length + index,
        isPlayerSlot: true,
        ...(cell !== null ? { item: { name: cell.name, count: cell.count } } : { empty: true }),
      });
    }
    return out;
  }

  private readCell(slotIndex: number): { readonly cell: ItemStack | null; readonly set: (value: ItemStack | null) => void } {
    const containerSlots = this.activeSlots();
    if (slotIndex < containerSlots.length) {
      return {
        cell: containerSlots[slotIndex] ?? null,
        set: (value: ItemStack | null): void => {
          containerSlots[slotIndex] = value;
        },
      };
    }
    const playerIndex = slotIndex - containerSlots.length;
    return {
      cell: this.player[playerIndex] ?? null,
      set: (value: ItemStack | null): void => {
        this.player[playerIndex] = value;
      },
    };
  }

  private moveToOtherSide(slotIndex: number): void {
    const ref = this.readCell(slotIndex);
    const item = ref.cell;
    if (item === null) return;
    const containerSlots = this.activeSlots();
    const target = slotIndex < containerSlots.length ? this.player : containerSlots;
    const emptyIndex = target.findIndex((cell) => cell === null);
    if (emptyIndex < 0) return;
    target[emptyIndex] = { name: item.name, count: item.count };
    ref.set(null);
  }

  private clickLeft(slotIndex: number): void {
    const ref = this.readCell(slotIndex);
    const cell = ref.cell;
    if (this.cursor === null) {
      this.cursor = cell;
      ref.set(null);
      return;
    }
    if (cell === null) {
      ref.set(this.cursor);
      this.cursor = null;
      return;
    }
    if (cell.name === this.cursor.name) {
      cell.count += this.cursor.count;
      this.cursor = null;
      return;
    }
    ref.set(this.cursor);
    this.cursor = cell;
  }

  private clickRight(slotIndex: number): void {
    const ref = this.readCell(slotIndex);
    const cell = ref.cell;
    if (this.cursor === null) {
      if (cell === null) return;
      const take = Math.max(1, Math.ceil(cell.count / 2));
      this.cursor = { name: cell.name, count: take };
      cell.count -= take;
      if (cell.count <= 0) ref.set(null);
      return;
    }
    if (cell === null) {
      ref.set({ name: this.cursor.name, count: 1 });
    } else if (cell.name === this.cursor.name) {
      cell.count += 1;
    } else {
      return;
    }
    this.cursor.count -= 1;
    if (this.cursor.count <= 0) this.cursor = null;
  }

  /* ------------------------------- raw API ------------------------------- */

  state(): unknown {
    this.record('state');
    return {
      ok: true,
      position: { x: 0.5, y: 64, z: 0.5 },
      blockPosition: { x: 0, y: 64, z: 0 },
      dimension: 'minecraft:overworld',
      inWorld: true,
      health: 20,
      food: 20,
    };
  }

  inventory(): unknown {
    this.record('inventory');
    const items: Record<string, unknown>[] = [];
    const counts: Record<string, number> = {};
    let emptySlots = 0;
    for (let index = 0; index < this.player.length; index += 1) {
      const cell = this.player[index] ?? null;
      if (cell === null) {
        emptySlots += 1;
        continue;
      }
      items.push({ name: cell.name, count: cell.count, slot: index });
      counts[cell.name] = (counts[cell.name] ?? 0) + cell.count;
    }
    return { ok: true, items, counts, emptySlots };
  }

  recipes(args: RawBackendArgs): unknown {
    this.record('recipes', args);
    const item = typeof args['item'] === 'string' ? args['item'] : '';
    if (item === 'oak_planks') {
      return {
        ok: true,
        crafting: [{
          id: 'oak_planks',
          result: 'oak_planks',
          resultCount: 4,
          station: null,
          processing: false,
          requiresTable: false,
          ingredients: [{ choices: ['oak_log'], count: 1 }],
        }],
        smelting: [],
      };
    }
    if (item === 'iron_ingot') {
      return {
        ok: true,
        crafting: [],
        smelting: [{
          id: 'iron_ingot',
          inputs: ['raw_iron'],
          result: 'iron_ingot',
          resultCount: 1,
          station: 'furnace',
        }],
      };
    }
    return { ok: true, crafting: [], smelting: [] };
  }

  findBlocks(args: RawBackendArgs): unknown {
    this.record('findBlocks', args);
    const rawBlocks = args['blocks'];
    const names = Array.isArray(rawBlocks) ? rawBlocks.filter((name): name is string => typeof name === 'string') : [];
    const radius = typeof args['radius'] === 'number' ? args['radius'] : 24;
    const maxCount = typeof args['maxCount'] === 'number' ? args['maxCount'] : 32;
    const origin = { x: 0.5, y: 64, z: 0.5 };
    const found = this.blocks
      .filter((block) => names.includes(block.name))
      .map((block) => ({
        ...block,
        distance: Math.round(Math.hypot(block.x + 0.5 - origin.x, block.y - origin.y, block.z + 0.5 - origin.z) * 100) / 100,
      }))
      .filter((block) => block.distance <= radius + 0.5)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, maxCount);
    return { ok: true, blocks: found };
  }

  blocksAt(args: RawBackendArgs): unknown {
    this.record('blocksAt', args);
    const positions = Array.isArray(args['positions']) ? args['positions'] : [];
    const out: Record<string, unknown>[] = [];
    for (const raw of positions) {
      if (typeof raw !== 'object' || raw === null) continue;
      const pos = asRecord(raw);
      const x = Number(pos['x']);
      const y = Number(pos['y']);
      const z = Number(pos['z']);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      const block = this.blocks.find((entry) => entry.x === Math.floor(x) && entry.y === Math.floor(y) && entry.z === Math.floor(z));
      out.push({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), name: block?.name ?? 'air', isAir: block === undefined, loaded: true });
    }
    return { ok: true, blocks: out };
  }

  interact(args: RawBackendArgs): unknown {
    this.record('interact', args);
    if (args['action'] === 'use_block') {
      const x = Math.floor(Number(args['x']));
      const y = Math.floor(Number(args['y']));
      const z = Math.floor(Number(args['z']));
      const key = posKey(x, y, z);
      const block = this.blocks.find((entry) => entry.x === x && entry.y === y && entry.z === z);
      if (this.containers.has(key)) {
        this.openKey = key;
        this.windowIdValue = this.nextWindowId;
        this.nextWindowId += 1;
        this.cursor = null;
      }
      return { ok: true, block: block?.name ?? 'stone' };
    }
    return { ok: true, action: args['action'] ?? null };
  }

  closeContainer(): unknown {
    this.record('closeContainer');
    this.openKey = null;
    this.windowIdValue = null;
    this.cursor = null;
    return { ok: true, closed: true };
  }

  container(): unknown {
    this.record('container');
    if (this.openKey === null) return { ok: true, open: false, slots: [] };
    return {
      ok: true,
      open: true,
      windowId: this.windowIdValue,
      title: 'Fake Container',
      slots: this.snapshotSlots(),
      carried: this.cursor === null ? null : { name: this.cursor.name, count: this.cursor.count },
    };
  }

  click(args: RawBackendArgs): unknown {
    this.record('click', args);
    if (this.openKey === null) throw new AgentError(CODES.ACTION_FAILED, 'No container window is open');
    const slot = Number(args['slot']);
    const rawMode = args['mode'];
    const mode = typeof rawMode === 'string' ? rawMode : 'left';
    if (!Number.isInteger(slot) || slot < 0) throw new AgentError(CODES.INVALID_ARGS, 'slot is required');
    if (mode === 'quick_move') this.moveToOtherSide(slot);
    else if (mode === 'right') this.clickRight(slot);
    else this.clickLeft(slot);
    return { ok: true, clicked: true, slot, mode };
  }

  craftAtMenu(args: RawBackendArgs): unknown {
    this.record('craftAtMenu', args);
    const item = typeof args['item'] === 'string' ? args['item'] : '';
    const count = typeof args['count'] === 'number' ? Math.max(1, Math.floor(args['count'])) : 1;
    const def = this.craftDefs.get(item);
    if (def === undefined) throw new AgentError(CODES.ACTION_FAILED, `No fake recipe for ${item}`);
    const needed = def.ingredientCount * count;
    if (this.inventoryCount(def.ingredient) < needed) {
      throw new AgentError(CODES.ACTION_FAILED, `Missing ${def.ingredient}`);
    }
    let remaining = needed;
    for (let index = 0; index < this.player.length && remaining > 0; index += 1) {
      const cell = this.player[index] ?? null;
      if (cell?.name !== def.ingredient) continue;
      const take = Math.min(cell.count, remaining);
      cell.count -= take;
      remaining -= take;
      if (cell.count <= 0) this.player[index] = null;
    }
    this.addItem(item, def.resultCount * count);
    return { ok: true, craftOperations: count, crafted: def.resultCount * count };
  }

  look(): unknown {
    this.record('look');
    return { ok: true };
  }
}

/* -------------------------------------------------------------------------- */
/* Fake atlas index / navigation                                              */
/* -------------------------------------------------------------------------- */

class FakeAtlasIndex {
  readonly records = new Map<string, ContainerItemIndexRecord>();
  readonly upsertCalls: unknown[] = [];

  private key(scopeKey: string, itemId: string, containerPosKey: string): string {
    return `${scopeKey}\u0000${itemId}\u0000${containerPosKey}`;
  }

  upsertContainerItems(records: readonly ContainerItemIndexRecord[]): Promise<void> {
    this.upsertCalls.push(records);
    for (const record of records) {
      const key = this.key(record.scopeKey, record.itemId, record.containerPosKey);
      this.records.set(key, { ...record });
    }
    return Promise.resolve();
  }

  searchContainerItems(query?: ContainerItemSearchQuery): Promise<ContainerItemIndexRecord[]> {
    const scopeKey = query?.scopeKey ?? '';
    const itemId = query?.itemId ?? '';
    const minCount = query?.minCount ?? 1;
    const out = [...this.records.values()].filter((record) =>
      record.scopeKey === scopeKey
      && record.itemId === itemId
      && record.count >= minCount,
    );
    return Promise.resolve(out.map((record) => ({ ...record })));
  }

  deleteContainerItem(scopeKey: string, itemId: string, containerPosKey: string): Promise<boolean> {
    return Promise.resolve(this.records.delete(this.key(scopeKey, itemId, containerPosKey)));
  }

  countOf(itemId: string): number {
    let total = 0;
    for (const record of this.records.values()) {
      if (record.itemId === itemId) total += record.count;
    }
    return total;
  }
}

interface FakeNavigationHandle {
  readonly service: AcquisitionNavigationPort;
  readonly gotoArgs: GotoArgs[];
  setFailure(fail: boolean): void;
}

function createFakeNavigation(): FakeNavigationHandle {
  const gotoArgs: GotoArgs[] = [];
  let failed = false;
  const result = (ok: boolean): NavigationTaskResult => ({
    ok,
    action: 'goto',
    state: ok ? 'completed' : 'failed',
    running: false,
    engine: 'fake-navigation',
    startedAt: NOW_MS,
    elapsedMs: 1,
    deadlineMs: NOW_MS + 60_000,
    ...(ok ? { arrived: true } : { reason: 'NO_PATH', message: 'no path to target' }),
  });
  const service: AcquisitionNavigationPort = {
    goto(args: GotoArgs): Promise<NavigationTaskResult> {
      gotoArgs.push(args);
      return Promise.resolve(result(!failed));
    },
  };
  return {
    service,
    gotoArgs,
    setFailure(value: boolean): void {
      failed = value;
    },
  };
}

function createServices(
  backend: FakeRawBackend,
  overrides: {
    readonly navigation?: AcquisitionNavigationPort | null;
    readonly atlas?: FakeAtlasIndex | null;
    readonly isContainerProtected?: (position: { x: number; y: number; z: number }, ctx: ActionContext) => boolean | Promise<boolean>;
    readonly openContainerTimeoutMs?: number;
    readonly pollIntervalMs?: number;
    readonly wait?: (ms: number) => Promise<void>;
  } = {},
): AcquisitionRuntimeServices {
  return createAcquisitionRuntimeServices({
    backend,
    clock: new TestClock(),
    navigation: overrides.navigation ?? null,
    ...(overrides.atlas !== undefined && overrides.atlas !== null ? { atlas: overrides.atlas } : {}),
    ...(overrides.isContainerProtected !== undefined ? { isContainerProtected: overrides.isContainerProtected } : {}),
    ...(overrides.openContainerTimeoutMs !== undefined ? { openContainerTimeoutMs: overrides.openContainerTimeoutMs } : {}),
    ...(overrides.pollIntervalMs !== undefined ? { pollIntervalMs: overrides.pollIntervalMs } : {}),
    ...(overrides.wait !== undefined ? { wait: overrides.wait } : {}),
  });
}

/* -------------------------------------------------------------------------- */
/* 1. Craft plan/execute through the raw backend                              */
/* -------------------------------------------------------------------------- */

void test('acquisition adapter: craft plan/execute uses raw recipes and craftAtMenu and verifies inventory', async () => {
  const backend = new FakeRawBackend();
  backend.addItem('oak_log', 2);
  const nav = createFakeNavigation();
  const services = createServices(backend, { navigation: nav.service });

  assert.equal(services.capabilities.craft, true);
  assert.ok(services.craft !== null);
  const craft = services.craft;

  const plan = await craft.craft({ item: 'oak_planks', count: 4, mode: 'plan' }, ctxOf());
  const planRecord = recordOf(plan);
  assert.equal(planRecord['ok'], true);
  assert.equal(planRecord['action'], 'plan');
  assert.ok(backend.callsOf('recipes').length >= 1);

  const before = backend.inventoryCount('oak_planks');
  const executed = await craft.craft(
    { item: 'oak_planks', count: 4, mode: 'execute', strategy: 'craft_direct' },
    ctxOf(),
  );
  const executedRecord = recordOf(executed);
  assert.equal(executedRecord['ok'], true);
  assert.equal(executedRecord['acquiredCount'], 4);
  assert.equal(backend.inventoryCount('oak_planks'), before + 4);
  assert.equal(backend.inventoryCount('oak_log'), 1);
  const craftCalls = backend.callsOf('craftAtMenu');
  assert.ok(craftCalls.length >= 1);
  assert.equal(backend.lastArgs('craftAtMenu')['item'], 'oak_planks');
  assert.equal(backend.lastArgs('craftAtMenu')['count'], 1);
});

/* -------------------------------------------------------------------------- */
/* 2. Smelt plan/start/status/collect                                         */
/* -------------------------------------------------------------------------- */

void test('acquisition adapter: smelt plan/start/status/collect moves furnace slots and collects output', async () => {
  const backend = new FakeRawBackend();
  backend.addItem('raw_iron', 3);
  backend.addItem('coal', 2);
  backend.addContainer(5, 64, 0, 'furnace', 3);
  const nav = createFakeNavigation();
  const services = createServices(backend, { navigation: nav.service });

  assert.equal(services.capabilities.smelt, true);
  assert.ok(services.smelt !== null);
  const smelt = services.smelt;

  const plan = await smelt.smelt({ action: 'plan', item: 'iron_ingot' }, ctxOf());
  const planRecord = recordOf(plan);
  assert.equal(planRecord['ok'], true);
  assert.equal(planRecord['action'], 'plan');
  assert.equal(planRecord['furnacesFound'], 1);

  const started = await smelt.smelt(
    { action: 'start', item: 'iron_ingot', input: 'raw_iron', count: 1, fuel: 'coal', fuelCount: 1 },
    ctxOf(),
  );
  const startedRecord = recordOf(started);
  assert.equal(startedRecord['ok'], true);
  assert.equal(startedRecord['action'], 'start');
  assert.equal(startedRecord['loadedInput'], true);
  assert.equal(startedRecord['loadedFuel'], true);
  assert.equal(backend.containerSlot(5, 64, 0, 0)?.name, 'raw_iron');
  assert.equal(backend.containerSlot(5, 64, 0, 1)?.name, 'coal');
  assert.equal(backend.inventoryCount('raw_iron'), 2);
  assert.ok(backend.callsOf('click').length >= 1);
  assert.ok(nav.gotoArgs.length >= 1);

  backend.setContainerSlot(5, 64, 0, 2, stack('iron_ingot', 1));
  const status = await smelt.smelt({ action: 'status', item: 'iron_ingot' }, ctxOf());
  const statusRecord = recordOf(status);
  assert.equal(statusRecord['ok'], true);
  assert.equal(statusRecord['action'], 'status');
  assert.ok(statusRecord['output'] !== null);

  const collected = await smelt.smelt({ action: 'collect', item: 'iron_ingot' }, ctxOf());
  const collectedRecord = recordOf(collected);
  assert.equal(collectedRecord['ok'], true);
  assert.equal(collectedRecord['action'], 'collect');
  assert.equal(asRecord(collectedRecord['collected'])['iron_ingot'], 1);
  assert.equal(backend.inventoryCount('iron_ingot'), 1);
  assert.ok(backend.callsOf('closeContainer').length >= 3);
});

/* -------------------------------------------------------------------------- */
/* 3. Live scanner + search + get executor success                            */
/* -------------------------------------------------------------------------- */

void test('acquisition adapter: live scanner indexes nearby container and search.get withdraws with inventory verification', async () => {
  const backend = new FakeRawBackend();
  backend.addContainer(3, 64, 0, 'chest', 27);
  backend.setContainerSlot(3, 64, 0, 0, stack('oak_log', 5));
  backend.setContainerSlot(3, 64, 0, 1, stack('dirt', 3));
  backend.addItem('bread', 1);
  const nav = createFakeNavigation();
  const atlas = new FakeAtlasIndex();
  const services = createServices(backend, { navigation: nav.service, atlas });

  assert.equal(services.capabilities.liveScan, true);
  assert.equal(services.capabilities.get, true);
  assert.equal(services.liveScanner.available, true);
  assert.ok(services.getExecutor !== null);
  const getExecutor = services.getExecutor;

  const search = createSearchService({
    clock: new TestClock(),
    index: atlas,
    liveScanner: services.liveScanner,
    getExecutor,
  });

  const found = await search.search(
    { item: 'oak_log', near: { x: 0, y: 64, z: 0 }, radius: 16 },
    ctxOf(),
  );
  assert.equal(found.ok, true);
  assert.equal(found.results.length, 1);
  const hit = found.results[0];
  assert.ok(hit !== undefined);
  assert.equal(hit.status, 'live');
  assert.equal(hit.count, 5);
  assert.deepEqual(hit.position, { x: 3, y: 64, z: 0 });
  assert.equal(hit.containerPosKey, '3,64,0');
  assert.equal(atlas.countOf('oak_log'), 5);
  assert.ok(nav.gotoArgs.length >= 1);
  assert.equal(backend.isOpen(), false);

  const got = await search.get({ id: hit.id, count: 2 }, ctxOf());
  assert.equal(got.ok, true);
  assert.equal(got.withdrawn, 2);
  assert.equal(got.verified, true);
  assert.equal(got.remaining, 3);
  assert.equal(got.indexUpdated, true);
  assert.equal(backend.inventoryCount('oak_log'), 2);
  assert.equal(backend.containerSlot(3, 64, 0, 0)?.count, 3);
  assert.equal(atlas.countOf('oak_log'), 3);
  assert.equal(backend.isOpen(), false);
  assert.ok(backend.callsOf('click').length >= 1);

  const direct = await getExecutor.withdrawContainerItem(
    {
      container: { position: { x: 3, y: 64, z: 0 }, containerPosKey: '3,64,0', type: 'chest' },
      item: 'oak_log',
      count: 1,
    },
    ctxOf(),
  );
  assert.equal(direct.ok, true);
  assert.equal(direct.withdrawn, 1);
  assert.equal(direct.verified, true);
  assert.equal(direct.remaining, 2);
  assert.equal(backend.inventoryCount('oak_log'), 3);
});

/* -------------------------------------------------------------------------- */
/* 4. Structured failures: shortfall / protected / nav / cancel / not found   */
/* -------------------------------------------------------------------------- */

void test('acquisition adapter: get executor returns structured failures without claiming phantom withdrawals', async () => {
  // Quantity shortfall: only one item exists, request five; report exact withdraw.
  const shortBackend = new FakeRawBackend();
  shortBackend.addContainer(3, 64, 0, 'chest', 27);
  shortBackend.setContainerSlot(3, 64, 0, 0, stack('oak_log', 1));
  const shortServices = createServices(shortBackend, { navigation: createFakeNavigation().service });
  assert.ok(shortServices.getExecutor !== null);
  const short = await shortServices.getExecutor.withdrawContainerItem(
    { container: { position: { x: 3, y: 64, z: 0 }, containerPosKey: '3,64,0' }, item: 'oak_log', count: 5 },
    ctxOf(),
  );
  assert.equal(short.ok, false);
  assert.equal(short.withdrawn, 1);
  assert.equal(short.verified, true);
  assert.equal(short.reason, 'QUANTITY_SHORTFALL');
  assert.equal(shortBackend.inventoryCount('oak_log'), 1);

  // Protected: no navigation/interaction is performed and the refusal is explicit.
  const protectedBackend = new FakeRawBackend();
  protectedBackend.addContainer(3, 64, 0, 'chest', 27);
  protectedBackend.setContainerSlot(3, 64, 0, 0, stack('oak_log', 5));
  const protectedNav = createFakeNavigation();
  const protectedServices = createServices(protectedBackend, {
    navigation: protectedNav.service,
    isContainerProtected: (): boolean => true,
  });
  assert.ok(protectedServices.getExecutor !== null);
  const protectedOutcome = await protectedServices.getExecutor.withdrawContainerItem(
    { container: { position: { x: 3, y: 64, z: 0 }, containerPosKey: '3,64,0' }, item: 'oak_log', count: 1 },
    ctxOf(),
  );
  assert.equal(protectedOutcome.ok, false);
  assert.equal(protectedOutcome.withdrawn, 0);
  assert.equal(protectedOutcome.reason, 'CONTAINER_PROTECTED');
  assert.equal(protectedNav.gotoArgs.length, 0);
  assert.equal(protectedBackend.callsOf('interact').length, 0);

  // Navigation failure is returned as NO_PATH without touching the container.
  const navFailBackend = new FakeRawBackend();
  navFailBackend.addContainer(3, 64, 0, 'chest', 27);
  navFailBackend.setContainerSlot(3, 64, 0, 0, stack('oak_log', 5));
  const failingNav = createFakeNavigation();
  failingNav.setFailure(true);
  const navFailServices = createServices(navFailBackend, { navigation: failingNav.service });
  assert.ok(navFailServices.getExecutor !== null);
  const navFailed = await navFailServices.getExecutor.withdrawContainerItem(
    { container: { position: { x: 3, y: 64, z: 0 }, containerPosKey: '3,64,0' }, item: 'oak_log', count: 1 },
    ctxOf(),
  );
  assert.equal(navFailed.ok, false);
  assert.equal(navFailed.reason, 'NO_PATH');
  assert.equal(navFailBackend.callsOf('interact').length, 0);

  // Cancellation is reported before any work.
  const cancelBackend = new FakeRawBackend();
  const cancelServices = createServices(cancelBackend, { navigation: createFakeNavigation().service });
  assert.ok(cancelServices.getExecutor !== null);
  const controller = new AbortController();
  controller.abort();
  const cancelled = await cancelServices.getExecutor.withdrawContainerItem(
    { container: { position: { x: 3, y: 64, z: 0 }, containerPosKey: '3,64,0' }, item: 'oak_log', count: 1 },
    ctxOf({ signal: controller.signal }),
  );
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reason, 'CANCELLED');
  assert.equal(cancelBackend.calls.length, 0);

  // A present block that never opens is reported as TARGET_NOT_FOUND after polling.
  const missingBackend = new FakeRawBackend();
  const missingNav = createFakeNavigation();
  const missingServices = createServices(missingBackend, {
    navigation: missingNav.service,
    openContainerTimeoutMs: 3,
    pollIntervalMs: 1,
    wait: () => Promise.resolve(),
  });
  assert.ok(missingServices.getExecutor !== null);
  const missing = await missingServices.getExecutor.withdrawContainerItem(
    { container: { position: { x: 9, y: 64, z: 9 }, containerPosKey: '9,64,9' }, item: 'oak_log', count: 1 },
    ctxOf(),
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'TARGET_NOT_FOUND');
  assert.equal(missing.withdrawn, 0);
});

/* -------------------------------------------------------------------------- */
/* 5. SessionRuntime wiring                                                   */
/* -------------------------------------------------------------------------- */

void test('createSessionRuntime wires default craft/smelt/get/live scanner from the raw backend and mc tools return real service results', async () => {
  const backend = new FakeRawBackend();
  backend.addItem('oak_log', 2);
  backend.addItem('raw_iron', 1);
  backend.addContainer(3, 64, 0, 'chest', 27);
  backend.setContainerSlot(3, 64, 0, 0, stack('oak_log', 4));
  backend.addContainer(5, 64, 0, 'furnace', 3);

  const clock = new TestClock();
  const nav = createFakeNavigation();
  const navigation: SessionNavigationOverride = {
    goto: (args: GotoArgs, ctx: ActionContext): Promise<NavigationTaskResult> => nav.service.goto(args, ctx),
    follow: (): Promise<NavigationTaskResult> => Promise.resolve({
      ok: true,
      action: 'follow',
      state: 'completed',
      running: false,
      engine: 'fake-navigation',
      startedAt: NOW_MS,
      elapsedMs: 1,
      deadlineMs: NOW_MS + 60_000,
    }),
    stop: (): Promise<unknown> => Promise.resolve({ ok: true }),
  };
  const atlas = new FakeAtlasIndex();
  const platform = { ...nodePlatform, clock };
  const runtime = await createSessionRuntime({
    core: { platform, atlasRepository: atlas as unknown as AtlasRepository },
    backend,
    identity: IDENTITY,
    navigation,
  });
  try {
    assert.ok(runtime.services.craft !== null);
    assert.ok(runtime.services.smelt !== null);
    assert.ok(runtime.services.acquisition !== null);
    assert.ok(runtime.services.liveScanner !== null);
    assert.ok(runtime.services.getExecutor !== null && runtime.services.getExecutor !== undefined);

    const craftTool = await runtime.invokeTool('mc_craft', { item: 'oak_planks', count: 4 });
    const craftStructured = recordOf(craftTool.structured);
    assert.notEqual(craftStructured['ok'], false);
    assert.equal(craftStructured['action'], 'plan');

    const smeltTool = await runtime.invokeTool('mc_smelt', { action: 'plan', item: 'iron_ingot' });
    const smeltStructured = recordOf(smeltTool.structured);
    assert.equal(smeltStructured['ok'], true);
    assert.equal(smeltStructured['action'], 'plan');

    const searchTool = await runtime.invokeTool('mc_search', { item: 'oak_log', near: { x: 0, y: 64, z: 0 }, radius: 16 });
    const searchStructured = recordOf(searchTool.structured);
    assert.equal(searchStructured['ok'], true);
    assert.equal(searchStructured['action'], 'search');
    assert.ok(Array.isArray(searchStructured['results']));
    assert.ok((searchStructured['results'] as unknown[]).length >= 1);

    const getTool = await runtime.invokeTool('mc_get', {
      item: 'oak_log',
      from: { kind: 'container', x: 3, y: 64, z: 0 },
      count: 1,
    });
    const getStructured = recordOf(getTool.structured);
    assert.equal(getStructured['ok'], true);
    assert.equal(getStructured['action'], 'get');
    assert.equal(getStructured['withdrawn'], 1);
  } finally {
    await runtime.dispose();
  }
});
