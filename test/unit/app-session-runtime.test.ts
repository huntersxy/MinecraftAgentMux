import test from 'node:test';
import assert from 'node:assert/strict';

import type {
  ActionContext,
  AdapterCapabilities,
  AdapterContextPort,
  AdapterContextStatus,
  AdapterEventBatch,
  AdapterPlayerRef,
  ClockPort,
  EnvPort,
  IdPort,
  LoggerPort,
  PlatformPorts,
  PlayerSnapshot,
  SessionIdentity,
} from '../../src/ports/index.ts';
import { AgentError } from '../../src/shared/errors.ts';
import type { ProcessCore } from '../../src/app/runtime-core.ts';
import {
  createSessionRuntime,
  type SessionAcquisitionToolService,
  type SessionNavigationOverride,
  type SessionServiceOverrides,
  type SessionToolCallOptions,
} from '../../src/app/session-runtime.ts';
import {
  PRESET_ERROR_CODES,
  clonePresetManifest,
  createPresetRegistry,
  type PresetManifest,
  type PresetRegistry,
  type PresetRepository,
} from '../../src/modules/automation/index.ts';
import type { MemoryModule } from '../../src/modules/memory/index.ts';
import type { GetResult, SearchResult, SearchService } from '../../src/modules/acquisition/index.ts';
import {
  perceptionScopeKey,
  type AtlasCellRecord,
  type AtlasCoverageRecord,
  type AtlasHotspotRecord,
  type AtlasRepository,
  type ContainerItemIndexRecord,
  type ContainerItemSearchQuery,
  type PerceivedPlace,
  type PassiveSchedulerPort,
} from '../../src/modules/perception/index.ts';
import type { FollowArgs, GotoArgs, NavigationTaskResult } from '../../src/modules/navigation/index.ts';
import type { MemoryContextSearchOptions } from '../../src/runtime/adapters/memory-context-provider.ts';
import type {
  ContainerSnapshotReader,
  RawBackendArgs,
} from '../../src/runtime/backends/index.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import { createPresetSandbox } from '../../src/runtime/sandbox/preset-sandbox.ts';
import { ALL_TOOL_DEFINITIONS } from '../../src/tools/definitions/index.ts';
import { TOOL_ERROR_CODES, type ToolCallResult } from '../../src/tools/core/index.ts';

/* -------------------------------------------------------------------------- */
/* Constants and small guards                                                 */
/* -------------------------------------------------------------------------- */

const NOW_MS = Date.UTC(2026, 11, 24, 12, 0, 0);
const IDENTITY: SessionIdentity = Object.freeze({
  serverKey: 'Test-Server',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'minecraft:Overworld',
  worldId: 'Save A',
});
const EXPECTED_SCOPE_KEY = 'test-server|overworld|Save%20A';
const OWNER_UUID = '11111111-1111-4111-8111-111111111111';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function asRecord(value: unknown, message = 'expected object'): Record<string, unknown> {
  assert.ok(isRecord(value), message);
  return value;
}

function asArray(value: unknown, message = 'expected array'): readonly unknown[] {
  assert.ok(isUnknownArray(value), message);
  return value;
}

function toNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function structuredOf(result: ToolCallResult): Record<string, unknown> {
  assert.ok(result.structured !== undefined, 'tool result should carry a structured payload');
  return asRecord(result.structured, 'expected structured payload to be an object');
}

async function expectAgentError(
  run: () => unknown,
  code: string,
): Promise<AgentError> {
  let caught: unknown;
  try {
    await run();
  } catch (error: unknown) {
    caught = error;
  }
  assert.ok(caught instanceof AgentError, `expected AgentError(${code}), got ${String(caught)}`);
  assert.equal(caught.code, code);
  return caught;
}

/* -------------------------------------------------------------------------- */
/* Test doubles                                                               */
/* -------------------------------------------------------------------------- */

class FakeClock implements ClockPort {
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

class FakeIds implements IdPort {
  private next = 0;

  uuid(): string {
    this.next += 1;
    return `session-test-${String(this.next)}`;
  }
}

interface LogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  readonly extra: unknown;
}

interface TestLogger extends LoggerPort {
  readonly entries: LogEntry[];
}

function createLogger(): TestLogger {
  const entries: LogEntry[] = [];
  const push = (level: LogEntry['level'], message: string, extra?: unknown): void => {
    entries.push({ level, message, extra });
  };
  return {
    entries,
    debug(message: string, extra?: unknown): void {
      push('debug', message, extra);
    },
    info(message: string, extra?: unknown): void {
      push('info', message, extra);
    },
    warn(message: string, extra?: unknown): void {
      push('warn', message, extra);
    },
    error(message: string, extra?: unknown): void {
      push('error', message, extra);
    },
  };
}

class FakePresetRepository implements PresetRepository {
  readonly stored = new Map<string, PresetManifest>();

  private key(scopeKey: string, name: string): string {
    return `${scopeKey}\u0000${name}`;
  }

  list(scopeKey: string): Promise<PresetManifest[]> {
    const prefix = `${scopeKey}\u0000`;
    const rows = [...this.stored.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, manifest]) => clonePresetManifest(manifest));
    return Promise.resolve(rows);
  }

  get(scopeKey: string, name: string): Promise<PresetManifest | null> {
    const found = this.stored.get(this.key(scopeKey, name));
    return Promise.resolve(found === undefined ? null : clonePresetManifest(found));
  }

  upsert(scopeKey: string, preset: PresetManifest): Promise<void> {
    this.stored.set(this.key(scopeKey, preset.name), clonePresetManifest(preset));
    return Promise.resolve();
  }

  delete(scopeKey: string, name: string): Promise<boolean> {
    return Promise.resolve(this.stored.delete(this.key(scopeKey, name)));
  }

  setEnabled(scopeKey: string, name: string, enabled: boolean): Promise<PresetManifest | null> {
    const storageKey = this.key(scopeKey, name);
    const found = this.stored.get(storageKey);
    if (found === undefined) return Promise.resolve(null);
    const updated: PresetManifest = { ...clonePresetManifest(found), enabled };
    this.stored.set(storageKey, updated);
    return Promise.resolve(clonePresetManifest(updated));
  }
}

interface HotspotListCall {
  readonly scopeKey: string;
  readonly filter: unknown;
}

class FakeAtlasRepository implements AtlasRepository {
  readonly hotspots: AtlasHotspotRecord[] = [];
  readonly listHotspotCalls: HotspotListCall[] = [];
  readonly searchQueries: ContainerItemSearchQuery[] = [];

