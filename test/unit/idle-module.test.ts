import test from 'node:test';
import assert from 'node:assert/strict';

import type { ClockPort, IdPort, LoggerPort } from '../../src/ports/platform.ts';
import type { MemoryScope } from '../../src/modules/memory/index.ts';
import {
  BEHAVIOR_REGISTRY,
  DEFAULT_GATHER_BLOCKS,
  DEFAULT_IDLE_PRESET,
  IDLE_PRESETS,
  InMemoryIdlePlanRepository,
  IdlePlanStore,
  bestPickaxeTier,
  buildIdleContextDigest,
  buildPlanFromPreset,
  createIdleController,
  defaultIdleKnowledgePort,
  listBehaviors,
  listIdlePresets,
  normalizeIdlePlan,
  normalizePlanName,
  requiredPickaxeTier,
} from '../../src/modules/idle/index.ts';
import type {
  IdleAcquisitionPort,
  IdleBehaviorId,
  IdleContainerPort,
  IdleContextDigest,
  IdleControllerDeps,
  IdleCustomToolDefinition,
  IdleCustomToolPort,
  IdleFurnacePort,
  IdleGotoRequest,
  IdleHotspot,
  IdleInventoryPort,
  IdleJsonRecord,
  IdleMineRequest,
  IdleNavActionRequest,
  IdleNavigationPort,
  IdleOpportunity,
  IdleOwnerContext,
  IdlePlanRepositoryPort,
  IdleReflexDefenseOptions,
  IdleReflexNightOptions,
  IdleReflexOutcome,
  IdleReflexPort,
  IdleRestPort,
  IdleSavedToolInfo,
  IdleSchedulerPort,
  IdleScriptPort,
  IdleScriptRunRequest,
  IdleScriptValidatorPort,
  IdleSessionPort,
  IdleStepsRunRequest,
  IdleCustomToolRunRequest,
  IdleStopRequest,
  IdleThreatRef,
  IdleVec3,
  IdleWaypointPort,
  IdleWorldReadPort,
} from '../../src/modules/idle/index.ts';

interface FakeClock extends ClockPort {
  advance(ms: number): void;
}

function createFakeClock(startMs = Date.parse('2026-01-01T00:30:00.000Z')): FakeClock {
  let now = startMs;
  return {
    nowMs: (): number => now,
    nowIso: (): string => new Date(now).toISOString(),
    advance: (ms: number): void => {
      now += ms;
    },
  };
}

interface ScheduledTask {
  readonly delayMs: number;
  readonly repeat: boolean;
  readonly callback: () => void;
  cancelled: boolean;
}

interface FakeScheduler extends IdleSchedulerPort {
  readonly tasks: ScheduledTask[];
  runAll(): void;
}

function createFakeScheduler(): FakeScheduler {
  const tasks: ScheduledTask[] = [];
  return {
    tasks,
    schedule(delayMs: number, callback: () => void): () => void {
      const task: ScheduledTask = { delayMs, repeat: false, callback, cancelled: false };
      tasks.push(task);
      return (): void => {
        task.cancelled = true;
      };
    },
    every(intervalMs: number, callback: () => void): () => void {
      const task: ScheduledTask = { delayMs: intervalMs, repeat: true, callback, cancelled: false };
      tasks.push(task);
      return (): void => {
        task.cancelled = true;
      };
    },
    runAll(): void {
      for (const task of [...tasks]) {
        if (task.cancelled) continue;
        if (!task.repeat) task.cancelled = true;
        task.callback();
      }
    },
  };
}

function createRawState(overrides: IdleJsonRecord = {}): IdleJsonRecord {
  return {
    connected: true,
    inWorld: true,
    dead: false,
    username: 'AgentBot',
    position: { x: 10, y: 64, z: 10 },
    blockPosition: { x: 10, y: 64, z: 10 },
    health: 20,
    food: 20,
    oxygen: 20,
    isSleeping: false,
    game: { dimension: 'minecraft:overworld', gameMode: 'survival' },
    time: { isDay: true },
    weather: { isRaining: false, thunderState: 0 },
    players: ['AgentBot', 'Alex'],
    ...overrides,
  };
}

function createRawInventory(overrides: IdleJsonRecord = {}): IdleJsonRecord {
  return {
    items: [{ name: 'bread', count: 5 }, { name: 'iron_pickaxe', count: 1 }],
    armor: [],
    offHand: null,
    counts: { bread: 5, iron_pickaxe: 1 },
    emptySlots: 20,
    ...overrides,
  };
}

function createReflexStub(): {
  readonly port: IdleReflexPort;
  readonly box: { vitals: IdleReflexOutcome; hazard: boolean; autoEat: boolean; selfDefense: boolean; nightSafety: boolean; enabled: boolean; safetyLocked: boolean; handled: boolean };
  readonly calls: {
    readonly vitals: number[];
    readonly hazard: number[];
    readonly autoEat: number[];
    readonly selfDefense: IdleReflexDefenseOptions[];
    readonly nightSafety: IdleReflexNightOptions[];
    readonly underAttack: unknown[];
    readonly configure: unknown[];
    readonly cycle: number[];
  };
} {
  const box = { vitals: 'none' as IdleReflexOutcome, hazard: false, autoEat: false, selfDefense: false, nightSafety: false, enabled: true, safetyLocked: false, handled: false };
  const calls = { vitals: [] as number[], hazard: [] as number[], autoEat: [] as number[], selfDefense: [] as IdleReflexDefenseOptions[], nightSafety: [] as IdleReflexNightOptions[], underAttack: [] as unknown[], configure: [] as unknown[], cycle: [] as number[] };
  const port: IdleReflexPort = {
    isEnabled: (): boolean => box.enabled,
    isSafetyLocked: (): boolean => box.safetyLocked,
    isDefenseActive: (): boolean => false,
    safetyLockSummary: (): unknown => ({ active: box.safetyLocked }),
    summary: (): unknown => ({ enabled: box.enabled }),
    configure: (patch: unknown): unknown => {
      calls.configure.push(patch);
      return patch;
    },
    runCycle: (): Promise<boolean> => {
      calls.cycle.push(1);
      return Promise.resolve(box.handled);
    },
    runVitals: (): Promise<IdleReflexOutcome> => {
      calls.vitals.push(1);
      return Promise.resolve(box.vitals);
    },
    runHazard: (): Promise<boolean> => {
      calls.hazard.push(1);
      return Promise.resolve(box.hazard);
    },
    runAutoEat: (): Promise<boolean> => {
      calls.autoEat.push(1);
      return Promise.resolve(box.autoEat);
    },
    runSelfDefense: (options?: IdleReflexDefenseOptions): Promise<boolean> => {
      calls.selfDefense.push(options ?? {});
      return Promise.resolve(box.selfDefense);
    },
    runNightSafety: (options?: IdleReflexNightOptions): Promise<boolean> => {
      calls.nightSafety.push(options ?? {});
      return Promise.resolve(box.nightSafety);
    },
    noteUnderAttack: (data: unknown): Promise<unknown> => {
      calls.underAttack.push(data);
      return Promise.resolve({ ok: true });
    },
  };
  return { port, box, calls };
}

interface HarnessSession {
  connected: boolean;
  scriptRunning: boolean;
  queueRunning: boolean;
  containerOpen: boolean;
  activeNav: { taskId?: unknown; state?: unknown } | null;
}

interface HarnessWorld {
  entities: IdleJsonRecord[];
  foundBlocks: IdleJsonRecord[];
  blocks: (positions: readonly IdleVec3[]) => unknown;
}

interface HarnessMemory {
  structures: IdleJsonRecord[];
  placements: IdleJsonRecord[];
  chestCount: number | null;
}

interface HarnessPerception {
  owner: IdleOwnerContext | null;
  hotspots: IdleHotspot[];
  threats: IdleThreatRef[];
}

interface HarnessCalls {
  readonly mine: IdleMineRequest[];
  readonly goto: IdleGotoRequest[];
  readonly navAction: IdleNavActionRequest[];
  readonly stop: IdleStopRequest[];
  readonly equip: { readonly item: string; readonly destination: string }[];
  readonly scan: { readonly radius: number; readonly maxCount: number }[];
  readonly inspect: { readonly x: number; readonly y: number; readonly z: number; readonly timeoutMs: number }[];
  readonly furnace: { readonly x: number; readonly y: number; readonly z: number }[];
  readonly sleep: { readonly radius: number }[];
  readonly look: { readonly x?: number; readonly y?: number; readonly z?: number; readonly yaw?: number; readonly pitch?: number }[];
  readonly script: IdleScriptRunRequest[];
  readonly steps: IdleStepsRunRequest[];
  readonly customTool: IdleCustomToolRunRequest[];
  readonly toolUpserts: IdleCustomToolDefinition[];
  readonly structures: { readonly scope: MemoryScope; readonly limit: number }[];
  readonly placements: { readonly scope: MemoryScope; readonly limit: number }[];
  readonly chestCounts: { readonly scope: MemoryScope; readonly radius?: number | null }[];
  readonly findBlocks: { readonly blocks: readonly string[]; readonly radius: number; readonly maxCount: number }[];
  readonly observeRadii: number[];
}

interface Harness {
  readonly controller: ReturnType<typeof createIdleController>;
  readonly clock: FakeClock;
  readonly scheduler: FakeScheduler;
  readonly reflex: ReturnType<typeof createReflexStub>;
  readonly events: { type: string; data: Readonly<IdleJsonRecord> }[];
  readonly opportunities: IdleOpportunity[];
  readonly state: IdleJsonRecord;
  readonly inventoryBox: { current: IdleJsonRecord };
  readonly session: HarnessSession;
  readonly world: HarnessWorld;
  readonly memory: HarnessMemory;
  readonly perception: HarnessPerception;
  readonly navResults: { goto: unknown; navAction: unknown; mine: unknown };
  readonly containerResults: { scan: unknown; inspect: unknown };
  readonly waypointBox: { waypoint: { name: string; x: number; y: number; z: number; dimension?: string } | null };
  readonly calls: HarnessCalls;
  readonly planRepository: IdlePlanRepositoryPort;
  readonly scriptValidator: IdleScriptValidatorPort | undefined;
  readonly tools: IdleCustomToolPort;
  readonly scripts: IdleScriptPort;
}

