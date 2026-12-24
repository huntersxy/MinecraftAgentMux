import test from 'node:test';
import assert from 'node:assert/strict';

import type { ClockPort, IdPort, LoggerPort, SessionIdentity } from '../../src/ports/index.ts';
import type { ActionContext } from '../../src/ports/index.ts';
import type { NavConfigPatch } from '../../src/modules/navigation/index.ts';
import {
  NAV_ENGINE,
  NAV_REASONS,
  createNavigationService,
  createWaypointResolver,
  normalizeDimensionName,
  selectWaypointRecord,
  waypointMatchesIdentity,
} from '../../src/modules/navigation/index.ts';
import type {
  GotoArgs,
  NavigationBlockOpsPort,
  NavigationDigRequest,
  NavigationDigResult,
  NavigationEntitiesResult,
  NavigationErrorInfo,
  NavigationEvent,
  NavigationEventSinkPort,
  NavigationFindBlocksQuery,
  NavigationFindBlocksResult,
  NavigationInventoryPort,
  NavigationLookRequest,
  NavigationMoverPort,
  NavigationMoveRequest,
  NavigationMoveResult,
  NavigationPlaceBlockRequest,
  NavigationPlaceBlockResult,
  NavigationPosition,
  NavigationProgress,
  NavigationResolution,
  NavigationRouteSummary,
  NavigationService,
  NavigationServiceDeps,
  NavigationTaskResult,
  NavigationVerification,
  NavigationWorldPort,
  NavigationWorldState,
  NavigationBlocksQuery,
  NavigationBlocksResult,
  PlaceResolveQuery,
  PlaceResolverPort,
  PlaceVerifyQuery,
  WaypointListQuery,
  WaypointRepository,
  WaypointResolveQuery,
  WaypointResolverPort,
  WaypointVerifyQuery,
} from '../../src/modules/navigation/index.ts';

/* --------------------------------- fixtures -------------------------------- */

const TEST_IDENTITY: SessionIdentity = {
  serverKey: 'test-server',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'overworld',
  worldId: 'world-1',
};

interface TestClock {
  readonly port: ClockPort;
  advance(ms: number): void;
  now(): number;
}

function createTestClock(start = 1_700_000_000_000): TestClock {
  let now = start;
  return {
    port: {
      nowMs: (): number => now,
      nowIso: (): string => new Date(now).toISOString(),
    },
    advance(ms: number): void {
      now += ms;
    },
    now: (): number => now,
  };
}

function createTestIds(): IdPort {
  let count = 0;
  return {
    uuid: (): string => {
      count += 1;
      return `nav-task-${count}`;
    },
  };
}

function createSleep(clock: TestClock): (ms: number) => Promise<void> {
  return async (ms: number): Promise<void> => {
    clock.advance(ms);
    await Promise.resolve();
  };
}

function testContext(options: { readonly signal?: AbortSignal; readonly deadlineMs?: number } = {}): ActionContext {
  return {
    identity: TEST_IDENTITY,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
  };
}