  upsertHotspot(record: AtlasHotspotRecord): Promise<void> {
    const index = this.hotspots.findIndex(
      (item) => item.scopeKey === record.scopeKey && item.id === record.id,
    );
    if (index >= 0) this.hotspots.splice(index, 1, record);
    else this.hotspots.push(record);
    return Promise.resolve();
  }

  upsertHotspots(records: readonly AtlasHotspotRecord[]): Promise<void> {
    for (const record of records) {
      const index = this.hotspots.findIndex(
        (item) => item.scopeKey === record.scopeKey && item.id === record.id,
      );
      if (index >= 0) this.hotspots.splice(index, 1, record);
      else this.hotspots.push(record);
    }
    return Promise.resolve();
  }

  getHotspot(scopeKey: string, id: string): Promise<AtlasHotspotRecord | null> {
    const found = this.hotspots.find((item) => item.scopeKey === scopeKey && item.id === id);
    return Promise.resolve(found ?? null);
  }

  listHotspots(scopeKey: string, filter?: unknown): Promise<AtlasHotspotRecord[]> {
    this.listHotspotCalls.push({ scopeKey, filter });
    return Promise.resolve(this.hotspots.filter((item) => item.scopeKey === scopeKey));
  }

  deleteHotspots(): Promise<number> {
    return Promise.resolve(0);
  }

  upsertCells(): Promise<void> {
    return Promise.resolve();
  }

  listCells(): Promise<AtlasCellRecord[]> {
    return Promise.resolve([]);
  }

  upsertCoverage(): Promise<void> {
    return Promise.resolve();
  }

  getCoverage(): Promise<AtlasCoverageRecord | null> {
    return Promise.resolve(null);
  }

  listCoverage(): Promise<AtlasCoverageRecord[]> {
    return Promise.resolve([]);
  }

  upsertContainerItems(): Promise<void> {
    return Promise.resolve();
  }

  searchContainerItems(query?: ContainerItemSearchQuery): Promise<ContainerItemIndexRecord[]> {
    if (query !== undefined) this.searchQueries.push(query);
    return Promise.resolve([]);
  }

  deleteContainerItem(): Promise<boolean> {
    return Promise.resolve(false);
  }

  deleteContainerItemsAt(): Promise<number> {
    return Promise.resolve(0);
  }

  clearContainerItems(): Promise<number> {
    return Promise.resolve(0);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
}

interface FakeMemoryHandle {
  readonly memory: MemoryModule;
  readonly searchCalls: MemoryContextSearchOptions[];
  readonly disposeCalls: () => number;
}

function createFakeMemory(): FakeMemoryHandle {
  let disposeCount = 0;
  const searchCalls: MemoryContextSearchOptions[] = [];
  const nowIso = new Date(NOW_MS).toISOString();
  const hub = {
    search(options?: MemoryContextSearchOptions): Promise<unknown> {
      searchCalls.push(options ?? {});
      return Promise.resolve({
        hits: [
          {
            domain: 'world',
            id: 'home',
            summary: 'Home is near 4,64,4',
            score: 0.9,
            updatedAt: nowIso,
          },
        ],
      });
    },
    directiveHints(): Promise<unknown> {
      return Promise.resolve({ context: 'Owner prefers fishing at dawn', experiences: [] });
    },
  };
  const memory = {
    hub,
    dispose(): Promise<void> {
      disposeCount += 1;
      return Promise.resolve();
    },
  } as unknown as MemoryModule;
  return { memory, searchCalls, disposeCalls: () => disposeCount };
}

interface Fixtures {
  readonly clock: FakeClock;
  readonly ids: FakeIds;
  readonly platform: PlatformPorts;
  readonly memory: FakeMemoryHandle;
  readonly presetRepository: FakePresetRepository;
  readonly presetRegistry: PresetRegistry;
}

function createFixtures(): Fixtures {
  const clock = new FakeClock();
  const ids = new FakeIds();
  const platform: PlatformPorts = { ...nodePlatform, clock, ids };
  const memory = createFakeMemory();
  const presetRepository = new FakePresetRepository();
  const presetRegistry = createPresetRegistry({
    repository: presetRepository,
    clock,
    ids,
  });
  return { clock, ids, platform, memory, presetRepository, presetRegistry };
}

interface TestCoreOptions {
  readonly platform: PlatformPorts;
  readonly memory: MemoryModule;
  readonly atlasRepository?: AtlasRepository | null;
  readonly presetRegistry?: PresetRegistry | null;
  readonly adapterContext?: AdapterContextPort | null;
}

interface TestCoreHandle {
  readonly core: ProcessCore;
  readonly closeCalls: () => number;
  readonly dbCloseCalls: () => number;
}

function createTestCore(options: TestCoreOptions): TestCoreHandle {
  let closeCount = 0;
  let dbCloseCount = 0;
  const env: EnvPort = { get: (): string | undefined => undefined };
  const db = {
    pool: null,
    appliedMigrations: [] as readonly string[],
    owned: false,
    close: (): Promise<void> => {
      dbCloseCount += 1;
      return Promise.resolve();
    },
  };
  const core: ProcessCore = {
    platform: options.platform,
    env,
    db,
    memory: options.memory,
    memoryRepository: null,
    atlasRepository: options.atlasRepository ?? null,
    presetRepository: null,
    presetRegistry: options.presetRegistry ?? null,
    presetSandbox: createPresetSandbox({}),
    adapterContext: options.adapterContext ?? null,
    close: async (): Promise<void> => {
      closeCount += 1;
      await db.close();
    },
  };
  return { core, closeCalls: () => closeCount, dbCloseCalls: () => dbCloseCount };
}

interface RawCall {
  readonly method: string;
  readonly args: unknown;
}

class FakeRawBackend {
  readonly calls: RawCall[] = [];
  readonly stateValue = {
    position: { x: 0.5, y: 64, z: 0.5 },
    dimension: 'overworld',
    inWorld: true,
    health: 20,
    food: 20,
    oxygen: 300,
    onGround: true,
    inWater: false,
    inLava: false,
    dead: false,
    flying: false,
    gameMode: 'survival',
  };

  private record(method: string, args?: unknown): void {
    this.calls.push({ method, args });
  }

  callsOf(method: string): readonly unknown[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.args);
  }

  lastArgs(method: string): Record<string, unknown> {
    const values = this.callsOf(method);
    const last = values.at(-1);
    assert.ok(last !== undefined, `expected ${method} to have been called`);
    return asRecord(last, `expected ${method} args to be an object`);
  }

  private snapshot(): Record<string, unknown> {
    return {
      ...this.stateValue,
      position: { ...this.stateValue.position },
    };
  }