interface HarnessOptions {
  readonly state?: IdleJsonRecord;
  readonly inventory?: IdleJsonRecord;
  readonly reflex?: ReturnType<typeof createReflexStub>;
  readonly planRepository?: IdlePlanRepositoryPort;
  readonly toolsList?: IdleSavedToolInfo[];
  readonly scriptValidator?: IdleScriptValidatorPort;
  readonly waypoints?: IdleWaypointPort;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const clock = createFakeClock();
  const scheduler = createFakeScheduler();
  let idSeq = 0;
  const ids: IdPort = {
    uuid: (): string => {
      idSeq += 1;
      return `uuid-${idSeq}`;
    },
  };
  const reflex = options.reflex ?? createReflexStub();
  const state = createRawState(options.state ?? {});
  const inventoryBox = { current: createRawInventory(options.inventory ?? {}) };
  const events: { type: string; data: Readonly<IdleJsonRecord> }[] = [];
  const opportunities: IdleOpportunity[] = [];
  const session: HarnessSession = { connected: true, scriptRunning: false, queueRunning: false, containerOpen: false, activeNav: null };
  const world: HarnessWorld = {
    entities: [],
    foundBlocks: [],
    blocks: (positions: readonly IdleVec3[]): unknown => ({
      blocks: positions.map((position) => (
        position.y < 64
          ? { x: position.x, y: position.y, z: position.z, name: 'stone', isAir: false, solid: true }
          : { x: position.x, y: position.y, z: position.z, name: 'air', isAir: true, solid: false, boundingBox: 'empty' }
      )),
    }),
  };
  const memory: HarnessMemory = { structures: [], placements: [], chestCount: null };
  const perception: HarnessPerception = { owner: null, hotspots: [], threats: [] };
  const navResults: { goto: unknown; navAction: unknown; mine: unknown } = {
    goto: { ok: true, taskId: 'nav-1', state: 'running' },
    navAction: { ok: true, taskId: 'farm-1', state: 'running', harvested: 3 },
    mine: { ok: true, taskId: 'mine-1', state: 'running' },
  };
  const containerResults: { scan: unknown; inspect: unknown } = {
    scan: { containers: [{ indexed: false, pos: { x: 12, y: 64, z: 10 } }] },
    inspect: { ok: true, inspectedCount: 1, inspected: [{ totalItems: 7 }] },
  };
  const waypointBox: { waypoint: { name: string; x: number; y: number; z: number; dimension?: string } | null } = { waypoint: null };
  const calls: HarnessCalls = {
    mine: [], goto: [], navAction: [], stop: [], equip: [], scan: [], inspect: [], furnace: [], sleep: [], look: [],
    script: [], steps: [], customTool: [], toolUpserts: [], structures: [], placements: [], chestCounts: [], findBlocks: [],
    observeRadii: [],
  };
  const applyNavResult = (result: unknown): unknown => {
    if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
      const record = result as IdleJsonRecord;
      if (record['ok'] !== false && typeof record['taskId'] === 'string') {
        session.activeNav = { taskId: record['taskId'], state: 'running' };
      }
    }
    return result;
  };
  const worldPort: IdleWorldReadPort = {
    readState: (): unknown => state,
    observeEntities: (radius: number): unknown => {
      calls.observeRadii.push(radius);
      return { nearbyEntities: { entities: world.entities } };
    },
    findBlocks: (query): unknown => {
      calls.findBlocks.push(query);
      return { blocks: world.foundBlocks };
    },
    blocksAt: (positions: readonly IdleVec3[]): unknown => world.blocks(positions),
    look: (request): unknown => {
      calls.look.push(request);
      return { ok: true };
    },
  };
  const inventory: IdleInventoryPort = {
    snapshot: (): unknown => inventoryBox.current,
    equip: (request): unknown => {
      calls.equip.push(request);
      return { ok: true };
    },
  };
  const navigation: IdleNavigationPort = {
    goto: (request): unknown => {
      calls.goto.push(request);
      return applyNavResult(navResults.goto);
    },
    navAction: (request): unknown => {
      calls.navAction.push(request);
      return applyNavResult(navResults.navAction);
    },
    findHazardNear: (): unknown => null,
    stop: (request): unknown => {
      calls.stop.push(request);
      if (request.taskId !== undefined && session.activeNav?.taskId === request.taskId) session.activeNav = null;
      return { ok: true };
    },
  };
  const acquisition: IdleAcquisitionPort = {
    mine: (request): unknown => {
      calls.mine.push(request);
      return applyNavResult(navResults.mine);
    },
  };
  const containers: IdleContainerPort = {
    scan: (request): unknown => {
      calls.scan.push(request);
      return containerResults.scan;
    },
    inspect: (request): unknown => {
      calls.inspect.push(request);
      return containerResults.inspect;
    },
  };
  const rest: IdleRestPort = {
    sleep: (request): unknown => {
      calls.sleep.push(request);
      return { ok: true, bed: { x: 12, y: 64, z: 10 } };
    },
  };
  const furnaces: IdleFurnacePort = {
    collect: (request): unknown => {
      calls.furnace.push(request);
      return { ok: true, collected: { iron_ingot: 2 } };
    },
  };
  const scripts: IdleScriptPort = {
    runScript: (request): unknown => {
      calls.script.push(request);
      return { ok: true };
    },
    runSteps: (request): unknown => {
      calls.steps.push(request);
      return { ok: true };
    },
    runCustomTool: (request): unknown => {
      calls.customTool.push(request);
      return { ok: true };
    },
  };
  const toolsList = options.toolsList ?? [];
  const tools: IdleCustomToolPort = {
    list: (): readonly IdleSavedToolInfo[] => toolsList,
    upsert: (tool): unknown => {
      calls.toolUpserts.push(tool);
      return { ok: true };
    },
  };
  const waypoints: IdleWaypointPort = options.waypoints ?? {
    get: (name: string): unknown => ({ waypoint: waypointBox.waypoint?.name === name ? waypointBox.waypoint : null }),
    setHome: (request): unknown => {
      waypointBox.waypoint = {
        name: 'home',
        x: request.x ?? 0,
        y: request.y ?? 64,
        z: request.z ?? 0,
        dimension: 'minecraft:overworld',
      };
      return { waypoint: waypointBox.waypoint };
    },
  };
  const env: {
    planRepository: IdlePlanRepositoryPort;
    scriptValidator: IdleScriptValidatorPort | undefined;
    tools: IdleCustomToolPort;
    scripts: IdleScriptPort;
  } = {
    planRepository: options.planRepository ?? new InMemoryIdlePlanRepository(),
    scriptValidator: options.scriptValidator,
    tools,
    scripts,
  };
  const deps: IdleControllerDeps = {
    clock,
    ids,
    scheduler,
    session: {
      isConnected: (): boolean => session.connected,
      isScriptRunning: (): boolean => session.scriptRunning,
      isQueueRunning: (): boolean => session.queueRunning,
      hasOpenContainer: (): boolean => session.containerOpen,
      activeNavigationTask: () => session.activeNav,
      activeDriverTask: () => null,
    } satisfies IdleSessionPort,
    world: worldPort,
    inventory,
    navigation,
    reflex: reflex.port,
    acquisition,
    containers,
    rest,
    furnaces,
    scripts,
    tools,
    waypoints,
    knowledge: defaultIdleKnowledgePort,
    worldMemory: {
      findStructures: (query) => {
        calls.structures.push(query);
        return memory.structures;
      },
      findPlacements: (query) => {
        calls.placements.push(query);
        return memory.placements;
      },
    },
    chestMemory: {
      countNearby: (query) => {
        calls.chestCounts.push(query);
        return memory.chestCount;
      },
    },
    perception: {
      owner: () => perception.owner,
      hotspots: () => perception.hotspots,
      threats: () => perception.threats,
    },
    planRepository: env.planRepository,
    events: {
      emit: (type: string, data: Readonly<IdleJsonRecord>): void => {
        events.push({ type, data });
      },
    },
    onOpportunity: (opportunity: IdleOpportunity): void => {
      opportunities.push(opportunity);
    },
    random: (): number => 0.5,
    identity: { serverKey: 'test', host: '127.0.0.1', port: 25565, dimension: 'overworld' },
    capabilities: { hasBehavior: (): boolean => true },
    ...(env.scriptValidator !== undefined ? { scriptValidator: env.scriptValidator } : {}),
  };
  const controller = createIdleController(deps);
  return {
    controller,
    clock,
    scheduler,
    reflex,
    events,
    opportunities,
    state,
    inventoryBox,
    session,
    world,
    memory,
    perception,
    navResults,
    containerResults,
    waypointBox,
    calls,
    planRepository: env.planRepository,
    scriptValidator: env.scriptValidator,
    tools,
    scripts,
  };
}

function planDeps(clock: FakeClock): { clock: FakeClock; ids: IdPort; scriptValidator?: IdleScriptValidatorPort } {
  let seq = 0;
  return {
    clock,
    ids: {
      uuid: (): string => {
        seq += 1;
        return `plan-uuid-${seq}`;
      },
    },
  };
}

function lastAction(harness: Harness): IdleJsonRecord {
  const entry = harness.controller.summary().lastAction;
  assert.ok(entry, 'expected a recorded idle action');
  return entry;
}

function actionEvents(harness: Harness, action: string): readonly Readonly<IdleJsonRecord>[] {
  return harness.events
    .filter((event) => event.type === 'idle_action' && event.data['action'] === action)
    .map((event) => event.data);
}

function makeWorkerPlan(harness: Harness, plan: IdleJsonRecord): Promise<IdleJsonRecord> {
  return harness.controller.handle({ action: 'set_plan', plan });
}

/* -------------------------------------------------------------------------- */
/* Presets & plan compilation                                                 */
/* -------------------------------------------------------------------------- */