function keyOf(x: number, y: number, z: number): string {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function createGate(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return {
    promise: promise.then((): void => undefined),
    resolve: (): void => { resolve(undefined); },
  };
}

function flush(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

interface FakeEntity {
  id?: number;
  username?: string;
  name?: string;
  displayName?: string;
  type?: string;
  position: NavigationPosition;
}

interface FakeSearchBlock {
  readonly block: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface FakeWorldOptions {
  readonly dimension?: string;
  readonly start?: NavigationPosition;
  readonly health?: number;
  readonly oxygen?: number;
  readonly onGround?: boolean;
  readonly dead?: boolean;
  readonly inLava?: boolean;
  readonly inWater?: boolean;
  /** Columns (all z) where the top floor layer y=63 is missing. */
  readonly gapX?: readonly number[];
  /** Extra blocks as [x, y, z, blockName] triples overriding terrain. */
  readonly blocks?: readonly (readonly [number, number, number, string])[];
  readonly entities?: readonly FakeEntity[];
  readonly searchableBlocks?: readonly FakeSearchBlock[];
}

class FakeWorld {
  dimension: string;
  position: NavigationPosition;
  health: number;
  oxygen: number;
  onGround: boolean;
  dead: boolean;
  inLava: boolean;
  inWater: boolean;
  readonly gapX: Set<number>;
  readonly overrides = new Map<string, string>();
  readonly entityList: FakeEntity[];
  readonly searchableBlocks: FakeSearchBlock[];
  readonly findBlocksQueries: { blocks: readonly string[]; radius: number; maxCount: number }[] = [];
  entityQueries = 0;
  blocksAtCalls = 0;

  constructor(options: FakeWorldOptions = {}) {
    this.dimension = options.dimension ?? 'overworld';
    this.position = { ...(options.start ?? { x: 0.5, y: 64, z: 0.5 }) };
    this.health = options.health ?? 20;
    this.oxygen = options.oxygen ?? 300;
    this.onGround = options.onGround ?? true;
    this.dead = options.dead ?? false;
    this.inLava = options.inLava ?? false;
    this.inWater = options.inWater ?? false;
    this.gapX = new Set<number>(options.gapX ?? []);
    this.entityList = (options.entities ?? []).map((entity) => ({
      ...entity,
      position: { ...entity.position },
    }));
    this.searchableBlocks = (options.searchableBlocks ?? []).map((block) => ({ ...block }));
    for (const [x, y, z, name] of options.blocks ?? []) {
      this.overrides.set(keyOf(x, y, z), name);
    }
  }

  isPassable(name: string): boolean {
    return name === 'air' || name === 'water' || name === 'short_grass' || name === 'torch';
  }

  isSolidName(name: string): boolean {
    return !this.isPassable(name);
  }

  blockNameAt(x: number, y: number, z: number): string {
    const key = keyOf(x, y, z);
    const override = this.overrides.get(key);
    if (override !== undefined) return override;
    const bx = Math.floor(x);
    const by = Math.floor(y);
    if (by > 63) return 'air';
    return this.gapX.has(bx) ? 'air' : 'stone';
  }

  buildState(): NavigationWorldState {
    return {
      position: { ...this.position },
      dimension: this.dimension,
      inWorld: true,
      health: this.health,
      oxygen: this.oxygen,
      onGround: this.onGround,
      inLava: this.inLava,
      inWater: this.inWater,
      dead: this.dead,
    };
  }

  state(): Promise<NavigationWorldState> {
    return Promise.resolve(this.buildState());
  }

  blocksAt(query: NavigationBlocksQuery): NavigationBlocksResult {
    this.blocksAtCalls += 1;
    return query.positions.map((position) => {
      const x = Math.floor(position.x);
      const y = Math.floor(position.y);
      const z = Math.floor(position.z);
      const name = this.blockNameAt(x, y, z);
      return {
        x,
        y,
        z,
        name,
        isAir: name === 'air',
        solid: this.isSolidName(name),
        known: true,
      };
    });
  }

  entities(): NavigationEntitiesResult {
    this.entityQueries += 1;
    return {
      entities: this.entityList.map((entity) => ({
        ...entity,
        position: { ...entity.position },
      })),
    };
  }

  findBlocks(query: NavigationFindBlocksQuery): NavigationFindBlocksResult {
    this.findBlocksQueries.push({ blocks: [...query.blocks], radius: query.radius, maxCount: query.maxCount });
    const origin = this.position;
    return {
      blocks: this.searchableBlocks
        .filter((block) => query.blocks.includes(block.block)
          && Math.hypot(block.x + 0.5 - origin.x, block.z + 0.5 - origin.z) <= query.radius)
        .map((block) => ({ x: block.x, y: block.y, z: block.z, name: block.block })),
    };
  }
}

/** Object adapter that forwards the class methods as plain port methods. */
function worldPort(world: FakeWorld): NavigationWorldPort {
  return {
    state: (): Promise<NavigationWorldState> => world.state(),
    blocksAt: (query: NavigationBlocksQuery): NavigationBlocksResult => world.blocksAt(query),
    entities: (): NavigationEntitiesResult => world.entities(),
    findBlocks: (query: NavigationFindBlocksQuery): NavigationFindBlocksResult => world.findBlocks(query),
  };
}

interface FakeMoverOptions {
  readonly beforeMove?: (request: NavigationMoveRequest, index: number) => void | Promise<void>;
  readonly afterMove?: (index: number) => void;
  readonly stall?: boolean;
}

class FakeMover implements NavigationMoverPort {
  private readonly world: FakeWorld;
  private readonly options: FakeMoverOptions;
  yaw = 0;
  lookCalls = 0;
  moveCalls = 0;
  releaseCalls = 0;
  readonly lookRequests: NavigationLookRequest[] = [];
  readonly moveRequests: NavigationMoveRequest[] = [];

  constructor(world: FakeWorld, options: FakeMoverOptions = {}) {
    this.world = world;
    this.options = options;
  }

  look(request: NavigationLookRequest): unknown {
    this.lookCalls += 1;
    this.yaw = request.yaw;
    this.lookRequests.push(request);
    return { ok: true };
  }

  async move(request: NavigationMoveRequest): Promise<NavigationMoveResult> {
    this.moveCalls += 1;
    const index = this.moveCalls;
    this.moveRequests.push(request);
    if (this.options.beforeMove) await this.options.beforeMove(request, index);
    if (this.options.stall === true) {
      return { ok: true, state: this.world.buildState() };
    }
    const radians = (this.yaw * Math.PI) / 180;
    const dx = Math.round(-Math.sin(radians));
    const dz = Math.round(Math.cos(radians));
  const cell = {
      x: Math.floor(this.world.position.x),
      y: Math.floor(this.world.position.y),
      z: Math.floor(this.world.position.z),
    };
    const stepX = dx;
    let stepZ = dz;
    if (stepX === 0 && stepZ === 0) stepZ = 1;
    const targetX = cell.x + stepX;
    const targetZ = cell.z + stepZ;
    const nextY = request.jump === true ? cell.y + 1 : cell.y;
    const feet = this.world.blockNameAt(targetX, nextY, targetZ);
    const head = this.world.blockNameAt(targetX, nextY + 1, targetZ);
    if (!this.world.isPassable(feet) || !this.world.isPassable(head)) {
      return { ok: false, reason: NAV_REASONS.STUCK, message: 'blocked by solid block', state: this.world.buildState() };
    }
    let landingY = nextY;
    while (landingY > nextY - 4 && this.world.isPassable(this.world.blockNameAt(targetX, landingY - 1, targetZ))) {
      landingY -= 1;
    }
    this.world.position = {
      x: targetX + 0.5,
      y: landingY,
      z: targetZ + 0.5,
    };
    this.world.onGround = true;
    if (this.options.afterMove) this.options.afterMove(index);
    return { ok: true, state: this.world.buildState() };
  }

  release(): unknown {
    this.releaseCalls += 1;
    return { ok: true };
  }
}

class FakeBlockOps implements NavigationBlockOpsPort {
  private readonly world: FakeWorld;
  readonly digRequests: NavigationDigRequest[] = [];
  readonly placeRequests: NavigationPlaceBlockRequest[] = [];

  constructor(world: FakeWorld) {
    this.world = world;
  }

  dig(request: NavigationDigRequest): NavigationDigResult {
    this.digRequests.push(request);
    const before = this.world.blockNameAt(request.x, request.y, request.z);
    if (request.expectedName !== undefined && before !== request.expectedName) {
      return { ok: false, broken: false, reason: 'BLOCK_CHANGED', blockBefore: before };
    }
    this.world.overrides.set(keyOf(request.x, request.y, request.z), 'air');
    return { ok: true, broken: true, blockBefore: before };
  }

  placeBlock(request: NavigationPlaceBlockRequest): NavigationPlaceBlockResult {
    this.placeRequests.push(request);
    this.world.overrides.set(keyOf(request.x, request.y, request.z), request.item ?? 'dirt');
    return { ok: true, placed: true };
  }
}

class FakeInventory implements NavigationInventoryPort {
  readonly materialsList: unknown[];
  readonly equipRequests: { readonly item: string; readonly destination?: 'hand' }[] = [];

  constructor(materials: readonly unknown[] = [{ name: 'dirt', count: 16 }]) {
    this.materialsList = [...materials];
  }

  materials(): readonly unknown[] {
    return this.materialsList;
  }

  equip(request: { readonly item: string; readonly destination?: 'hand' }): { readonly ok: boolean; readonly item: string } {
    this.equipRequests.push(request);
    return { ok: true, item: request.item };
  }
}

interface RigOptions {
  readonly worldOptions?: FakeWorldOptions;
  readonly moverOptions?: FakeMoverOptions;
  readonly withBlockOps?: boolean;
  readonly withInventory?: boolean;
  readonly places?: PlaceResolverPort;
  readonly waypoints?: WaypointResolverPort;
  readonly config?: NavConfigPatch;
  readonly protectedBlocks?: (position: NavigationPosition) => boolean;
  readonly taskHistoryLimit?: number;
}

interface Rig {
  readonly world: FakeWorld;
  readonly mover: FakeMover;
  readonly clock: TestClock;
  readonly blockOps: FakeBlockOps;
  readonly inventory: FakeInventory;
  readonly events: NavigationEvent[];
  readonly service: NavigationService;
  readonly deps: NavigationServiceDeps;
}

function createRig(options: RigOptions = {}): Rig {
  const clock = createTestClock();
  const world = new FakeWorld(options.worldOptions);
  const mover = new FakeMover(world, options.moverOptions);
  const blockOps = new FakeBlockOps(world);
  const inventory = new FakeInventory();
  const events: NavigationEvent[] = [];
  const eventSink: NavigationEventSinkPort = {
    emit: (event: NavigationEvent): void => {
      events.push(event);
    },
  };
  const logger: LoggerPort = {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };
  const deps: NavigationServiceDeps = {
    world: worldPort(world),
    mover,
    clock: clock.port,
    ids: createTestIds(),
    sleep: createSleep(clock),
    events: eventSink,
    logger,
    ...(options.withBlockOps === false ? {} : { blockOps }),
    ...(options.withInventory === false ? {} : { inventory }),
    ...(options.places ? { places: options.places } : {}),
    ...(options.waypoints ? { waypoints: options.waypoints } : {}),
    ...(options.config ? { config: options.config } : {}),
    ...(options.protectedBlocks ? { protectedBlocks: options.protectedBlocks } : {}),
    ...(options.taskHistoryLimit !== undefined ? { taskHistoryLimit: options.taskHistoryLimit } : {}),
  };
  const service = createNavigationService(deps);
  return { world, mover, clock, blockOps, inventory, events, service, deps };
}

function positionTarget(x: number, y: number, z: number, extra: Partial<GotoArgs> = {}): GotoArgs {
  return { target: { kind: 'position', x, y, z }, ...extra };
}

function expectCompleted(result: NavigationTaskResult): void {
  assert.equal(result.ok, true, `expected completed result, got ${result.reason ?? ''}: ${result.message ?? ''}`);
  assert.equal(result.state, 'completed');
  assert.equal(result.running, false);
}

function expectFailed(result: NavigationTaskResult, reason?: string): void {
  assert.equal(result.ok, false, `expected failed result, got state=${result.state}`);
  assert.equal(result.state, 'failed');
  assert.equal(result.running, false);
  if (reason !== undefined) assert.equal(result.reason, reason);
}

function progressOf(result: NavigationTaskResult): NavigationProgress {
  const progress = result.progress;
  assert.ok(progress, 'expected navigation progress');
  return progress;
}

function routeOf(result: NavigationTaskResult): NavigationRouteSummary {
  const route = result.route;
  assert.ok(route, 'expected navigation route summary');
  return route;
}

function errorOf(result: NavigationTaskResult): NavigationErrorInfo {
  const error = result.error;
  assert.ok(error, 'expected navigation error info');
  return error;
}

function firstItem<T>(items: readonly T[]): T {
  const item = items[0];
  assert.ok(item !== undefined, 'expected a non-empty list');
  return item;
}

/* ------------------------------- goto: basics ------------------------------- */

void test('goto position plans a path, executes steps and validates arrival', async () => {
  const rig = createRig();
  const result = await rig.service.goto(
    positionTarget(3.5, 64, 0.5, { range: 1, timeoutMs: 10_000 }),
    testContext(),
  );

  expectCompleted(result);
  assert.equal(result.action, 'goto');
  assert.equal(result.engine, NAV_ENGINE);
  assert.equal(result.arrived, true);
  assert.equal(result.reason, NAV_REASONS.ARRIVED);
  assert.equal(result.endedBy, 'arrived');
  assert.equal(result.verified, true);
  assert.equal(result.taskId, 'nav-task-1');
  assert.deepEqual(result.position, { x: 2.5, y: 64, z: 0.5 });
  assert.deepEqual(result.target, { x: 3.5, y: 64, z: 0.5 });
  assert.equal(result.distance, 1);
  const progress = progressOf(result);
  assert.equal(progress.moves, 2);
  assert.equal(progress.blocksDug, 0);
  assert.equal(progress.blocksPlaced, 0);
  const route = routeOf(result);
  assert.equal(route.status, 'FOUND');
  assert.equal(route.length, 4);
  assert.equal(rig.mover.moveCalls, 2);
  assert.equal(rig.mover.lookCalls, 2);
  assert.equal(rig.blockOps.digRequests.length, 0);
  assert.equal(rig.blockOps.placeRequests.length, 0);

  const status = rig.service.status(result.taskId);
  assert.equal(status.state, 'completed');
  assert.equal(rig.service.getTask(result.taskId ?? '')?.state, 'completed');
  assert.equal(rig.service.listTasks().length, 1);
  assert.equal(rig.service.list().length, 1);
  assert.ok(rig.events.some((event) => event.type === 'start'));
  assert.ok(rig.events.some((event) => event.type === 'plan'));
  assert.ok(rig.events.some((event) => event.type === 'task_completed'));
});

void test('goto already within range completes without moving', async () => {
  const rig = createRig();
  const result = await rig.service.goto(
    positionTarget(0.5, 64, 0.5, { range: 0.5 }),
    testContext(),
  );
  expectCompleted(result);
  assert.equal(result.distance, 0);
  assert.equal(result.progress?.moves, 0);
  assert.equal(rig.mover.moveCalls, 0);
});

void test('goto routes around a wall without digging or placing by default', async () => {
  const walls: [number, number, number, string][] = [
    [1, 64, 0, 'stone'],
    [1, 65, 0, 'stone'],
  ];
  const rig = createRig({ worldOptions: { blocks: walls } });
  const result = await rig.service.goto(
    positionTarget(3.5, 64, 0.5, { range: 0.75 }),
    testContext(),
  );

  expectCompleted(result);
  const progress = progressOf(result);
  assert.equal(progress.blocksDug, 0);
  assert.equal(progress.blocksPlaced, 0);
  assert.ok(progress.moves >= 4, `expected detour moves, got ${String(progress.moves)}`);
  assert.equal(rig.blockOps.digRequests.length, 0);
  assert.equal(rig.blockOps.placeRequests.length, 0);
  assert.equal(rig.world.blockNameAt(1, 64, 0), 'stone');
  assert.ok((result.distance ?? Infinity) <= 1.3);
  assert.deepEqual(rig.world.position, result.position);
});

/* --------------------------- goto: block ops + safety ------------------------ */

function enclosureWorld(): [number, number, number, string][] {
  return [
    [1, 64, 0, 'stone'],
    [1, 65, 0, 'stone'],
    [-1, 64, 0, 'stone'],
    [-1, 65, 0, 'stone'],
    [0, 64, 1, 'stone'],
    [0, 65, 1, 'stone'],
    [0, 64, -1, 'stone'],
    [0, 65, -1, 'stone'],
  ];
}

void test('goto refuses to break blocks by default and breaks only when explicitly allowed', async () => {
  const rig = createRig({ worldOptions: { blocks: enclosureWorld() } });

  const denied = await rig.service.goto(
    positionTarget(3.5, 64, 0.5, { range: 1 }),
    testContext(),
  );
  expectFailed(denied, NAV_REASONS.NO_PATH);
  assert.equal(denied.progress?.blocksDug, 0);
  assert.equal(rig.blockOps.digRequests.length, 0);
  assert.deepEqual(rig.world.position, { x: 0.5, y: 64, z: 0.5 });

  const allowed = await rig.service.goto(
    positionTarget(3.5, 64, 0.5, { range: 1, allowBreak: true }),
    testContext(),
  );
  expectCompleted(allowed);
  const progress = progressOf(allowed);
  assert.equal(progress.blocksDug, 1);
  assert.equal(progress.moves, 2);
  assert.equal(progress.blocksPlaced, 0);
  assert.equal(rig.blockOps.digRequests.length, 1);
  assert.deepEqual(
    rig.blockOps.digRequests.map((request) => [request.x, request.y, request.z]),
    [[1, 65, 0]],
  );
  assert.equal(rig.world.blockNameAt(1, 65, 0), 'air');
  assert.equal(rig.world.blockNameAt(1, 64, 0), 'stone');
  assert.deepEqual(allowed.position, { x: 2.5, y: 64, z: 0.5 });
});

void test('allowBreak without a blockOps port stays safe and cannot dig', async () => {
  const rig = createRig({
    worldOptions: { blocks: enclosureWorld() },
    withBlockOps: false,
  });
  const result = await rig.service.goto(
    positionTarget(3.5, 64, 0.5, { range: 1, allowBreak: true }),
    testContext(),
  );
  expectFailed(result, NAV_REASONS.NO_PATH);
  assert.equal(result.progress?.blocksDug, 0);
  assert.equal(rig.world.blockNameAt(1, 64, 0), 'stone');
});

void test('goto cannot jump the gap without placement and bridges it when placement is enabled', async () => {
  const rig = createRig({ worldOptions: { gapX: [1] } });

  const denied = await rig.service.goto(
    positionTarget(2.5, 64, 0.5, { range: 1 }),
    testContext(),
  );
  expectFailed(denied, NAV_REASONS.NO_PATH);
  assert.equal(rig.blockOps.placeRequests.length, 0);
  assert.equal(rig.inventory.equipRequests.length, 0);
  assert.deepEqual(rig.world.position, { x: 0.5, y: 64, z: 0.5 });

  const allowed = await rig.service.goto(
    positionTarget(2.5, 64, 0.5, { range: 1, allowPlace: true }),
    testContext(),
  );
  expectCompleted(allowed);
  const progress = progressOf(allowed);
  assert.equal(progress.blocksPlaced, 1);
  assert.equal(progress.blocksDug, 0);
  assert.equal(progress.moves, 1);
  assert.equal(rig.blockOps.placeRequests.length, 1);
  const placed = rig.blockOps.placeRequests[0];
  assert.ok(placed);
  assert.deepEqual([placed.x, placed.y, placed.z], [1, 63, 0]);
  assert.equal(placed.item, 'dirt');
  assert.equal(placed.face, 'east');
  assert.equal(rig.inventory.equipRequests.length, 1);
  assert.equal(firstItem(rig.inventory.equipRequests).destination, 'hand');
  assert.equal(rig.world.blockNameAt(1, 63, 0), 'dirt');
  assert.deepEqual(rig.world.position, { x: 1.5, y: 64, z: 0.5 });
});

void test('goto placement honors protected blocks from the injected protection hook', async () => {
  const rig = createRig({
    worldOptions: { gapX: [1] },
    protectedBlocks: (position) => position.x === 1 && position.y === 63,
  });
  const result = await rig.service.goto(
    positionTarget(2.5, 64, 0.5, { range: 1, allowPlace: true }),
    testContext(),
  );
  expectFailed(result, NAV_REASONS.NO_PATH);
  assert.equal(rig.blockOps.placeRequests.length, 0);
  assert.equal(rig.world.blockNameAt(1, 63, 0), 'air');
});

/* ---------------------- goto: block/entity/place/waypoint ------------------- */

void test('goto resolves block and entity targets through the world port', async () => {
  const rig = createRig({
    worldOptions: {
      blocks: [[4, 64, 0, 'crafting_table']],
      searchableBlocks: [{ block: 'crafting_table', x: 4, y: 64, z: 0 }],
      entities: [
        { id: 7, username: 'Alex', type: 'player', position: { x: 4.5, y: 64, z: 0.5 } },
      ],
    },
  });

  const blockResult = await rig.service.goto(
    { target: { kind: 'block', block: 'minecraft:crafting_table', radius: 12 }, range: 1.5 },
    testContext(),
  );
  expectCompleted(blockResult);
  assert.equal(blockResult.targetKind, 'block');
  assert.equal(blockResult.targetLabel, 'minecraft:crafting_table');
  assert.deepEqual(blockResult.target, { x: 4, y: 64, z: 0 });
  assert.deepEqual(rig.world.findBlocksQueries[0], {
    blocks: ['crafting_table'],
    radius: 12,
    maxCount: 1,
  });
  assert.deepEqual(rig.world.position, { x: 2.5, y: 64, z: 0.5 });

  const entityResult = await rig.service.goto(
    { target: { kind: 'entity', player: 'alex' }, range: 1 },
    testContext(),
  );
  expectCompleted(entityResult);
  assert.equal(entityResult.targetKind, 'entity');
  assert.equal(entityResult.targetLabel, 'Alex');
  assert.deepEqual(entityResult.target, { x: 4.5, y: 64, z: 0.5 });
  assert.equal(entityResult.distance, 1);
  assert.deepEqual(rig.world.position, { x: 3.5, y: 64, z: 0.5 });

  const missingEntity = await rig.service.goto(
    { target: { kind: 'entity', player: 'Nobody' } },
    testContext(),
  );
  expectFailed(missingEntity, NAV_REASONS.TARGET_NOT_FOUND);
  assert.equal(missingEntity.endedBy, 'resolve_failed');

  const missingBlock = await rig.service.goto(
    { target: { kind: 'block', block: 'diamond_ore', radius: 4 } },
    testContext(),
  );
  expectFailed(missingBlock, NAV_REASONS.TARGET_NOT_FOUND);
});

void test('goto resolves place targets and handles stale target verification', async () => {
  const resolveQueries: PlaceResolveQuery[] = [];
  const verifyQueries: PlaceVerifyQuery[] = [];
  let verifyResult: NavigationVerification = { ok: true };
  let resolution: NavigationResolution | null = {
    position: { x: 0.5, y: 64, z: 2.5 },
    dimension: 'overworld',
    label: 'furnace',
  };
  const places: PlaceResolverPort = {
    resolve: (query: PlaceResolveQuery): NavigationResolution | null => {
      resolveQueries.push(query);
      return resolution;
    },
    verify: (query: PlaceVerifyQuery): NavigationVerification => {
      verifyQueries.push(query);
      return verifyResult;
    },
  };
  const rig = createRig({ places });

  const okResult = await rig.service.goto(
    { target: { kind: 'place', placeId: 'place-1' }, range: 1 },
    testContext(),
  );
  expectCompleted(okResult);
  assert.equal(okResult.targetKind, 'place');
  assert.equal(okResult.targetLabel, 'furnace');
  assert.deepEqual(okResult.target, { x: 0.5, y: 64, z: 2.5 });
  assert.equal(okResult.stale, undefined);
  assert.equal(verifyQueries.length, 1);
  const firstResolve = firstItem(resolveQueries);
  assert.equal(firstResolve.placeId, 'place-1');
  assert.equal(firstResolve.dimension, 'overworld');
  assert.equal(firstResolve.identity.worldId, 'world-1');

  resolution = null;
  const missing = await rig.service.goto(
    { target: { kind: 'place', placeId: 'gone' } },
    testContext(),
  );
  expectFailed(missing, NAV_REASONS.TARGET_NOT_FOUND);

  resolution = {
    position: { x: 1.5, y: 64, z: 0.5 },
    dimension: 'overworld',
    stale: true,
    info: { lastSeenMs: 123 },
  };
  verifyResult = { ok: false, reason: 'TARGET_STALE', message: 'Furnace is gone', info: { observed: 'air' } };
  const staleFailed = await rig.service.goto(
    { target: { kind: 'place', placeId: 'stale-1' }, range: 1 },
    testContext(),
  );
  expectFailed(staleFailed, 'TARGET_STALE');
  assert.equal(staleFailed.arrived, true);
  assert.equal(staleFailed.verified, false);
  assert.equal(staleFailed.stale, true);
  assert.equal(staleFailed.endedBy, 'verification_failed');
  assert.deepEqual(staleFailed.error?.details, { observed: 'air' });
  assert.equal(verifyQueries.length, 2);

  verifyResult = { ok: true };
  const staleVerified = await rig.service.goto(
    { target: { kind: 'place', placeId: 'stale-1' }, range: 1 },
    testContext(),
  );
  expectCompleted(staleVerified);
  assert.equal(staleVerified.stale, true);
  assert.equal(staleVerified.verified, true);
  assert.equal(verifyQueries.length, 3);

  const noVerifyRig = createRig({
    places: {
      resolve: (): NavigationResolution => ({
        position: { x: 0.5, y: 64, z: 1.5 },
        stale: true,
      }),
    },
  });
  const staleUnverifiable = await noVerifyRig.service.goto(
    { target: { kind: 'place', label: 'enchanting_table' }, range: 1 },
    testContext(),
  );
  expectFailed(staleUnverifiable, 'TARGET_STALE');
  assert.equal(staleUnverifiable.verified, false);
});

void test('goto resolves waypoints through injected repository scope and reports stale or missing targets', async () => {
  const listQueries: WaypointListQuery[] = [];
  const repository: WaypointRepository = {
    list: (query: WaypointListQuery): readonly unknown[] => {
      listQueries.push(query);
      return [
        { name: 'Base', x: 2, y: 64, z: 0, dimension: 'overworld', worldId: 'world-1', tag: 'user' },
        { name: 'Base', x: 9, y: 64, z: 9, dimension: 'the_nether', worldId: 'world-1' },
        { name: 'OldBase', x: 5, y: 64, z: 5, dimension: 'overworld' },
      ];
    },
  };
  const waypoints = createWaypointResolver(repository);
  const rig = createRig({ waypoints });

  const okResult = await rig.service.goto(
    { target: { kind: 'waypoint', name: 'base' }, range: 1 },
    testContext(),
  );
  expectCompleted(okResult);
  assert.equal(okResult.targetKind, 'waypoint');
  assert.equal(okResult.targetLabel, 'Base');
  assert.deepEqual(okResult.target, { x: 2, y: 64, z: 0 });
  assert.deepEqual(listQueries[0], { serverKey: 'test-server', dimension: 'overworld', worldId: 'world-1' });

  const missing = await rig.service.goto(
    { target: { kind: 'waypoint', name: 'home' } },
    testContext(),
  );
  expectFailed(missing, NAV_REASONS.TARGET_NOT_FOUND);

  const oldOnly = createRig({
    waypoints: createWaypointResolver({
      list: (): readonly unknown[] => [{ name: 'OldBase', x: 5, y: 64, z: 5, dimension: 'overworld' }],
    }),
  });
  const legacyMissing = await oldOnly.service.goto(
    { target: { kind: 'waypoint', name: 'OldBase' } },
    testContext(),
  );
  expectFailed(legacyMissing, NAV_REASONS.TARGET_NOT_FOUND);

  const wrongDimension = createRig({
    waypoints: {
      resolve: (): NavigationResolution => ({
        position: { x: 2, y: 64, z: 0 },
        dimension: 'the_nether',
      }),
    },
  });
  const dimensionMismatch = await wrongDimension.service.goto(
    { target: { kind: 'waypoint', name: 'portal' } },
    testContext(),
  );
  expectFailed(dimensionMismatch, 'DIMENSION_MISMATCH');

  const staleWaypoint = createRig({
    waypoints: {
      resolve: (): NavigationResolution => ({
        position: { x: 1.5, y: 64, z: 0.5 },
        dimension: 'overworld',
        stale: true,
      }),
    },
  });
  const staleResult = await staleWaypoint.service.goto(
    { target: { kind: 'waypoint', name: 'temp' }, range: 1 },
    testContext(),
  );
  expectFailed(staleResult, 'TARGET_STALE');
  assert.equal(staleResult.endedBy, 'verification_failed');
});

void test('waypoint scoping helpers enforce world identity, dimension and coordinate validity', () => {
  const rows: readonly unknown[] = [
    { name: 'Base', x: 2.9, y: 64.2, z: 0.1, dimension: 'minecraft:overworld', worldId: 'world-1' },
    { name: 'Base', x: 9, y: 64, z: 9, dimension: 'the_nether', worldId: 'world-1' },
    { name: 'Base', x: 7, y: 64, z: 7, dimension: 'overworld' },
    { name: 'Broken', x: 'nope', y: 64, z: 0, dimension: 'overworld', worldId: 'world-1' },
    { name: 'OtherSave', x: 4, y: 64, z: 4, dimension: 'overworld', worldId: 'world-2' },
  ];

  assert.equal(normalizeDimensionName('minecraft:the_nether'), 'the_nether');
  assert.equal(normalizeDimensionName(undefined), 'overworld');

  const matched = selectWaypointRecord(rows, { name: 'base', dimension: 'overworld', worldId: 'world-1' });
  assert.ok(matched);
  assert.deepEqual(matched.position, { x: 2, y: 64, z: 0 });
  assert.equal(matched.record.worldId, 'world-1');

  const nether = selectWaypointRecord(rows, { name: 'BASE', dimension: 'the_nether', worldId: 'world-1' });
  assert.ok(nether);
  assert.deepEqual(nether.position, { x: 9, y: 64, z: 9 });

  assert.equal(selectWaypointRecord(rows, { name: 'Base', dimension: 'overworld', worldId: 'world-2' }), null);
  assert.equal(selectWaypointRecord(rows, { name: 'Broken', dimension: 'overworld', worldId: 'world-1' }), null);
  assert.equal(selectWaypointRecord(rows, { name: 'OtherSave', dimension: 'overworld', worldId: 'world-1' }), null);

  const unscoped = selectWaypointRecord(rows, { name: 'Base', dimension: 'overworld' });
  assert.ok(unscoped);
  assert.equal(unscoped.record.worldId, undefined);

  assert.equal(waypointMatchesIdentity(matched.record, TEST_IDENTITY, 'overworld'), true);
  assert.equal(waypointMatchesIdentity(matched.record, TEST_IDENTITY, 'the_nether'), false);
  assert.equal(waypointMatchesIdentity(matched.record, { ...TEST_IDENTITY, worldId: 'world-2' }, 'overworld'), false);
});

/* ----------------------- goto: validation, timeout, cancel ------------------- */

void test('goto rejects invalid targets and dimension mismatches before creating a task', async () => {
  const rig = createRig();
  const invalid = await rig.service.goto(
    { target: { kind: 'position', x: Number.NaN, y: 64, z: 0 } },
    testContext(),
  );
  expectFailed(invalid, 'INVALID_ARGS');
  assert.equal(invalid.error?.code, 'INVALID_ARGS');
  assert.equal(invalid.taskId, undefined);
  assert.equal(rig.service.listTasks().length, 0);

  const invalidBlock = await rig.service.goto(
    { target: { kind: 'block', block: '  ' } },
    testContext(),
  );
  expectFailed(invalidBlock, 'INVALID_ARGS');

  const invalidEntity = await rig.service.goto(
    { target: { kind: 'entity' } },
    testContext(),
  );
  expectFailed(invalidEntity, 'INVALID_ARGS');

  const mismatch = await rig.service.goto(
    positionTarget(1.5, 64, 0.5, { dimension: 'the_nether' }),
    testContext(),
  );
  expectFailed(mismatch, 'DIMENSION_MISMATCH');
  assert.equal(mismatch.error?.code, 'INVALID_ARGS');
  assert.deepEqual(errorOf(mismatch).details, {
    requestedDimension: 'the_nether',
    currentDimension: 'overworld',
  });
  assert.equal(rig.mover.moveCalls, 0);

  const followInvalid = await rig.service.follow({ target: {} }, testContext());
  expectFailed(followInvalid, 'INVALID_ARGS');
  assert.equal(followInvalid.action, 'follow');
});

void test('goto reports timeout for an already expired deadline and cancels on abort signal', async () => {
  const rig = createRig();
  const expired = await rig.service.goto(
    positionTarget(2.5, 64, 0.5),
    testContext({ deadlineMs: rig.clock.now() }),
  );
  assert.equal(expired.ok, false);
  assert.equal(expired.state, 'timeout');
  assert.equal(expired.reason, NAV_REASONS.TIMEOUT);
  assert.equal(expired.endedBy, 'timeout');
  assert.equal(expired.error?.code, 'TIMEOUT');
  assert.equal(rig.mover.moveCalls, 0);

  const gate = createGate();
  const entered = createGate();
  const pausedRig = createRig({
    moverOptions: {
      beforeMove: async (_request, index): Promise<void> => {
        if (index === 1) {
          entered.resolve();
          await gate.promise;
        }
      },
    },
  });
  const controller = new AbortController();
  const background = await pausedRig.service.goto(
    positionTarget(3.5, 64, 0.5, { background: true }),
    testContext({ signal: controller.signal }),
  );
  assert.equal(background.state, 'running');
  assert.equal(background.running, true);
  assert.equal(background.ok, true);
  await entered.promise;
  assert.equal(pausedRig.service.status(background.taskId).state, 'running');

  controller.abort('owner cancelled movement');
  const cancelled = pausedRig.service.status(background.taskId);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.reason, NAV_REASONS.CANCELLED);
  assert.equal(cancelled.message, 'owner cancelled movement');
  assert.equal(cancelled.error?.code, 'CANCELLED');
  assert.equal(cancelled.endedBy, 'cancelled');
  await pausedRig.service.stop();
  assert.ok(pausedRig.mover.releaseCalls >= 1);

  gate.resolve();
  await flush();
  assert.equal(pausedRig.service.status(background.taskId).state, 'cancelled');
  assert.equal(pausedRig.mover.moveCalls, 1);
});

void test('goto stops on danger, low health and mid-path damage spikes', async () => {
  const lowRig = createRig({ worldOptions: { health: 9 } });
  const low = await lowRig.service.goto(positionTarget(2.5, 64, 0.5), testContext());
  expectFailed(low, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(low.progress?.moves, 0);
  assert.equal(lowRig.mover.moveCalls, 0);

  const collapsingRig = createRig({
    moverOptions: {
      afterMove: (index): void => {
        if (index === 1) collapsingRig.world.health = 6;
      },
    },
  });
  const hurt = await collapsingRig.service.goto(positionTarget(3.5, 64, 0.5), testContext());
  expectFailed(hurt, NAV_REASONS.DANGER_LOW_HEALTH);
  assert.equal(hurt.progress?.moves, 1);
  assert.equal(collapsingRig.mover.moveCalls, 1);
  assert.deepEqual(collapsingRig.world.position, { x: 1.5, y: 64, z: 0.5 });

  const lavaRig = createRig({ worldOptions: { inLava: true } });
  const lava = await lavaRig.service.goto(positionTarget(2.5, 64, 0.5), testContext());
  expectFailed(lava, NAV_REASONS.DANGER_LAVA);
});

void test('goto reports TARGET_RESOLVER_UNAVAILABLE style capability errors without ports', async () => {
  const rig = createRig({ worldOptions: { searchableBlocks: [] } });
  const place = await rig.service.goto({ target: { kind: 'place', placeId: 'p' } }, testContext());
  expectFailed(place, 'UNSUPPORTED_TARGET');
  assert.equal(place.error?.code, 'UNSUPPORTED_BY_MODE');

  const waypoint = await rig.service.goto({ target: { kind: 'waypoint', name: 'base' } }, testContext());
  expectFailed(waypoint, 'UNSUPPORTED_TARGET');

  const noPorts = createRig({
    worldOptions: {
      blocks: [[2, 64, 0, 'stone']],
      searchableBlocks: [{ block: 'stone', x: 2, y: 64, z: 0 }],
      entities: [{ id: 1, type: 'zombie', position: { x: 2.5, y: 64, z: 0.5 } }],
    },
  });
  const baseDeps = noPorts.deps;
  const customWorld = new FakeWorld({
    entities: [{ id: 1, type: 'zombie', position: { x: 2.5, y: 64, z: 0.5 } }],
  });
  const minimalWorld: NavigationWorldPort = {
    state: (): Promise<NavigationWorldState> => customWorld.state(),
    blocksAt: (query: NavigationBlocksQuery): NavigationBlocksResult => customWorld.blocksAt(query),
  };
  const minimalService = createNavigationService({
    ...baseDeps,
    world: minimalWorld,
    mover: new FakeMover(customWorld),
  });
  const noFind = await minimalService.goto({ target: { kind: 'block', block: 'stone' } }, testContext());
  expectFailed(noFind, 'UNSUPPORTED_TARGET');
  assert.equal(noFind.error?.code, 'UNSUPPORTED_BY_MODE');
  const noEntities = await minimalService.goto({ target: { kind: 'entity', type: 'zombie' } }, testContext());
  expectFailed(noEntities, 'UNSUPPORTED_TARGET');
});

/* ----------------------------- background + stop ---------------------------- */

void test('background goto exposes running status, rejects concurrent tasks and stops only itself', async () => {
  const gate = createGate();
  const entered = createGate();
  const rig = createRig({
    moverOptions: {
      beforeMove: async (_request, index): Promise<void> => {
        if (index === 1) {
          entered.resolve();
          await gate.promise;
        }
      },
    },
  });

  const started = await rig.service.goto(
    positionTarget(3.5, 64, 0.5, { background: true, timeoutMs: 10_000 }),
    testContext(),
  );
  assert.equal(started.ok, true);
  assert.equal(started.state, 'running');
  assert.equal(started.running, true);
  assert.equal(started.taskId, 'nav-task-1');
  const taskId = started.taskId ?? '';
  assert.equal(rig.service.status().taskId, taskId);
  assert.equal(rig.service.status(taskId).state, 'running');
  assert.equal(rig.service.getTask(taskId)?.state, 'running');

  await entered.promise;
  const running = rig.service.status(taskId);
  if (running.state !== 'running') throw new Error(`expected running task, got ${running.state}`);
  assert.equal(running.progress?.moves, 0);

  const busy = await rig.service.goto(positionTarget(1.5, 64, 0.5), testContext());
  expectFailed(busy, 'BUSY');
  assert.equal(busy.taskId, undefined);
  assert.deepEqual(busy.error?.details, { activeTaskId: taskId });
  assert.equal(rig.service.status(taskId).state, 'running');

  const missing = await rig.service.stop('does-not-exist');
  assert.equal(missing.ok, false);
  assert.equal(missing.stopped, false);
  assert.equal(missing.reason, 'TASK_NOT_FOUND');
  assert.equal(missing.state, 'idle');
  assert.equal(rig.service.status(taskId).state, 'running');

  const stopped = await rig.service.stop(taskId);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.state, 'cancelled');
  assert.equal(stopped.taskId, taskId);
  assert.equal(stopped.reason, NAV_REASONS.CANCELLED);
  assert.equal(rig.mover.releaseCalls, 1);

  const after = rig.service.status(taskId);
  assert.equal(after.ok, false);
  assert.equal(after.state, 'cancelled');
  assert.equal(after.running, false);
  assert.equal(after.reason, NAV_REASONS.CANCELLED);
  assert.equal(after.endedBy, 'cancelled');
  assert.ok(typeof after.message === 'string' && after.message.length > 0);

  const again = await rig.service.stop(taskId);
  assert.equal(again.ok, true);
  assert.equal(again.stopped, false);
  assert.equal(again.state, 'cancelled');

  const idle = rig.service.status();
  assert.equal(idle.state, 'idle');
  assert.equal(idle.ok, true);
  assert.equal(idle.taskId, null);
  const notFound = rig.service.status('missing-id');
  assert.equal(notFound.ok, false);
  assert.equal(notFound.state, 'not_found');
  assert.equal(notFound.reason, 'TASK_NOT_FOUND');

  gate.resolve();
  await flush();
  assert.equal(rig.service.status(taskId).state, 'cancelled');
  assert.equal(rig.mover.moveCalls, 1);

  const next = await rig.service.goto(positionTarget(1.5, 64, 0.5, { timeoutMs: 5000 }), testContext());
  expectCompleted(next);
  assert.equal(next.taskId, 'nav-task-2');
  assert.equal(rig.service.listTasks().length, 2);
  assert.equal(rig.service.list()[1]?.taskId, next.taskId);
});

void test('stop() without a task id cancels the active navigation task and ignores finished ones', async () => {
  const gate = createGate();
  const entered = createGate();
  const rig = createRig({
    worldOptions: {
      entities: [{ id: 6, username: 'Runner', type: 'player', position: { x: 6.5, y: 64, z: 0.5 } }],
    },
    moverOptions: {
      beforeMove: async (_request, index): Promise<void> => {
        if (index === 1) {
          entered.resolve();
          await gate.promise;
        }
      },
    },
  });
  const idleStop = await rig.service.stop();
  assert.equal(idleStop.ok, true);
  assert.equal(idleStop.stopped, false);
  assert.equal(idleStop.taskId, null);
  assert.equal(idleStop.state, 'idle');

  const started = await rig.service.follow(
    { target: { player: 'Runner' }, range: 1, background: true, timeoutMs: 10_000 },
    testContext(),
  );
  assert.equal(started.state, 'running');
  await entered.promise;
  const stopped = await rig.service.stop(undefined, 'follow cancelled');
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.cancelReason, 'follow cancelled');
  const status = rig.service.status(started.taskId);
  assert.equal(status.state, 'cancelled');
  assert.equal(status.message, 'follow cancelled');
  gate.resolve();
  await flush();
});

/* ---------------------------------- follow --------------------------------- */

void test('follow approaches and tracks a moving entity until within range (once)', async () => {
  const rig = createRig({
    worldOptions: {
      entities: [{ id: 42, username: 'Alex', type: 'player', position: { x: 3.5, y: 64, z: 0.5 } }],
    },
    moverOptions: {
      afterMove: (index): void => {
        const entity = rig.world.entityList[0];
        if (entity && index <= 2) entity.position = { x: entity.position.x + 0.5, y: entity.position.y, z: entity.position.z };
      },
    },
  });
  const result = await rig.service.follow(
    { target: { player: 'Alex' }, range: 1, once: true, timeoutMs: 10_000 },
    testContext(),
  );
  expectCompleted(result);
  assert.equal(result.action, 'follow');
  assert.equal(result.arrived, true);
  assert.equal(result.following, true);
  assert.equal(result.reason, NAV_REASONS.ARRIVED);
  assert.equal(result.endedBy, 'arrived');
  assert.equal(result.targetKind, 'entity');
  assert.equal(result.targetLabel, 'Alex');
  assert.equal(result.taskId, 'nav-task-1');
  assert.ok((result.distance ?? Infinity) <= 1, `expected distance <= 1, got ${String(result.distance)}`);
  assert.equal(result.target?.x, 4.5);
  assert.ok((result.progress?.moves ?? 0) >= 3);
  const status = rig.service.status(result.taskId);
  assert.equal(status.state, 'completed');
});

void test('follow resolves player targets by username and reports initial target not found', async () => {
  const rig = createRig({
    worldOptions: {
      entities: [{ id: 3, username: 'Steve', type: 'player', position: { x: 1.5, y: 64, z: 0.5 } }],
    },
  });
  const result = await rig.service.follow(
    { target: { player: 'steve' }, distance: 1.5, once: true, timeoutMs: 5000 },
    testContext(),
  );
  expectCompleted(result);
  assert.equal(result.targetLabel, 'Steve');
  assert.equal(result.progress?.moves, 0);

  const missing = await rig.service.follow(
    { target: { player: 'Alex' }, timeoutMs: 5000 },
    testContext(),
  );
  expectFailed(missing, NAV_REASONS.TARGET_NOT_FOUND);
  assert.equal(missing.endedBy, 'target_not_found');
  assert.equal(missing.taskId, 'nav-task-2');
  assert.equal(rig.service.getTask('nav-task-2')?.state, 'failed');
});

void test('continuous follow times out after staying within range past its deadline', async () => {
  const rig = createRig({
    worldOptions: {
      entities: [{ id: 1, name: 'cow', type: 'passive', position: { x: 1.0, y: 64, z: 0.5 } }],
    },
  });
  const result = await rig.service.follow(
    { target: { type: 'cow' }, range: 3, timeoutMs: 500, pollMs: 200 },
    testContext(),
  );
  assert.equal(result.ok, false);
  assert.equal(result.state, 'timeout');
  assert.equal(result.reason, NAV_REASONS.TIMEOUT);
  assert.equal(result.endedBy, 'timeout');
  assert.equal(result.error?.code, 'TIMEOUT');
  assert.equal(result.following, true);
  assert.equal(result.progress?.moves, 0);
  assert.ok(result.elapsedMs >= 500, `expected elapsed >= 500, got ${String(result.elapsedMs)}`);
  assert.equal(rig.mover.moveCalls, 0);
});

void test('follow reports TARGET_LOST when the followed entity disappears', async () => {
  const rig = createRig({
    worldOptions: {
      entities: [{ id: 9, username: 'Bob', type: 'player', position: { x: 5.5, y: 64, z: 0.5 } }],
    },
    moverOptions: {
      afterMove: (index): void => {
        if (index === 1) rig.world.entityList.splice(0);
      },
    },
  });
  const result = await rig.service.follow(
    { target: { entityId: 9 }, range: 3, timeoutMs: 10_000 },
    testContext(),
  );
  expectFailed(result, NAV_REASONS.TARGET_LOST);
  assert.equal(result.endedBy, 'target_lost');
  assert.equal(result.following, true);
  assert.equal(result.error?.code, 'ACTION_FAILED');
  assert.ok(rig.mover.moveCalls >= 1);
});

void test('background follow can be stopped via its task id', async () => {
  const gate = createGate();
  const entered = createGate();
  const rig = createRig({
    worldOptions: {
      entities: [{ id: 5, username: 'Alex', type: 'player', position: { x: 6.5, y: 64, z: 0.5 } }],
    },
    moverOptions: {
      beforeMove: async (_request, index): Promise<void> => {
        if (index === 1) {
          entered.resolve();
          await gate.promise;
        }
      },
    },
  });
  const started = await rig.service.follow(
    { target: { player: 'Alex' }, range: 2, background: true, timeoutMs: 10_000 },
    testContext(),
  );
  assert.equal(started.state, 'running');
  assert.equal(started.following, true);
  assert.equal(started.targetLabel, 'Alex');
  const taskId = started.taskId ?? '';
  await entered.promise;
  const running = rig.service.status(taskId);
  assert.equal(running.state, 'running');
  assert.equal(running.following, true);
  assert.equal(typeof running.distance, 'number');

  const stopped = await rig.service.stop(taskId);
  assert.equal(stopped.stopped, true);
  const cancelled = rig.service.status(taskId);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.reason, NAV_REASONS.CANCELLED);
  assert.equal(cancelled.endedBy, 'cancelled');
  gate.resolve();
  await flush();
  assert.equal(rig.service.status(taskId).state, 'cancelled');
  assert.equal(rig.service.status().state, 'idle');
});

