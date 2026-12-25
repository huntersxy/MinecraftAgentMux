import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ClockPort, IdPort } from '../../src/ports/index.ts';
import type { ActionContext, SessionIdentity } from '../../src/ports/index.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import { TOOL_ERROR_CODES } from '../../src/tools/core/index.ts';
import type {
  ToolAudience,
  ToolCallContext,
  ToolCallResult,
  ToolImageBlock,
} from '../../src/tools/core/index.ts';
import { ALL_TOOL_DEFINITIONS, getToolProfile } from '../../src/tools/definitions/index.ts';
import { PRESET_ERROR_CODES, createPresetRegistry } from '../../src/modules/automation/index.ts';
import type {
  PresetExecutionDeps,
  PresetManifest,
  PresetManifestInput,
  PresetRegistry,
  PresetRepository,
  PresetToolInvoker,
} from '../../src/modules/automation/index.ts';
import { createMapService, perceptionScopeKey, WorldModel } from '../../src/modules/perception/index.ts';
import type {
  AtlasHotspotFilter,
  AtlasHotspotRecord,
  MapService,
  PerceivedPlace,
} from '../../src/modules/perception/index.ts';
import type { FollowArgs, GotoArgs, NavigationTaskResult } from '../../src/modules/navigation/index.ts';
import type { GetResult, SearchResult } from '../../src/modules/acquisition/index.ts';
import { renderMapImage } from '../../src/runtime/render/map-png.ts';
import {
  SESSION_IDENTITY_REQUIRED,
  bindToolRuntime,
  composeSessionToolHost,
  createDomainToolDefinitions,
  createObserveHandler,
  createRuntimePresetToolInvoker,
} from '../../src/runtime/tools/index.ts';
import type {
  CraftToolService,
  InventoryToolService,
  NavigationToolService,
  ObserveAtlasPort,
  ObserveHandler,
  SearchToolService,
  SessionToolHost,
  SmeltToolService,
} from '../../src/runtime/tools/index.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures and helpers                                                       */
/* -------------------------------------------------------------------------- */

const IDENTITY: SessionIdentity = Object.freeze({
  serverKey: 'test-server',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'overworld',
});

const NOW_ISO = '2026-12-24T00:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

interface FakeClock extends ClockPort {
  advance(ms: number): void;
}

function createFakeClock(startIso: string = NOW_ISO): FakeClock {
  let nowMs = Date.parse(startIso);
  return {
    nowMs: (): number => nowMs,
    nowIso: (): string => new Date(nowMs).toISOString(),
    advance(ms: number): void {
      nowMs += ms;
    },
  };
}

function createFakeIds(): IdPort {
  let counter = 0;
  return {
    uuid: (): string => {
      counter += 1;
      return `fake-id-${String(counter)}`;
    },
  };
}

interface ContextOptions {
  /** `undefined` = default identity, `null` = no session, else explicit identity. */
  readonly session?: SessionIdentity | null;
  readonly traceId?: string;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
  readonly userId?: string;
}

function makeCtx(audience: ToolAudience = 'worker', options: ContextOptions = {}): ToolCallContext {
  const session = options.session === undefined ? IDENTITY : options.session;
  return {
    audience,
    caller: {
      id: 'tester',
      audience,
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
    },
    ...(session !== null ? { session } : {}),
    traceId: options.traceId ?? 'trace-test',
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
}

async function expectAgentError(promise: Promise<unknown>, code: string): Promise<AgentError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AgentError, 'expected the call to reject with an AgentError');
  assert.equal(caught.code, code);
  return caught;
}

function readStructured(result: ToolCallResult): Record<string, unknown> {
  const value: unknown = result.structured;
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value), 'expected structured object');
  return value as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value), 'expected object');
  return value as Record<string, unknown>;
}

function asArray(value: unknown): readonly unknown[] {
  assert.ok(Array.isArray(value), 'expected array');
  return value as readonly unknown[];
}

/* --------------------------------- host ----------------------------------- */

type HostMethod =
  | 'status'
  | 'connect'
  | 'disconnect'
  | 'chat'
  | 'wait'
  | 'stop'
  | 'look'
  | 'move'
  | 'use'
  | 'attack'
  | 'dig'
  | 'click'
  | 'screen'
  | 'observe'
  | 'inventory';

interface HostCall {
  readonly method: HostMethod;
  readonly args: unknown;
  readonly ctx: ActionContext;
}

interface FakeHostOptions {
  readonly defaultIdentity?: SessionIdentity;
  readonly result?: (method: HostMethod, args: unknown, ctx: ActionContext) => unknown;
}

interface FakeHost {
  readonly host: SessionToolHost;
  readonly calls: HostCall[];
}

function createFakeHost(options: FakeHostOptions = {}): FakeHost {
  const calls: HostCall[] = [];
  const respond = (method: HostMethod, args: unknown, ctx: ActionContext): Promise<unknown> => {
    calls.push({ method, args, ctx });
    const value = options.result !== undefined
      ? options.result(method, args, ctx)
      : { ok: true, action: method };
    return Promise.resolve(value);
  };
  const host: SessionToolHost = {
    ...(options.defaultIdentity !== undefined ? { defaultIdentity: options.defaultIdentity } : {}),
    status: (args, ctx) => respond('status', args, ctx),
    connect: (args, ctx) => respond('connect', args, ctx),
    disconnect: (args, ctx) => respond('disconnect', args, ctx),
    chat: (args, ctx) => respond('chat', args, ctx),
    wait: (args, ctx) => respond('wait', args, ctx),
    stop: (args, ctx) => respond('stop', args, ctx),
    look: (args, ctx) => respond('look', args, ctx),
    move: (args, ctx) => respond('move', args, ctx),
    use: (args, ctx) => respond('use', args, ctx),
    attack: (args, ctx) => respond('attack', args, ctx),
    dig: (args, ctx) => respond('dig', args, ctx),
    click: (args, ctx) => respond('click', args, ctx),
    screen: (args, ctx) => respond('screen', args, ctx),
    observe: (args, ctx) => respond('observe', args, ctx),
    inventory: (args, ctx) => respond('inventory', args, ctx),
  };
  return { host, calls };
}

/* ------------------------------ service fakes ------------------------------ */

interface FakeNavigation {
  readonly service: NavigationToolService;
  readonly calls: {
    readonly goto: { readonly args: GotoArgs; readonly ctx: ActionContext }[];
    readonly follow: { readonly args: FollowArgs; readonly ctx: ActionContext }[];
  };
}

function createFakeNavigation(
  options: { readonly gotoResult?: NavigationTaskResult; readonly followResult?: NavigationTaskResult } = {},
): FakeNavigation {
  const calls: FakeNavigation['calls'] = { goto: [], follow: [] };
  const service: NavigationToolService = {
    goto(args, ctx) {
      calls.goto.push({ args, ctx });
      return Promise.resolve(options.gotoResult ?? {
        ok: true,
        action: 'goto',
        state: 'completed',
        running: false,
        engine: 'fake-nav',
        taskId: 'nav-goto-1',
        startedAt: 100,
        elapsedMs: 5,
        deadlineMs: 200,
        arrived: true,
        targetKind: args.target.kind,
      });
    },
    follow(args, ctx) {
      calls.follow.push({ args, ctx });
      return Promise.resolve(options.followResult ?? {
        ok: true,
        action: 'follow',
        state: 'completed',
        running: false,
        engine: 'fake-nav',
        taskId: 'nav-follow-1',
        startedAt: 100,
        elapsedMs: 5,
        deadlineMs: 200,
        endedBy: 'arrived',
      });
    },
  };
  return { service, calls };
}