void test('presets expose all seven legacy presets with defaults and capability probes', () => {
  assert.equal(DEFAULT_IDLE_PRESET, 'survival_chill');
  assert.deepEqual(Object.keys(IDLE_PRESETS), [
    'survival_chill', 'companion', 'camp_caretaker', 'gatherer', 'bodyguard', 'explorer', 'statue_safe',
  ]);
  const listed = listIdlePresets();
  assert.equal(listed.length, 7);
  const companion = listed.find((preset) => preset.id === 'companion');
  assert.ok(companion);
  assert.equal(companion.mode, 'follow');
  assert.equal(companion.activities.includes('follow_player'), true);
  assert.equal(companion.available, true);
  assert.equal(IDLE_PRESETS['companion']?.config.stopDistance, 4);
  assert.equal(IDLE_PRESETS['bodyguard']?.config.stopDistance, 3);
  assert.equal(IDLE_PRESETS['statue_safe']?.config.autoEquip, false);
  assert.equal(IDLE_PRESETS['survival_chill']?.config.preferSurface, true);
  assert.deepEqual([...DEFAULT_GATHER_BLOCKS].slice(0, 3), ['oak_log', 'birch_log', 'spruce_log']);

  const probed = listIdlePresets({ hasBehavior: (behavior: IdleBehaviorId): boolean => behavior !== 'tend_farm' });
  const caretaker = probed.find((preset) => preset.id === 'camp_caretaker');
  assert.ok(caretaker);
  assert.equal(caretaker.available, false);
  assert.deepEqual(caretaker.unavailableActivities, ['tend_farm']);
  assert.equal(probed.find((preset) => preset.id === 'gatherer')?.available, true);
});

void test('buildPlanFromPreset compiles preset config into a validated IdlePlan', () => {
  const clock = createFakeClock();
  const deps = planDeps(clock);
  const chill = buildPlanFromPreset('survival_chill', deps);
  assert.ok(chill);
  assert.equal(chill.id, 'preset:survival_chill');
  assert.equal(chill.source, 'preset');
  assert.equal(chill.summary, IDLE_PRESETS['survival_chill']?.title);
  assert.equal(chill.anchor.type, 'home_or_current');
  assert.equal(chill.anchor.radius, 16);
  assert.equal(chill.anchor.preferSurface, true);
  assert.deepEqual(chill.activities.map((activity) => activity.behavior), [
    'self_defense', 'collect_drops', 'collect_furnace', 'auto_sleep', 'look_around',
  ]);
  assert.equal(chill.activities.every((activity) => activity.weight === 1), true);
  assert.deepEqual(chill.replanWhen, { inventoryFreeSlotsLte: 0, maxDurationMs: 7200000, maxNoopTicks: 120 });

  const companion = buildPlanFromPreset('Companion', deps);
  assert.ok(companion);
  assert.equal(companion.anchor.type, 'player');
  assert.equal(buildPlanFromPreset('does_not_exist', deps), null);
  assert.equal(buildPlanFromPreset('', deps), null);
  assert.equal(buildPlanFromPreset(42, deps), null);
});

void test('normalizeIdlePlan validates, clamps and defaults Worker plan fields', () => {
  const clock = createFakeClock();
  const deps = planDeps(clock);
  assert.throws(() => normalizeIdlePlan(null, deps), /idle plan must be an object/);
  assert.throws(() => normalizeIdlePlan({ activities: [] }, deps), /at least one activity/);
  assert.throws(() => normalizeIdlePlan({ activities: ['not_a_behavior'] }, deps), /Unknown idle behavior/);
  assert.throws(() => normalizeIdlePlan({ activities: [null] }, deps), /each idle plan activity/);

  const plan = normalizeIdlePlan({
    summary: '  ',
    name: 'mine',
    anchor: { type: 'weird', radius: 500, preferSurface: 0, position: { x: 1.4, z: -2.6 } },
    activities: [
      'self_defense',
      { behavior: 'gather_nearby', weight: 99, cooldownMs: 10, params: { blocks: ['oak_log'] } },
      { behavior: 'look_around', weight: 0 },
    ],
    replanWhen: { inventoryFreeSlotsLte: 100, maxDurationMs: 1, maxNoopTicks: 0 },
  }, { ...deps, source: 'worker' });

  assert.equal(plan.source, 'worker');
  assert.equal(plan.name, 'mine');
  assert.equal(plan.summary, 'Dynamic idle plan');
  assert.match(plan.id, /^idle-plan-/);
  assert.equal(plan.createdAt, clock.nowIso());
  assert.equal(plan.anchor.type, 'home_or_current');
  assert.equal(plan.anchor.radius, 64);
  assert.equal(plan.anchor.preferSurface, false);
  assert.deepEqual(plan.anchor.position, { x: 1, y: 64, z: -3 });
  const gather = plan.activities.find((activity) => activity.behavior === 'gather_nearby');
  assert.ok(gather);
  assert.equal(gather.weight, 10);
  assert.equal(gather.cooldownMs, 1000);
  assert.deepEqual(gather.params, { blocks: ['oak_log'] });
  const look = plan.activities.find((activity) => activity.behavior === 'look_around');
  assert.ok(look);
  assert.equal(look.weight, 1);
  assert.equal(look.cooldownMs, undefined);
  assert.deepEqual(plan.replanWhen, { inventoryFreeSlotsLte: 35, maxDurationMs: 60000, maxNoopTicks: 3 });

  const presetPlan = normalizeIdlePlan({
    id: 'custom-id',
    anchor: { type: 'position', position: { x: 5, y: 70, z: 6 }, target: 'Alex', homeWaypoint: 'camp' },
    activities: [{ behavior: 'follow_player', params: { stopDistance: 2 } }],
    replanWhen: { inventoryFreeSlotsLte: 0, maxDurationMs: 600000, maxNoopTicks: 12 },
  }, { ...deps, source: 'custom' });
  assert.equal(presetPlan.id, 'custom-id');
  assert.equal(presetPlan.source, 'custom');
  assert.deepEqual(presetPlan.anchor.position, { x: 5, y: 70, z: 6 });
  assert.equal(presetPlan.anchor.target, 'Alex');
  assert.equal(presetPlan.anchor.homeWaypoint, 'camp');
});

void test('normalizeIdlePlan validates inline scripts through the injected validator port', () => {
  const clock = createFakeClock();
  const validated: string[] = [];
  const validator: IdleScriptValidatorPort = {
    validate: (code: string) => {
      validated.push(code);
      return code.includes('syntax error') ? { ok: false, message: 'unexpected token' } : { ok: true };
    },
  };
  const deps = { ...planDeps(clock), scriptValidator: validator };
  assert.throws(() => normalizeIdlePlan({ activities: [{ behavior: 'script', params: {} }] }, deps), /requires params.code/);
  assert.throws(
    () => normalizeIdlePlan({ activities: [{ behavior: 'script', params: { code: 'x'.repeat(33000) } }] }, deps),
    /exceeds 32KB/,
  );
  assert.throws(
    () => normalizeIdlePlan({ activities: [{ behavior: 'script', params: { code: 'syntax error' } }] }, deps),
    /Idle script syntax error: unexpected token/,
  );
  assert.deepEqual(validated, ['syntax error']);

  const stepsPlan = normalizeIdlePlan({
    activities: [{ behavior: 'script', name: 'inline_one', persist: true, steps: [{ tool: 'observe' }] }],
  }, deps);
  const script = stepsPlan.activities[0];
  assert.ok(script);
  assert.deepEqual(script.params['steps'], [{ tool: 'observe' }]);
  assert.equal(script.params['name'], 'inline_one');
  assert.equal(script.params['persist'], true);

  const codePlan = normalizeIdlePlan({
    activities: [{ behavior: 'script', params: { code: 'return 1' } }],
  }, { clock, ids: planDeps(clock).ids });
  const codeActivity = codePlan.activities[0];
  assert.ok(codeActivity);
  assert.equal(codeActivity.params['code'], 'return 1');
});

/* -------------------------------------------------------------------------- */
/* Plan store                                                                 */
/* -------------------------------------------------------------------------- */

void test('IdlePlanStore persists, restores, lists and deletes plans via repository', async () => {
  const clock = createFakeClock();
  const deps = planDeps(clock);
  const repository = new InMemoryIdlePlanRepository();
  const store = new IdlePlanStore({ clock, ids: deps.ids, repository });
  const plan = normalizeIdlePlan({
    id: 'plan-1',
    summary: 'persisted plan',
    activities: [{ behavior: 'look_around', cooldownMs: 5000 }],
  }, { ...deps, source: 'worker' });
  const saved = await store.save(plan, { name: 'chill plan', markActive: true });
  assert.equal(saved.name, 'chill_plan');
  assert.equal(saved.id, 'plan-1');
  assert.equal(saved['summary'], 'persisted plan');
  assert.equal(typeof saved.updatedAt, 'string');
  const document = repository.snapshot();
  assert.equal(typeof document, 'object');
  assert.ok(document !== null && typeof document === 'object' && 'plans' in document);
  assert.equal(Array.isArray((document as { plans?: unknown }).plans), true);

  const restored = new IdlePlanStore({ clock, ids: deps.ids, repository });
  const list = await restored.list();
  assert.equal(list.length, 1);
  const item = list[0];
  assert.ok(item);
  assert.equal(item.name, 'chill_plan');
  assert.equal(item.id, 'plan-1');
  assert.equal(item.summary, 'persisted plan');
  assert.deepEqual(item.activities, ['look_around']);
  assert.equal(item.active, true);
  const byId = await restored.get('plan-1');
  assert.ok(byId);
  assert.equal(byId.name, 'chill_plan');
  const active = await restored.getLastActive();
  assert.ok(active);
  assert.equal(active.name, 'chill_plan');
  assert.equal(await restored.get('missing'), null);

  assert.equal(await restored.delete('plan-1'), true);
  assert.equal(await restored.list().then((rows) => rows.length), 0);
  assert.equal(await restored.getLastActive(), null);
  const third = new IdlePlanStore({ clock, ids: deps.ids, repository });
  assert.deepEqual(await third.list(), []);

  // Corrupt documents degrade to an empty store instead of throwing.
  const corruptRepository: IdlePlanRepositoryPort = {
    loadDocument: (): unknown => ({ plans: 'not-an-array', lastActiveName: 5 }),
    saveDocument: (): void => undefined,
  };
  const corrupt = new IdlePlanStore({ clock, repository: corruptRepository });
  assert.deepEqual(await corrupt.list(), []);
  const throwing: IdlePlanRepositoryPort = {
    loadDocument: (): unknown => {
      throw new Error('storage offline');
    },
    saveDocument: (): void => undefined,
  };
  const logger: LoggerPort = { debug: (): void => undefined, info: (): void => undefined, warn: (): void => undefined, error: (): void => undefined };
  const tolerant = new IdlePlanStore({ clock, repository: throwing, logger });
  assert.deepEqual(await tolerant.list(), []);

  assert.equal(normalizePlanName(''), null);
  assert.equal(normalizePlanName('   ', 'fallback'), 'fallback');
  assert.equal(normalizePlanName('#bad name'), 'bad_name');
  assert.equal(normalizePlanName('a'.repeat(70)), 'a'.repeat(64));
  assert.throws(() => normalizePlanName('!!!'), /Invalid idle plan name/);
});