  status(): unknown {
    this.record('status');
    return { ok: true, connected: true, backend: 'fake' };
  }

  state(): unknown {
    this.record('state');
    return this.snapshot();
  }

  observe(args: RawBackendArgs): unknown {
    this.record('observe', args);
    return {
      ok: true,
      state: this.snapshot(),
      nearbyBlocks: { radius: 8, nonAir: 0 },
      nearbyEntities: { entities: [] },
    };
  }

  inventory(): unknown {
    this.record('inventory');
    return { ok: true, items: [{ name: 'fishing_rod', count: 1 }], counts: { fishing_rod: 1 } };
  }

  equip(args: RawBackendArgs): unknown {
    this.record('equip', args);
    return { ok: true, item: args['item'] ?? null, destination: args['destination'] ?? 'hand' };
  }

  interact(args: RawBackendArgs): unknown {
    this.record('interact', args);
    return { ok: true, action: args['action'] ?? null };
  }

  look(args: RawBackendArgs): unknown {
    this.record('look', args);
    return { ok: true, yaw: args['yaw'] ?? null, pitch: args['pitch'] ?? null };
  }

  move(args: RawBackendArgs): unknown {
    this.record('move', args);
    return {
      ok: true,
      forward: args['forward'] ?? 0,
      strafe: args['strafe'] ?? 0,
      jump: args['jump'] === true,
      durationMs: args['durationMs'] ?? null,
    };
  }

  chat(args: RawBackendArgs): unknown {
    this.record('chat', args);
    return { ok: true, message: args['message'] ?? '' };
  }

  stop(args: RawBackendArgs): unknown {
    this.record('stop', args);
    return { ok: true, stopped: false, action: 'stop' };
  }

  blocksAt(args: RawBackendArgs): unknown {
    this.record('blocksAt', args);
    const positions = isUnknownArray(args['positions']) ? args['positions'] : [];
    const blocks: unknown[] = [];
    for (const row of positions) {
      if (!isRecord(row)) continue;
      const x = toNumber(row['x']);
      const y = toNumber(row['y']);
      const z = toNumber(row['z']);
      if (x === null || y === null || z === null) continue;
      blocks.push({ x, y, z, name: y < 64 ? 'stone' : 'air' });
    }
    return { ok: true, blocks };
  }

  findBlocks(args: RawBackendArgs): unknown {
    this.record('findBlocks', args);
    return { ok: true, blocks: [{ x: 0, y: 64, z: 0, name: 'water' }] };
  }
}

interface GotoCall {
  readonly args: GotoArgs;
  readonly ctx: ActionContext;
}

interface FollowCall {
  readonly args: FollowArgs;
  readonly ctx: ActionContext;
}

interface StopCall {
  readonly taskId: string | undefined;
  readonly reason: string | undefined;
}

interface FakeNavigationHandle {
  readonly service: SessionNavigationOverride;
  readonly gotoCalls: GotoCall[];
  readonly followCalls: FollowCall[];
  readonly stopCalls: StopCall[];
}

function createFakeNavigation(): FakeNavigationHandle {
  const gotoCalls: GotoCall[] = [];
  const followCalls: FollowCall[] = [];
  const stopCalls: StopCall[] = [];
  const completed = (
    action: 'goto' | 'follow',
    taskId: string | undefined,
  ): NavigationTaskResult => ({
    ok: true,
    action,
    state: 'completed',
    running: false,
    engine: 'fake-navigation',
    startedAt: NOW_MS,
    elapsedMs: 1,
    deadlineMs: NOW_MS + 60_000,
    arrived: true,
    ...(taskId !== undefined ? { taskId } : {}),
  });
  const service: SessionNavigationOverride = {
    goto(args: GotoArgs, ctx: ActionContext): Promise<NavigationTaskResult> {
      gotoCalls.push({ args, ctx });
      return Promise.resolve(completed('goto', ctx.traceId));
    },
    follow(args: FollowArgs, ctx: ActionContext): Promise<NavigationTaskResult> {
      followCalls.push({ args, ctx });
      return Promise.resolve(completed('follow', ctx.traceId));
    },
    stop(taskId?: string, cancelReason?: string): Promise<unknown> {
      stopCalls.push({ taskId, reason: cancelReason });
      return Promise.resolve({
        ok: true,
        action: 'stop',
        stopped: false,
        taskId: taskId ?? null,
        state: 'idle',
      });
    },
  };
  return { service, gotoCalls, followCalls, stopCalls };
}

class FakeAdapterContext implements AdapterContextPort {
  readonly snapshotRequests: AdapterPlayerRef[] = [];
  eventRequestCount = 0;
  private readonly availableFlag: boolean;
  private readonly tokens: readonly string[];

  constructor(available: boolean, tokens: readonly string[]) {
    this.availableFlag = available;
    this.tokens = tokens;
  }

  availability(): Promise<AdapterContextStatus> {
    const status: AdapterContextStatus = this.availableFlag
      ? { available: true, capabilities: this.tokens }
      : { available: false, reason: 'no-capabilities', capabilities: [] };
    return Promise.resolve(status);
  }

  getCapabilities(): Promise<AdapterCapabilities | null> {
    if (!this.availableFlag) return Promise.resolve(null);
    return Promise.resolve({
      schemaVersion: 1,
      source: 'adapter-mod',
      protocolVersion: 1,
      modVersion: 'test-mod',
      capabilities: this.tokens,
      eventEpoch: 'epoch-1',
      eventCursor: { firstSeq: 1 },
    });
  }

  getPlayerSnapshot(ref: AdapterPlayerRef): Promise<PlayerSnapshot | null> {
    this.snapshotRequests.push(ref);
    return Promise.resolve(null);
  }

  getPlayerEvents(): Promise<AdapterEventBatch> {
    this.eventRequestCount += 1;
    return Promise.resolve({ schemaVersion: 1, source: 'adapter-mod', events: [], nextSeq: 1 });
  }
}

interface FakeSchedulerHandle {
  readonly scheduler: PassiveSchedulerPort;
  readonly intervals: number[];
  readonly cancelCount: () => number;
}

function createFakeScheduler(): FakeSchedulerHandle {
  const intervals: number[] = [];
  let cancels = 0;
  return {
    intervals,
    cancelCount: () => cancels,
    scheduler: {
      every(intervalMs: number): () => void {
        intervals.push(intervalMs);
        return (): void => {
          cancels += 1;
        };
      },
    },
  };
}

function emptyContainerReader(): ContainerSnapshotReader {
  return () => ({ open: true, slots: [] });
}