interface ServiceCall {
  readonly args: unknown;
  readonly ctx: ActionContext;
}

const OLD_VERIFIED_AT = '1999-01-01T00:00:00.000Z';

function makeSearchResult(): SearchResult {
  return {
    ok: true,
    action: 'search',
    item: 'iron_ingot',
    count: 2,
    results: [
      {
        id: 'srch_old',
        item: 'iron_ingot',
        count: 5,
        containerType: 'chest',
        position: { x: 10, y: 64, z: 20 },
        dimension: 'overworld',
        scopeKey: 'test-server|overworld',
        distance: 12.3,
        source: 'indexed',
        status: 'indexed',
        confidence: 0.5,
        lastVerifiedAt: OLD_VERIFIED_AT,
        containerPosKey: '10,64,20',
        sourceId: 'container_index',
      },
    ],
    total: 1,
    matchedCount: 5,
    indexedCandidates: 1,
    liveScanned: 0,
    scope: 'test-server|overworld',
    dimension: 'overworld',
    limit: 20,
    truncated: false,
    warnings: [],
    searchedAt: NOW_ISO,
  };
}

function makeGetResult(): GetResult {
  return {
    ok: true,
    action: 'get',
    id: 'srch_old',
    item: 'iron_ingot',
    requested: 2,
    withdrawn: 2,
    verified: true,
    status: 'indexed',
    source: 'indexed',
  };
}

interface FakeSearch {
  readonly service: SearchToolService;
  readonly calls: { readonly search: ServiceCall[]; readonly get: ServiceCall[] };
}

function createFakeSearch(
  options: { readonly searchResult?: SearchResult; readonly getResult?: GetResult } = {},
): FakeSearch {
  const calls: FakeSearch['calls'] = { search: [], get: [] };
  const service: SearchToolService = {
    search(args, ctx) {
      calls.search.push({ args, ctx });
      return Promise.resolve(options.searchResult ?? makeSearchResult());
    },
    get(args, ctx) {
      calls.get.push({ args, ctx });
      return Promise.resolve(options.getResult ?? makeGetResult());
    },
  };
  return { service, calls };
}

interface FakeSimpleService<TService> {
  readonly service: TService;
  readonly calls: ServiceCall[];
}

function createFakeCraft(result: unknown = { ok: true, action: 'plan' }): FakeSimpleService<CraftToolService> {
  const calls: ServiceCall[] = [];
  const service: CraftToolService = {
    craft(args, ctx) {
      calls.push({ args, ctx });
      return Promise.resolve(result);
    },
  };
  return { service, calls };
}

function createFakeSmelt(result: unknown = { ok: true, action: 'plan' }): FakeSimpleService<SmeltToolService> {
  const calls: ServiceCall[] = [];
  const service: SmeltToolService = {
    smelt(args, ctx) {
      calls.push({ args, ctx });
      return Promise.resolve(result);
    },
  };
  return { service, calls };
}

function createFakeInventory(result: unknown = { ok: true, action: 'summary', items: [] }): FakeSimpleService<InventoryToolService> {
  const calls: ServiceCall[] = [];
  const service: InventoryToolService = {
    inventory(args, ctx) {
      calls.push({ args, ctx });
      return Promise.resolve(result);
    },
  };
  return { service, calls };
}

/* ------------------------------ preset fakes ------------------------------- */

interface FakePresetRepository extends PresetRepository {
  readonly stored: Map<string, PresetManifest>;
}

function createFakePresetRepository(): FakePresetRepository {
  const stored = new Map<string, PresetManifest>();
  const keyOf = (scopeKey: string, name: string): string => `${scopeKey}\u0000${name}`;
  return {
    stored,
    list(scopeKey) {
      return Promise.resolve(
        [...stored.entries()]
          .filter(([key]) => key.startsWith(`${scopeKey}\u0000`))
          .map(([, value]) => value),
      );
    },
    get(scopeKey, name) {
      return Promise.resolve(stored.get(keyOf(scopeKey, name)) ?? null);
    },
    upsert(scopeKey, preset) {
      stored.set(keyOf(scopeKey, preset.name), preset);
      return Promise.resolve();
    },
    delete(scopeKey, name) {
      return Promise.resolve(stored.delete(keyOf(scopeKey, name)));
    },
    setEnabled(scopeKey, name, enabled) {
      const key = keyOf(scopeKey, name);
      const existing = stored.get(key);
      if (existing === undefined) return Promise.resolve(null);
      const updated: PresetManifest = { ...existing, enabled };
      stored.set(key, updated);
      return Promise.resolve(updated);
    },
  };
}

interface InvokerCall {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly ctx: ActionContext;
}

function createFakeInvoker(): { readonly invoker: PresetToolInvoker; readonly calls: InvokerCall[] } {
  const calls: InvokerCall[] = [];
  const invoker: PresetToolInvoker = {
    invoke(toolName, args, ctx) {
      calls.push({ toolName, args, ctx });
      return Promise.resolve({ ok: true, tool: toolName });
    },
  };
  return { invoker, calls };
}

interface PresetHarness {
  readonly clock: FakeClock;
  readonly ids: IdPort;
  readonly repository: FakePresetRepository;
  readonly invoker: PresetToolInvoker;
  readonly invokerCalls: InvokerCall[];
  readonly presetRegistry: PresetRegistry;
}

function createPresetHarness(options: { readonly withExecution?: boolean } = {}): PresetHarness {
  const clock = createFakeClock();
  const ids = createFakeIds();
  const repository = createFakePresetRepository();
  const fakeInvoker = createFakeInvoker();
  const execution: PresetExecutionDeps | undefined = options.withExecution === false
    ? undefined
    : { invoker: fakeInvoker.invoker };
  const presetRegistry = createPresetRegistry({
    repository,
    clock,
    ids,
    ...(execution !== undefined ? { execution } : {}),
  });
  return {
    clock,
    ids,
    repository,
    invoker: fakeInvoker.invoker,
    invokerCalls: fakeInvoker.calls,
    presetRegistry,
  };
}

const CUSTOM_PRESET: PresetManifestInput = {
  name: 'mc_fishing_1',
  category: 'fishing',
  description: 'Test custom fishing variant.',
  implementation: {
    kind: 'declarative',
    steps: [
      { id: 'check', tool: 'mc_status', args: {} },
      { id: 'cast', tool: 'mc_use', args: { item: '$config.rod' } },
    ],
  },
};

/* ------------------------------ observe fakes ------------------------------ */

interface ObserveFixture {
  readonly clock: FakeClock;
  readonly world: WorldModel;
  readonly place: PerceivedPlace;
  readonly mapService: MapService;
  readonly atlasRecord: AtlasHotspotRecord;
  readonly atlas: ObserveAtlasPort;
  readonly atlasListCalls: { readonly scopeKey: string; readonly filter: AtlasHotspotFilter | undefined }[];
}