/* -------------------------------------------------------------------------- */
/* Controller lifecycle                                                       */
/* -------------------------------------------------------------------------- */

void test('controller lifecycle: default preset, disable, saved restore, stop and busy yields', async () => {
  const harness = createHarness();
  const { controller } = harness;
  assert.equal(controller.summary().enabled, false);
  assert.equal(controller.summary().state, 'off');
  assert.equal(controller.summary().lifecycleState, 'standby');

  const enabled = await controller.enable();
  assert.deepEqual(enabled, { restoredSavedConfig: false, usedDefaultPreset: true });
  let summary = controller.summary();
  assert.equal(summary.enabled, true);
  assert.equal(summary.active, true);
  assert.equal(summary.preset, 'survival_chill');
  assert.equal(summary.mode, 'free');
  assert.equal(summary.state, 'watching');
  assert.ok(summary.plan);
  assert.equal(summary.plan.id, 'preset:survival_chill');
  assert.equal(harness.scheduler.tasks.length, 1);
  assert.equal(harness.events.some((event) => event.type === 'idle_state' && event.data['enabled'] === true), true);

  // External navigation makes the controller yield; explicit busy preempts only owned tasks.
  harness.session.activeNav = { taskId: 'external-1', state: 'running' };
  summary = controller.summary();
  assert.equal(summary.busy, true);
  assert.equal(summary.busyReason, 'nav_active');
  assert.equal(summary.state, 'paused_busy');
  const gotoCountBefore = harness.calls.goto.length;
  await controller.tick();
  assert.equal(harness.calls.goto.length, gotoCountBefore, 'busy controller must not run idle behaviors');
  await controller.beginBusy({ preempt: true });
  assert.equal(controller.summary().busyReason, 'explicit_command');
  assert.equal(harness.calls.stop.length, 0);
  controller.endBusy();
  harness.session.activeNav = null;

  await controller.disable({ reason: 'test pause' });
  assert.equal(controller.summary().enabled, false);
  assert.equal(controller.summary().active, false);
  assert.equal(controller.summary().state, 'disabled');
  assert.equal(harness.events.some((event) => event.type === 'idle_state' && event.data['reason'] === 'test pause'), true);

  const reenabled = await controller.enable();
  assert.deepEqual(reenabled, { restoredSavedConfig: false, usedDefaultPreset: false });
  assert.equal(controller.summary().plan?.id, 'preset:survival_chill');

  // stop() clears the active config but keeps the saved snapshot; enable() restores it.
  await controller.stop();
  summary = controller.summary();
  assert.equal(summary.enabled, false);
  assert.equal(summary.active, false);
  assert.equal(summary.preset, null);
  assert.equal(summary.mode, 'off');
  assert.equal(summary.plan, null);
  assert.equal(harness.events.some((event) => event.type === 'idle_state' && event.data['reason'] === 'stopped'), true);

  const restored = await controller.enable();
  assert.deepEqual(restored, { restoredSavedConfig: true, usedDefaultPreset: false });
  assert.equal(controller.summary().plan?.id, 'preset:survival_chill');
  assert.equal(controller.summary().preset, 'survival_chill');
  await controller.stop();
  summary = controller.summary();
  assert.equal(summary.enabled, false);
  assert.equal(summary.plan, null);
});

void test('controller preempts an owned idle navigation task on busy/toggle while ignoring foreign tasks', async () => {
  const harness = createHarness();
  const { controller } = harness;
  await makeWorkerPlan(harness, {
    summary: 'wander around',
    anchor: { type: 'current', radius: 20, preferSurface: false },
    activities: [{ behavior: 'wander', weight: 1, params: { radius: 8 } }],
  });
  harness.navResults.goto = { ok: true, taskId: 'idle-wander-1', state: 'running' };
  await controller.tick();
  const wanderTask = harness.session.activeNav;
  assert.ok(wanderTask);
  assert.equal(controller.ownsTask('idle-wander-1'), true);
  assert.equal(controller.ownsTask('other'), false);
  assert.equal(controller.summary().activeIdleTaskId, 'idle-wander-1');
  assert.equal(controller.summary().busyReason, 'idle_task_running');
  assert.equal(controller.summary().state, 'running_task');
  assert.equal(lastAction(harness)['action'], 'idle_wander');
  assert.equal(actionEvents(harness, 'idle_wander').length, 1);

  await controller.beginBusy({ preempt: true });
  assert.equal(harness.calls.stop.length, 1);
  const stopCall = harness.calls.stop[0];
  assert.ok(stopCall);
  assert.equal(stopCall.taskId, 'idle-wander-1');
  assert.equal(stopCall.cancelReason, 'Preempted by explicit command');
  assert.equal(controller.ownsTask('idle-wander-1'), false);
  assert.equal(harness.session.activeNav, null);
  controller.endBusy();

  // A foreign navigation task owned by someone else is never stopped by idle preemption.
  harness.session.activeNav = { taskId: 'worker-task-9', state: 'running' };
  await controller.notifyBusy({ preempt: true });
  assert.equal(harness.calls.stop.length, 1);
  assert.equal(controller.ownsTask('worker-task-9'), false);
  assert.equal(controller.summary().busyReason, 'nav_active');
  harness.session.activeNav = null;
});

void test('controller disables timers and reports reflex override state', async () => {
  const harness = createHarness();
  const { controller } = harness;
  await controller.enable();
  assert.equal(harness.scheduler.tasks.filter((task) => !task.cancelled).length, 1);
  harness.reflex.box.safetyLocked = true;
  assert.equal(controller.summary().state, 'safety_lock');
  assert.equal(controller.summary().lifecycleState, 'reflex_override');
  harness.reflex.box.safetyLocked = false;
  await controller.disable();
  assert.equal(harness.scheduler.tasks.every((task) => task.cancelled), true);

  harness.reflex.box.enabled = false;
  harness.scheduler.tasks.splice(0, harness.scheduler.tasks.length);
  await controller.stop();
  assert.equal(controller.summary().lifecycleState, 'disabled');
  controller.startReflexWatcher();
  assert.equal(harness.scheduler.tasks.length, 0, 'disabled reflex engine must not schedule a watcher');
  harness.reflex.box.enabled = true;
  controller.startReflexWatcher();
  const watcher = harness.scheduler.tasks.find((task) => task.repeat);
  assert.ok(watcher);
  controller.stopReflexWatcher();
  assert.equal(watcher.cancelled, true);
});

/* -------------------------------------------------------------------------- */
/* Behaviors through the controller tick                                      */
/* -------------------------------------------------------------------------- */

void test('behavior gather_nearby mines harvestable blocks through the acquisition port', async () => {
  const harness = createHarness({
    inventory: { items: [{ name: 'iron_pickaxe', count: 1 }], armor: [], offHand: null, counts: { iron_pickaxe: 1 }, emptySlots: 20 },
  });
  const { controller } = harness;
  harness.world.foundBlocks = [{ name: 'oak_log', x: 12, y: 64, z: 10 }];
  await makeWorkerPlan(harness, {
    summary: 'gather wood',
    anchor: { type: 'current', radius: 20, preferSurface: false },
    activities: [{ behavior: 'gather_nearby', weight: 4, cooldownMs: 1000, params: { blocks: ['oak_log', 'diamond_ore'], maxPerRun: 3 } }],
    replanWhen: { inventoryFreeSlotsLte: 3, maxNoopTicks: 5 },
  });
  await controller.tick();
  assert.equal(harness.calls.mine.length, 1);
  const mine = harness.calls.mine[0];
  assert.ok(mine);
  assert.deepEqual(mine.blocks, ['oak_log']);
  assert.equal(mine.count, 3);
  assert.equal(mine.radius, 14);
  assert.equal(mine.legitMine, true);
  assert.equal(mine.collect, true);
  assert.equal(mine.waitMs, 0);
  assert.equal(controller.ownsTask('mine-1'), true);
  const record = lastAction(harness);
  assert.equal(record['action'], 'idle_gather_nearby');
  assert.equal(record['block'], 'oak_log');
  assert.equal(record['taskId'], 'mine-1');
  assert.equal(actionEvents(harness, 'idle_gather_nearby').length, 1);

  assert.equal(requiredPickaxeTier('oak_log'), 0);
  assert.equal(requiredPickaxeTier('minecraft:stone'), 1);
  assert.equal(requiredPickaxeTier('iron_ore'), 2);
  assert.equal(requiredPickaxeTier('deepslate_diamond_ore'), 3);
  assert.equal(requiredPickaxeTier('obsidian'), 4);
  assert.equal(bestPickaxeTier({ items: [{ name: 'stone_pickaxe', count: 1 }] }), 2);
  assert.equal(bestPickaxeTier({ items: [{ name: 'diamond_pickaxe', count: 1 }] }), 4);
  assert.equal(bestPickaxeTier({ items: [{ name: 'bread', count: 1 }] }), 0);
});