void test('follow rejects invalid targets and dimension mismatches before creating a task', async () => {
  const rig = createRig({
    worldOptions: {
      entities: [{ id: 2, type: 'zombie', position: { x: 2.5, y: 64, z: 0.5 } }],
    },
  });
  const invalidRange = await rig.service.follow(
    { target: { type: 'zombie' }, range: 0 },
    testContext(),
  );
  expectFailed(invalidRange, 'INVALID_ARGS');

  const mismatch = await rig.service.follow(
    { target: { type: 'zombie' }, dimension: 'minecraft:the_nether' },
    testContext(),
  );
  expectFailed(mismatch, 'DIMENSION_MISMATCH');
  assert.equal(rig.service.listTasks().length, 0);

  const sameDimension = await rig.service.follow(
    { target: { type: 'zombie' }, dimension: 'minecraft:overworld', range: 2, once: true, timeoutMs: 5000 },
    testContext(),
  );
  expectCompleted(sameDimension);
});

void test('navigation task history is bounded by taskHistoryLimit', async () => {
  const rig = createRig({ taskHistoryLimit: 2 });
  const first = await rig.service.goto(positionTarget(0.5, 64, 0.5), testContext());
  const second = await rig.service.goto(positionTarget(0.5, 64, 0.5), testContext());
  const third = await rig.service.goto(positionTarget(0.5, 64, 0.5), testContext());
  expectCompleted(first);
  expectCompleted(second);
  expectCompleted(third);
  assert.equal(rig.service.listTasks().length, 2);
  assert.equal(rig.service.getTask(first.taskId ?? ''), null);
  assert.equal(rig.service.getTask(second.taskId ?? '')?.state, 'completed');
  assert.equal(rig.service.getTask(third.taskId ?? '')?.state, 'completed');
});

/* ------------------------- resolver helper type usage ----------------------- */

void test('place and waypoint resolver verify hook is optional and receives identity', async () => {
  const verifyQueries: WaypointVerifyQuery[] = [];
  const resolver: WaypointResolverPort = {
    resolve: (query: WaypointResolveQuery): NavigationResolution => ({
      position: { x: 1.5, y: 64, z: 0.5 },
      dimension: 'overworld',
      label: query.name,
      stale: true,
    }),
    verify: async (query: WaypointVerifyQuery): Promise<NavigationVerification> => {
      verifyQueries.push(query);
      await Promise.resolve();
      return { valid: true };
    },
  };
  const rig = createRig({ waypoints: resolver });
  const result = await rig.service.goto({ target: { kind: 'waypoint', name: 'camp' }, range: 1 }, testContext());
  expectCompleted(result);
  assert.equal(result.stale, true);
  assert.equal(result.verified, true);
  assert.equal(verifyQueries.length, 1);
  const verifyQuery = firstItem(verifyQueries);
  assert.equal(verifyQuery.name, 'camp');
  assert.equal(verifyQuery.identity.worldId, 'world-1');
  assert.ok(verifyQuery.position.x === 0.5);
});