function createObserveFixture(): ObserveFixture {
  const clock = createFakeClock();
  const world = new WorldModel({ clock });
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
    attributes: { note: 'base' },
  };
  world.upsertPlace(place);
  world.observeThreat({
    id: 'threat:zombie',
    kind: 'hostile-entity',
    priority: 'high',
    target: { name: 'zombie' },
    position: { x: 20, y: 64, z: 4 },
    confidence: 0.8,
    observedAt: NOW_MS,
    expiresAt: NOW_MS + 60_000,
    source: 'protocol-observed',
  });
  const mapService = createMapService({ clock, source: world });
  const atlasRecord: AtlasHotspotRecord = {
    scopeKey: perceptionScopeKey(IDENTITY),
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
  const atlasListCalls: ObserveFixture['atlasListCalls'] = [];
  const atlas: ObserveAtlasPort = {
    listHotspots(scopeKey, filter) {
      atlasListCalls.push({ scopeKey, filter });
      return Promise.resolve([atlasRecord]);
    },
    getHotspot(scopeKey, id) {
      return Promise.resolve(scopeKey === atlasRecord.scopeKey && id === atlasRecord.id ? atlasRecord : null);
    },
  };
  return { clock, world, place, mapService, atlasRecord, atlas, atlasListCalls };
}

/* -------------------------------------------------------------------------- */
/* Registration, bindings and profiles                                        */
/* -------------------------------------------------------------------------- */

void test('bindToolRuntime registers and binds base 15, advanced 6 and dynamic domain entries with derived profiles', () => {
  const preset = createPresetHarness();
  const host = createFakeHost();
  const bound = bindToolRuntime({ host: host.host, presetRegistry: preset.presetRegistry });

  assert.equal(ALL_TOOL_DEFINITIONS.length, 21);
  assert.equal(bound.registry.size, 22);
  assert.equal(bound.domainDefinitions.length, 1);

  for (const definition of ALL_TOOL_DEFINITIONS) {
    assert.equal(bound.registry.has(definition.name), true, `missing definition ${definition.name}`);
    assert.equal(bound.registry.isBound(definition.name), true, `unbound tool ${definition.name}`);
  }

  const fishing = bound.registry.get('mc_fishing');
  assert.ok(fishing);
  assert.equal(fishing.name, 'fishing');
  assert.equal(fishing.mcpName, 'mc_fishing');
  assert.equal(fishing.category, 'domain');
  assert.ok(fishing.audiences.includes('chat'));
  assert.ok(fishing.audiences.includes('worker'));
  assert.ok(fishing.audiences.includes('plugin'));
  assert.ok(fishing.audiences.includes('admin'));
  assert.equal(fishing.requirements?.scope, 'session');
  assert.equal(fishing.execution.mode, 'mutate');
  assert.ok(fishing.description.includes('skill'));
  assert.ok(fishing.description.includes('preset'));
  assert.equal(bound.registry.isBound('mc_fishing'), true);

  // Loose schema: documented fields validate and unknown fields survive for domainEntry.
  const parsed = fishing.inputSchema.safeParse({
    action: 'save',
    preset: 'mc_fishing_1',
    args: { waitMs: 9000 },
    config: { requireOpenSky: false },
    manifest: { name: 'mc_fishing_1' },
    customField: 'kept',
  });
  if (!parsed.success) assert.fail('expected the loose domain schema to accept documented and extra fields');
  const data = asRecord(parsed.data);
  assert.equal(data['customField'], 'kept');
  assert.equal(data['preset'], 'mc_fishing_1');
  assert.deepEqual(data['args'], { waitMs: 9000 });
  assert.equal(fishing.inputSchema.safeParse({ action: 'explode' }).success, false);

  // Profiles derive from definition metadata (plus the domain entry).
  assert.deepEqual(
    [...bound.profiles.chat.mcpNames].sort(),
    ['mc_chat', 'mc_fishing', 'mc_observe', 'mc_status', 'mc_wait'],
  );
  assert.equal(bound.profiles.worker.names.length, 19);
  for (const name of ['status', 'look', 'move', 'use', 'attack', 'dig', 'click', 'screen', 'observe', 'inventory', 'search', 'get', 'craft', 'smelt', 'goto', 'follow', 'fishing']) {
    assert.ok(bound.profiles.worker.names.includes(name), `worker profile should include ${name}`);
  }
  assert.equal(bound.profiles.worker.names.includes('chat'), false);
  assert.equal(bound.profiles.worker.names.includes('connect'), false);
  assert.equal(bound.profiles.worker.names.includes('disconnect'), false);
  assert.equal(bound.profiles.plugin.names.length, 5);
  assert.equal(bound.profiles.admin.names.length, 22);
  assert.deepEqual(
    getToolProfile('worker', bound.registry.list()).names,
    bound.profiles.worker.names,
  );

  // MCP descriptor export (including the loose domain schema) must not throw.
  const domainDescriptors = bound.registry.exportMcpTools({ category: 'domain' });
  const fishingDescriptor = domainDescriptors.find((descriptor) => descriptor.name === 'mc_fishing');
  assert.ok(fishingDescriptor);
  assert.equal(typeof fishingDescriptor.inputSchema, 'object');

  // Dynamic factory for categories without a registry still produces definitions.
  const customDefs = createDomainToolDefinitions(['fishing', 'cooking'], null);
  assert.equal(customDefs.length, 2);
  const cookingDef = customDefs[1];
  assert.ok(cookingDef);
  assert.equal(cookingDef.mcpName, 'mc_cooking');
  assert.equal(cookingDef.category, 'domain');
});

/* -------------------------------------------------------------------------- */
/* Base tools through the session host                                        */
/* -------------------------------------------------------------------------- */

void test('base primitives route through SessionToolHost with mapped ActionContext', async () => {
  const host = createFakeHost();
  const bound = bindToolRuntime({ host: host.host });
  const controller = new AbortController();
  const ctx = makeCtx('admin', {
    traceId: 'trace-host',
    deadlineMs: 123_456,
    signal: controller.signal,
  });

  const status = await bound.runtime.invoke('mc_status', {}, ctx);
  await bound.runtime.invoke('mc_look', { yaw: 45, pitch: -10 }, ctx);
  await bound.runtime.invoke('mc_move', { forward: 1, durationMs: 100, allowWater: true, emergencyEscape: true }, ctx);
  await bound.runtime.invoke('mc_use', {}, ctx);
  await bound.runtime.invoke('mc_attack', { entityId: 7, times: 2 }, ctx);
  await bound.runtime.invoke('mc_dig', {}, ctx);
  await bound.runtime.invoke('mc_click', { slot: 4, mode: 'shift' }, ctx);
  await bound.runtime.invoke('mc_screen', {}, ctx);
  await bound.runtime.invoke('mc_wait', { ms: 25 }, ctx);
  await bound.runtime.invoke('mc_stop', { reason: 'test' }, ctx);
  await bound.runtime.invoke('mc_connect', {}, ctx);
  await bound.runtime.invoke('mc_disconnect', {}, ctx);
  await bound.runtime.invoke('mc_chat', { message: 'hello' }, ctx);
  await bound.runtime.invoke('mc_inventory', {}, ctx);

  assert.deepEqual(host.calls.map((call) => call.method), [
    'status',
    'look',
    'move',
    'use',
    'attack',
    'dig',
    'click',
    'screen',
    'wait',
    'stop',
    'connect',
    'disconnect',
    'chat',
    'inventory',
  ]);
  for (const call of host.calls) {
    assert.equal(call.ctx.identity, IDENTITY);
    assert.equal(call.ctx.traceId, 'trace-host');
    assert.equal(call.ctx.deadlineMs, 123_456);
    assert.equal(call.ctx.signal, controller.signal);
  }
  const lookCall = host.calls.find((call) => call.method === 'look');
  assert.deepEqual(lookCall?.args, { yaw: 45, pitch: -10 });
  const moveCall = host.calls.find((call) => call.method === 'move');
  assert.deepEqual(moveCall?.args, { forward: 1, durationMs: 100, allowWater: true, emergencyEscape: true });
  assert.deepEqual(readStructured(status), { ok: true, action: 'status' });

  // Worker never gets owner-facing chat tools (runtime audience gate).
  await expectAgentError(
    bound.runtime.invoke('mc_chat', { message: 'nope' }, makeCtx('worker')),
    TOOL_ERROR_CODES.AUDIENCE_FORBIDDEN,
  );
});