void test('behavior tend_farm farms nearby or walks to a remembered farm first', async () => {
  const harness = createHarness({ inventory: { items: [], armor: [], offHand: null, counts: {}, emptySlots: 20 } });
  harness.navResults.navAction = { ok: true, taskId: 'farm-1', state: 'running', harvested: 3 };
  await makeWorkerPlan(harness, {
    summary: 'tend farm',
    anchor: { type: 'current', radius: 24, preferSurface: false },
    activities: [{ behavior: 'tend_farm', weight: 4, cooldownMs: 60000, params: { radius: 20, replant: true } }],
  });
  await harness.controller.tick();
  assert.equal(harness.calls.navAction.length, 1);
  const farm = harness.calls.navAction[0];
  assert.ok(farm);
  assert.equal(farm.action, 'farm');
  assert.equal(farm.radius, 20);
  assert.equal(farm.replant, true);
  assert.equal(farm.timeoutMs, 18000);
  assert.equal(farm.waitMs, 0);
  assert.equal(harness.controller.ownsTask('farm-1'), true);
  const farmRecord = lastAction(harness);
  assert.equal(farmRecord['action'], 'idle_tend_farm');
  assert.equal(farmRecord['radius'], 20);
  assert.equal(farmRecord['origin'], null);
  assert.equal(farmRecord['taskId'], 'farm-1');
  assert.equal(farmRecord['harvested'], 3);
  assert.equal(harness.calls.structures.length, 1);
  assert.deepEqual(harness.calls.structures[0]?.scope, { serverKey: 'test', dimension: 'overworld' });

  const second = createHarness({ inventory: { items: [], armor: [], offHand: null, counts: {}, emptySlots: 20 } });
  second.memory.structures = [{ preset: 'crop_farm', origin: { x: 60, y: 64, z: 10 } }];
  await makeWorkerPlan(second, {
    summary: 'go to remembered farm',
    anchor: { type: 'current', radius: 22, preferSurface: false },
    activities: [{ behavior: 'tend_farm', weight: 4, cooldownMs: 60000, params: { radius: 20, replant: false } }],
  });
  await second.controller.tick();
  assert.equal(second.calls.navAction.length, 0);
  assert.equal(second.calls.goto.length, 1);
  const goto = second.calls.goto[0];
  assert.ok(goto);
  assert.equal(goto.x, 60);
  assert.equal(goto.z, 10);
  assert.equal(goto.range, 10);
  assert.equal(goto.timeoutMs, 15000);
  assert.equal(second.controller.ownsTask('nav-1'), true);
  const gotoRecord = lastAction(second);
  assert.equal(gotoRecord['action'], 'idle_goto_farm');
  assert.equal(gotoRecord['taskId'], 'nav-1');
});

void test('behavior collect_furnace collects output, records an event and cools the furnace position down', async () => {
  const harness = createHarness({ inventory: { items: [], armor: [], offHand: null, counts: {}, emptySlots: 20 } });
  harness.world.foundBlocks = [{ name: 'furnace', x: 12, y: 64, z: 10 }];
  await makeWorkerPlan(harness, {
    summary: 'collect furnace',
    anchor: { type: 'current', radius: 20, preferSurface: false },
    activities: [{ behavior: 'collect_furnace', weight: 2, cooldownMs: 1000 }],
  });
  await harness.controller.tick();
  assert.equal(harness.calls.furnace.length, 1);
  const collect = harness.calls.furnace[0];
  assert.ok(collect);
  assert.deepEqual({ x: collect.x, y: collect.y, z: collect.z }, { x: 12, y: 64, z: 10 });
  const record = lastAction(harness);
  assert.equal(record['action'], 'idle_collect_furnace');
  assert.deepEqual(record['pos'], { x: 12, y: 64, z: 10 });
  assert.deepEqual(record['collected'], { iron_ingot: 2 });
  assert.equal(actionEvents(harness, 'idle_collect_furnace').length, 1);

  // After the task settles and cooldowns pass, the marked position is still skipped.
  harness.session.activeNav = null;
  await harness.controller.handle({ actionCooldownMs: 1000, idleDelayMs: 0 });
  harness.clock.advance(10000);
  await harness.controller.tick();
  assert.equal(harness.calls.furnace.length, 1);
});

void test('behavior inspect_chest inspects the first unindexed container', async () => {
  const harness = createHarness();
  harness.containerResults.scan = {
    containers: [
      { indexed: true, pos: { x: 11, y: 64, z: 10 } },
      { indexed: false, pos: { x: 14, y: 64, z: 10 } },
    ],
  };
  await makeWorkerPlan(harness, {
    summary: 'inspect chests',
    anchor: { type: 'current', radius: 12, preferSurface: false },
    activities: [{ behavior: 'inspect_chest', weight: 1, cooldownMs: 1000 }],
  });
  await harness.controller.tick();
  assert.equal(harness.calls.scan.length, 1);
  assert.deepEqual(harness.calls.scan[0], { radius: 12, maxCount: 8 });
  assert.equal(harness.calls.inspect.length, 1);
  assert.deepEqual(harness.calls.inspect[0], { x: 14, y: 64, z: 10, timeoutMs: 12000 });
  const record = lastAction(harness);
  assert.equal(record['action'], 'idle_inspect_chest');
  assert.deepEqual(record['pos'], { x: 14, y: 64, z: 10 });
  assert.equal(record['totalItems'], 7);
  const events = actionEvents(harness, 'idle_inspect_chest');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]?.['pos'], { x: 14, y: 64, z: 10 });
});

void test('behavior explore rotates through compass sectors and records targets', async () => {
  const harness = createHarness();
  await makeWorkerPlan(harness, {
    summary: 'explore around',
    anchor: { type: 'current', radius: 20, preferSurface: false },
    activities: [{ behavior: 'explore', weight: 2, cooldownMs: 1000, params: { radius: 32 } }],
  });
  await harness.controller.tick();
  assert.equal(harness.calls.goto.length, 1);
  const first = harness.calls.goto[0];
  assert.ok(first);
  assert.equal(first.x, 29);
  assert.equal(first.z, 10);
  assert.equal(first.goal, 'xz');
  assert.equal(first.range, 3);
  assert.equal(first.timeoutMs, 14000);
  assert.equal(first.waitMs, 0);
  assert.equal(first.allowBreak, false);
  assert.equal(first.allowPlace, false);
  assert.equal(first.scaffoldMin, 0);
  assert.equal(first.scaffoldBudgetMs, 0);
  let record = lastAction(harness);
  assert.equal(record['action'], 'idle_explore');
  assert.equal(record['sector'], 0);
  assert.deepEqual(record['target'], { x: 29, z: 10 });
  assert.equal(record['radius'], 32);

  harness.session.activeNav = null;
  await harness.controller.handle({ actionCooldownMs: 1000, idleDelayMs: 0 });
  harness.clock.advance(2000);
  await harness.controller.tick();
  assert.equal(harness.calls.goto.length, 2);
  const second = harness.calls.goto[1];
  assert.ok(second);
  record = lastAction(harness);
  assert.equal(record['action'], 'idle_explore');
  assert.equal(record['sector'], 1);
  assert.notEqual(second.x, first.x);
  assert.equal(actionEvents(harness, 'idle_explore').length, 2);
});

void test('behavior wander leases to an xz target and behavior look_around turns or looks at entities', async () => {
  const harness = createHarness();
  await makeWorkerPlan(harness, {
    summary: 'wander gently',
    anchor: { type: 'current', radius: 20, preferSurface: false },
    activities: [{ behavior: 'wander', weight: 1, cooldownMs: 1000, params: { radius: 8 } }],
  });
  await harness.controller.tick();
  assert.equal(harness.calls.goto.length, 1);
  const gotoCall = harness.calls.goto[0];
  assert.ok(gotoCall);
  assert.equal(gotoCall.goal, 'xz');
  assert.equal(gotoCall.range, 2);
  assert.equal(gotoCall.timeoutMs, 8000);
  assert.equal(lastAction(harness)['action'], 'idle_wander');

  const lookHarness = createHarness();
  await makeWorkerPlan(lookHarness, {
    summary: 'look around',
    anchor: { type: 'current', radius: 12, preferSurface: false },
    activities: [{ behavior: 'look_around', weight: 1, cooldownMs: 1000 }],
  });
  await lookHarness.controller.tick();
  assert.equal(lookHarness.calls.look.length, 1);
  assert.deepEqual(lookHarness.calls.look[0], { yaw: 0, pitch: 0 });
  assert.equal(lastAction(lookHarness)['action'], 'idle_look_around');

  const playerHarness = createHarness();
  playerHarness.world.entities = [
    { id: 21, name: 'Alex', username: 'Alex', type: 'player', player: true, position: { x: 13, y: 64, z: 10 } },
  ];
  await makeWorkerPlan(playerHarness, {
    summary: 'look at player',
    anchor: { type: 'current', radius: 12, preferSurface: false },
    activities: [{ behavior: 'look_around', weight: 1, cooldownMs: 1000 }],
  });
  await playerHarness.controller.tick();
  assert.equal(playerHarness.calls.look.length, 1);
  const lookAt = playerHarness.calls.look[0];
  assert.ok(lookAt);
  assert.equal(lookAt.x, 13);
  assert.equal(lookAt.y, 65.2);
  assert.equal(lookAt.z, 10);
  const lookRecord = lastAction(playerHarness);
  assert.equal(lookRecord['action'], 'idle_look_at');
  assert.equal(lookRecord['target'], 'Alex');
  assert.equal(lookRecord['distance'], 3);
});