/* -------------------------------------------------------------------------- */
/* Registration, profiles and explicit missing-service failures               */
/* -------------------------------------------------------------------------- */

void test('createSessionRuntime binds base 21 + domain tools, derives chat/worker profiles and reports missing bindings clearly', async () => {
  const fixtures = createFixtures();
  const coreHandle = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: fixtures.presetRegistry,
  });
  const logger = createLogger();
  const runtime = await createSessionRuntime({
    core: coreHandle.core,
    identity: IDENTITY,
    logger,
  });
  try {
    assert.equal(runtime.identity, IDENTITY);
    assert.equal(runtime.scopeKey, EXPECTED_SCOPE_KEY);
    assert.equal(runtime.scopeKey, perceptionScopeKey(IDENTITY));
    assert.equal(runtime.backend, null);
    assert.equal(runtime.backendAdapter, null);
    assert.equal(runtime.worldModel.places().length, 0);
    assert.equal(runtime.mapService.scope, IDENTITY);
    assert.ok(runtime.contextBroker);
    assert.ok(runtime.passiveRuntime);
    assert.equal(runtime.services.host, null);
    assert.equal(runtime.services.navigation, null);
    assert.equal(runtime.services.craft, null);
    assert.equal(runtime.services.smelt, null);
    assert.equal(runtime.services.inventory, null);
    assert.equal(runtime.services.acquisition, null);
    assert.equal(runtime.services.atlas, null);
    assert.equal(runtime.services.liveScanner, null);
    assert.ok(runtime.services.search);
    assert.equal(runtime.services.presetRegistry, fixtures.presetRegistry);
    assert.equal(runtime.services.world, runtime.worldModel);
    assert.equal(runtime.services.map, runtime.mapService);
    assert.equal(runtime.services.context, runtime.contextBroker);
    assert.equal(runtime.services.passive, runtime.passiveRuntime);
    assert.equal(runtime.services.memoryContextProviders.length, 1);

    // Base 21 + mc_fishing (the shipped domain entry).
    assert.equal(runtime.toolRegistry.size, ALL_TOOL_DEFINITIONS.length + 1);
    for (const definition of ALL_TOOL_DEFINITIONS) {
      assert.equal(runtime.toolRegistry.has(definition.name), true, `missing ${definition.name}`);
      assert.equal(runtime.toolRegistry.isBound(definition.name), true, `unbound ${definition.name}`);
    }
    assert.equal(runtime.toolRegistry.has('mc_fishing'), true);
    assert.equal(runtime.toolRegistry.isBound('mc_fishing'), true);

    // Profiles are derived from definition metadata, not hand-maintained copies.
    const chat = runtime.listProfiles().chat;
    const worker = runtime.getToolProfiles().worker;
    assert.deepEqual(
      [...chat.mcpNames].sort(),
      ['mc_chat', 'mc_fishing', 'mc_observe', 'mc_status', 'mc_wait'],
    );
    for (const forbidden of [
      'mc_move',
      'mc_use',
      'mc_dig',
      'mc_attack',
      'mc_goto',
      'mc_follow',
      'mc_craft',
      'mc_smelt',
      'mc_get',
      'mc_search',
      'mc_connect',
      'mc_disconnect',
    ]) {
      assert.equal(chat.mcpNames.includes(forbidden), false, `chat profile must not contain ${forbidden}`);
    }
    assert.equal(worker.mcpNames.includes('mc_chat'), false);
    assert.equal(worker.mcpNames.includes('mc_connect'), false);
    assert.equal(worker.mcpNames.includes('mc_disconnect'), false);
    for (const expected of [
      'mc_status',
      'mc_observe',
      'mc_wait',
      'mc_goto',
      'mc_follow',
      'mc_search',
      'mc_get',
      'mc_craft',
      'mc_smelt',
      'mc_fishing',
    ]) {
      assert.equal(worker.mcpNames.includes(expected), true, `worker profile missing ${expected}`);
    }
    assert.equal(runtime.profiles, runtime.listProfiles());
    assert.equal(runtime.getToolProfiles(), runtime.profiles);
    assert.equal(runtime.profiles.chat, chat);
    assert.equal(runtime.profiles.worker, worker);

    // Missing host/services fail with CAPABILITY_UNAVAILABLE, never fake success.
    const missingCases: readonly (readonly [string, unknown])[] = [
      ['mc_status', {}],
      ['mc_goto', { target: { kind: 'position', x: 1, y: 64, z: 1 } }],
      ['mc_inventory', { action: 'summary' }],
      ['mc_craft', { item: 'oak_planks' }],
      ['mc_smelt', { action: 'plan', input: 'raw_iron' }],
      ['mc_observe', { action: 'state' }],
    ];
    for (const [name, args] of missingCases) {
      await expectAgentError(
        () => runtime.invokeTool(name, args),
        TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      );
    }

    // World/map queries and read-only domain skill work without a host/backend.
    const scene = structuredOf(await runtime.invokeTool('mc_observe', { action: 'scene' }));
    assert.equal(scene['ok'], true);
    assert.equal(scene['action'], 'scene');
    assert.equal(scene['state'], null);
    const sceneWorld = asRecord(scene['world']);
    assert.deepEqual([...asArray(sceneWorld['places'])], []);
    const skill = structuredOf(await runtime.invokeTool('mc_fishing', {}, { audience: 'chat' }));
    assert.equal(skill['ok'], true);
    assert.equal(skill['action'], 'skill');
    assert.equal(skill['category'], 'fishing');
    assert.ok(String(skill['markdown']).includes('默认流程'));

    // dispose is idempotent, prevents further tool calls and never closes core/db/memory.
    await runtime.dispose();
    await runtime.dispose();
    assert.equal(runtime.disposed, true);
    assert.equal(coreHandle.closeCalls(), 0);
    assert.equal(coreHandle.dbCloseCalls(), 0);
    assert.equal(fixtures.memory.disposeCalls(), 0);
    await expectAgentError(
      () => runtime.invokeTool('mc_status', {}),
      TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
    );
  } finally {
    await runtime.dispose();
  }

  // Without a preset registry there are no domain entries.
  const noPresetCore = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: null,
  });
  const noPreset = await createSessionRuntime({
    core: noPresetCore.core,
    identity: IDENTITY,
    presetRegistry: null,
  });
  try {
    assert.equal(noPreset.toolRegistry.size, ALL_TOOL_DEFINITIONS.length);
    assert.equal(noPreset.toolRegistry.has('mc_fishing'), false);
    assert.equal(noPreset.services.presetRegistry, null);
  } finally {
    await noPreset.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Backend adapter + tool invitations                                         */
/* -------------------------------------------------------------------------- */

void test('invokeTool routes through the backend adapter with session identity, trace propagation and audience checks', async () => {
  const fixtures = createFixtures();
  const coreHandle = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: null,
  });
  const backend = new FakeRawBackend();
  const runtime = await createSessionRuntime({
    core: coreHandle.core,
    backend,
    identity: IDENTITY,
  });
  try {
    assert.ok(runtime.backendAdapter);
    assert.equal(runtime.backend, backend);
    assert.equal(runtime.services.host, runtime.backendAdapter.host);
    assert.ok(runtime.services.navigation);
    assert.equal(runtime.services.navigation.stop !== undefined, true);
    assert.equal(runtime.scopeKey, EXPECTED_SCOPE_KEY);

    const status = structuredOf(await runtime.invokeTool('mc_status', {}));
    assert.equal(status['ok'], true);
    assert.equal(status['connected'], true);
    assert.equal(status['backend'], 'fake');
    assert.equal(backend.callsOf('status').length, 1);

    // mc_observe state goes through host.observe -> raw.state.
    const state = structuredOf(
      await runtime.invokeTool('mc_observe', { action: 'state' }, { audience: 'chat' }),
    );
    assert.equal(state['dimension'], 'overworld');
    assert.equal(state['health'], 20);
    assert.equal(asRecord(state['position'])['x'], 0.5);
    assert.ok(backend.callsOf('state').length >= 1);

    // Caller-provided audience is honored; traceId reaches the raw backend args.
    const callerCtx: SessionToolCallOptions = {
      caller: { audience: 'chat', source: 'unit-test' },
      traceId: 'trace-observe',
    };
    const observed = structuredOf(
      await runtime.invokeTool('mc_observe', { action: 'state' }, callerCtx),
    );
    assert.equal(observed['health'], 20);

    const look = structuredOf(
      await runtime.invokeTool(
        'mc_look',
        { yaw: 90, pitch: 10 },
        { traceId: 'trace-look' },
      ),
    );
    assert.equal(look['ok'], true);
    const lookArgs = backend.lastArgs('look');
    assert.equal(lookArgs['yaw'], 90);
    assert.equal(lookArgs['pitch'], 10);
    assert.equal(lookArgs['traceId'], 'trace-look');

    // Worker (default) cannot chat; chat cannot use write tools.
    await expectAgentError(
      () => runtime.invokeTool('mc_chat', { message: 'hi' }, { audience: 'worker' }),
      TOOL_ERROR_CODES.AUDIENCE_FORBIDDEN,
    );
    await expectAgentError(
      () => runtime.invokeTool('mc_chat', { message: 'hi' }),
      TOOL_ERROR_CODES.AUDIENCE_FORBIDDEN,
    );
    await expectAgentError(
      () => runtime.invokeTool(
        'mc_dig',
        { target: { kind: 'block', x: 0, y: 63, z: 0 } },
        { audience: 'chat' },
      ),
      TOOL_ERROR_CODES.AUDIENCE_FORBIDDEN,
    );

    // Inventory primitive goes through host.inventory -> raw.inventory.
    const inventory = structuredOf(
      await runtime.invokeTool('mc_inventory', { action: 'summary' }, { audience: 'worker' }),
    );
    assert.equal(inventory['ok'], true);
    assert.ok(backend.callsOf('inventory').length >= 1);

    // No passive scheduler: start() reports false; stop() cancels adapter waits via host.stop.
    assert.equal(runtime.start(), false);
    await runtime.stop();
    assert.ok(backend.callsOf('stop').length >= 1);
    await runtime.dispose();
    assert.equal(coreHandle.closeCalls(), 0);
    assert.equal(coreHandle.dbCloseCalls(), 0);
  } finally {
    await runtime.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Navigation mapping                                                         */
/* -------------------------------------------------------------------------- */

void test('mc_goto and mc_follow map tool arguments and ActionContext to the injected navigation service', async () => {
  const fixtures = createFixtures();
  const coreHandle = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: null,
  });
  const navigation = createFakeNavigation();
  const runtime = await createSessionRuntime({
    core: coreHandle.core,
    identity: IDENTITY,
    navigation: navigation.service,
  });
  try {
    const gotoResult = structuredOf(
      await runtime.invokeTool(
        'mc_goto',
        { target: { kind: 'position', x: 4, y: 64, z: -2 }, range: 2 },
        { traceId: 'trace-goto' },
      ),
    );
    assert.equal(gotoResult['ok'], true);
    assert.equal(gotoResult['action'], 'goto');
    const gotoCall = navigation.gotoCalls[0];
    assert.ok(gotoCall);
    assert.deepEqual(gotoCall.args.target, { kind: 'position', x: 4, y: 64, z: -2 });
    assert.equal(gotoCall.args.range, 2);
    assert.equal(gotoCall.args.allowBreak, false);
    assert.equal(gotoCall.args.allowPlace, false);
    assert.equal(gotoCall.args.background, false);
    assert.equal(gotoCall.ctx.identity, IDENTITY);
    assert.equal(gotoCall.ctx.traceId, 'trace-goto');

    const followResult = structuredOf(
      await runtime.invokeTool(
        'mc_follow',
        { target: { kind: 'player', player: 'Alex' }, distance: 4, range: 2 },
        { traceId: 'trace-follow' },
      ),
    );
    assert.equal(followResult['ok'], true);
    assert.equal(followResult['action'], 'follow');
    const followCall = navigation.followCalls[0];
    assert.ok(followCall);
    assert.deepEqual(followCall.args.target, { kind: 'entity', player: 'Alex' });
    assert.equal(followCall.args.distance, 4);
    assert.equal(followCall.args.range, 6);
    assert.equal(followCall.args.background, false);
    assert.equal(followCall.ctx.identity, IDENTITY);
    assert.equal(followCall.ctx.traceId, 'trace-follow');

    // stop() flips the navigation stop once; repeated stop/dispose are idempotent.
    await runtime.stop();
    assert.equal(navigation.stopCalls.length, 1);
    assert.equal(navigation.stopCalls[0]?.reason, 'session runtime stopped');
    await runtime.stop();
    await runtime.dispose();
    await runtime.dispose();
    assert.equal(navigation.stopCalls.length, 1);
    assert.equal(coreHandle.closeCalls(), 0);
    assert.equal(coreHandle.dbCloseCalls(), 0);
  } finally {
    await runtime.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Preset domain execution through the deferred invoker                       */
/* -------------------------------------------------------------------------- */

void test('mc_fishing_default executes through the deferred preset invoker, the real tool runtime and the adapter-backed navigation', async () => {
  const fixtures = createFixtures();
  const coreHandle = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: fixtures.presetRegistry,
  });
  const backend = new FakeRawBackend();
  const sleeps: number[] = [];
  const runtime = await createSessionRuntime({
    core: coreHandle.core,
    backend,
    identity: IDENTITY,
    sleep: (ms: number): Promise<void> => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    owner: { name: 'Alice', uuid: OWNER_UUID },
  });
  try {
    // Read-only skill document works for chat and worker.
    const skill = structuredOf(await runtime.invokeTool('mc_fishing', {}, { audience: 'chat' }));
    assert.equal(skill['ok'], true);
    assert.equal(skill['action'], 'skill');
    assert.equal(skill['category'], 'fishing');
    assert.ok(String(skill['markdown']).includes('mc_fishing_default'));
    const skillDoc = asRecord(skill['skill']);
    assert.ok(asArray(skillDoc['presets']).length >= 2);

    // Execute the shipped declarative preset: nested calls go through the deferred
    // invoker back into this runtime's ToolRuntime, and goto uses the real
    // NavigationService with the fake backend's findBlocks/state.
    const executed = structuredOf(
      await runtime.invokeTool(
        'mc_fishing',
        {
          preset: 'mc_fishing_default',
          args: { waitMs: 1000 },
          config: { waterSearchRadius: 16 },
        },
        { traceId: 'trace-fishing', caller: { userId: 'owner-1', source: 'unit-test' } },
      ),
    );
    assert.equal(executed['ok'], true);
    assert.equal(executed['action'], 'execute');
    assert.equal(executed['preset'], 'mc_fishing_default');
    const execution = asRecord(executed['execution']);
    assert.equal(execution['preset'], 'mc_fishing_default');
    assert.equal(execution['ok'], true);
    assert.equal(execution['kind'], 'declarative');

    assert.ok(backend.callsOf('status').length >= 2);
    const findBlocksArgs = backend.lastArgs('findBlocks');
    assert.deepEqual(findBlocksArgs['blocks'], ['water']);
    assert.equal(findBlocksArgs['radius'], 16);
    assert.equal(backend.callsOf('findBlocks').length, 1);
    assert.ok(backend.callsOf('equip').length >= 1);
    assert.equal(backend.lastArgs('equip')['item'], 'fishing_rod');
    assert.equal(backend.lastArgs('equip')['traceId'], 'trace-fishing');
    const interactActions = backend.callsOf('interact').map((args) => asRecord(args)['action']);
    assert.ok(interactActions.filter((action) => action === 'use_item').length >= 2);
    assert.ok(sleeps.filter((ms) => ms === 1000).length >= 3);
    assert.ok(backend.callsOf('state').length >= 1);

    // The same domain entry stays read-only for chat: execute is a structured refusal.
    const callsBefore = backend.calls.length;
    const blocked = structuredOf(
      await runtime.invokeTool(
        'mc_fishing',
        { preset: 'mc_fishing_default' },
        { audience: 'chat' },
      ),
    );
    assert.equal(blocked['ok'], false);
    assert.equal(asRecord(blocked['error'])['code'], PRESET_ERROR_CODES.READ_ONLY);
    assert.equal(backend.calls.length, callsBefore);

    // Domain tool itself is forbidden to chat when the audience gate blocks the tool
    // (all listed audiences pass the gate; the handler enforces read-only above).
    const pluginSkill = structuredOf(
      await runtime.invokeTool('mc_fishing', {}, { audience: 'plugin' }),
    );
    assert.equal(pluginSkill['ok'], true);
    assert.equal(pluginSkill['action'], 'skill');
  } finally {
    await runtime.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Search / get identity scope and explicit gaps                              */
/* -------------------------------------------------------------------------- */

void test('search uses the identity-derived scope; local container scans and mc_get degrade explicitly when capabilities are missing', async () => {
  const fixtures = createFixtures();
  const atlas = new FakeAtlasRepository();
  const coreHandle = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    atlasRepository: atlas,
    presetRegistry: null,
  });
  const backend = new FakeRawBackend();
  const runtime = await createSessionRuntime({
    core: coreHandle.core,
    backend,
    identity: IDENTITY,
  });
  try {
    assert.equal(runtime.services.liveScanner, null);
    assert.equal(atlas.searchQueries.length, 0);

    const search = structuredOf(
      await runtime.invokeTool(
        'mc_search',
        { item: 'minecraft:oak_log', count: 2, near: { x: 0, y: 64, z: 0 }, radius: 8 },
        { audience: 'worker' },
      ),
    );
    assert.equal(search['ok'], true);
    assert.equal(search['action'], 'search');
    assert.equal(search['item'], 'oak_log');
    assert.equal(atlas.searchQueries.length, 1);
    assert.equal(atlas.searchQueries[0]?.scopeKey, EXPECTED_SCOPE_KEY);
    assert.equal(atlas.searchQueries[0].itemId, 'oak_log');
    assert.equal(atlas.searchQueries[0].minCount, 2);
    assert.equal(backend.callsOf('findBlocks').length, 0);

    const unavailableGet = structuredOf(
      await runtime.invokeTool(
        'mc_get',
        { item: 'oak_log', from: { kind: 'container', x: 1, y: 64, z: 1 } },
        { audience: 'worker' },
      ),
    );
    assert.equal(unavailableGet['ok'], false);
    assert.equal(unavailableGet['reason'], 'GET_PORT_UNAVAILABLE');
    assert.equal(unavailableGet['verified'], false);
  } finally {
    await runtime.dispose();
  }

  // Providing a container snapshot reader + raw findBlocks enables the live scanner.
  const scannerCore = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: null,
  });
  const scannerRuntime = await createSessionRuntime({
    core: scannerCore.core,
    backend,
    identity: IDENTITY,
    services: { containerReader: emptyContainerReader() },
  });
  try {
    assert.ok(scannerRuntime.services.liveScanner);
    const search = structuredOf(
      await scannerRuntime.invokeTool(
        'mc_search',
        { item: 'oak_log', near: { x: 0, y: 64, z: 0 }, radius: 8 },
        { audience: 'worker' },
      ),
    );
    assert.equal(search['ok'], true);
    assert.ok(backend.callsOf('findBlocks').length >= 1);
  } finally {
    await scannerRuntime.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Map image + persisted atlas hotspots                                       */
/* -------------------------------------------------------------------------- */

void test('map_image renders a real PNG and the map service merges preloaded persisted atlas hotspots with the live world model', async () => {
  const fixtures = createFixtures();
  const atlas = new FakeAtlasRepository();
  const persisted: AtlasHotspotRecord = {
    scopeKey: EXPECTED_SCOPE_KEY,
    id: 'atlas:farm',
    type: 'place',
    subtype: 'farm',
    label: 'North Farm',
    affiliation: 'owner',
    confidence: 0.7,
    source: 'memory-prior',
    status: 'active',
    evidence: [],
    memoryRef: 'world:farm',
    metadata: { crops: ['wheat'] },
    bounds: { min: { x: -10, y: 60, z: -10 }, max: { x: -2, y: 70, z: -2 } },
    centroid: { x: -6, y: 64, z: -6 },
    firstSeen: '2026-12-20T00:00:00.000Z',
    lastSeen: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  };
  atlas.hotspots.push(persisted);
  const coreHandle = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    atlasRepository: atlas,
    presetRegistry: null,
  });
  const runtime = await createSessionRuntime({
    core: coreHandle.core,
    identity: IDENTITY,
  });
  try {
    assert.equal(atlas.listHotspotCalls.length, 1);
    assert.equal(atlas.listHotspotCalls[0]?.scopeKey, EXPECTED_SCOPE_KEY);

    const place: PerceivedPlace = {
      id: 'place:home',
      type: 'home',
      label: 'Home',
      affiliation: 'owner',
      ownerRef: 'owner-1',
      bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 8, y: 70, z: 8 } },
      centroid: { x: 4, y: 64, z: 4 },
      evidence: [],
      confidence: 0.9,
      firstSeenAt: NOW_MS - 1000,
      lastSeenAt: NOW_MS,
      memoryRef: 'world:home',
    };
    runtime.worldModel.upsertPlace(place);

    const liveIds = runtime.mapService.hotspots().map((hotspot) => hotspot.id);
    assert.ok(liveIds.includes('place:home'));
    assert.ok(liveIds.includes('atlas:farm'));

    const hotspots = structuredOf(
      await runtime.invokeTool('mc_observe', { action: 'hotspots' }, { audience: 'worker' }),
    );
    assert.equal(hotspots['ok'], true);
    const mergedIds = asArray(hotspots['hotspots']).map((item) => asRecord(item)['id']);
    assert.ok(mergedIds.includes('place:home'));
    assert.ok(mergedIds.includes('atlas:farm'));
    assert.equal(mergedIds.filter((id) => id === 'atlas:farm').length, 1);
    assert.equal(mergedIds.length, 2);

    const imageResult = await runtime.invokeTool(
      'mc_observe',
      { action: 'map_image', center: { x: 0, y: 64, z: 0 }, radius: 16 },
      { audience: 'worker' },
    );
    let imageData: string | null = null;
    let imageMime: string | null = null;
    let textBlock: string | null = null;
    for (const block of imageResult.content) {
      if (block.type === 'image') {
        imageData = block.data;
        imageMime = block.mimeType;
      } else {
        textBlock = block.text;
      }
    }
    assert.ok(imageData !== null);
    assert.ok(imageData.startsWith('iVBORw0KGgo'));
    assert.equal(imageMime, 'image/png');
    assert.ok(textBlock !== null);
    const meta = asRecord(imageResult.structured);
    assert.equal(meta['action'], 'map_image');
    assert.equal(meta['mimeType'], 'image/png');
    assert.ok(Array.isArray(meta['hotspotIndex']));
    const indexIds = asArray(meta['hotspotIndex']).map((item) => asRecord(item)['id']);
    assert.ok(indexIds.includes('place:home'));
    assert.ok(indexIds.includes('atlas:farm'));

    const inspected = structuredOf(
      await runtime.invokeTool('mc_observe', { action: 'inspect', placeId: 'atlas:farm' }),
    );
    assert.equal(inspected['ok'], true);
  } finally {
    await runtime.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Context broker + passive runtime lifecycle                                 */
/* -------------------------------------------------------------------------- */

void test('ContextBroker builds chat/worker packets with memory hints; passive ticks are safe without an adapter and owner/self identity maps to snapshot targets', async () => {
  const fixtures = createFixtures();

  // 1) No adapter: passive tick is unavailable and never scans.
  const passiveCore = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: null,
    adapterContext: null,
  });
  const passiveOnly = await createSessionRuntime({
    core: passiveCore.core,
    identity: IDENTITY,
    owner: { name: 'Alice', uuid: OWNER_UUID },
    username: 'Helper',
  });
  try {
    assert.ok(passiveOnly.passiveRuntime);
    assert.equal(passiveOnly.start(), false);
    assert.equal(passiveOnly.passiveRuntime.isRunning(), false);
    const tick = await passiveOnly.passiveRuntime.tick();
    assert.equal(tick.status, 'unavailable');
    assert.equal(tick.available, false);
    assert.equal(tick.reason, 'not-configured');
    assert.equal(tick.snapshotsRequested, 0);
    assert.equal(tick.processedEvents, 0);
  } finally {
    await passiveOnly.dispose();
  }

  // 2) Adapter available (snapshots only): identity mapping produces self+owner targets.
  const adapter = new FakeAdapterContext(true, ['player.snapshot']);
  const scheduler = createFakeScheduler();
  const coreHandle = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: null,
    adapterContext: adapter,
  });
  const runtime = await createSessionRuntime({
    core: coreHandle.core,
    identity: IDENTITY,
    ownerConfig: { name: 'Alice', uuid: OWNER_UUID },
    username: 'Helper',
    passive: { scheduler: scheduler.scheduler },
  });
  try {
    assert.ok(runtime.passiveRuntime);
    assert.equal(runtime.services.passive, runtime.passiveRuntime);

    // Memory hints flow into both chat and worker context packets.
    const chatPacket = await runtime.contextBroker.build({
      audience: 'chat',
      scope: runtime.identity,
    });
    assert.equal(chatPacket.audience, 'chat');
    assert.ok(chatPacket.items.some((item) => item.kind === 'memory' && item.summary.includes('Home is near')));
    assert.ok(chatPacket.items.some((item) => item.summary.includes('Owner prefers fishing')));
    const workerPacket = await runtime.contextBroker.build({
      audience: 'worker',
      scope: runtime.identity,
    });
    assert.equal(workerPacket.audience, 'worker');
    assert.ok(workerPacket.items.some((item) => item.kind === 'memory'));
    assert.ok(fixtures.memory.searchCalls.length >= 2);

    // Passive polling starts only on start(), then ticks against the adapter.
    assert.equal(runtime.passiveRuntime.isRunning(), false);
    assert.equal(runtime.start(), true);
    assert.equal(runtime.start(), true);
    assert.equal(runtime.passiveRuntime.isRunning(), true);
    assert.deepEqual(scheduler.intervals, [1000]);

    const tick = await runtime.passiveRuntime.tick();
    assert.equal(tick.status, 'ok');
    assert.equal(tick.available, true);
    assert.equal(tick.snapshotsRequested, 2);
    assert.equal(tick.snapshotsApplied, 0);
    assert.equal(tick.processedEvents, 0);
    assert.equal(adapter.eventRequestCount, 0);
    assert.equal(adapter.snapshotRequests.length, 2);
    assert.ok(adapter.snapshotRequests.some((ref) => ref.name === 'Helper'));
    assert.ok(adapter.snapshotRequests.some((ref) => ref.name === 'Alice' && ref.uuid === OWNER_UUID));

    // dispose cancels scheduled polling exactly once and never closes core/db.
    await runtime.dispose();
    await runtime.dispose();
    assert.equal(runtime.passiveRuntime.isRunning(), false);
    assert.equal(scheduler.cancelCount(), 1);
    assert.equal(coreHandle.closeCalls(), 0);
    assert.equal(coreHandle.dbCloseCalls(), 0);
    assert.equal(fixtures.memory.disposeCalls(), 0);
    assert.equal(runtime.start(), false);
    await expectAgentError(
      () => runtime.invokeTool('mc_status', {}),
      TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
    );
  } finally {
    await runtime.dispose();
  }

  // 3) Adapter present but unavailable: tick reports unavailable without requests.
  const unavailableAdapter = new FakeAdapterContext(false, []);
  const unavailableCore = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: null,
    adapterContext: unavailableAdapter,
  });
  const unavailableRuntime = await createSessionRuntime({
    core: unavailableCore.core,
    identity: IDENTITY,
  });
  try {
    assert.ok(unavailableRuntime.passiveRuntime);
    const tick = await unavailableRuntime.passiveRuntime.tick();
    assert.equal(tick.status, 'unavailable');
    assert.equal(tick.reason, 'no-capabilities');
    assert.equal(tick.snapshotsRequested, 0);
    assert.equal(unavailableAdapter.snapshotRequests.length, 0);
    assert.equal(unavailableAdapter.eventRequestCount, 0);
  } finally {
    await unavailableRuntime.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Service injection overrides                                                */
/* -------------------------------------------------------------------------- */

void test('service overrides inject search/navigation/acquisition and leave unbound optional tools explicit', async () => {
  const fixtures = createFixtures();
  const coreHandle = createTestCore({
    platform: fixtures.platform,
    memory: fixtures.memory.memory,
    presetRegistry: null,
  });
  const navigation = createFakeNavigation();
  const craftCalls: unknown[] = [];
  const smeltCalls: unknown[] = [];
  const searchCalls: unknown[] = [];
  const acquisition: SessionAcquisitionToolService = {
    craft(args: unknown, ctx: ActionContext): Promise<unknown> {
      craftCalls.push({ args, ctx });
      return Promise.resolve({ ok: true, action: 'craft', item: asRecord(args)['item'] });
    },
    smelt(args: unknown, ctx: ActionContext): Promise<unknown> {
      smeltCalls.push({ args, ctx });
      return Promise.resolve({ ok: true, action: 'smelt', input: asRecord(args)['input'] });
    },
  };
  const searchService: SearchService = {
    search(args: unknown, ctx: ActionContext): Promise<SearchResult> {
      searchCalls.push({ args, ctx });
      const rawItem = asRecord(args)['item'];
      return Promise.resolve({
        ok: true,
        action: 'search',
        item: typeof rawItem === 'string' ? rawItem : '',
        count: 1,
        results: [],
        total: 0,
        matchedCount: 0,
        indexedCandidates: 0,
        liveScanned: 0,
        scope: EXPECTED_SCOPE_KEY,
        dimension: 'overworld',
        limit: 20,
        truncated: false,
        warnings: [],
        searchedAt: new Date(NOW_MS).toISOString(),
      });
    },
    get(): Promise<GetResult> {
      return Promise.resolve({
        ok: false,
        action: 'get',
        item: '',
        requested: 1,
        withdrawn: 0,
        verified: false,
        reason: 'INJECTED_GET_UNAVAILABLE',
        error: 'ACTION_FAILED',
        message: 'injected search service',
      });
    },
    clearRegistry(): void {
      // No registry is created by this fake.
    },
  };
  const overrides: SessionServiceOverrides = {
    navigation: navigation.service,
    acquisition,
    search: searchService,
  };
  const runtime = await createSessionRuntime({
    core: coreHandle.core,
    identity: IDENTITY,
    services: overrides,
  });
  try {
    assert.equal(runtime.services.navigation, navigation.service);
    assert.equal(runtime.services.acquisition, acquisition);
    assert.equal(runtime.services.craft, acquisition);
    assert.equal(runtime.services.smelt, acquisition);
    assert.ok(runtime.services.search);
    assert.notEqual(runtime.services.search, null);

    const craft = structuredOf(
      await runtime.invokeTool('mc_craft', { item: 'oak_planks' }, { audience: 'worker' }),
    );
    assert.equal(craft['ok'], true);
    assert.equal(craft['action'], 'craft');
    assert.equal(craft['item'], 'oak_planks');
    assert.equal(craftCalls.length, 1);
    assert.equal(asRecord(craftCalls[0])['args'] !== undefined, true);

    const smelt = structuredOf(
      await runtime.invokeTool('mc_smelt', { action: 'plan', input: 'raw_iron' }, { audience: 'worker' }),
    );
    assert.equal(smelt['ok'], true);
    assert.equal(smelt['action'], 'smelt');
    assert.equal(smelt['input'], 'raw_iron');
    assert.equal(smeltCalls.length, 1);

    const search = structuredOf(
      await runtime.invokeTool('mc_search', { item: 'oak_log' }, { audience: 'worker' }),
    );
    assert.equal(search['ok'], true);
    assert.equal(searchCalls.length, 1);

    // Smelt is not bound to chat (audience gate), and the injected search service
    // is still called through the ToolRuntime with the session identity.
    await expectAgentError(
      () => runtime.invokeTool('mc_smelt', { action: 'plan', input: 'raw_iron' }, { audience: 'chat' }),
      TOOL_ERROR_CODES.AUDIENCE_FORBIDDEN,
    );
    assert.equal(asRecord(asRecord(searchCalls[0])['ctx'])['identity'], IDENTITY);
  } finally {
    await runtime.dispose();
  }
});