void test('missing host, services and session identity produce explicit structured errors', async () => {
  const unbound = bindToolRuntime({});
  assert.equal(unbound.registry.size, 21);
  const worker = makeCtx('worker');

  await expectAgentError(unbound.runtime.invoke('mc_status', {}, worker), TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE);
  await expectAgentError(unbound.runtime.invoke('mc_look', { yaw: 10 }, worker), TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE);
  await expectAgentError(
    unbound.runtime.invoke('mc_inventory', {}, worker),
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  );
  await expectAgentError(
    unbound.runtime.invoke('mc_goto', { target: { kind: 'position', x: 1, y: 2, z: 3 } }, worker),
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  );
  await expectAgentError(
    unbound.runtime.invoke('mc_follow', { target: { kind: 'player', player: 'Steve' } }, worker),
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  );
  await expectAgentError(
    unbound.runtime.invoke('mc_search', { item: 'dirt' }, worker),
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  );
  await expectAgentError(
    unbound.runtime.invoke('mc_get', { item: 'dirt' }, worker),
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  );
  await expectAgentError(
    unbound.runtime.invoke('mc_craft', { item: 'stick' }, worker),
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  );
  await expectAgentError(
    unbound.runtime.invoke('mc_smelt', { input: 'raw_iron' }, worker),
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  );
  await expectAgentError(unbound.runtime.invoke('mc_observe', {}, worker), TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE);
  await expectAgentError(
    unbound.runtime.invoke('mc_observe', { action: 'map_image' }, worker),
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  );

  // Partial host composition: unwired methods fail with UNSUPPORTED_BY_MODE.
  const partial = composeSessionToolHost({
    status: () => Promise.resolve({ ok: true, connected: false }),
  });
  const partialBound = bindToolRuntime({ host: partial });
  assert.deepEqual(
    readStructured(await partialBound.runtime.invoke('mc_status', {}, worker)),
    { ok: true, connected: false },
  );
  await expectAgentError(
    partialBound.runtime.invoke('mc_look', { yaw: 1 }, worker),
    CODES.UNSUPPORTED_BY_MODE,
  );
  const unsupportedAdapter = bindToolRuntime({ host: composeSessionToolHost() });
  await expectAgentError(
    unsupportedAdapter.runtime.invoke('mc_look', { yaw: 1 }, worker),
    CODES.UNSUPPORTED_BY_MODE,
  );

  // Missing identity is an explicit error; host.defaultIdentity is an explicit fallback.
  const host = createFakeHost();
  const bound = bindToolRuntime({ host: host.host });
  await expectAgentError(
    bound.runtime.invoke('mc_look', { yaw: 20 }, makeCtx('worker', { session: null })),
    SESSION_IDENTITY_REQUIRED,
  );
  assert.equal(host.calls.length, 0);

  const fallbackHost = createFakeHost({ defaultIdentity: IDENTITY });
  const fallbackBound = bindToolRuntime({ host: fallbackHost.host });
  const fallbackResult = await fallbackBound.runtime.invoke(
    'mc_look',
    { yaw: 30 },
    makeCtx('worker', { session: null }),
  );
  assert.equal(readStructured(fallbackResult)['ok'], true);
  assert.equal(fallbackHost.calls[0]?.ctx.identity, IDENTITY);
});

/* -------------------------------------------------------------------------- */
/* Advanced service adapters                                                  */
/* -------------------------------------------------------------------------- */

void test('mc_goto and mc_follow map targets/options to the navigation service and preserve results', async () => {
  const navigation = createFakeNavigation();
  const bound = bindToolRuntime({ host: createFakeHost().host, navigation: navigation.service });
  const ctx = makeCtx('worker', { traceId: 'trace-nav', deadlineMs: 999_999 });

  const gotoResult = await bound.runtime.invoke('mc_goto', {
    target: { kind: 'place', placeId: 'home', label: 'Home' },
    range: 2.5,
    timeoutMs: 30_000,
    dimension: 'overworld',
    allowBreak: true,
    allowPlace: true,
    background: true,
  }, ctx);
  assert.equal(navigation.calls.goto.length, 1);
  const gotoCall = navigation.calls.goto[0];
  assert.ok(gotoCall);
  assert.deepEqual(gotoCall.args, {
    target: { kind: 'place', placeId: 'home', label: 'Home' },
    range: 2.5,
    timeoutMs: 30_000,
    dimension: 'overworld',
    allowBreak: true,
    allowPlace: true,
    background: true,
  });
  assert.equal(gotoCall.ctx.identity, IDENTITY);
  assert.equal(gotoCall.ctx.traceId, 'trace-nav');
  assert.equal(gotoCall.ctx.deadlineMs, 999_999);
  const gotoStructured = readStructured(gotoResult);
  assert.equal(gotoStructured['ok'], true);
  assert.equal(gotoStructured['taskId'], 'nav-goto-1');
  assert.equal(gotoStructured['action'], 'goto');

  // Walk/target mapping helpers for the other target kinds.
  const defaults = { allowBreak: false, allowPlace: false, background: false };
  assert.deepEqual(
    (await bound.runtime.invoke('mc_goto', { target: { kind: 'waypoint', name: 'base' } }, ctx), navigation.calls.goto[1]?.args),
    { target: { kind: 'waypoint', name: 'base' }, allowBreak: false, allowPlace: false, background: false },
  );
  await bound.runtime.invoke('mc_goto', {
    target: { kind: 'entity', player: 'Alex', entityId: 12, type: 'player' },
  }, ctx);
  assert.deepEqual(navigation.calls.goto[2]?.args, {
    target: { kind: 'entity', player: 'Alex', entityId: 12, type: 'player' },
    ...defaults,
  });
  await bound.runtime.invoke('mc_goto', { target: { kind: 'block', block: 'oak_log', radius: 8 } }, ctx);
  assert.deepEqual(navigation.calls.goto[3]?.args, {
    target: { kind: 'block', block: 'oak_log', radius: 8 },
    ...defaults,
  });
  await bound.runtime.invoke('mc_goto', { target: { kind: 'position', x: 1.5, y: 64, z: -3 } }, ctx);
  assert.deepEqual(navigation.calls.goto[4]?.args, {
    target: { kind: 'position', x: 1.5, y: 64, z: -3 },
    ...defaults,
  });

  const followResult = await bound.runtime.invoke('mc_follow', {
    target: { kind: 'player', player: 'Alex' },
    distance: 4,
    range: 1.5,
    timeoutMs: 20_000,
    background: true,
  }, ctx);
  assert.equal(navigation.calls.follow.length, 1);
  const followCall = navigation.calls.follow[0];
  assert.ok(followCall);
  assert.deepEqual(followCall.args, {
    target: { kind: 'entity', player: 'Alex' },
    distance: 4,
    range: 5.5,
    timeoutMs: 20_000,
    background: true,
  });
  assert.equal(followCall.ctx.traceId, 'trace-nav');
  assert.equal(readStructured(followResult)['ok'], true);
  assert.equal(readStructured(followResult)['action'], 'follow');

  await bound.runtime.invoke('mc_follow', { target: { kind: 'entity', entityId: 77, type: 'zombie' } }, ctx);
  assert.deepEqual(navigation.calls.follow[1]?.args, {
    target: { kind: 'entity', entityId: 77, type: 'zombie' },
    distance: 3,
    range: 5,
    background: false,
  });
});