void test('behavior collect_drops walks to a nearby item and respects drop blacklisting', async () => {
  const harness = createHarness();
  harness.world.entities = [
    { id: 5, name: 'item', itemName: 'oak_log', position: { x: 12, y: 64, z: 10 } },
  ];
  await makeWorkerPlan(harness, {
    summary: 'pick up drops',
    anchor: { type: 'current', radius: 12, preferSurface: false },
    activities: [{ behavior: 'collect_drops', weight: 3, cooldownMs: 1000 }],
  });
  await harness.controller.tick();
  assert.equal(harness.calls.goto.length, 1);
  const dropGoto = harness.calls.goto[0];
  assert.ok(dropGoto);
  assert.equal(dropGoto.x, 12);
  assert.equal(dropGoto.z, 10);
  assert.equal(dropGoto.range, 1);
  assert.equal(dropGoto.timeoutMs, 5000);
  assert.equal(dropGoto.stuckMs, 2500);
  const record = lastAction(harness);
  assert.equal(record['action'], 'idle_collect_drops');
  assert.equal(record['dropId'], 5);
  assert.equal(record['item'], 'oak_log');
  assert.equal(record['distance'], 2);
  assert.equal(record['taskId'], 'nav-1');

  // Simulate repeated failed navigation attempts to blacklist the drop.
  const repeated = createHarness();
  repeated.world.entities = [{ id: 7, name: 'item', itemName: 'bread', position: { x: 13, y: 64, z: 10 } }];
  repeated.navResults.goto = { ok: false };
  await makeWorkerPlan(repeated, {
    summary: 'failed drops',
    anchor: { type: 'current', radius: 12, preferSurface: false },
    activities: [{ behavior: 'collect_drops', weight: 3, cooldownMs: 1000 }],
  });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await repeated.controller.handle({ actionCooldownMs: 1000, idleDelayMs: 0 });
    repeated.clock.advance(2000);
    await repeated.controller.tick();
  }
  // Failed navigation blacklists the drop for 45s; repeated ticks within that window skip it.
  assert.equal(repeated.calls.goto.length, 1);
});

void test('behavior auto_sleep sleeps in beds at night and follow_player follows the target', async () => {
  const harness = createHarness();
  harness.state['time'] = { isDay: false };
  harness.world.foundBlocks = [{ name: 'red_bed', x: 12, y: 64, z: 10 }];
  await makeWorkerPlan(harness, {
    summary: 'night sleep',
    anchor: { type: 'current', radius: 12, preferSurface: false },
    activities: [{ behavior: 'auto_sleep', weight: 4, cooldownMs: 1000, params: { radius: 12 } }],
  });
  await harness.controller.tick();
  assert.equal(harness.calls.findBlocks.length, 1);
  const bedQuery = harness.calls.findBlocks[0];
  assert.ok(bedQuery);
  assert.equal(bedQuery.radius, 12);
  assert.equal(bedQuery.maxCount, 2);
  assert.equal(bedQuery.blocks.includes('red_bed'), true);
  assert.equal(harness.calls.sleep.length, 1);
  assert.deepEqual(harness.calls.sleep[0], { radius: 12 });
  const record = lastAction(harness);
  assert.equal(record['action'], 'idle_sleep');
  assert.deepEqual(record['bed'], { x: 12, y: 64, z: 10 });
  assert.equal(actionEvents(harness, 'idle_sleep').length, 1);

  const day = createHarness();
  await makeWorkerPlan(day, {
    summary: 'day no sleep',
    anchor: { type: 'current', radius: 12, preferSurface: false },
    activities: [{ behavior: 'auto_sleep', weight: 4, cooldownMs: 1000 }],
  });
  await day.controller.tick();
  assert.equal(day.calls.sleep.length, 0);
  assert.equal(day.calls.findBlocks.length, 0);

  const follow = createHarness();
  follow.world.entities = [
    { id: 9, name: 'Alex', username: 'Alex', type: 'player', player: true, position: { x: 20, y: 64, z: 10 } },
  ];
  await follow.controller.handle({
    action: 'set_plan',
    plan: {
      summary: 'follow Alex',
      anchor: { type: 'player', target: 'Alex', radius: 12, preferSurface: false },
      activities: [{ behavior: 'follow_player', weight: 4, cooldownMs: 2000, params: { stopDistance: 4 } }],
    },
  });
  assert.equal(follow.controller.summary().mode, 'follow');
  await follow.controller.tick();
  assert.equal(follow.calls.goto.length, 1);
  const followGoto = follow.calls.goto[0];
  assert.ok(followGoto);
  assert.equal(followGoto.x, 20);
  assert.equal(followGoto.y, 64);
  assert.equal(followGoto.z, 10);
  assert.equal(followGoto.range, 4);
  assert.equal(followGoto.timeoutMs, 10000);
  assert.equal(followGoto.waitMs, 0);
  const followRecord = lastAction(follow);
  assert.equal(followRecord['action'], 'idle_follow');
  assert.equal(followRecord['target'], 'Alex');
  assert.equal(followRecord['distance'], 10);
  assert.equal(actionEvents(follow, 'idle_follow').length, 1);

  // Immediate second tick is still in follow_player's 2s cooldown.
  follow.session.activeNav = null;
  await follow.controller.tick();
  assert.equal(follow.calls.goto.length, 1);
});

void test('inline script and persisted custom tool behaviors run through injected automation ports', async () => {
  const harness = createHarness();
  await makeWorkerPlan(harness, {
    summary: 'inline script plan',
    anchor: { type: 'current', radius: 12, preferSurface: false },
    activities: [{ behavior: 'script', cooldownMs: 1000, params: { code: 'return true', timeoutMs: 5000, maxCalls: 3, args: { n: 2 } } }],
  });
  await harness.controller.tick();
  assert.equal(harness.calls.script.length, 1);
  const run = harness.calls.script[0];
  assert.ok(run);
  assert.equal(run.code, 'return true');
  assert.equal(run.timeoutMs, 5000);
  assert.equal(run.maxCalls, 3);
  assert.deepEqual(run.params, { n: 2 });
  const record = lastAction(harness);
  assert.equal(record['action'], 'idle_script');
  assert.equal(record['name'], 'inline');
  assert.equal(record['persisted'], false);

  const persisted = createHarness();
  const saved = await persisted.controller.handle({
    action: 'set_plan',
    persist: true,
    planName: 'tool plan',
    plan: {
      summary: 'persist inline tool',
      anchor: { type: 'current', radius: 12, preferSurface: false },
      activities: [{
        behavior: 'script',
        params: { code: 'return true', saveAs: 'my_custom_tool', title: 'My Tool', persist: true, args: { a: 1 } },
      }],
    },
  });
  assert.deepEqual(saved['persistedTools'], ['my_custom_tool']);
  assert.equal(persisted.calls.toolUpserts.length, 1);
  const tool = persisted.calls.toolUpserts[0];
  assert.ok(tool);
  assert.equal(tool.name, 'my_custom_tool');
  assert.equal(tool.kind, 'script');
  assert.equal(tool.code, 'return true');
  assert.deepEqual([...tool.tags], ['idle', 'ai_generated']);
  const activePlan = persisted.controller.activePlanSummary();
  assert.ok(activePlan);
  const activity = activePlan.activities[0];
  assert.ok(activity);
  assert.equal(activity.behavior, 'custom_tool');
  await persisted.controller.tick();
  assert.equal(persisted.calls.customTool.length, 1);
  const customCall = persisted.calls.customTool[0];
  assert.ok(customCall);
  assert.equal(customCall.name, 'my_custom_tool');
  assert.deepEqual(customCall.args, { a: 1 });
  const customRecord = lastAction(persisted);
  assert.equal(customRecord['action'], 'idle_custom_tool');
  assert.equal(customRecord['name'], 'my_custom_tool');

  const rejecting = createHarness({
    scriptValidator: {
      validate: (code: string) => (code.includes('bad') ? { ok: false, message: 'bad syntax' } : { ok: true }),
    },
  });
  await assert.rejects(
    rejecting.controller.handle({ action: 'set_plan', plan: { activities: [{ behavior: 'script', params: { code: 'bad()' } }] } }),
    /Idle script syntax error: bad syntax/,
  );
});

/* -------------------------------------------------------------------------- */
/* Replan opportunities & busy plans                                          */
/* -------------------------------------------------------------------------- */

void test('worker plan replan triggers emit idle_replan_needed and idle_opportunity callback', async () => {
  const harness = createHarness({ inventory: { items: [{ name: 'oak_log', count: 64 }], armor: [], offHand: null, counts: { oak_log: 64 }, emptySlots: 2 } });
  await makeWorkerPlan(harness, {
    summary: 'gather until full',
    anchor: { type: 'current', radius: 16, preferSurface: false },
    activities: [{ behavior: 'gather_nearby', weight: 3, params: { blocks: ['oak_log'], minFreeSlots: 4 } }],
    replanWhen: { inventoryFreeSlotsLte: 4, maxNoopTicks: 20 },
  });
  await harness.controller.tick();
  assert.equal(harness.calls.mine.length, 0, 'gather must skip when inventory is nearly full');
  assert.equal(harness.opportunities.length, 1);
  const opportunity = harness.opportunities[0];
  assert.ok(opportunity);
  assert.equal(opportunity.kind, 'idle_opportunity');
  assert.equal(opportunity.reason, 'replan');
  assert.equal(opportunity.replanReason, 'inventory_nearly_full');
  assert.equal(opportunity.planId, harness.controller.activePlanSummary()?.id);
  assert.equal(opportunity.at, harness.clock.nowIso());
  assert.equal(harness.events.some((event) => event.type === 'idle_replan_needed' && event.data['reason'] === 'inventory_nearly_full'), true);
  const replanAction = lastAction(harness);
  assert.equal(replanAction['action'], 'idle_replan_needed');
  assert.equal(replanAction['reason'], 'inventory_nearly_full');
  assert.equal(actionEvents(harness, 'idle_replan_needed').length, 1);

  // Replan is throttled for 60 seconds.
  await harness.controller.handle({ actionCooldownMs: 1000, idleDelayMs: 0 });
  harness.clock.advance(5000);
  await harness.controller.tick();
  assert.equal(harness.opportunities.length, 1);
  harness.clock.advance(60000);
  await harness.controller.tick();
  assert.equal(harness.opportunities.length, 2);
});

void test('worker plan replan also fires on noop exhaustion and duration limit', async () => {
  const noop = createHarness();
  await makeWorkerPlan(noop, {
    summary: 'idle noop plan',
    anchor: { type: 'current', radius: 16, preferSurface: false },
    activities: [{ behavior: 'gather_nearby', weight: 1, params: { blocks: ['oak_log'] } }],
    replanWhen: { inventoryFreeSlotsLte: 0, maxNoopTicks: 3 },
  });
  // No blocks available: every tick is a noop until maxNoopTicks is reached.
  for (let i = 0; i < 4; i += 1) {
    noop.clock.advance(2000);
    await noop.controller.tick();
  }
  assert.equal(noop.opportunities.length, 1);
  assert.equal(noop.opportunities[0]?.replanReason, 'plan_exhausted_no_work');

  const duration = createHarness();
  await makeWorkerPlan(duration, {
    summary: 'duration limited plan',
    anchor: { type: 'current', radius: 16, preferSurface: false },
    activities: [{ behavior: 'gather_nearby', weight: 1, params: { blocks: ['oak_log'] } }],
    replanWhen: { inventoryFreeSlotsLte: 0, maxDurationMs: 60000, maxNoopTicks: 100 },
  });
  duration.clock.advance(65000);
  await duration.controller.tick();
  assert.equal(duration.opportunities.length, 1);
  assert.equal(duration.opportunities[0]?.replanReason, 'plan_duration_reached');
});

/* -------------------------------------------------------------------------- */
/* Reflex collaboration                                                       */
/* -------------------------------------------------------------------------- */

void test('controller delegates Layer A reflexes to the injected reflex port', async () => {
  const harness = createHarness();
  const { controller } = harness;
  harness.reflex.box.handled = true;
  harness.reflex.box.vitals = 'handled';
  assert.equal(await controller.runReflexTick(), true);
  assert.equal(harness.reflex.calls.cycle.length, 1);
  assert.equal(harness.calls.mine.length, 0);

  harness.reflex.box.handled = false;
  harness.reflex.box.vitals = 'none';
  await makeWorkerPlan(harness, {
    summary: 'guard plan',
    anchor: { type: 'player', target: 'Alex', radius: 10, preferSurface: false },
    activities: [{ behavior: 'self_defense', weight: 5 }],
  });
  harness.reflex.calls.vitals.splice(0, harness.reflex.calls.vitals.length);
  await controller.tick();
  assert.equal(harness.reflex.calls.vitals.length >= 1, true);
  assert.equal(harness.reflex.calls.selfDefense.length >= 1, true);
  const options = harness.reflex.calls.selfDefense.find((entry) => entry.reflexOnly === false);
  assert.ok(options);
  assert.equal(options.followPlayer, true);
  assert.equal(options.ownerName, 'Alex');

  harness.reflex.box.selfDefense = true;
  assert.equal(await controller.trySelfDefense(), true);
  harness.reflex.box.vitals = 'safety_lock';
  harness.reflex.box.safetyLocked = true;
  await controller.tick();
  assert.equal(controller.summary().state, 'safety_lock');
  harness.reflex.box.safetyLocked = false;

  harness.reflex.box.vitals = 'none';
  await controller.notifyUnderAttack({ damage: 4, health: 14, attacker: { id: 7, name: 'zombie' } });
  assert.equal(harness.reflex.calls.underAttack.length, 1);
  assert.deepEqual(harness.reflex.calls.underAttack[0], { damage: 4, health: 14, attacker: { id: 7, name: 'zombie' } });
  harness.reflex.box.selfDefense = false;
  harness.reflex.box.nightSafety = true;
  assert.equal(await controller.tryNightSafety(), true);
  assert.equal(harness.reflex.calls.nightSafety.length, 1);
});

/* -------------------------------------------------------------------------- */
/* Context digest                                                             */
/* -------------------------------------------------------------------------- */

void test('buildIdleContextDigest summarizes tools, facilities, chests, owner and perception via ports', async () => {
  const clock = createFakeClock();
  const scope: MemoryScope = { serverKey: 'test', dimension: 'overworld' };
  const worldState = createRawState({ players: ['AgentBot', 'Alex', 'Steve'] });
  const deps = {
    clock,
    knowledge: defaultIdleKnowledgePort,
    world: {
      readState: (): unknown => worldState,
      observeEntities: (): unknown => ({ nearbyEntities: { entities: [] } }),
      findBlocks: (): unknown => ({ blocks: [] }),
      blocksAt: (): unknown => ({ blocks: [] }),
    } satisfies IdleWorldReadPort,
    inventory: {
      snapshot: (): unknown => createRawInventory({
        items: [
          { name: 'bread', count: 3 },
          { name: 'iron_pickaxe', count: 1 },
          { name: 'diamond_sword', count: 1 },
          { name: 'oak_log', count: 5 },
        ],
        armor: [{ name: 'iron_helmet', count: 1 }],
        counts: { bread: 3, iron_pickaxe: 1, diamond_sword: 1, oak_log: 5 },
        emptySlots: 18,
      }),
    } satisfies IdleInventoryPort,
    scope,
    worldMemory: {
      findStructures: (): readonly unknown[] => [
        { preset: 'crop_farm', origin: { x: 20, y: 64, z: 20 } },
        { preset: 'starter_shelter', center: { x: 8, y: 64, z: 8 } },
      ],
      findPlacements: (): readonly unknown[] => [{ kind: 'furnace' }, { kind: 'furnace' }, { kind: 'chest' }],
    },
    chestMemory: { countNearby: (): number => 3 },
    perception: {
      owner: (): IdleOwnerContext => ({ name: 'Alex', position: { x: 5, y: 64, z: 5 } }),
      hotspots: (): readonly IdleHotspot[] => [
        { kind: 'home', label: '营地', position: { x: 8, y: 64, z: 8 }, affiliation: 'owner' },
      ],
      threats: (): readonly IdleThreatRef[] => [
        { target: 'zombie', priority: 'high', distance: 6.5 },
      ],
    },
  };
  const digest = await buildIdleContextDigest(deps, {
    reason: 'worker-planning',
    availableBehaviors: listBehaviors(),
    homeWaypoint: 'home',
    idleSummary: {
      enabled: true,
      active: true,
      preset: 'camp_caretaker',
      lifecycleState: 'active',
      reflexes: { enabled: true },
      plan: null,
    },
    savedPlans: [{ name: 'camp', id: 'p1', summary: 'camp plan', activities: ['tend_farm'], updatedAt: '2026-01-01T00:00:00.000Z', active: true }],
    savedIdleTools: [{ name: 'tool_a', title: 'Tool A', kind: 'script', tags: ['idle'] }],
  });

  assert.equal(digest.generatedAt, clock.nowIso());
  assert.equal(digest.reason, 'worker-planning');
  assert.ok(digest.vitals);
  assert.equal(digest.vitals.inWorld, true);
  assert.deepEqual(digest.vitals.position, { x: 10, y: 64, z: 10 });
  assert.equal(digest.vitals.dimension, 'minecraft:overworld');
  assert.equal(digest.vitals.gameMode, 'survival');
  assert.equal(digest.vitals.health, 20);
  assert.equal(digest.vitals.food, 20);
  assert.equal(digest.vitals.isDay, true);
  assert.equal(digest.vitals.raining, false);
  assert.equal(digest.vitals.thundering, false);

  assert.equal(digest.inventory.bestPickaxe, 'iron_pickaxe');
  assert.equal(digest.inventory.bestWeapon, 'diamond_sword');
  assert.equal(digest.inventory.armorPieces, 1);
  assert.equal(digest.inventory.foodCount, 3);
  assert.equal(digest.inventory.emptySlots, 18);
  assert.deepEqual([...digest.inventory.topItems].slice(0, 2), ['oak_logx5', 'breadx3']);

  assert.equal(digest.worldFacilities.hasHomeWaypoint, true);
  assert.equal(digest.worldFacilities.homeWaypoint, 'home');
  assert.equal(digest.worldFacilities.hasFarm, true);
  assert.equal(digest.worldFacilities.hasShelter, true);
  assert.equal(digest.worldFacilities.hasAnimalPen, false);
  assert.equal(digest.worldFacilities.indexedChests, 3);
  assert.deepEqual(digest.worldFacilities.stations, { furnace: 2, chest: 1 });
  assert.equal(digest.worldFacilities.facilities.length, 2);
  assert.deepEqual(digest.worldFacilities.facilities[0], { kind: 'crop_farm', origin: { x: 20, y: 64, z: 20 } });

  assert.deepEqual([...digest.players.online], ['Alex', 'Steve']);
  assert.equal(digest.players.owner, 'Alex');
  assert.equal(digest.players.ownerOnline, true);
  assert.deepEqual(digest.perception.hotspots[0], {
    kind: 'home', label: '营地', position: { x: 8, y: 64, z: 8 }, affiliation: 'owner',
  });
  assert.deepEqual(digest.perception.threats[0], { target: 'zombie', priority: 'high', distance: 6.5 });
  assert.deepEqual(digest.perception.ownerPosition, { x: 5, y: 64, z: 5 });

  assert.ok(digest.idle);
  assert.equal(digest.idle.enabled, true);
  assert.equal(digest.idle.preset, 'camp_caretaker');
  assert.equal(digest.idle.currentPlan, null);
  assert.equal(digest.savedPlans.length, 1);
  assert.equal(digest.savedIdleTools[0]?.name, 'tool_a');
  assert.equal(digest.availableBehaviors.length, 14);

  // Unavailable inputs degrade gracefully instead of rejecting the digest.
  const degraded = await buildIdleContextDigest({
    clock,
    knowledge: defaultIdleKnowledgePort,
    world: {
      readState: (): unknown => {
        throw new Error('disconnected');
      },
      observeEntities: (): unknown => ({ nearbyEntities: { entities: [] } }),
      findBlocks: (): unknown => ({ blocks: [] }),
      blocksAt: (): unknown => ({ blocks: [] }),
    },
    inventory: { snapshot: (): unknown => null },
    scope,
    worldMemory: {
      findStructures: (): readonly unknown[] => {
        throw new Error('memory offline');
      },
    },
    perception: {
      owner: (): IdleOwnerContext => ({ name: 'Alex', online: false }),
      hotspots: (): readonly IdleHotspot[] => {
        throw new Error('perception offline');
      },
    },
  });
  assert.equal(degraded.vitals, null);
  assert.equal(degraded.inventory.bestPickaxe, null);
  assert.equal(degraded.worldFacilities.hasFarm, false);
  assert.equal(degraded.worldFacilities.indexedChests, null);
  assert.equal(degraded.players.owner, 'Alex');
  assert.equal(degraded.players.ownerOnline, false);
  assert.deepEqual(degraded.perception.hotspots, []);
  assert.deepEqual(degraded.perception.threats, []);
  assert.equal(degraded.idle, null);
});