void test('navigation failures (timeout/cancelled) stay structured results', async () => {
  const failure: NavigationTaskResult = {
    ok: false,
    action: 'follow',
    state: 'timeout',
    running: false,
    engine: 'fake-nav',
    taskId: 'nav-timeout',
    startedAt: 1,
    elapsedMs: 2,
    deadlineMs: 3,
    reason: 'TIMEOUT',
    message: 'follow timed out',
    endedBy: 'timeout',
    error: { code: CODES.TIMEOUT, reason: 'TIMEOUT', message: 'follow timed out' },
  };
  const navigation = createFakeNavigation({ gotoResult: failure, followResult: failure });
  const bound = bindToolRuntime({ navigation: navigation.service });
  const ctx = makeCtx('worker');

  const gotoResult = await bound.runtime.invoke('mc_goto', {
    target: { kind: 'position', x: 1, y: 2, z: 3 },
  }, ctx);
  const gotoStructured = readStructured(gotoResult);
  assert.equal(gotoStructured['ok'], false);
  assert.equal(gotoStructured['state'], 'timeout');
  assert.deepEqual(gotoStructured['error'], {
    code: CODES.TIMEOUT,
    reason: 'TIMEOUT',
    message: 'follow timed out',
  });

  const followResult = await bound.runtime.invoke('mc_follow', {
    target: { kind: 'player', player: 'Alex' },
  }, ctx);
  assert.equal(readStructured(followResult)['ok'], false);
  assert.equal(readStructured(followResult)['reason'], 'TIMEOUT');
});

void test('mc_search and mc_get forward mapped arguments and keep cached/old results', async () => {
  const fake = createFakeSearch();
  const bound = bindToolRuntime({ search: fake.service });
  const ctx = makeCtx('worker', { traceId: 'trace-search' });

  const searchResult = await bound.runtime.invoke('mc_search', {
    item: 'iron_ingot',
    count: 2,
    near: { x: 1, y: 64, z: 2 },
    radius: 16,
    includeUnloaded: true,
    limit: 5,
  }, ctx);
  assert.equal(fake.calls.search.length, 1);
  assert.deepEqual(fake.calls.search[0]?.args, {
    item: 'iron_ingot',
    count: 2,
    near: { x: 1, y: 64, z: 2 },
    radius: 16,
    includeUnloaded: true,
    limit: 5,
  });
  const firstSearchCall = fake.calls.search[0];
  assert.ok(firstSearchCall);
  assert.equal(firstSearchCall.ctx.identity, IDENTITY);
  assert.equal(firstSearchCall.ctx.traceId, 'trace-search');
  const searchStructured = readStructured(searchResult);
  assert.equal(searchStructured['ok'], true);
  const results = asArray(searchStructured['results']);
  const first = asRecord(results[0]);
  assert.equal(first['lastVerifiedAt'], OLD_VERIFIED_AT);
  assert.equal(first['status'], 'indexed');
  assert.equal(first['id'], 'srch_old');

  // Defaults applied by the schema.
  await bound.runtime.invoke('mc_search', { item: 'iron_ingot' }, ctx);
  assert.deepEqual(fake.calls.search[1]?.args, {
    item: 'iron_ingot',
    count: 1,
    includeUnloaded: true,
  });

  // get: id + count
  const getResult = await bound.runtime.invoke('mc_get', { id: 'srch_old', count: 3 }, ctx);
  assert.deepEqual(fake.calls.get[0]?.args, { id: 'srch_old', count: 3 });
  assert.equal(readStructured(getResult)['ok'], true);

  // numeric id is stringified for the service
  await bound.runtime.invoke('mc_get', { id: 42, count: 1 }, ctx);
  assert.deepEqual(fake.calls.get[1]?.args, { id: '42', count: 1 });

  // from container position flattens kind
  await bound.runtime.invoke('mc_get', {
    item: 'iron_ingot',
    count: 2,
    from: { kind: 'container', x: 10, y: 64, z: -5 },
  }, ctx);
  assert.deepEqual(fake.calls.get[2]?.args, {
    item: 'iron_ingot',
    count: 2,
    from: { x: 10, y: 64, z: -5 },
  });

  // auto / containers omit "from" so the service resolves containers itself
  await bound.runtime.invoke('mc_get', { item: 'iron_ingot', from: 'auto' }, ctx);
  assert.deepEqual(fake.calls.get[3]?.args, { count: 1, item: 'iron_ingot' });
  await bound.runtime.invoke('mc_get', { item: 'iron_ingot', from: 'containers' }, ctx);
  assert.deepEqual(fake.calls.get[4]?.args, { count: 1, item: 'iron_ingot' });

  // from inventory: explicit structured failure, service not called
  const before = fake.calls.get.length;
  const inventoryGet = await bound.runtime.invoke('mc_get', { item: 'iron_ingot', from: 'inventory' }, ctx);
  assert.equal(fake.calls.get.length, before);
  const inventoryStructured = readStructured(inventoryGet);
  assert.equal(inventoryStructured['ok'], false);
  assert.equal(inventoryStructured['reason'], 'UNSUPPORTED_SOURCE');
  assert.equal(inventoryStructured['error'], CODES.UNSUPPORTED_BY_MODE);

  // Service-level structured failure is returned untouched (not thrown).
  const failing = createFakeSearch({
    getResult: {
      ok: false,
      action: 'get',
      id: 'srch_old',
      item: 'iron_ingot',
      requested: 4,
      withdrawn: 1,
      verified: false,
      reason: 'QUANTITY_SHORTFALL',
      error: 'QUANTITY_SHORTFALL',
      message: 'only 1 left',
    },
  });
  const failingBound = bindToolRuntime({ search: failing.service });
  const failure = await failingBound.runtime.invoke('mc_get', { id: 'srch_old', count: 4 }, ctx);
  const failureStructured = readStructured(failure);
  assert.equal(failureStructured['ok'], false);
  assert.equal(failureStructured['reason'], 'QUANTITY_SHORTFALL');
  assert.equal(failureStructured['withdrawn'], 1);
});