void test('controller handle plan_context includes persisted plans, tools and current plan', async () => {
  const harness = createHarness({
    toolsList: [{ name: 'my_tool', title: 'My Tool', kind: 'script', tags: ['idle', 'ai'] }],
  });
  harness.memory.structures = [{ preset: 'crop_farm', origin: { x: 20, y: 64, z: 20 } }];
  harness.memory.chestCount = 2;
  harness.perception.owner = { name: 'Alex', position: { x: 5, y: 64, z: 5 } };
  const saved = await harness.controller.handle({ action: 'set_plan', persist: true, planName: 'camp_plan', plan: {
    summary: 'camp duties',
    anchor: { type: 'current', radius: 16, preferSurface: false },
    activities: [{ behavior: 'look_around', cooldownMs: 5000 }],
    replanWhen: { inventoryFreeSlotsLte: 2, maxNoopTicks: 10 },
  } });
  assert.equal(saved['ok'], true);
  const response = await harness.controller.handle({ action: 'plan_context', reason: 'test' });
  assert.equal(response['ok'], true);
  assert.equal(response['action'], 'plan_context');
  const digest = response['context'] as IdleContextDigest;
  assert.ok(digest);
  assert.equal(digest.reason, 'test');
  assert.ok(digest.idle);
  assert.equal(digest.idle.enabled, true);
  assert.equal(digest.idle.currentPlan?.summary, 'camp duties');
  assert.equal(digest.savedPlans.length, 1);
  assert.equal(digest.savedPlans[0]?.name, 'camp_plan');
  assert.equal(digest.savedIdleTools[0]?.name, 'my_tool');
  assert.equal(digest.worldFacilities.hasFarm, true);
  assert.equal(digest.worldFacilities.indexedChests, 2);
  assert.equal(digest.players.owner, 'Alex');
  assert.equal(digest.availableBehaviors.length, 14);
});

/* -------------------------------------------------------------------------- */
/* Handle dispatcher, plan save/load/delete, auto-equip and config surface    */
/* -------------------------------------------------------------------------- */

void test('controller handle supports save/load/list/delete plan and preset/status flows', async () => {
  const harness = createHarness();
  const { controller } = harness;
  const presetsResponse = await controller.handle({ action: 'presets' });
  assert.equal(presetsResponse['ok'], true);
  assert.equal(Array.isArray(presetsResponse['presets']), true);
  assert.equal((presetsResponse['presets'] as unknown[]).length, 7);
  const behaviorsResponse = await controller.handle({ action: 'behaviors' });
  assert.equal((behaviorsResponse['behaviors'] as unknown[]).length, 14);

  const setResponse = await controller.handle({ action: 'set_plan', persist: true, planName: 'night_watch', plan: {
    summary: 'night watch',
    anchor: { type: 'home_or_current', radius: 18, preferSurface: true },
    activities: [{ behavior: 'look_around', weight: 1 }],
  } });
  assert.equal(setResponse['ok'], true);
  assert.equal(setResponse['enabled'], true);
  assert.equal((setResponse['savedPlan'] as IdleJsonRecord | undefined)?.['name'], 'night_watch');
  const listed = await controller.handle({ action: 'list_plans' });
  assert.equal((listed['plans'] as unknown[]).length, 1);

  await controller.stop();
  assert.equal(controller.summary().enabled, false);
  const loadResponse = await controller.handle({ action: 'load_plan', planName: 'night_watch' });
  assert.equal(loadResponse['loadedPlan'], 'night_watch');
  assert.equal(controller.summary().enabled, true);
  assert.equal(controller.summary().plan?.summary, 'night watch');

  const deleted = await controller.handle({ action: 'delete_plan', planName: 'night_watch' });
  assert.equal(deleted['deleted'], true);
  assert.equal((deleted['plans'] as unknown[]).length, 0);
  await assert.rejects(controller.handle({ action: 'load_plan', planName: 'night_watch' }), /not found/);
  await assert.rejects(controller.handle({ action: 'delete_plan' }), /requires planName/);
  await assert.rejects(controller.handle({ action: 'unknown_action' }), /Unknown idle action/);

  const toggleOn = await controller.handle({ preset: 'gatherer', toggle: true, autoEat: true });
  assert.equal(toggleOn['ok'], true);
  assert.equal(controller.summary().preset, 'gatherer');
  assert.equal(controller.summary().enabled, true);
  const toggleOff = await controller.handle({ action: 'toggle' });
  assert.equal(toggleOff['toggledTo'], false);
  assert.equal(controller.summary().enabled, false);
  const offResponse = await controller.handle({ preset: 'off' });
  assert.equal(controller.summary().mode, 'off');
  assert.equal(offResponse['ok'], true);

  await assert.rejects(
    controller.handle({ preset: 'does_not_exist' }),
    /Unknown idle preset/,
  );
  await assert.rejects(
    controller.handle({ mode: 'follow' }),
    /requires target/,
  );
  await assert.rejects(
    controller.handle({ mode: 'dance' }),
    /Invalid idle mode/,
  );
  await assert.rejects(
    controller.handle({ activities: ['look_around', 'not_real'] }),
    /Unknown idle activity/,
  );

  const status = await controller.handle({ action: 'status' });
  assert.equal(status['ok'], true);
  assert.equal(status['action'], 'status');
  assert.equal(Array.isArray(status['availablePresets']), true);
  assert.equal(Array.isArray(status['availableBehaviors']), true);
  const reflexResponse = await controller.handle({ action: 'reflexes', reflexes: { autoEat: false } });
  assert.equal(reflexResponse['action'], 'reflexes');
  assert.equal(harness.reflex.calls.configure.length, 1);
  const homeResponse = await controller.handle({ action: 'set_home', x: 3, y: 64, z: 4, note: 'camp' });
  assert.equal(homeResponse['action'], 'set_home');
  assert.ok(harness.waypointBox.waypoint);
  assert.equal(harness.waypointBox.waypoint.x, 3);
  assert.equal(harness.waypointBox.waypoint.z, 4);
});

void test('controller auto-equips armor upgrades using knowledge scoring and equip port', async () => {
  const harness = createHarness({
    inventory: {
      items: [{ name: 'iron_helmet', count: 1 }, { name: 'shield', count: 1 }],
      armor: [{ name: 'leather_helmet', count: 1 }],
      offHand: null,
      counts: { iron_helmet: 1, shield: 1 },
      emptySlots: 20,
    },
  });
  await makeWorkerPlan(harness, {
    summary: 'equip check',
    anchor: { type: 'current', radius: 12, preferSurface: false },
    activities: [{ behavior: 'look_around', weight: 1 }],
  });
  await harness.controller.tick();
  assert.equal(harness.calls.equip.length, 2);
  assert.deepEqual(harness.calls.equip[0], { item: 'iron_helmet', destination: 'head' });
  assert.deepEqual(harness.calls.equip[1], { item: 'shield', destination: 'offhand' });
  const record = lastAction(harness);
  assert.equal(record['action'], 'idle_auto_equip');
  assert.deepEqual(record['equipped'], ['iron_helmet', 'shield']);
});

void test('controller follows waypoint validation failures and records anchor events', async () => {
  const blocked = createHarness({
    waypoints: {
      get: (): unknown => ({ waypoint: { name: 'home', x: 3, y: 64, z: 4, dimension: 'minecraft:overworld' } }),
      validate: (): unknown => ({ ok: false, reason: 'blocked', analysis: { reason: 'blocked' } }),
    },
  });
  await makeWorkerPlan(blocked, {
    summary: 'anchor check',
    anchor: { type: 'home', radius: 12, preferSurface: false },
    activities: ['look_around'],
  });
  assert.equal(blocked.controller.summary().homeWaypoint, 'home');
  await blocked.controller.tick();
  const invalid = blocked.events.find((event) => event.type === 'idle_action' && event.data['action'] === 'idle_home_waypoint_invalid');
  assert.ok(invalid);
  assert.equal(invalid.data['name'], 'home');
  assert.equal(invalid.data['reason'], 'blocked');
  assert.equal(blocked.controller.summary().homeWaypoint, null);
});

void test('behavior registry exposes metadata for all fourteen behaviors', () => {
  const behaviors = listBehaviors();
  assert.equal(behaviors.length, 14);
  assert.deepEqual(
    behaviors.map((behavior) => behavior.id).sort(),
    [
      'auto_sleep', 'collect_drops', 'collect_furnace', 'custom_tool', 'explore', 'follow_player',
      'gather_nearby', 'inspect_chest', 'look_around', 'night_safety', 'script', 'self_defense',
      'tend_farm', 'wander',
    ],
  );
  const tend = BEHAVIOR_REGISTRY.tend_farm;
  assert.equal(tend.category, 'chore');
  assert.equal(tend.defaultCooldownMs, 45000);
  assert.equal(typeof tend.run, 'function');
  const autoSleep = BEHAVIOR_REGISTRY.auto_sleep;
  assert.equal(autoSleep.category, 'chore');
  assert.equal(typeof autoSleep.canRun, 'function');
});