void test('mc_craft and mc_smelt map args to acquisition services', async () => {
  const craft = createFakeCraft({ ok: true, action: 'plan' });
  const smelt = createFakeSmelt({ ok: true, action: 'plan' });
  const bound = bindToolRuntime({ craft: craft.service, smelt: smelt.service });
  const ctx = makeCtx('worker');

  await bound.runtime.invoke('mc_craft', {
    item: 'iron_pickaxe',
    count: 2,
    mode: 'execute',
    strategy: 'craft_direct',
    inspectChests: true,
    searchRadius: 24,
    allowSubCraft: false,
    allowPlaceCraftingTable: false,
  }, ctx);
  assert.deepEqual(craft.calls[0]?.args, {
    item: 'iron_pickaxe',
    count: 2,
    mode: 'execute',
    strategy: 'craft_direct',
    inspectChests: true,
    searchRadius: 24,
    allowSubCraft: false,
    allowPlaceCraftingTable: false,
  });
  const firstCraftCall = craft.calls[0];
  assert.ok(firstCraftCall);
  assert.equal(firstCraftCall.ctx.identity, IDENTITY);

  await bound.runtime.invoke('mc_craft', { item: 'stick' }, ctx);
  assert.deepEqual(craft.calls[1]?.args, {
    item: 'stick',
    count: 1,
    mode: 'plan',
    inspectChests: false,
  });

  await bound.runtime.invoke('mc_smelt', {
    action: 'start',
    input: 'raw_iron',
    count: 3,
    fuel: 'coal',
    fuelCount: 1,
    pos: { x: 1, y: 64, z: 2 },
    timeoutMs: 30_000,
  }, ctx);
  assert.deepEqual(smelt.calls[0]?.args, {
    action: 'start',
    input: 'raw_iron',
    count: 3,
    fuel: 'coal',
    fuelCount: 1,
    x: 1,
    y: 64,
    z: 2,
    timeoutMs: 30_000,
  });
  const firstSmeltCall = smelt.calls[0];
  assert.ok(firstSmeltCall);
  assert.equal(firstSmeltCall.ctx.identity, IDENTITY);

  await bound.runtime.invoke('mc_smelt', { input: 'raw_iron' }, ctx);
  assert.deepEqual(smelt.calls[1]?.args, { action: 'plan', input: 'raw_iron' });
});

void test('mc_inventory prefers InventoryService when provided and falls back to the host port', async () => {
  const inventory = createFakeInventory({ ok: true, action: 'summary', items: [{ name: 'dirt', count: 3 }] });
  const host = createFakeHost();
  const withService = bindToolRuntime({ host: host.host, inventory: inventory.service });
  const result = await withService.runtime.invoke('mc_inventory', { action: 'summary' }, makeCtx('worker'));
  assert.equal(readStructured(result)['ok'], true);
  assert.equal(inventory.calls.length, 1);
  assert.equal(host.calls.length, 0);

  const viaHost = bindToolRuntime({ host: host.host });
  await viaHost.runtime.invoke('mc_inventory', {}, makeCtx('worker'));
  assert.equal(host.calls.length, 1);
  assert.equal(host.calls[0]?.method, 'inventory');
});

/* -------------------------------------------------------------------------- */
/* Observe / map                                                              */
/* -------------------------------------------------------------------------- */

void test('mc_observe dispatches state, scene, features, blocks, hotspots and inspect', async () => {
  const fixture = createObserveFixture();
  const host = createFakeHost();
  const bound = bindToolRuntime({
    host: host.host,
    observe: {
      world: fixture.world,
      mapService: fixture.mapService,
      atlas: fixture.atlas,
      clock: fixture.clock,
    },
  });
  const ctx = makeCtx('worker', { traceId: 'trace-observe' });

  // state -> raw host.observe
  const state = await bound.runtime.invoke('mc_observe', { action: 'state' }, ctx);
  assert.equal(readStructured(state)['ok'], true);
  assert.equal(host.calls.at(-1)?.method, 'observe');
  assert.deepEqual(host.calls.at(-1)?.args, { action: 'state' });
  assert.equal(host.calls.at(-1)?.ctx.identity, IDENTITY);
  assert.equal(host.calls.at(-1)?.ctx.traceId, 'trace-observe');

  // blocks with a host -> raw host.observe
  await bound.runtime.invoke('mc_observe', { action: 'blocks', blockTypes: ['stone'], radius: 8 }, ctx);
  assert.deepEqual(host.calls.at(-1)?.args, {
    action: 'blocks',
    radius: 8,
    blockTypes: ['stone'],
  });

  // scene composite
  const sceneResult = await bound.runtime.invoke('mc_observe', {
    action: 'scene',
    center: { x: 2, y: 64, z: 2 },
    radius: 12,
  }, ctx);
  const scene = readStructured(sceneResult);
  assert.equal(scene['action'], 'scene');
  const worldPart = asRecord(scene['world']);
  const places = asArray(worldPart['places']);
  assert.equal(places.length, 1);
  assert.equal(asRecord(places[0])['id'], 'place:home');
  assert.ok(asArray(worldPart['threats']).length >= 1);
  assert.ok(asArray(asRecord(worldPart['landmarks'])['regions']).length >= 0);
  const mapPart = asRecord(scene['map']);
  assert.ok(asArray(mapPart['hotspots']).some((item) => asRecord(item)['id'] === 'place:home'));
  assert.equal(asRecord(scene['state'])['ok'], true);

  // features semantic LOD
  const featuresResult = await bound.runtime.invoke('mc_observe', {
    action: 'features',
    level: 1,
    limit: 5,
  }, ctx);
  const features = readStructured(featuresResult);
  assert.equal(features['semanticLevel'], 'landmark');
  assert.equal(features['level'], 1);
  assert.equal(asRecord(features['summary'])['level'], 'landmark');
  const featurePlaces = asArray(features['places']);
  assert.equal(asRecord(featurePlaces[0])['id'], 'place:home');
  assert.ok(asArray(features['hotspots']).some((item) => asRecord(item)['id'] === 'place:home'));

  const blockFeatures = await bound.runtime.invoke('mc_observe', { action: 'features', level: 4 }, ctx);
  assert.equal(readStructured(blockFeatures)['semanticLevel'], 'block');

  // hotspots: live projection merged with persisted atlas rows
  const hotspotsResult = await bound.runtime.invoke('mc_observe', { action: 'hotspots' }, ctx);
  const hotspots = readStructured(hotspotsResult);
  const hotspotList = asArray(hotspots['hotspots']);
  assert.ok(hotspotList.some((item) => asRecord(item)['id'] === 'place:home'));
  assert.ok(hotspotList.some((item) => asRecord(item)['id'] === 'atlas:farm'));
  assert.equal(hotspots['truncated'], false);
  assert.equal(fixture.atlasListCalls.length, 1);
  const firstAtlasCall = fixture.atlasListCalls[0];
  assert.ok(firstAtlasCall);
  assert.equal(firstAtlasCall.scopeKey, perceptionScopeKey(IDENTITY));
  assert.deepEqual(firstAtlasCall.filter, {});

  const limitedHotspots = await bound.runtime.invoke('mc_observe', {
    action: 'hotspots',
    hotspotTypes: ['place'],
    limit: 1,
  }, ctx);
  const limited = readStructured(limitedHotspots);
  assert.equal(asArray(limited['hotspots']).length, 1);
  assert.equal(limited['total'], 2);
  assert.equal(limited['truncated'], true);

  await bound.runtime.invoke('mc_observe', { action: 'hotspots', includeStale: false }, ctx);
  assert.deepEqual(fixture.atlasListCalls.at(-1)?.filter, { status: 'active' });

  // inspect: projected hotspot, persisted record and structured miss
  const inspectResult = await bound.runtime.invoke('mc_observe', {
    action: 'inspect',
    placeId: 'place:home',
  }, ctx);
  const inspected = readStructured(inspectResult);
  assert.equal(inspected['ok'], true);
  assert.equal(asRecord(inspected['hotspot'])['id'], 'place:home');

  const atlasInspect = await bound.runtime.invoke('mc_observe', {
    action: 'inspect',
    placeId: 'atlas:farm',
  }, ctx);
  assert.equal(readStructured(atlasInspect)['ok'], true);
  assert.equal(asRecord(readStructured(atlasInspect)['hotspot'])['id'], 'atlas:farm');
  assert.ok(readStructured(atlasInspect)['persisted'] !== undefined);

  const missing = await bound.runtime.invoke('mc_observe', {
    action: 'inspect',
    placeId: 'missing:place',
  }, ctx);
  assert.equal(readStructured(missing)['ok'], false);
  assert.equal(readStructured(missing)['reason'], 'HOTSPOT_NOT_FOUND');

  // dimension scoping / validation
  await expectAgentError(
    bound.runtime.invoke('mc_observe', { action: 'state', dimension: 'the_nether' }, ctx),
    CODES.INVALID_ARGS,
  );
  await expectAgentError(
    bound.runtime.invoke('mc_observe', { action: 'scene', layers: ['not-a-layer'] }, ctx),
    CODES.INVALID_ARGS,
  );
});

void test('mc_observe blocks falls back to the semantic block LOD and legend works via the handler', async () => {
  const fixture = createObserveFixture();
  fixture.world.ingestBlockSamples([
    { position: { x: 1, y: 64, z: 1 }, name: 'stone' },
    { position: { x: 2, y: 64, z: 1 }, name: 'dirt' },
  ]);
  const bound = bindToolRuntime({ observe: { world: fixture.world, clock: fixture.clock } });
  const ctx = makeCtx('worker');

  const blocks = await bound.runtime.invoke('mc_observe', {
    action: 'blocks',
    blockTypes: ['minecraft:stone'],
  }, ctx);
  const blocksStructured = readStructured(blocks);
  assert.equal(blocksStructured['source'], 'world_model');
  const blockList = asArray(blocksStructured['blocks']);
  assert.equal(blockList.length, 1);
  assert.equal(asRecord(blockList[0])['name'], 'stone');

  // Default scene without host: raw state is null, world/map still populate and map is auto-built from WorldModel.
  const scene = await bound.runtime.invoke('mc_observe', {}, ctx);
  const sceneStructured = readStructured(scene);
  assert.equal(sceneStructured['action'], 'scene');
  assert.equal(sceneStructured['state'], null);
  assert.ok(sceneStructured['map'] !== null);
  assert.ok(asArray(asRecord(sceneStructured['world'])['places']).length === 1);

  // "legend" is implemented in the handler (frozen tool schema does not list it yet).
  const handler: ObserveHandler = createObserveHandler({ world: fixture.world, clock: fixture.clock });
  const legendResult = await handler({ action: 'legend', layers: ['places'] }, ctx);
  const legend = asRecord(legendResult);
  assert.equal(legend['ok'], true);
  assert.equal(legend['action'], 'legend');
  const entries = asArray(legend['legend']);
  assert.ok(entries.length > 0);
  assert.ok(entries.some((entry) => asRecord(entry)['label'] === 'Home'));
});

void test('mc_observe map_image returns text metadata plus a non-empty PNG image block', async () => {
  const fixture = createObserveFixture();
  const bound = bindToolRuntime({
    host: createFakeHost().host,
    observe: {
      world: fixture.world,
      mapService: fixture.mapService,
      atlas: fixture.atlas,
      clock: fixture.clock,
      renderer: (scene) => renderMapImage(scene, { width: 256, height: 256 }),
    },
  });
  const result = await bound.runtime.invoke('mc_observe', {
    action: 'map_image',
    center: { x: 0, y: 64, z: 0 },
    radius: 16,
    layers: ['places', 'threats'],
  }, makeCtx('worker'));

  const structured = readStructured(result);
  assert.equal(structured['ok'], true);
  assert.equal(structured['action'], 'map_image');
  assert.equal(structured['mimeType'], 'image/png');
  assert.equal(structured['width'], 256);
  assert.equal(structured['height'], 256);
  assert.ok(asArray(structured['legend']).length > 0);
  const entries = asArray(structured['hotspotIndex']).map((entry) => asRecord(entry));
  const placeEntry = entries.find((entry) => entry['id'] === 'place:home');
  assert.ok(placeEntry);
  assert.equal(placeEntry['marker'], 1);
  assert.equal(typeof asRecord(placeEntry['pixel'])['x'], 'number');
  assert.equal(typeof placeEntry['inCanvas'], 'boolean');
  const transform = asRecord(structured['transform']);
  assert.equal(typeof transform['pixelsPerBlock'], 'number');
  assert.ok(transform['worldOrigin'] !== undefined);
  assert.ok(transform['pixelOrigin'] !== undefined);
  assert.ok(structured['worldBounds'] !== undefined);
  assert.equal(structured['imageBase64'], undefined);

  assert.equal(result.content.length, 2);
  const textBlock = result.content[0];
  assert.ok(textBlock);
  if (textBlock.type !== 'text') assert.fail('expected the first content block to be text metadata');
  assert.ok(textBlock.text.includes('hotspotIndex'));
  assert.ok(textBlock.text.includes('transform'));
  const imageBlock = result.content.find((block): block is ToolImageBlock => block.type === 'image');
  assert.ok(imageBlock);
  assert.equal(imageBlock.mimeType, 'image/png');
  assert.ok(imageBlock.data.length > 100);
  assert.ok(imageBlock.data.startsWith('iVBORw0KGgo'));

  const parsedText: unknown = JSON.parse(textBlock.text);
  assert.deepEqual(asRecord(parsedText)['legend'], structured['legend']);
  assert.deepEqual(asRecord(parsedText)['hotspotIndex'], structured['hotspotIndex']);
  // The structured payload does not duplicate the base64 image.
  assert.equal(JSON.stringify(structured).includes('iVBORw0KGgo'), false);
});

void test('mc_observe map_image defaults center to player position when center and bounds are omitted', async () => {
  const fixture = createObserveFixture();
  const host = createFakeHost({
    result: (method) => (
      method === 'observe'
        ? { position: { x: -246.5, y: 64, z: -19.5 }, inWorld: true }
        : { ok: true, action: method }
    ),
  }).host;
  const bound = bindToolRuntime({
    host,
    observe: {
      world: fixture.world,
      mapService: fixture.mapService,
      atlas: fixture.atlas,
      clock: fixture.clock,
      renderer: (scene) => renderMapImage(scene, { width: 128, height: 128 }),
    },
  });
  const result = await bound.runtime.invoke('mc_observe', {
    action: 'map_image',
    radius: 24,
  }, makeCtx('worker'));
  const structured = readStructured(result);
  assert.deepEqual(structured['center'], { x: -246.5, z: -19.5 });
});

/* -------------------------------------------------------------------------- */
/* Dynamic domain tools                                                       */
/* -------------------------------------------------------------------------- */

void test('mc_fishing reads its skill, executes presets, saves and lists custom presets', async () => {
  const preset = createPresetHarness();
  const host = createFakeHost();
  const bound = bindToolRuntime({ host: host.host, presetRegistry: preset.presetRegistry });
  const ctx = makeCtx('worker', { traceId: 'trace-domain', userId: 'owner-1' });

  const skillResult = await bound.runtime.invoke('mc_fishing', {}, ctx);
  const skill = readStructured(skillResult);
  assert.equal(skill['ok'], true);
  assert.equal(skill['action'], 'skill');
  assert.equal(skill['category'], 'fishing');
  const skillDoc = asRecord(skill['skill']);
  assert.ok(asArray(skillDoc['defaultFlow']).length > 0);
  assert.ok(asArray(skillDoc['presets']).length >= 2);
  assert.ok(String(skill['markdown']).includes('## 默认流程'));

  // Execute a built-in preset through the registry's configured invoker.
  const executed = await bound.runtime.invoke('mc_fishing', {
    preset: 'mc_fishing_default',
    args: { waitMs: 9000 },
    config: { waterSearchRadius: 24 },
  }, ctx);
  const execStructured = readStructured(executed);
  assert.equal(execStructured['ok'], true);
  assert.equal(execStructured['action'], 'execute');
  const execution = asRecord(execStructured['execution']);
  assert.equal(execution['preset'], 'mc_fishing_default');
  assert.equal(execution['ok'], true);
  assert.ok(preset.invokerCalls.length > 0);
  assert.ok(preset.invokerCalls.some((call) => call.toolName === 'mc_use'));
  const firstInvokerCall = preset.invokerCalls[0];
  assert.ok(firstInvokerCall);
  assert.equal(firstInvokerCall.ctx.identity, IDENTITY);
  assert.equal(firstInvokerCall.ctx.traceId, 'trace-domain');

  // Save a custom preset (fake repository), then list and execute it.
  const saved = await bound.runtime.invoke('mc_fishing', { action: 'save', manifest: CUSTOM_PRESET }, ctx);
  const savedStructured = readStructured(saved);
  assert.equal(savedStructured['ok'], true);
  assert.equal(savedStructured['preset'], 'mc_fishing_1');
  const saveInfo = asRecord(savedStructured['save']);
  assert.equal(saveInfo['created'], true);
  assert.equal(preset.repository.stored.size, 1);
  const storedPreset = asRecord(asRecord(savedStructured['save'])['preset']);
  assert.equal(storedPreset['name'], 'mc_fishing_1');
  assert.equal(storedPreset['source'], 'ai');
  assert.equal(storedPreset['owner'], 'owner-1');

  const listed = await bound.runtime.invoke('mc_fishing', { action: 'list' }, ctx);
  const listStructured = readStructured(listed);
  assert.equal(listStructured['ok'], true);
  const presetEntries = asArray(listStructured['presets']).map((entry) => asRecord(entry));
  assert.ok(presetEntries.some((entry) => asRecord(entry['manifest'])['name'] === 'mc_fishing_1'));

  const callsBefore = preset.invokerCalls.length;
  const customRun = await bound.runtime.invoke('mc_fishing', { preset: 'mc_fishing_1' }, ctx);
  assert.equal(readStructured(customRun)['ok'], true);
  assert.ok(preset.invokerCalls.length > callsBefore);
});

void test('domain entries are read-only for chat and plugin callers', async () => {
  const preset = createPresetHarness();
  const host = createFakeHost();
  const bound = bindToolRuntime({ host: host.host, presetRegistry: preset.presetRegistry });

  for (const audience of ['chat', 'plugin'] as const) {
    const ctx = makeCtx(audience);
    const skill = await bound.runtime.invoke('mc_fishing', {}, ctx);
    assert.equal(readStructured(skill)['ok'], true);
    assert.equal(readStructured(skill)['action'], 'skill');

    const callsBefore = preset.invokerCalls.length;
    const blockedRun = await bound.runtime.invoke('mc_fishing', { preset: 'mc_fishing_default' }, ctx);
    const blockedRunStructured = readStructured(blockedRun);
    assert.equal(blockedRunStructured['ok'], false);
    assert.equal(asRecord(blockedRunStructured['error'])['code'], PRESET_ERROR_CODES.READ_ONLY);
    assert.equal(preset.invokerCalls.length, callsBefore);

    const blockedSave = await bound.runtime.invoke('mc_fishing', {
      action: 'save',
      manifest: CUSTOM_PRESET,
    }, ctx);
    const blockedSaveStructured = readStructured(blockedSave);
    assert.equal(blockedSaveStructured['ok'], false);
    assert.equal(asRecord(blockedSaveStructured['error'])['code'], PRESET_ERROR_CODES.READ_ONLY);
    assert.equal(preset.repository.stored.size, 0);

    const list = await bound.runtime.invoke('mc_fishing', { action: 'list' }, ctx);
    assert.equal(readStructured(list)['ok'], true);
    assert.equal(asArray(readStructured(list)['presets']).length >= 2, true);
  }
});

void test('domain execution reports missing deps explicitly and explicit execution overrides work', async () => {
  const bare = createPresetHarness({ withExecution: false });
  const host = createFakeHost();
  const bound = bindToolRuntime({ host: host.host, presetRegistry: bare.presetRegistry });

  const result = await bound.runtime.invoke('mc_fishing', { preset: 'mc_fishing_default' }, makeCtx('worker'));
  const structured = readStructured(result);
  assert.equal(structured['ok'], false);
  assert.equal(structured['action'], 'execute');
  const execution = asRecord(structured['execution']);
  assert.equal(execution['ok'], false);
  assert.equal(asRecord(execution['error'])['code'], PRESET_ERROR_CODES.UNSUPPORTED);

  const override = createFakeInvoker();
  const wired = bindToolRuntime({
    host: host.host,
    presetRegistry: bare.presetRegistry,
    presetExecution: { invoker: override.invoker },
  });
  const okResult = await wired.runtime.invoke('mc_fishing', { preset: 'mc_fishing_default' }, makeCtx('worker'));
  assert.equal(readStructured(okResult)['ok'], true);
  assert.ok(override.calls.length > 0);

  // Category without a registry: definition registered, handler fails CAPABILITY_UNAVAILABLE.
  const noRegistry = bindToolRuntime({ host: host.host, categories: ['fishing'] });
  assert.equal(noRegistry.registry.isBound('mc_fishing'), true);
  await expectAgentError(
    noRegistry.runtime.invoke('mc_fishing', {}, makeCtx('worker')),
    TOOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  );
});

void test('createRuntimePresetToolInvoker routes nested tool calls with worker audience and plain results', async () => {
  const host = createFakeHost({ result: (_method, args) => ({ ok: true, echoed: args }) });
  const bound = bindToolRuntime({ host: host.host });
  const invoker = createRuntimePresetToolInvoker(bound.runtime);
  const actionCtx: ActionContext = { identity: IDENTITY, traceId: 'trace-invoker' };

  const result = await invoker.invoke('mc_status', {}, actionCtx);
  assert.deepEqual(result, { ok: true, echoed: {} });
  assert.equal(host.calls.at(-1)?.ctx.traceId, 'trace-invoker');

  await expectAgentError(
    invoker.invoke('mc_chat', { message: 'hi' }, actionCtx),
    TOOL_ERROR_CODES.AUDIENCE_FORBIDDEN,
  );
});
