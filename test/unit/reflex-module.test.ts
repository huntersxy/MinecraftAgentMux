import test from 'node:test';
import assert from 'node:assert/strict';

import type { ClockPort, LoggerPort } from '../../src/ports/platform.ts';
import {
  DANGER_HEALTH,
  classifyHostile,
  decideEncounterAction,
  evaluateCombatReadiness,
} from '../../src/modules/combat/index.ts';
import type { ThreatSignal } from '../../src/modules/perception/index.ts';
import {
  AUTO_EAT_COOLDOWN_MS,
  AUTO_EAT_NO_FOOD_PENALTY_MS,
  AUTO_EAT_RETRY_MS,
  AUTO_EAT_UNKNOWN_INVENTORY_RETRY_MS,
  AUTO_RESPAWN_COOLDOWN_MS,
  DEATH_SAFETY_LOCK_MS,
  DEFENSE_MAX_DURATION_MS,
  DEFAULT_REFLEX_CONFIG,
  DROWNING_COOLDOWN_MS,
  DROWNING_OXYGEN_THRESHOLD,
  FLEE_DEFAULT_DISTANCE,
  HAZARD_FIELD_BLOCKED_COOLDOWN_MS,
  HAZARD_FIELD_ESCAPE_COOLDOWN_MS,
  HAZARD_FIELD_ROUTE_CHECK_DELAY_MS,
  REFLEX_DECISION_PRIORITY,
  autoEatNeed,
  buildHazardFieldEscapePlan,
  buildNightSafetyCandidates,
  buildRespawnSafetyCandidates,
  computeDefenseRanges,
  createReflexEngine,
  createThreatBoard,
  deriveUnderAttackContext,
  evaluateDamageTrigger,
  evaluateHazardFieldRouteOutcome,
  evaluateLowHealthGate,
  evaluateReflex,
  extractBlocks,
  hazardFieldKey,
  inspectReflexBlock,
  isEscapeTask,
  isNightOrStorm,
  isOverworldDimension,
  isRunningEscapeTask,
  isStillDrowning,
  mergeReflexConfig,
  normalizeFleeDistance,
  normalizeHazardFieldRef,
  normalizeHazardRef,
  normalizeReflexConfigPatch,
  normalizeReflexState,
  noteDefenseHit,
  pairSafetyProbes,
  planAutoEat,
  planDrowningAfterBuoyancy,
  planDrowningEscape,
  planEmergencyStep,
  planEncounterDefense,
  sanitizeThreatSignal,
  safetyProbePositions,
  selectFoodItem,
  selectNightCoverColumn,
  selectRespawnSafetyColumn,
  threatPriorityScore,
  threatSignalDecision,
  threatSignalKey,
} from '../../src/modules/reflex/index.ts';
import type {
  ReflexActionPort,
  ReflexBlockInspection,
  ReflexCombatRequest,
  ReflexCombatResult,
  ReflexConfig,
  ReflexDecision,
  ReflexEatRequest,
  ReflexEatResult,
  ReflexEngine,
  ReflexEventRecord,
  ReflexGotoRequest,
  ReflexHazardSensePort,
  ReflexIncidentPort,
  ReflexInterruptPort,
  ReflexMoveRequest,
  ReflexMoveResult,
  ReflexNavActionRequest,
  ReflexNavigationPort,
  ReflexNavigationResult,
  ReflexPolicyOptions,
  ReflexPreemptionRequest,
  ReflexSchedulerPort,
  ReflexSleepRequest,
  ReflexSleepResult,
  ReflexStatePort,
  ReflexTaskAdoption,
  ReflexVec3,
} from '../../src/modules/reflex/index.ts';

interface FakeClock extends ClockPort {
  advance(ms: number): void;
}

function createFakeClock(start = Date.parse('2026-01-01T00:00:00.000Z')): FakeClock {
  let now = start;
  return {
    nowMs: (): number => now,
    nowIso: (): string => new Date(now).toISOString(),
    advance: (ms: number): void => {
      now += ms;
    },
  };
}

function tick(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function makeBaseState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    inWorld: true,
    dead: false,
    username: 'Bot',
    position: { x: 0, y: 64, z: 0 },
    blockPosition: { x: 0, y: 64, z: 0 },
    health: 20,
    food: 20,
    oxygen: 20,
    inWater: false,
    isSleeping: false,
    game: { dimension: 'minecraft:overworld', gameMode: 'survival' },
    time: { isDay: true },
    weather: { isRaining: false, thunderState: 0 },
    ...overrides,
  };
}

function defaultInventory(): Record<string, unknown> {
  return {
    items: [{ name: 'bread', count: 3 }],
    armor: [],
    offHand: null,
    counts: { bread: 3 },
    emptySlots: 30,
  };
}

function stoneAndAir(positions: readonly ReflexVec3[]): unknown {
  return {
    blocks: positions.map((position) => (
      position.y < 64
        ? { ...position, name: 'stone', isAir: false, solid: true, boundingBox: 'block' }
        : { ...position, name: 'air', isAir: true, solid: false, boundingBox: 'empty' }
    )),
  };
}

function entityAt(id: number, name: string, x: number, y: number, z: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name, position: { x, y, z }, ...extra };
}

function hostileSignal(overrides: Partial<ThreatSignal> = {}): ThreatSignal {
  return {
    id: 'signal-1',
    kind: 'hostile-entity',
    priority: 'high',
    target: { id: 'mob-1', name: 'zombie', category: 'hostile' },
    position: { x: 2.5, y: 64, z: 0 },
    distance: 2.5,
    confidence: 0.9,
    observedAt: Date.parse('2026-01-01T00:00:00.000Z'),
    expiresAt: Date.parse('2026-01-01T00:00:15.000Z'),
    source: 'protocol-observed',
    ...overrides,
  };
}

function hasEvent(events: readonly ReflexEventRecord[], type: string): boolean {
  return events.some((event) => event.type === type);
}

function lastDecisionOf(decision: ReflexDecision, action: string): void {
  assert.equal(decision.action, action, `expected action ${action} but got ${decision.action} (${decision.reason})`);
}

function expectFleeNav(call: ReflexNavActionRequest | undefined): Extract<ReflexNavActionRequest, { action: 'flee' }> {
  assert.ok(call);
  if (call.action !== 'flee') throw new Error(`expected flee nav action, got ${call.action}`);
  return call;
}

function expectSurfaceNav(call: ReflexNavActionRequest | undefined): Extract<ReflexNavActionRequest, { action: 'surface' }> {
  assert.ok(call);
  if (call.action !== 'surface') throw new Error(`expected surface nav action, got ${call.action}`);
  return call;
}

function lastGoto(h: Harness): ReflexGotoRequest {
  const call = h.calls.goto.at(-1);
  assert.ok(call);
  return call;
}

function findEvent(events: readonly ReflexEventRecord[], type: string): ReflexEventRecord {
  const event = events.find((item) => item.type === type);
  assert.ok(event, `expected event ${type}`);
  return event;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Calls {
  eat: ReflexEatRequest[];
  respawn: number;
  sleep: ReflexSleepRequest[];
  navAction: ReflexNavActionRequest[];
  goto: ReflexGotoRequest[];
  move: ReflexMoveRequest[];
  combat: ReflexCombatRequest[];
  preempt: ReflexPreemptionRequest[];
  adopt: ReflexTaskAdoption[];
  path: { readonly taskId: unknown; readonly probe: true }[];
  events: ReflexEventRecord[];
  emitted: { readonly type: string; readonly data: Readonly<Record<string, unknown>> }[];
  stateReads: () => number;
  inventoryReads: () => number;
}

interface ScheduledEntry {
  readonly delayMs: number;
  readonly callback: () => void;
  cancelled: boolean;
}

interface FakeScheduler extends ReflexSchedulerPort {
  readonly entries: ScheduledEntry[];
  runAll(): void;
}

function createFakeScheduler(): FakeScheduler {
  const entries: ScheduledEntry[] = [];
  return {
    entries,
    schedule: (delayMs: number, callback: () => void): (() => void) => {
      const entry: ScheduledEntry = { delayMs, callback, cancelled: false };
      entries.push(entry);
      return (): void => {
        entry.cancelled = true;
      };
    },
    runAll: (): void => {
      for (const entry of [...entries]) {
        if (entry.cancelled) continue;
        entry.cancelled = true;
        entry.callback();
      }
    },
  };
}

interface FakeFeed {
  readonly subscribeCount: number;
  readonly unsubscribeCount: number;
  emit(signal: ThreatSignal): void;
}

interface RefBox {
  state: Record<string, unknown>;
  inventory: unknown;
  inventoryUnavailable: boolean;
  entities: unknown[];
  activeTask: unknown;
  blocksAtImpl: (positions: readonly ReflexVec3[]) => unknown;
  hazardNearImpl: (position: ReflexVec3) => unknown;
  hazardFieldImpl: (position: ReflexVec3, radius: number) => unknown;
  eatImpl: (request: ReflexEatRequest) => ReflexEatResult | null | undefined;
  combatImpl: (request: ReflexCombatRequest) => ReflexCombatResult | null | undefined;
  navActionImpl: (request: ReflexNavActionRequest) => ReflexNavigationResult | null | undefined;
  gotoImpl: (request: ReflexGotoRequest) => ReflexNavigationResult | null | undefined;
  moveImpl: (request: ReflexMoveRequest) => ReflexMoveResult | null | undefined;
  pathImpl: (request: { readonly taskId: unknown; readonly probe: true }) => unknown;
  sleepImpl: ((request: ReflexSleepRequest) => ReflexSleepResult | null | undefined) | null;
  knownThreatNames: Set<string>;
  blacklistedIds: Set<unknown>;
  provokedIds: Set<unknown>;
  deaths: unknown[];
}

interface HarnessOptions {
  readonly state?: Record<string, unknown>;
  readonly inventory?: unknown;
  readonly inventoryUnavailable?: boolean;
  readonly entities?: unknown[];
  readonly config?: Partial<ReflexConfig>;
  readonly policy?: Partial<ReflexPolicyOptions>;
  readonly noSurface?: boolean;
}

interface Harness {
  readonly engine: ReflexEngine;
  readonly clock: FakeClock;
  readonly calls: Calls;
  readonly scheduler: FakeScheduler;
  readonly feed: FakeFeed;
  readonly logs: { readonly level: string; readonly message: string; readonly extra?: unknown }[];
  readonly ref: RefBox;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const clock = createFakeClock();
  const scheduler = createFakeScheduler();
  let stateReads = 0;
  let inventoryReads = 0;
  let listener: ((signal: ThreatSignal) => void) | null = null;
  const feed = {
    subscribeCount: 0,
    unsubscribeCount: 0,
    emit: (signal: ThreatSignal): void => {
      if (listener) listener(signal);
    },
  };
  const calls: Calls = {
    eat: [],
    respawn: 0,
    sleep: [],
    navAction: [],
    goto: [],
    move: [],
    combat: [],
    preempt: [],
    adopt: [],
    path: [],
    events: [],
    emitted: [],
    stateReads: (): number => stateReads,
    inventoryReads: (): number => inventoryReads,
  };
  const logs: { readonly level: string; readonly message: string; readonly extra?: unknown }[] = [];
  const ref: RefBox = {
    state: options.state ?? makeBaseState(),
    inventory: options.inventory !== undefined ? options.inventory : defaultInventory(),
    inventoryUnavailable: options.inventoryUnavailable === true,
    entities: options.entities ? [...options.entities] : [],
    activeTask: null,
    blocksAtImpl: stoneAndAir,
    hazardNearImpl: (): unknown => null,
    hazardFieldImpl: (): unknown => null,
    eatImpl: (request: ReflexEatRequest): ReflexEatResult => ({
      ok: true,
      item: request.item ?? 'bread',
      foodAfter: 20,
    }),
    combatImpl: (): ReflexCombatResult => ({
      ok: true,
      hits: 1,
      killed: false,
      fled: false,
      strategy: 'melee',
    }),
    navActionImpl: (request: ReflexNavActionRequest): ReflexNavigationResult => ({
      ok: true,
      taskId: `${request.action}-task-${calls.navAction.length}`,
      state: 'running',
    }),
    gotoImpl: (): ReflexNavigationResult => ({ ok: true, taskId: `goto-${calls.goto.length}`, state: 'running' }),
    moveImpl: (): ReflexMoveResult => ({ ok: true }),
    pathImpl: (): unknown => null,
    sleepImpl: null,
    knownThreatNames: new Set<string>(),
    blacklistedIds: new Set<unknown>(),
    provokedIds: new Set<unknown>(),
    deaths: [],
  };
  const logger: LoggerPort = {
    debug: (message: string, extra?: unknown): void => {
      logs.push({ level: 'debug', message, ...(extra !== undefined ? { extra } : {}) });
    },
    info: (message: string, extra?: unknown): void => {
      logs.push({ level: 'info', message, ...(extra !== undefined ? { extra } : {}) });
    },
    warn: (message: string, extra?: unknown): void => {
      logs.push({ level: 'warn', message, ...(extra !== undefined ? { extra } : {}) });
    },
    error: (message: string, extra?: unknown): void => {
      logs.push({ level: 'error', message, ...(extra !== undefined ? { extra } : {}) });
    },
  };
  const statePort: ReflexStatePort = {
    readState: (): unknown => {
      stateReads += 1;
      return ref.state;
    },
    readInventory: (): unknown => {
      inventoryReads += 1;
      return ref.inventoryUnavailable ? null : ref.inventory;
    },
    readEntities: (): readonly unknown[] => ref.entities,
    readBlocksAt: (positions: readonly ReflexVec3[]): unknown => ref.blocksAtImpl(positions),
  };
  const actions: ReflexActionPort = {
    eat: (request: ReflexEatRequest): ReflexEatResult | null | undefined => {
      calls.eat.push(request);
      return ref.eatImpl(request);
    },
    respawn: (): Promise<unknown> => {
      calls.respawn += 1;
      return Promise.resolve({ ok: true });
    },
    sleep: (request: ReflexSleepRequest): ReflexSleepResult | null | undefined => {
      if (!ref.sleepImpl) return null;
      calls.sleep.push(request);
      return ref.sleepImpl(request);
    },
  };
  const navigation: ReflexNavigationPort = {
    ...(options.noSurface === true
      ? {}
      : {
        navAction: (request: ReflexNavActionRequest): ReflexNavigationResult | null | undefined => {
          calls.navAction.push(request);
          return ref.navActionImpl(request);
        },
      }),
    goto: (request: ReflexGotoRequest): Promise<ReflexNavigationResult | null | undefined> => {
      calls.goto.push(request);
      return Promise.resolve(ref.gotoImpl(request));
    },
    move: (request: ReflexMoveRequest): ReflexMoveResult | null | undefined => {
      calls.move.push(request);
      return ref.moveImpl(request);
    },
    path: (request: { readonly taskId: unknown; readonly probe: true }): unknown => {
      calls.path.push(request);
      return ref.pathImpl(request);
    },
    activeTask: (): unknown => ref.activeTask,
  };
  const hazards: ReflexHazardSensePort = {
    findHazardNear: (position: ReflexVec3): unknown => ref.hazardNearImpl(position),
    findHazardFieldNear: (position: ReflexVec3, radius: number): unknown => ref.hazardFieldImpl(position, radius),
  };
  const interrupts: ReflexInterruptPort = {
    preempt: (request: ReflexPreemptionRequest): void => {
      calls.preempt.push(request);
    },
    adoptTask: (adoption: ReflexTaskAdoption): void => {
      calls.adopt.push(adoption);
    },
  };
  const incidents: ReflexIncidentPort = {
    recentDeaths: (): readonly unknown[] => ref.deaths,
  };
  const engine = createReflexEngine({
    clock,
    logger,
    state: statePort,
    actions,
    navigation,
    hazards,
    combat: {
      engage: (request: ReflexCombatRequest): ReflexCombatResult | null | undefined => {
        calls.combat.push(request);
        return ref.combatImpl(request);
      },
    },
    threats: {
      subscribeThreats: (nextListener: (signal: ThreatSignal) => void): (() => void) => {
        feed.subscribeCount += 1;
        listener = nextListener;
        return (): void => {
          feed.unsubscribeCount += 1;
          listener = null;
        };
      },
    },
    interrupts,
    incidents,
    entities: {
      isEntityBlacklisted: (id: unknown): boolean => ref.blacklistedIds.has(id),
      isKnownThreatName: (name: unknown): boolean => typeof name === 'string' && ref.knownThreatNames.has(name.toLowerCase()),
      isKnownEntityHostile: (name: unknown): boolean => typeof name === 'string' && ref.knownThreatNames.has(name.toLowerCase()),
      activeProvokedIds: (): ReadonlySet<unknown> => ref.provokedIds,
    },
    events: {
      record: (event: ReflexEventRecord): void => {
        calls.events.push(event);
      },
      emit: (type: string, data: Readonly<Record<string, unknown>>): void => {
        calls.emitted.push({ type, data });
      },
    },
    scheduler,
    ...(options.config ? { config: options.config } : {}),
    ...(options.policy ? { policy: options.policy } : {}),
  });
  return { engine, clock, calls, scheduler, feed, logs, ref };
}

function probeBlock(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const air = name === 'air';
  return { name, isAir: air, solid: !air, boundingBox: air ? 'empty' : 'block', ...extra };
}

function columnBlocks(columns: readonly (readonly [string, string, string, string])[]): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  for (const column of columns) {
    const [floor, feet, head, roof] = column;
    blocks.push(probeBlock(floor), probeBlock(feet), probeBlock(head), probeBlock(roof));
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// 1. Pure configuration / state / low-health / eating policy
// ---------------------------------------------------------------------------

void test('reflex rules: config patch, state normalization, low-health gate and thresholds', () => {
  assert.deepEqual(normalizeReflexConfigPatch(null), {});
  assert.deepEqual(normalizeReflexConfigPatch({ enabled: 0, autoEat: 'yes', unknownKey: true }), {
    enabled: false,
    autoEat: true,
  });
  const merged = mergeReflexConfig(DEFAULT_REFLEX_CONFIG, { hazardEscape: false });
  assert.equal(merged.enabled, true);
  assert.equal(merged.hazardEscape, false);
  assert.equal(merged.underAttackDefense, true);
  const original = DEFAULT_REFLEX_CONFIG;
  assert.equal(original.hazardEscape, true, 'merge must not mutate defaults');

  const night = normalizeReflexState({ inWorld: true, position: { x: 1.8, y: 64.2, z: -2.3 }, time: { isDay: false } });
  assert.deepEqual(night.blockPosition, { x: 1, y: 64, z: -3 });
  assert.equal(night.health, 20);
  assert.equal(night.food, 20);
  assert.equal(night.nightOrStorm, true);
  assert.equal(night.inWorld, true);
  const storm = normalizeReflexState(makeBaseState({ weather: { thunderState: 2 } }));
  assert.equal(storm.thunder, true);
  assert.equal(isNightOrStorm(makeBaseState({ weather: { thunderState: 2 } })), true);
  assert.equal(isNightOrStorm(makeBaseState({ time: { isDay: true }, weather: { thunderState: 0 } })), false);
  const creative = normalizeReflexState(makeBaseState({ game: { gameMode: 'Creative', dimension: 'minecraft:overworld' } }));
  assert.equal(creative.nonSurvival, true);
  const spectator = normalizeReflexState(makeBaseState({ game: { gameMode: 'spectator', dimension: 'minecraft:overworld' } }));
  assert.equal(spectator.nonSurvival, true);
  assert.equal(normalizeReflexState(makeBaseState()).nonSurvival, false);
  assert.equal(isOverworldDimension('minecraft:overworld'), true);
  assert.equal(isOverworldDimension('minecraft:the_nether'), false);
  assert.equal(isOverworldDimension('minecraft:the_end'), false);
  assert.equal(isOverworldDimension(''), true);

  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH }), 'dig_block').blocked, true);
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH }), 'dig_block').reason, 'DANGER_LOW_HEALTH');
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH }), 'place_block').blocked, true);
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH }), 'attack_entity').blocked, true);
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH }), 'use_block').blocked, true);
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH }), 'use_item').blocked, false);
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH }), 'equip').blocked, false);
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH }), 'respawn').blocked, false);
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH }), undefined).blocked, true);
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: DANGER_HEALTH + 1 }), 'dig_block').blocked, false);
  assert.equal(evaluateLowHealthGate(makeBaseState({ health: 1, dead: true }), 'dig_block').blocked, true);

  assert.equal(autoEatNeed(makeBaseState({ food: 15 })), 'none');
  assert.equal(autoEatNeed(makeBaseState({ food: 14 })), 'hungry');
  assert.equal(autoEatNeed(makeBaseState({ health: 12, food: 19 })), 'injured_with_room');
  assert.equal(autoEatNeed(makeBaseState({ health: 12, food: 20 })), 'none');
  assert.equal(autoEatNeed(makeBaseState({ health: 13, food: 19 })), 'none');
  assert.equal(autoEatNeed(makeBaseState({ health: 6, food: 8 })), 'hungry');
  assert.equal(autoEatNeed(makeBaseState({ health: 10, food: 19 })), 'injured_with_room');

  const mixed = { items: [{ name: 'bread', count: 2 }, { name: 'golden_apple', count: 1 }, { name: 'golden_carrot', count: 4 }] };
  assert.equal(selectFoodItem(mixed, 18), 'golden_carrot', 'normal food competes by score above danger health');
  assert.equal(selectFoodItem(mixed, 10), 'golden_apple', 'golden apple competes once health is at/below danger');
  assert.equal(selectFoodItem({ items: [{ name: 'golden_apple', count: 1 }] }, 18), 'golden_apple');
  assert.equal(selectFoodItem({ items: [{ name: 'bread', count: 0 }] }, 10), null);
  assert.equal(selectFoodItem({ items: [{ name: 'stone', count: 5 }] }, 10), null);
  assert.equal(selectFoodItem(null, 10), null);

  const noInventory = planAutoEat(makeBaseState({ food: 10 }), undefined, { hasInventory: false });
  assert.equal(noInventory.needed, true);
  assert.equal(noInventory.need, 'hungry');
  assert.equal(noInventory.item, null);
  const withInventory = planAutoEat(makeBaseState({ food: 10, health: 18 }), mixed);
  assert.equal(withInventory.item, 'golden_carrot');

  const pureNow = Date.parse('2026-01-01T00:00:00.000Z');
  lastDecisionOf(evaluateReflex({ state: makeBaseState({ dead: true }), nowMs: pureNow }), 'respawn');
  lastDecisionOf(evaluateReflex({ state: makeBaseState({ oxygen: 4, inWater: true }), nowMs: pureNow }), 'escape_water');
  lastDecisionOf(evaluateReflex({ state: makeBaseState({ food: 10, health: 18 }), nowMs: pureNow, inventory: { items: [{ name: 'bread', count: 1 }] } }), 'eat');
  const lockedEat = evaluateReflex({
    state: makeBaseState({ food: 10, health: 18 }),
    nowMs: pureNow,
    safetyLocked: true,
    inventory: { items: [{ name: 'bread', count: 1 }] },
  });
  lastDecisionOf(lockedEat, 'eat');
  assert.equal(evaluateReflex({ state: makeBaseState({ food: 10 }), nowMs: pureNow, config: { enabled: false } }).reason, 'disabled');
});

// ---------------------------------------------------------------------------
// 2. Damage classification, defense ranges and threat filtering
// ---------------------------------------------------------------------------

void test('reflex rules: damage triggers reuse combat classification and defense ranges mirror legacy', () => {
  const hostileHit = evaluateDamageTrigger({ damage: 2, health: 18, attacker: { id: 9, name: 'zombie' } });
  assert.equal(hostileHit.trigger, true);
  assert.equal(hostileHit.reason, 'entity_attack');
  assert.equal(hostileHit.assessment.danger, true);
  const playerTap = evaluateDamageTrigger({ damage: 1, health: 19, attacker: { id: 7, name: 'Alex', username: 'Alex', type: 'player' } });
  assert.equal(playerTap.trigger, false);
  assert.equal(playerTap.assessment.player, true);
  assert.equal(playerTap.reason, 'player_contact');
  const suppressed = evaluateDamageTrigger({ damage: 8, health: 2, danger: false });
  assert.equal(suppressed.trigger, false, 'explicit danger:false suppresses notification');
  const heavy = evaluateDamageTrigger({ damage: 6, health: 18, attacker: { name: 'zombie' } });
  assert.equal(heavy.trigger, true);
  assert.equal(heavy.reason, 'heavy_damage');
  assert.equal(heavy.assessment.heavy, true);
  const playerHeavy = evaluateDamageTrigger({ damage: 7, health: 18, attacker: { id: 7, username: 'Alex' } });
  assert.equal(playerHeavy.trigger, true, 'heavy damage is a survival trigger even from a player');
  assert.equal(playerHeavy.reason, 'heavy_damage');
  const low = evaluateDamageTrigger({ damage: 2, health: 9, attacker: { name: 'zombie' } });
  assert.equal(low.reason, 'low_health');
  const repeated = evaluateDamageTrigger({ damage: 3, health: 17, attacker: { name: 'zombie' } }, [{ damage: 1 }, { damage: 1 }]);
  assert.equal(repeated.reason, 'repeated_damage');
  assert.equal(repeated.assessment.repeated, true);
  const unconfirmed = evaluateDamageTrigger({ damage: 2, health: 18 });
  assert.equal(unconfirmed.trigger, false);
  assert.equal(unconfirmed.reason, 'unconfirmed');

  const reflexRanges = computeDefenseRanges({ reflexOnly: true, isBodyguard: false, night: false, baseRadius: 12 });
  assert.deepEqual(reflexRanges, { guardRange: 12, scanRange: 16, baseRadius: 12 });
  const ambient = computeDefenseRanges({ reflexOnly: false, isBodyguard: false, night: false, baseRadius: 16 });
  assert.equal(ambient.guardRange, 8);
  assert.equal(ambient.scanRange, 16);
  const bodyguardNight = computeDefenseRanges({ reflexOnly: false, isBodyguard: true, night: true, baseRadius: 24 });
  assert.equal(bodyguardNight.guardRange, 24);
  assert.equal(bodyguardNight.scanRange, 32);
  const bodyguardDay = computeDefenseRanges({ reflexOnly: false, isBodyguard: true, night: false, baseRadius: 16 });
  assert.equal(bodyguardDay.guardRange, 12);

  const ctxString = deriveUnderAttackContext({ damage: 3, attacker: 'zombie' });
  assert.equal(ctxString.attackerName, 'zombie');
  assert.equal(ctxString.unattributed, false);
  assert.equal(ctxString.attacker !== null, true);
  const ctxRecordId = deriveUnderAttackContext({ damage: 3, attacker: { id: 55 } });
  assert.equal(ctxRecordId.unattributed, false);
  const ctxUnattributed = deriveUnderAttackContext({
    damage: 4,
    attacker: null,
    nearbyEntities: [
      { id: 1, name: 'cow', position: { x: 4, y: 64, z: 0 }, distance: 2 },
      { id: 2, name: 'zombie', position: { x: 2, y: 64, z: 0 }, distance: 2.5 },
      { id: 3, name: 'player', username: 'Alex', type: 'player', position: { x: 1, y: 64, z: 0 }, distance: 1 },
      { id: 4, name: 'zombie', position: { x: 1, y: 64, z: 0 }, distance: 1, lineOfSight: false },
    ],
  });
  assert.equal(ctxUnattributed.unattributed, true);
  assert.deepEqual(ctxUnattributed.evadeFrom, { x: 2, y: 64, z: 0 }, 'prefers nearby hostile over passive non-player, ignores players and no-LOS');
  const ctxEvade = deriveUnderAttackContext({ damage: 4 }, { attacker: null, evadeFrom: { x: 5, y: 66, z: -3 } });
  assert.equal(ctxEvade.unattributed, true);
  assert.deepEqual(ctxEvade.evadeFrom, { x: 5, y: 66, z: -3 });
  assert.equal(classifyHostile('zombie').hostile, true);
});

// ---------------------------------------------------------------------------
// 3. Defense state machine, flee geometry and encounter override
// ---------------------------------------------------------------------------

void test('reflex rules: defense state machine, flee geometry and unreachable override', () => {
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const initial = {
    active: false,
    startedAt: 0,
    lastHitAt: 0,
    safeSince: 0,
    lastThreatAt: 0,
    lastAction: null,
    lastReason: null,
    evadeFrom: null,
    unattributed: false,
  } as const;
  const hit = noteDefenseHit(initial, start, { attacker: { id: 1 }, evadeFrom: { x: 2, z: 3 }, unattributed: true });
  assert.equal(hit.active, true);
  assert.equal(hit.startedAt, start);
  assert.equal(hit.lastHitAt, start);
  assert.deepEqual(hit.evadeFrom, { x: 2, y: 0, z: 3 });
  const attributed = noteDefenseHit(hit, start + 1000, { attacker: { id: 2 }, unattributed: false });
  assert.equal(attributed.startedAt, start, 'active episode keeps original start time');
  assert.equal(attributed.evadeFrom, null);
  assert.equal(attributed.lastHitAt, start + 1000);
  const restarted = noteDefenseHit(attributed, start + DEFENSE_MAX_DURATION_MS + 1, { attacker: { id: 3 }, unattributed: false });
  assert.equal(restarted.startedAt, start + DEFENSE_MAX_DURATION_MS + 1, 'expired episode restarts timer on new hit');
  const expired = noteDefenseHit(initial, start, { attacker: { id: 1 } });
  assert.equal(expired.active, true);
  assert.equal(isEscapeTask({ state: 'running', goal: { kind: 'flee' } }), true);
  assert.equal(isEscapeTask({ state: 'running', args: { action: 'invert' } }), true);
  assert.equal(isEscapeTask({ state: 'running', goal: { kind: 'xz' }, args: { goal: 'xz' } }), false);
  assert.equal(isRunningEscapeTask({ state: 'running', goal: { kind: 'flee' } }), true);
  assert.equal(isRunningEscapeTask({ state: 'completed', goal: { kind: 'flee' } }), false);

  assert.equal(normalizeFleeDistance(2), 14);
  assert.equal(normalizeFleeDistance(40), 32);
  assert.equal(normalizeFleeDistance('not-a-number'), FLEE_DEFAULT_DISTANCE);
  assert.equal(normalizeFleeDistance(20), 20);
  const yawPlan = planEmergencyStep({ x: 0, y: 64, z: 0 }, { x: 5, y: 64, z: 0 });
  assert.ok(Math.abs(yawPlan.yaw - 90) < 1e-6);
  assert.equal(yawPlan.durationMs, 900);
  assert.equal(yawPlan.emergencyEscape, true);
  const zeroOrigin = planEmergencyStep({ x: 0, y: 64, z: 0 }, null);
  assert.ok(Math.abs(zeroOrigin.yaw + 90) < 1e-6);

  const field = normalizeHazardFieldRef({ center: { x: 10, y: 64, z: 0 }, count: 9, nearest: { x: 8, y: 64, z: 0 } });
  assert.equal(field?.key, '10,64,0');
  assert.equal(hazardFieldKey({ center: { x: 10.4, y: 64.2, z: -0.4 } }), '10,64,0');
  assert.ok(field);
  const plan0 = buildHazardFieldEscapePlan({ x: 0, y: 64, z: 0 }, field, 0);
  assert.ok(Math.abs(plan0.target.x + 14) < 1e-9);
  assert.ok(Math.abs(plan0.target.z) < 1e-9);
  assert.equal(plan0.nextAttempt, 1);
  const plan1 = buildHazardFieldEscapePlan({ x: 0, y: 64, z: 0 }, field, 1);
  assert.ok(Math.abs(plan1.target.x) < 1e-9);
  assert.ok(Math.abs(plan1.target.z + 14) < 1e-9);
  assert.equal(plan1.nextAttempt, 2);
  assert.equal(normalizeHazardRef({ name: 'cactus', pos: { x: 1, y: 64, z: 2 } })?.name, 'cactus');
  assert.equal(normalizeHazardRef(null), null);

  assert.equal(evaluateHazardFieldRouteOutcome({ task: { state: 'failed', error: { reason: 'NO_PATH' } } }).blocked, true);
  assert.equal(evaluateHazardFieldRouteOutcome({ task: { state: 'completed', result: { traveledDistance: 0.4 } } }).reason, 'NO_PROGRESS');
  assert.equal(evaluateHazardFieldRouteOutcome({ state: 'completed', result: { traveledDistance: 3 } }).blocked, false);
  assert.equal(evaluateHazardFieldRouteOutcome({ state: 'running' }).blocked, false);

  const zombie = entityAt(77, 'zombie', 2.5, 64, 0);
  const readiness = evaluateCombatReadiness({ items: [{ name: 'stone_sword', count: 1 }], armor: [] });
  const threat = { entity: zombie, profile: classifyHostile('zombie'), distance: 2.5 };
  const engage = decideEncounterAction({ state: { health: 20, position: { x: 0, y: 64, z: 0 } }, threats: [threat], readiness });
  assert.equal(engage.action, 'engage');
  const normalPlan = planEncounterDefense(engage, { isUnreachable: () => false, botPos: { x: 0, y: 64, z: 0 }, threats: [threat] });
  assert.equal(normalPlan.action, 'engage');
  const override = planEncounterDefense(engage, { isUnreachable: (id) => id === 77, botPos: { x: 0, y: 64, z: 0 }, threats: [threat] });
  if (override.action !== 'flee') throw new Error(`expected flee, got ${override.action}`);
  assert.equal(override.reason, 'target_unreachable');
  assert.equal(override.primaryThreat, null);
  const fleeOrigin = override.fleeOrigin;
  assert.ok(fleeOrigin);
  assert.equal(fleeOrigin.x, 2.5);
});

// ---------------------------------------------------------------------------
// 4. Block / shelter policy
// ---------------------------------------------------------------------------

void test('reflex rules: block inspection, respawn-safety and night-cover selection', () => {
  const air = inspectReflexBlock(null);
  const stone = inspectReflexBlock({ name: 'stone', solid: true, boundingBox: 'block' });
  const dirt = inspectReflexBlock({ name: 'dirt', solid: true, boundingBox: 'block' });
  const cobble = inspectReflexBlock({ name: 'cobblestone', solid: true, boundingBox: 'block' });
  const lava = inspectReflexBlock({ name: 'lava', isAir: false, solid: false, boundingBox: 'empty' });
  const water = inspectReflexBlock({ name: 'water', isAir: false, solid: false, boundingBox: 'empty' });
  const door = inspectReflexBlock({ name: 'oak_door', solid: false });
  const grass = inspectReflexBlock({ name: 'short_grass', replaceable: true });
  assert.equal(air.airLike, true);
  assert.equal(air.passable, true);
  assert.equal(stone.solidSupport, true);
  assert.equal(stone.durable, true);
  assert.equal(dirt.solidSupport, true);
  assert.equal(dirt.durable, false, 'loose dirt is not a durable structural roof');
  assert.equal(cobble.durable, true);
  assert.equal(lava.hazard, true);
  assert.equal(lava.passable, false);
  assert.equal(water.hazard, true, 'water counts as a contact hazard for shelter probes');
  assert.equal(water.passable, false);
  assert.equal(door.airLike, true);
  assert.equal(door.openable, true);
  assert.equal(door.passable, false);
  assert.equal(grass.airLike, true);
  assert.equal(grass.passable, true);

  const base = { x: 0, y: 64, z: 0 };
  const candidates = buildRespawnSafetyCandidates(base);
  assert.equal(candidates[0]?.distance, 0);
  assert.deepEqual(candidates[0], { x: 0, y: 64, z: 0, distance: 0 });
  assert.ok(candidates.length > 10 && candidates.length <= 360);
  const positions = safetyProbePositions(candidates);
  assert.equal(positions.length, candidates.length * 4);
  assert.deepEqual(positions.slice(0, 4), [
    { x: 0, y: 63, z: 0 },
    { x: 0, y: 64, z: 0 },
    { x: 0, y: 65, z: 0 },
    { x: 0, y: 66, z: 0 },
  ]);

  const nightCandidates = buildNightSafetyCandidates(base);
  assert.ok(nightCandidates.length > candidates.length);
  assert.ok(nightCandidates.length <= 600);
  const extract = extractBlocks({ blocks: [{ name: 'stone' }] });
  assert.equal(extract.length, 1);
  assert.deepEqual(extractBlocks([{ name: 'a' }]), [{ name: 'a' }]);
  assert.deepEqual(extractBlocks(null), []);

  const twoCandidates = [
    { x: 0, y: 64, z: 0, distance: 0 },
    { x: 1, y: 64, z: 0, distance: 1 },
  ];
  const probes = pairSafetyProbes(twoCandidates, columnBlocks([
    ['stone', 'air', 'air', 'dirt'],
    ['stone', 'air', 'air', 'cobblestone'],
  ]));
  assert.equal(probes.length, 2);
  const nightChoice = selectRespawnSafetyColumn(probes, { night: true });
  assert.equal(nightChoice.covered, true);
  assert.equal(nightChoice.chosen?.x, 1);
  const dayChoice = selectRespawnSafetyColumn(probes, { night: false });
  assert.equal(dayChoice.covered, false);
  assert.equal(dayChoice.chosen?.x, 0, 'daytime open fallback is allowed');
  const dirtOnly = pairSafetyProbes(twoCandidates, columnBlocks([
    ['stone', 'air', 'air', 'dirt'],
    ['stone', 'air', 'air', 'dirt'],
  ]));
  assert.equal(selectRespawnSafetyColumn(dirtOnly, { night: true }).chosen, null);
  assert.equal(selectRespawnSafetyColumn(probes, { night: true, isHazardAt: (candidate) => candidate.x === 1 }).chosen, null);
  assert.equal(selectRespawnSafetyColumn(probes, { night: true, hostileWithin: (candidate) => candidate.x === 1 }).chosen, null);
  assert.equal(selectRespawnSafetyColumn(probes, { night: false, isHazardAt: (candidate) => candidate.x === 0 }).chosen?.x, 1);

  assert.equal(selectNightCoverColumn(probes, {})?.x, 1, 'night cover skips the dirt-roofed column and picks the durable roof');
  const coveredProbe = pairSafetyProbes([{ x: 1, y: 64, z: 0, distance: 1 }], columnBlocks([['stone', 'air', 'air', 'cobblestone']]));
  assert.equal(selectNightCoverColumn(coveredProbe, {})?.x, 1);
  const openableProbe = pairSafetyProbes([{ x: 1, y: 64, z: 0, distance: 1 }], columnBlocks([['stone', 'oak_door', 'air', 'cobblestone']]));
  assert.equal(selectNightCoverColumn(openableProbe, {}), null, 'openable blocks are not passable cover');
  assert.equal(selectNightCoverColumn(coveredProbe, { isHazardAt: () => true }), null);

  const coverage: ReflexBlockInspection = inspectReflexBlock(probeBlock('cobblestone'));
  assert.equal(coverage.durable, true);
});

// ---------------------------------------------------------------------------
// 5. ThreatSignal sanitization and ThreatBoard debounce/merge/expiry
// ---------------------------------------------------------------------------

void test('threat board: sanitize, freshness, priority merge, debounce and expiry use injected clock', () => {
  const clock = createFakeClock();
  const now = clock.nowMs();
  const board = createThreatBoard({ clock, debounceMs: 3000, maxAgeMs: 10000, minPriority: 'high', minConfidence: 0.5 });
  assert.equal(sanitizeThreatSignal({ kind: 'hostile-entity' }), null);
  assert.equal(sanitizeThreatSignal({ ...hostileSignal(), source: 'made-up' }), null);
  assert.equal(sanitizeThreatSignal({ ...hostileSignal(), priority: 'urgent' }), null);
  const sanitized = sanitizeThreatSignal(hostileSignal({ observedAt: now }));
  assert.equal(sanitized?.kind, 'hostile-entity');
  assert.equal(threatPriorityScore('critical') > threatPriorityScore('high'), true);

  const first = board.ingest(hostileSignal({ observedAt: now - 20000, expiresAt: now - 1 }), now);
  assert.equal(first.accepted, false);
  assert.equal(first.reason, 'expired');
  const lowConfidence = board.ingest(hostileSignal({ observedAt: now, confidence: 0.2 }), now);
  assert.equal(lowConfidence.accepted, false);
  assert.equal(lowConfidence.reason, 'low_confidence');

  const lowPriority = board.ingest(hostileSignal({
    id: 'low-1',
    priority: 'medium',
    observedAt: now - 1000,
    expiresAt: now + 30000,
  }), now);
  assert.equal(lowPriority.accepted, true);
  assert.equal(lowPriority.alert, false);
  assert.equal(lowPriority.reason, 'low_priority');

  const signalA = hostileSignal({ id: 'a', observedAt: now - 100, expiresAt: now + 15000 });
  const created = board.ingest(signalA, now);
  assert.equal(created.accepted, true);
  assert.equal(created.alert, true);
  assert.equal(created.reason, 'new');
  assert.ok(created.entry);
  assert.equal(created.entry.alertCount, 1);
  assert.equal(board.size(now), 2);

  const duplicate = board.ingest(hostileSignal({
    id: 'a',
    observedAt: now + 500,
    expiresAt: now + 20000,
    distance: 1.5,
    confidence: 0.95,
  }), now + 1000);
  assert.equal(duplicate.accepted, true);
  assert.equal(duplicate.alert, false);
  assert.equal(duplicate.reason, 'debounced');
  const duplicateEntry = duplicate.entry;
  assert.ok(duplicateEntry);
  assert.equal(duplicateEntry.alertCount, 1);
  assert.equal(duplicateEntry.signal.distance, 1.5, 'merged entry keeps the nearest distance');
  assert.equal(duplicateEntry.signal.confidence, 0.95);
  assert.equal(duplicateEntry.firstSeenAt, now);

  const refreshed = board.ingest(hostileSignal({ id: 'a', observedAt: now + 3000, expiresAt: now + 20000 }), now + 3000);
  assert.equal(refreshed.alert, true);
  assert.equal(refreshed.reason, 'refreshed');
  assert.ok(refreshed.entry);
  assert.equal(refreshed.entry.alertCount, 2);

  const escalated = board.ingest(hostileSignal({
    id: 'a',
    priority: 'critical',
    observedAt: now + 3600,
    expiresAt: now + 20000,
  }), now + 3600);
  assert.equal(escalated.alert, true, 'priority escalation bypasses the debounce window');
  assert.equal(escalated.escalated, true);
  assert.equal(escalated.reason, 'escalated');
  assert.ok(escalated.entry);
  assert.equal(escalated.entry.signal.priority, 'critical');

  const lowerAfterCritical = board.ingest(hostileSignal({ id: 'a', priority: 'low', observedAt: now + 3700, expiresAt: now + 20000 }), now + 3700);
  assert.ok(lowerAfterCritical.entry);
  assert.equal(lowerAfterCritical.entry.signal.priority, 'critical', 'coalescing keeps the highest priority');
  assert.equal(lowerAfterCritical.alert, false);

  const activeFirst = board.activeThreats(now + 3700)[0];
  assert.ok(activeFirst);
  assert.equal(activeFirst.key, threatSignalKey(signalA));
  assert.equal(board.alertableThreats(now + 3700).length, 1);
  const expired = board.ingest(hostileSignal({ id: 'a', observedAt: now + 3700 }), now + 20001);
  assert.equal(expired.reason, 'expired', 'expired entry is dropped before merge');
  assert.equal(expired.entry, null);
  assert.equal(board.size(now + 20001), 1, 'only the wider-expiry low-priority entry remains');
  assert.equal(board.size(now + 30000), 0, 'entries expire at their expiresAt deadline');
  board.clear();
  assert.equal(board.size(now), 0);
  const ageBoard = createThreatBoard({ clock, maxAgeMs: 10000, debounceMs: 1000, minPriority: 'high' });
  const noExpiry: ThreatSignal = {
    id: 'age-1',
    kind: 'hostile-entity',
    priority: 'high',
    target: { id: 'mob-age', name: 'zombie' },
    confidence: 0.9,
    observedAt: now,
    source: 'protocol-observed',
  };
  assert.equal(ageBoard.ingest(noExpiry, now).accepted, true);
  assert.equal(ageBoard.activeThreats(now + 9999).length, 1);
  assert.equal(ageBoard.activeThreats(now + 10000).length, 0, 'no expiresAt falls back to maxAgeMs');
});

// ---------------------------------------------------------------------------
// 6. Engine auto-eat: selection, cooldown, unavailable inventory, retry, threat gate
// ---------------------------------------------------------------------------

void test('engine auto-eat: food preference, cooldown, no-food penalty, unavailable inventory, interrupted retry and threat gate', async () => {
  const h = createHarness({
    state: makeBaseState({ food: 10, health: 18 }),
    inventory: {
      items: [{ name: 'bread', count: 3 }, { name: 'golden_apple', count: 1 }],
      counts: { bread: 3, golden_apple: 1 },
    },
  });
  const first = await h.engine.runAutoEat();
  lastDecisionOf(first, 'eat');
  assert.equal(first.reason, 'hungry');
  assert.equal(h.calls.eat.length, 1);
  const firstEat = h.calls.eat[0];
  assert.ok(firstEat);
  assert.equal(firstEat.item, 'bread', 'normal food is preferred above danger health');
  assert.equal(firstEat.reason, 'hungry');
  assert.equal(hasEvent(h.calls.events, 'auto_eat'), true);

  const blocked = await h.engine.runAutoEat();
  lastDecisionOf(blocked, 'none');
  assert.equal(blocked.reason, 'auto_eat_cooldown');
  assert.equal(h.calls.eat.length, 1);
  h.clock.advance(AUTO_EAT_COOLDOWN_MS - 1);
  assert.equal((await h.engine.runAutoEat()).action, 'none');
  h.clock.advance(1);
  lastDecisionOf(await h.engine.runAutoEat(), 'eat');
  assert.equal(h.calls.eat.length, 2);

  h.ref.state['food'] = 20;
  h.ref.state['health'] = 20;
  h.clock.advance(AUTO_EAT_COOLDOWN_MS);
  const full = await h.engine.runAutoEat();
  lastDecisionOf(full, 'none');
  assert.equal(full.reason, 'not_hungry');

  h.ref.state['health'] = 12;
  h.ref.state['food'] = 19;
  lastDecisionOf(await h.engine.runAutoEat(), 'eat');
  assert.equal(h.calls.eat.at(-1)?.reason, 'injured_with_room');

  h.ref.state['health'] = 10;
  h.ref.state['food'] = 18;
  h.clock.advance(AUTO_EAT_COOLDOWN_MS);
  lastDecisionOf(await h.engine.runAutoEat(), 'eat');
  assert.equal(h.calls.eat.at(-1)?.item, 'golden_apple', 'golden apple wins at danger health');

  // No food: penalty cooldown, not the quick retry.
  h.clock.advance(AUTO_EAT_COOLDOWN_MS);
  h.ref.inventory = { items: [{ name: 'stone', count: 4 }], counts: { stone: 4 } };
  const noFood = await h.engine.runAutoEat();
  lastDecisionOf(noFood, 'none');
  assert.equal(noFood.reason, 'no_food');
  assert.equal(h.engine.lastEatFailed, true);
  h.clock.advance(AUTO_EAT_COOLDOWN_MS + 1000);
  assert.equal((await h.engine.runAutoEat()).reason, 'auto_eat_cooldown');
  h.ref.inventory = defaultInventory();
  h.clock.advance(AUTO_EAT_NO_FOOD_PENALTY_MS - AUTO_EAT_COOLDOWN_MS - 1000 - 1);
  assert.equal((await h.engine.runAutoEat()).reason, 'auto_eat_cooldown');
  h.clock.advance(1);
  lastDecisionOf(await h.engine.runAutoEat(), 'eat');
  assert.equal(h.engine.lastEatFailed, false);

  // Unavailable inventory snapshot: short retry, no no-food penalty.
  h.clock.advance(AUTO_EAT_COOLDOWN_MS);
  h.ref.inventoryUnavailable = true;
  const unavailable = await h.engine.runAutoEat();
  lastDecisionOf(unavailable, 'none');
  assert.equal(unavailable.reason, 'inventory_unavailable');
  assert.equal(h.engine.lastEatFailed, false);
  assert.equal(h.engine.eatRetryMs, AUTO_EAT_UNKNOWN_INVENTORY_RETRY_MS);
  h.clock.advance(AUTO_EAT_UNKNOWN_INVENTORY_RETRY_MS);
  h.ref.inventoryUnavailable = false;
  lastDecisionOf(await h.engine.runAutoEat(), 'eat');

  // Interrupted eat with food still in the inventory: quick retry, not a 15s penalty.
  h.clock.advance(AUTO_EAT_COOLDOWN_MS);
  h.ref.eatImpl = (): ReflexEatResult => ({ ok: false, item: 'bread', error: { reason: 'INTERRUPTED' } });
  const interrupted = await h.engine.runAutoEat();
  assert.equal(interrupted.action, 'wait');
  assert.equal(interrupted.reason, 'auto_eat_retry');
  assert.equal(h.engine.lastEatFailed, false);
  assert.equal(h.engine.eatRetryMs, AUTO_EAT_RETRY_MS);
  const retryEvent = h.calls.events.find((event) => event.type === 'auto_eat_retry');
  assert.equal(retryEvent?.data['reason'], 'INTERRUPTED');
  h.clock.advance(AUTO_EAT_RETRY_MS - 1);
  assert.equal((await h.engine.runAutoEat()).action, 'none');
  h.clock.advance(1);
  h.ref.eatImpl = (request: ReflexEatRequest): ReflexEatResult => ({ ok: true, item: request.item ?? 'bread', foodAfter: 20 });
  lastDecisionOf(await h.engine.runAutoEat(), 'eat');

  // Immediate threat blocks eating during a reflex tick; players never block it.
  h.clock.advance(AUTO_EAT_COOLDOWN_MS);
  h.ref.state['health'] = 6;
  h.ref.state['food'] = 12;
  h.ref.entities = [
    entityAt(7, 'Alex', 1, 64, 0, { username: 'Alex', type: 'player' }),
  ];
  lastDecisionOf(await h.engine.runAutoEat(), 'eat');
  h.clock.advance(AUTO_EAT_COOLDOWN_MS);
  h.ref.entities = [entityAt(101, 'zombie', 2.5, 64, 0)];
  const threatBlocked = await h.engine.runAutoEat();
  assert.equal(threatBlocked.action, 'none');
  assert.equal(threatBlocked.reason, 'immediate_threat');
  h.ref.entities = [];
  h.clock.advance(AUTO_EAT_COOLDOWN_MS);

  // Creative mode suppresses auto-eat; disabling the config does as well.
  h.ref.state['game'] = { gameMode: 'creative', dimension: 'minecraft:overworld' };
  assert.equal((await h.engine.runAutoEat()).reason, 'non_survival_mode');
  h.ref.state['game'] = { gameMode: 'survival', dimension: 'minecraft:overworld' };
  h.engine.configure({ autoEat: false });
  assert.equal((await h.engine.runAutoEat()).reason, 'auto_eat_disabled');
  assert.deepEqual(h.engine.configure({ autoEat: true }), { ...DEFAULT_REFLEX_CONFIG });
  assert.equal(h.engine.isEnabled(), true);
  assert.equal(h.engine.snapshot().config.autoEat, true);
});

// ---------------------------------------------------------------------------
// 7. Vitals: respawn, drowning, death safety lock
// ---------------------------------------------------------------------------

void test('engine vitals: respawn cooldown, drowning buoyancy/surface/jump, and death safety lock', async () => {
  const h = createHarness({ state: makeBaseState({ dead: true, health: 0 }) });
  const respawn = await h.engine.runVitals();
  lastDecisionOf(respawn, 'respawn');
  assert.equal(h.calls.respawn, 1);
  assert.equal(hasEvent(h.calls.events, 'auto_respawn'), true);
  assert.equal(respawn.interrupt?.priority, 'critical');
  const respawnBlocked = await h.engine.runVitals();
  lastDecisionOf(respawnBlocked, 'respawn');
  assert.equal(h.calls.respawn, 1, 'respawn cooldown prevents request spam');
  h.clock.advance(AUTO_RESPAWN_COOLDOWN_MS);
  await h.engine.runVitals();
  assert.equal(h.calls.respawn, 2);
  h.engine.configure({ autoRespawn: false });
  assert.equal((await h.engine.runVitals()).reason, 'respawn_disabled');
  h.engine.configure({ autoRespawn: true });

  // Drowning: buoyancy first, then surface when still submerged.
  h.ref.state = makeBaseState({ oxygen: 5, inWater: true });
  h.ref.moveImpl = (): ReflexMoveResult => ({ ok: true, state: { inWater: false, oxygen: 20 } });
  const buoyancy = await h.engine.runVitals();
  lastDecisionOf(buoyancy, 'escape_water');
  assert.equal(buoyancy.reason, 'drowning_buoyancy');
  assert.equal(h.calls.move.length, 1);
  assert.deepEqual(h.calls.move[0], { jump: true, allowWater: true, forward: 0, ticks: 20 });
  assert.equal(hasEvent(h.calls.events, 'idle_avoid_drowning'), true);
  assert.equal((await h.engine.runVitals()).action, 'none', 'oxygen action has an 8s cooldown');
  h.clock.advance(DROWNING_COOLDOWN_MS);

  h.ref.moveImpl = (): ReflexMoveResult => ({ ok: true, state: { inWater: true, oxygen: 4 } });
  const surface = await h.engine.runVitals();
  lastDecisionOf(surface, 'escape_water');
  assert.equal(surface.reason, 'drowning_surface');
  assert.equal(h.calls.move.length, 2, 'buoyancy was attempted once before falling through');
  const surfaceCall = expectSurfaceNav(h.calls.navAction.at(-1));
  assert.equal(surfaceCall.radius, 12);
  assert.equal(surfaceCall.timeoutMs, 12000);
  assert.equal(h.calls.adopt.at(-1)?.kind, 'surface');
  // Trapped buoyancy accelerated the retry to ~2s instead of 8s.
  h.clock.advance(1999);
  assert.equal((await h.engine.runVitals()).action, 'none');
  h.clock.advance(1);
  const retry = await h.engine.runVitals();
  lastDecisionOf(retry, 'escape_water');
  assert.equal(isStillDrowning({ ok: true, state: { inWater: true, oxygen: 4 } }), true);
  assert.equal(isStillDrowning({ ok: true, state: { inWater: false, oxygen: 6 } }), false);
  assert.equal(isStillDrowning({ ok: false }), true);
  assert.equal(planDrowningEscape(makeBaseState({ oxygen: DROWNING_OXYGEN_THRESHOLD + 1, inWater: true }), {
    enabled: true,
    cooldownReady: true,
    canMove: true,
    canSurface: true,
  }).mode, 'none');
  assert.equal(planDrowningAfterBuoyancy(makeBaseState({ oxygen: 4, inWater: true }), { canMove: true, canSurface: true }).mode, 'surface');
  assert.equal(planDrowningAfterBuoyancy(makeBaseState({ oxygen: 4, inWater: true }), { canMove: true, canSurface: false }).mode, 'jump');

  // Jump fallback when only direct movement is available.
  const jumpHarness = createHarness({ state: makeBaseState({ oxygen: 5, inWater: false }), noSurface: true });
  const jump = await jumpHarness.engine.runVitals();
  lastDecisionOf(jump, 'escape_water');
  assert.equal(jump.reason, 'drowning_jump');
  assert.deepEqual(jumpHarness.calls.move.at(-1), { jump: true, ticks: 12 });
  h.engine.configure({ drowningEscape: false });
  h.clock.advance(DROWNING_COOLDOWN_MS);
  h.ref.state = makeBaseState({ oxygen: 3, inWater: true });
  assert.equal((await h.engine.runVitals()).action, 'none');
  h.engine.configure({ drowningEscape: true });

  // Death safety lock derived from latest death timestamp, not rolling forward.
  const start = h.clock.nowMs();
  h.ref.state = makeBaseState();
  h.ref.deaths = [{ at: new Date(start - 10000).toISOString(), sourceName: 'zombie' }];
  const locked = await h.engine.runVitals();
  assert.equal(locked.action, 'wait');
  assert.equal(locked.reason, 'death_safety_lock');
  assert.equal(h.engine.isSafetyLocked(), true);
  const summary = h.engine.safetyLockSummary();
  assert.equal(summary.active, true);
  assert.equal(summary.remainingMs, DEATH_SAFETY_LOCK_MS - 10000, 'latest death + 120s');
  assert.equal(typeof summary.until, 'string');
  assert.equal(hasEvent(h.calls.events, 'idle_safety_lock'), true);
  const lockEvents = h.calls.events.filter((event) => event.type === 'idle_safety_lock').length;
  h.clock.advance(1000);
  await h.engine.runVitals();
  assert.equal(h.calls.events.filter((event) => event.type === 'idle_safety_lock').length, lockEvents, 'lock record is throttled');
  h.engine.applyDeathRecords([]);
  assert.equal(h.engine.isSafetyLocked(), true, 'empty records never clear or extend an existing lock');
  h.clock.advance(DEATH_SAFETY_LOCK_MS);
  assert.equal(h.engine.isSafetyLocked(), false);
  assert.equal((await h.engine.runVitals()).action, 'none');
});

// ---------------------------------------------------------------------------
// 8. Hazards & hazard-field escape with blocked-route watcher
// ---------------------------------------------------------------------------

void test('engine hazards: near-hazard flee, rotating hazard-field escape, blocked route cooldown and scheduler cleanup', async () => {
  const h = createHarness();
  h.ref.hazardNearImpl = (): unknown => ({ name: 'cactus', pos: { x: 1, y: 64, z: 0 }, remembered: true });
  const escaped = await h.engine.runHazardEscape();
  lastDecisionOf(escaped, 'escape_hazard');
  assert.equal(escaped.reason, 'hazard_nearby');
  const fleeCall = expectFleeNav(h.calls.navAction.at(-1));
  assert.equal(fleeCall.x, 1);
  assert.equal(fleeCall.distance, 7);
  assert.equal(fleeCall.allowBreak, false);
  assert.equal(fleeCall.allowPlace, false);
  assert.equal(fleeCall.scaffoldMin, 0);
  assert.equal(hasEvent(h.calls.events, 'idle_escape_hazard'), true);
  assert.equal(h.calls.adopt.at(-1)?.kind, 'hazard_escape');
  const blockedByCooldown = await h.engine.runHazardEscape();
  assert.equal(blockedByCooldown.action, 'none');

  h.engine.configure({ hazardEscape: false });
  assert.equal((await h.engine.runHazardEscape()).reason, 'hazard_escape_disabled');
  h.engine.configure({ hazardEscape: true });
  h.ref.hazardNearImpl = (): unknown => null;
  h.ref.hazardFieldImpl = (): unknown => ({ center: { x: 10, y: 64, z: 0 }, count: 12, nearest: { x: 8, y: 64, z: 0 } });
  h.clock.advance(2500);
  const fieldEscape = await h.engine.runHazardEscape();
  lastDecisionOf(fieldEscape, 'escape_hazard_field');
  assert.equal(fieldEscape.reason, 'hazard_field_nearby');
  const gotoFirst = lastGoto(h);
  assert.equal(gotoFirst.x, -14);
  assert.equal(gotoFirst.z, 0);
  assert.equal(gotoFirst.goal, 'xz');
  assert.equal(gotoFirst.range, 2);
  assert.equal(gotoFirst.allowBreak, false);
  assert.equal(gotoFirst.allowPlace, false);
  assert.equal(gotoFirst.progressive, true);
  assert.equal(gotoFirst.scaffoldMin, 0);
  assert.equal(hasEvent(h.calls.events, 'idle_escape_hazard_field'), true);
  assert.equal(h.scheduler.entries.length, 1);
  assert.equal(h.scheduler.entries[0]?.delayMs, HAZARD_FIELD_ROUTE_CHECK_DELAY_MS);

  h.clock.advance(HAZARD_FIELD_ESCAPE_COOLDOWN_MS);
  await h.engine.runHazardEscape();
  const gotoSecond = lastGoto(h);
  assert.ok(Math.abs(gotoSecond.x) < 1e-9, 'second attempt rotates escape heading 90 degrees');
  assert.ok(Math.abs(gotoSecond.z + 14) < 1e-9);

  // Guarded route probe marks the field blocked for 15s.
  h.ref.pathImpl = (): unknown => ({ task: { state: 'completed', result: { traveledDistance: 0.3 } } });
  h.scheduler.runAll();
  await tick();
  assert.equal(h.calls.path.length, 2, 'both field escapes scheduled a route check');
  assert.equal(hasEvent(h.calls.events, 'idle_hazard_field_route_blocked'), true);
  const blockedEvent = findEvent(h.calls.events, 'idle_hazard_field_route_blocked');
  assert.equal(blockedEvent.data['reason'], 'NO_PROGRESS');
  assert.equal(blockedEvent.data['fieldKey'], '10,64,0');
  h.clock.advance(HAZARD_FIELD_ESCAPE_COOLDOWN_MS);
  const stillBlocked = await h.engine.runHazardEscape();
  assert.equal(stillBlocked.action, 'none');
  h.clock.advance(HAZARD_FIELD_BLOCKED_COOLDOWN_MS);
  lastDecisionOf(await h.engine.runHazardEscape(), 'escape_hazard_field');

  // stop() cancels pending route checks and prevents late callbacks.
  const pathBefore = h.calls.path.length;
  const pending = h.scheduler.entries.filter((entry) => !entry.cancelled);
  assert.ok(pending.length >= 1);
  h.engine.start();
  h.engine.stop();
  assert.equal(pending.every((entry) => entry.cancelled), true, 'scheduled probes are cancelled on stop');
  h.scheduler.runAll();
  await tick();
  assert.equal(h.calls.path.length, pathBefore);
});

// ---------------------------------------------------------------------------
// 9. Self-defense: low-health flee, escape preservation, fight, unreachable TTL
// ---------------------------------------------------------------------------

void test('engine self-defense: low-health flee, escape preservation, safe-confirm exit and attack entry', async () => {
  const h = createHarness({
    state: makeBaseState({ health: 6, food: 12 }),
    inventory: { items: [{ name: 'bread', count: 2 }], counts: { bread: 2 } },
    entities: [entityAt(102, 'zombie', 2.5, 64, 0)],
  });
  const flee = await h.engine.runSelfDefense();
  lastDecisionOf(flee, 'retreat');
  assert.equal(flee.reason, 'low_health');
  const fleeCall = expectFleeNav(h.calls.navAction.at(-1));
  assert.equal(fleeCall.emergencyEscape, true);
  assert.ok(fleeCall.distance >= 14);
  assert.ok(fleeCall.timeoutMs > 0 && fleeCall.timeoutMs <= 15000);
  assert.equal(fleeCall.allowBreak, false);
  assert.equal(fleeCall.allowPlace, false);
  assert.equal(h.engine.isDefenseActive(), false, 'a threat decision alone does not open a hit episode');
  assert.equal(h.calls.emitted.some((entry) => entry.type === 'hostile_encounter'), true);
  assert.equal(hasEvent(h.calls.events, 'idle_flee'), true);

  // A hostile hit opens the defense episode and preempts non-escape work.
  const preemptsBeforeHit = h.calls.preempt.length;
  const hitDecision = await h.engine.noteUnderAttack({
    damage: 6,
    health: 6,
    attacker: { id: 102, name: 'zombie', position: { x: 2.5, y: 64, z: 0 } },
  });
  assert.equal(hitDecision.action, 'wait');
  assert.equal(hitDecision.reason, 'defense_pending');
  assert.equal(h.calls.preempt.length, preemptsBeforeHit + 1);
  assert.equal(h.engine.isDefenseActive(), true);

  // Repeated attack while an explicit flee task runs must not preempt it.
  h.ref.activeTask = { taskId: 'flee-live', state: 'running', goal: { kind: 'flee' }, args: { action: 'flee' } };
  const preemptsBefore = h.calls.preempt.length;
  const navBefore = h.calls.navAction.length;
  const duringEscape = await h.engine.noteUnderAttack({
    damage: 6,
    health: 6,
    attacker: { id: 102, name: 'zombie', position: { x: 2.5, y: 64, z: 0 } },
  });
  assert.equal(duringEscape.action, 'wait');
  assert.equal(duringEscape.reason, 'escape_in_progress');
  assert.equal(h.calls.preempt.length, preemptsBefore, 'active escape is preserved');
  assert.equal(h.calls.navAction.length, navBefore);
  assert.equal(h.engine.isDefenseActive(), true);

  // Enemy leaves and the escape task completes: exit after the safe-confirm window.
  h.ref.activeTask = null;
  h.ref.entities = [];
  const noThreat = await h.engine.runSelfDefense();
  assert.equal(noThreat.action, 'none');
  assert.equal(noThreat.reason, 'no_threat');
  assert.equal(h.engine.isDefenseActive(), true, 'needs a 1.4s safe gap');
  h.clock.advance(1399);
  await h.engine.runSelfDefense();
  assert.equal(h.engine.isDefenseActive(), true);
  h.clock.advance(1);
  await h.engine.runSelfDefense();
  assert.equal(h.engine.isDefenseActive(), false);
  assert.equal(hasEvent(h.calls.events, 'idle_defense_end'), true);
  const defenseEnd = findEvent(h.calls.events, 'idle_defense_end');
  assert.equal(defenseEnd.data['reason'], 'threats_cleared');

  // Player taps are not dangerous; hostile hits trigger defense + preemption.
  h.calls.preempt.length = 0;
  const playerTap = await h.engine.noteUnderAttack({
    damage: 1,
    health: 19,
    attacker: { id: 7, name: 'Alex', username: 'Alex', type: 'player' },
  });
  assert.equal(playerTap.action, 'none');
  assert.equal(playerTap.reason, 'damage_not_dangerous');
  assert.equal(h.calls.preempt.length, 0);
  assert.equal(h.engine.isDefenseActive(), false);

  // Unattributed damage with a nearby unknown modded non-player entity flees.
  h.clock.advance(1000);
  h.ref.state = makeBaseState({ health: 16, food: 20 });
  h.ref.inventory = { items: [], counts: {} };
  h.ref.entities = [entityAt(211, 'touhou_little_maid:fairy', 2.5, 64, 0), entityAt(212, 'cow', -5, 64, 0)];
  const preemptBeforeUnattributed = h.calls.preempt.length;
  const unattributed = await h.engine.noteUnderAttack({ damage: 6, health: 14, attacker: null });
  lastDecisionOf(unattributed, 'retreat');
  assert.equal(unattributed.reason, 'unattributed_attack');
  assert.equal(h.calls.preempt.length, preemptBeforeUnattributed + 1);
  const lastPreempt = h.calls.preempt.at(-1);
  assert.ok(lastPreempt);
  assert.equal(lastPreempt.preserveEscape, true);
  expectFleeNav(h.calls.navAction.at(-1));
  assert.equal(h.calls.combat.length, 0, 'unknown hostiles are not engaged without a weapon');

  // Attributed attack with no visible hostile does not fabricate a flee.
  h.clock.advance(1000);
  h.ref.entities = [];
  h.ref.activeTask = null;
  const pending = await h.engine.noteUnderAttack({
    damage: 6,
    health: 14,
    attacker: { id: 301, name: 'zombie', position: { x: 2.5, y: 64, z: 0 } },
  });
  assert.equal(pending.action, 'wait');
  assert.equal(pending.reason, 'defense_pending');
});

void test('engine self-defense: armed engage, failed-melee flee fallback, unreachable TTL, players and provocation', async () => {
  const h = createHarness({
    state: makeBaseState({ health: 20, food: 20 }),
    inventory: { items: [{ name: 'stone_sword', count: 1 }], counts: { stone_sword: 1 } },
    entities: [entityAt(401, 'zombie', 2.5, 64, 0)],
  });
  const fight = await h.engine.runSelfDefense();
  lastDecisionOf(fight, 'fight');
  assert.equal(fight.reason, 'engage_melee');
  assert.equal(h.calls.combat.length, 1);
  const request = h.calls.combat[0];
  assert.ok(request);
  assert.equal(request.entityId, 401);
  assert.equal(request.targetName, 'zombie');
  assert.equal(request.kill, false);
  assert.equal(request.maxHits, 5);
  assert.equal(request.timeoutMs, 5000);
  assert.equal(request.autoEquip, true);
  assert.equal(request.autoFlee, true);
  assert.equal(request.dangerHealth, DANGER_HEALTH);
  assert.equal(request.allowTerrainModification, false);
  assert.equal(hasEvent(h.calls.events, 'idle_guard_attack'), true);
  assert.equal(h.engine.isDefenseActive(), false, 'threat-driven engage does not itself open a hit episode');

  // Failed melee approach with TARGET_UNREACHABLE falls back to emergency flee
  // and marks the target unreachable for the TTL window.
  h.ref.combatImpl = (): ReflexCombatResult => ({ ok: false, hits: 0, fled: false, abortReason: 'TARGET_UNREACHABLE' });
  const failed = await h.engine.runSelfDefense();
  lastDecisionOf(failed, 'retreat');
  assert.equal(failed.reason, 'combat_failed:TARGET_UNREACHABLE');
  assert.equal(h.calls.combat.length, 2);
  assert.equal(h.engine.isTargetUnreachable(401), true);
  const fallbackFlee = expectFleeNav(h.calls.navAction.at(-1));
  assert.equal(fallbackFlee.emergencyEscape, true);
  assert.equal(hasEvent(h.calls.events, 'idle_guard_attack_failed'), true);

  // Next tick within TTL routes to flee without re-engaging combat.
  h.clock.advance(1000);
  const navBefore = h.calls.navAction.length;
  const overridden = await h.engine.runSelfDefense();
  lastDecisionOf(overridden, 'retreat');
  assert.equal(overridden.reason, 'target_unreachable');
  assert.equal(h.calls.combat.length, 2);
  assert.equal(h.calls.navAction.length, navBefore + 1);

  // After TTL expiry the target is engageable again.
  h.clock.advance(12001);
  h.ref.combatImpl = (): ReflexCombatResult => ({ ok: true, hits: 1, fled: false, killed: false, strategy: 'melee' });
  lastDecisionOf(await h.engine.runSelfDefense(), 'fight');
  assert.equal(h.calls.combat.length, 3);
  assert.equal(h.engine.isTargetUnreachable(401), false);

  // Player-only entities are never attacked; known modded hostiles are.
  h.ref.entities = [entityAt(7, 'Alex', 1, 64, 0, { username: 'Alex', type: 'player', player: true })];
  const playerOnly = await h.engine.runSelfDefense();
  assert.equal(playerOnly.action, 'none');
  assert.equal(h.calls.combat.length, 3);

  h.ref.entities = [entityAt(501, 'touhou_little_maid:fairy', 2.5, 64, 0)];
  const unknownModded = await h.engine.runSelfDefense();
  assert.equal(unknownModded.action, 'none');
  h.ref.knownThreatNames.add('touhou_little_maid:fairy');
  lastDecisionOf(await h.engine.runSelfDefense(), 'fight');
  assert.equal(h.calls.combat.length, 4);

  // Passive-until-provoked mobs need an active provocation id.
  h.ref.knownThreatNames.clear();
  h.ref.entities = [entityAt(601, 'enderman', 2.5, 64, 0)];
  assert.equal((await h.engine.runSelfDefense()).action, 'none');
  h.ref.provokedIds.add(601);
  lastDecisionOf(await h.engine.runSelfDefense(), 'fight');
  assert.equal(h.calls.combat.at(-1)?.entityId, 601);

  // Blacklisted entities are ignored even if hostile.
  h.ref.entities = [entityAt(701, 'zombie', 2.5, 64, 0)];
  h.ref.blacklistedIds.add(701);
  assert.equal((await h.engine.runSelfDefense()).action, 'none');
});

// ---------------------------------------------------------------------------
// 10. Night cover safety and respawn safety
// ---------------------------------------------------------------------------

void test('engine night safety: durable covered shelter only, bed sleep, owner-online skip and overworld gate', async () => {
  const h = createHarness({ state: makeBaseState({ time: { isDay: false } }) });
  const roofAt = (x: number, y: number, z: number, name: string): void => {
    h.ref.blocksAtImpl = (positions: readonly ReflexVec3[]): unknown => ({
      blocks: positions.map((position) => {
        if (position.x === x && position.y === y && position.z === z) {
          return { ...position, name, isAir: false, solid: true, boundingBox: 'block' };
        }
        return position.y < 64
          ? { ...position, name: 'stone', isAir: false, solid: true, boundingBox: 'block' }
          : { ...position, name: 'air', isAir: true, solid: false, boundingBox: 'empty' };
      }),
    });
  };

  roofAt(1, 66, 0, 'cobblestone');
  const covered = await h.engine.runNightSafety();
  lastDecisionOf(covered, 'seek_cover');
  assert.equal(covered.reason, 'cover_found');
  const gotoCall = lastGoto(h);
  assert.equal(gotoCall.x, 1);
  assert.equal(gotoCall.y, 64);
  assert.equal(gotoCall.z, 0);
  assert.equal(gotoCall.range, 1);
  assert.equal(gotoCall.requiredY, 64);
  assert.equal(gotoCall.allowBreak, false);
  assert.equal(gotoCall.allowPlace, false);
  assert.equal(gotoCall.timeoutMs, 12000);
  assert.equal(gotoCall.waitMs, 0);
  assert.equal(h.calls.adopt.at(-1)?.kind, 'cover');
  assert.equal(hasEvent(h.calls.events, 'idle_seek_cover'), true);

  // Loose dirt is not a verified roof.
  h.calls.goto.length = 0;
  roofAt(1, 66, 0, 'dirt');
  const dirt = await h.engine.runNightSafety();
  assert.equal(dirt.action, 'none');
  assert.equal(dirt.reason, 'no_cover');
  assert.equal(h.calls.goto.length, 0, 'must not navigate to or place a fake shelter');

  // Already standing at the chosen covered column: no movement.
  roofAt(1, 66, 0, 'cobblestone');
  h.ref.state = makeBaseState({ position: { x: 1.5, y: 64, z: 0.5 }, blockPosition: { x: 1, y: 64, z: 0 }, time: { isDay: false } });
  const already = await h.engine.runNightSafety();
  assert.equal(already.action, 'seek_cover');
  assert.equal(already.reason, 'already_sheltered');
  assert.equal(h.calls.goto.length, 0);
  assert.equal(hasEvent(h.calls.events, 'idle_cover_already_safe'), true);

  // Bed sleep has priority over cover seeking and is cooldown-gated.
  h.clock.advance(45000);
  h.ref.state = makeBaseState({ time: { isDay: false } });
  h.ref.sleepImpl = (): ReflexSleepResult => ({ ok: true, bed: { x: 2, y: 64, z: 2 } });
  const slept = await h.engine.runNightSafety();
  lastDecisionOf(slept, 'sleep');
  assert.equal(slept.reason, 'slept_in_bed');
  assert.equal(h.calls.sleep.length, 1);
  assert.equal(hasEvent(h.calls.events, 'idle_sleep'), true);
  assert.equal(h.calls.goto.length, 0);
  h.ref.sleepImpl = (): ReflexSleepResult => ({ ok: false });
  const sleepCooldown = await h.engine.runNightSafety();
  assert.equal(sleepCooldown.action, 'seek_cover', 'failed/blocked sleep falls through to cover search');
  assert.equal(h.calls.sleep.length, 1);
  h.clock.advance(45000);
  h.ref.sleepImpl = (): ReflexSleepResult => ({ ok: true, bed: { x: 2, y: 64, z: 2 } });
  lastDecisionOf(await h.engine.runNightSafety(), 'sleep');
  assert.equal(h.calls.sleep.length, 2);

  // Online owner skips night safety; another named player is not the owner.
  h.ref.entities = [{ username: 'Alex', type: 'player', player: true, position: { x: 3, y: 64, z: 0 } }];
  h.engine.configure({ enabled: true });
  const hOwner = createHarness({ state: makeBaseState({ time: { isDay: false } }), policy: { target: 'Alex' } });
  hOwner.ref.entities = [{ username: 'Alex', type: 'player', player: true, position: { x: 3, y: 64, z: 0 } }];
  const ownerOnline = await hOwner.engine.runNightSafety();
  assert.equal(ownerOnline.action, 'none');
  assert.equal(ownerOnline.reason, 'owner_online');
  hOwner.ref.entities = [{ username: 'Steve', type: 'player', player: true, position: { x: 3, y: 64, z: 0 } }];
  const otherPlayer = await hOwner.engine.runNightSafety();
  assert.equal(otherPlayer.reason, 'no_cover', 'only the configured owner counts as owner-online');

  // Daytime / non-overworld are skipped.
  h.ref.state = makeBaseState({ time: { isDay: true } });
  assert.equal((await h.engine.runNightSafety()).reason, 'not_night_or_storm');
  h.ref.state = makeBaseState({ time: { isDay: false }, game: { dimension: 'minecraft:the_nether', gameMode: 'survival' } });
  assert.equal((await h.engine.runNightSafety()).reason, 'not_overworld');
});

void test('engine respawn safety: durable night roof, no terrain mutation, open daytime fallback, hostile exclusion', async () => {
  const h = createHarness({ state: makeBaseState({ time: { isDay: false } }) });
  const setRoof = (name: string): void => {
    h.ref.blocksAtImpl = (positions: readonly ReflexVec3[]): unknown => ({
      blocks: positions.map((position) => {
        if (position.x === 1 && position.y === 66 && position.z === 0) {
          return { ...position, name, isAir: false, solid: true, boundingBox: 'block' };
        }
        return position.y < 64
          ? { ...position, name: 'stone', isAir: false, solid: true, boundingBox: 'block' }
          : { ...position, name: 'air', isAir: true, solid: false, boundingBox: 'empty' };
      }),
    });
  };

  setRoof('dirt');
  const badRoof = await h.engine.tryRespawnSafety();
  assert.equal(badRoof, false, 'loose dirt roof is rejected at night');
  assert.equal(h.calls.goto.length, 0, 'never fabricates temporary cover');
  assert.equal(hasEvent(h.calls.events, 'idle_respawn_safety_move'), false);

  setRoof('cobblestone');
  const goodRoof = await h.engine.tryRespawnSafety();
  assert.equal(goodRoof, true);
  assert.equal(h.calls.goto.length, 1);
  const move = lastGoto(h);
  assert.equal(move.x, 1);
  assert.equal(move.y, 64);
  assert.equal(move.z, 0);
  assert.equal(move.allowBreak, false);
  assert.equal(move.allowPlace, false);
  assert.equal(move.allowParkour, false);
  assert.equal(move.allowSprint, false);
  assert.equal(move.timeoutMs, 10000);
  assert.equal(move.waitMs, 8000);
  assert.equal(h.calls.adopt.at(-1)?.kind, 'respawn_safety');
  assert.equal(hasEvent(h.calls.events, 'idle_respawn_safety_move'), true);
  assert.equal(h.calls.emitted.some((entry) => entry.type === 'idle_action' && entry.data['action'] === 'idle_respawn_safety_move'), true);

  h.ref.entities = [entityAt(301, 'zombie', 1.5, 64, 0)];
  h.calls.goto.length = 0;
  assert.equal(await h.engine.tryRespawnSafety(), false, 'hostile within 16 blocks rejects the column');
  assert.equal(h.calls.goto.length, 0);
  h.ref.entities = [];

  // Daytime: open base column is acceptable and the bot is already there.
  h.ref.state = makeBaseState({ time: { isDay: true } });
  setRoof('dirt');
  assert.equal(await h.engine.tryRespawnSafety(), true);
  assert.equal(h.calls.goto.length, 0, 'already at a safe open column');

  h.engine.configure({ respawnSafety: false });
  assert.equal(await h.engine.tryRespawnSafety(), false);
  h.engine.configure({ respawnSafety: true });
  h.ref.state = makeBaseState({ dead: true });
  assert.equal(await h.engine.tryRespawnSafety(), false, 'dead state does not walk');
});

// ---------------------------------------------------------------------------
// 11. Pure evaluate, start/stop lifecycle and threat signal responses
// ---------------------------------------------------------------------------

void test('engine evaluate: pure structured decisions and cycle ordering', async () => {
  const h = createHarness();
  const dead = h.engine.evaluate(makeBaseState({ dead: true }));
  lastDecisionOf(dead, 'respawn');
  assert.equal(dead.interrupt?.preserveEscape, false);
  const drowning = h.engine.evaluate(makeBaseState({ oxygen: 4, inWater: true }));
  lastDecisionOf(drowning, 'escape_water');
  assert.equal(drowning.priority, REFLEX_DECISION_PRIORITY.drowning);
  const hazard = h.engine.evaluate(makeBaseState(), [], { hazard: { name: 'cactus', pos: { x: 1, y: 64, z: 0 } } });
  lastDecisionOf(hazard, 'escape_hazard');
  const field = h.engine.evaluate(makeBaseState(), [], { hazardField: { center: { x: 10, y: 64, z: 0 }, count: 5 } });
  lastDecisionOf(field, 'escape_hazard_field');
  const lowFlee = h.engine.evaluate(
    makeBaseState({ health: 6, food: 20 }),
    [],
    { entities: [entityAt(1, 'zombie', 2.5, 64, 0)], inventory: { items: [] } },
  );
  lastDecisionOf(lowFlee, 'retreat');
  assert.equal(lowFlee.reason, 'low_health');
  assert.equal(lowFlee.urgency, 'critical');
  const armedFight = h.engine.evaluate(
    makeBaseState({ health: 20, food: 20 }),
    [],
    { entities: [entityAt(1, 'zombie', 2.5, 64, 0)], inventory: { items: [{ name: 'stone_sword', count: 1 }] } },
  );
  lastDecisionOf(armedFight, 'fight');
  assert.equal(armedFight.reason, 'engage_melee');
  const eat = h.engine.evaluate(makeBaseState({ food: 10, health: 18 }), [], { inventory: { items: [{ name: 'bread', count: 1 }] } });
  lastDecisionOf(eat, 'eat');
  assert.equal(eat.detail?.['item'], 'bread');
  const night = makeBaseState({ time: { isDay: false } });
  assert.equal(h.engine.evaluate(night).action, 'none');
  lastDecisionOf(h.engine.evaluate(night, [], { includeNightSafety: true }), 'seek_cover');
  const signal = hostileSignal({ observedAt: h.clock.nowMs() });
  const signalDecision = h.engine.evaluate(makeBaseState(), [signal]);
  lastDecisionOf(signalDecision, 'retreat');
  assert.equal(signalDecision.reason, 'threat_signal:hostile-entity');
  assert.equal(signalDecision.interrupt?.preserveEscape, true);
  const expiredSignal = h.engine.evaluate(makeBaseState(), [hostileSignal({ observedAt: h.clock.nowMs() - 60000, expiresAt: h.clock.nowMs() - 1 })]);
  assert.equal(expiredSignal.action, 'none');
  assert.equal(h.calls.stateReads(), 0, 'evaluate() performed no I/O');
  assert.equal(h.calls.eat.length + h.calls.navAction.length + h.calls.goto.length + h.calls.combat.length, 0);

  // runCycle order: defense before eating, hazard before defense, eat when clear.
  h.ref.state = makeBaseState({ health: 6, food: 12 });
  h.ref.inventory = { items: [{ name: 'bread', count: 2 }, { name: 'stone_sword', count: 1 }] };
  h.ref.entities = [entityAt(1, 'zombie', 2.5, 64, 0)];
  const cycleDefense = await h.engine.runCycle();
  lastDecisionOf(cycleDefense, 'retreat');
  assert.equal(h.calls.eat.length, 0, 'eat must wait until after defense/flee');
  h.calls.navAction.length = 0;
  h.clock.advance(1000);
  h.ref.state = makeBaseState({ food: 10, health: 18 });
  h.ref.entities = [];
  h.ref.hazardNearImpl = (): unknown => ({ name: 'magma_block', pos: { x: 0, y: 63, z: 0 } });
  const cycleHazard = await h.engine.runCycle();
  lastDecisionOf(cycleHazard, 'escape_hazard');
  assert.equal(h.calls.eat.length, 0);
  h.ref.hazardNearImpl = (): unknown => null;
  h.clock.advance(2500);
  const cycleEat = await h.engine.runCycle();
  lastDecisionOf(cycleEat, 'eat');
  assert.equal(h.calls.eat.length, 1);

  // Disabled config stops the whole tick.
  h.engine.configure({ enabled: false });
  assert.equal((await h.engine.runCycle()).reason, 'disabled');
  assert.equal(h.engine.isEnabled(), false);
});

void test('engine lifecycle and threat signals: subscription, immediate preemption, debounce, escalation and stale filtering', async () => {
  const h = createHarness({
    state: makeBaseState({ health: 20, food: 20 }),
    inventory: { items: [{ name: 'stone_sword', count: 1 }], counts: { stone_sword: 1 } },
    entities: [entityAt(901, 'zombie', 2.5, 64, 0)],
    policy: { threatDebounceMs: 3000, threatMaxAgeMs: 10000, threatMinPriority: 'high', threatMinConfidence: 0.5 },
  });
  const now = h.clock.nowMs();
  assert.equal(h.feed.subscribeCount, 0);
  h.engine.start();
  h.engine.start();
  assert.equal(h.feed.subscribeCount, 1, 'start is idempotent');
  assert.equal(h.engine.isStarted(), true);

  // Signal delivered through the subscription triggers immediate preemption + defense.
  h.feed.emit(hostileSignal({ id: 'sig-1', observedAt: now - 100, expiresAt: now + 10000 }));
  await tick();
  await tick();
  assert.equal(h.calls.preempt.length, 1);
  const preemption = h.calls.preempt[0];
  assert.ok(preemption);
  assert.equal(preemption.source, 'reflex');
  assert.equal(preemption.priority, 'high');
  assert.equal(preemption.preserveEscape, true);
  assert.equal(preemption.preemptTasks, true);
  assert.equal(preemption.reason.includes('hostile-entity'), true);
  assert.equal(h.calls.combat.length, 1, 'fresh hostile signal drives combat defense via observed entities');
  assert.equal(h.engine.lastDecision().action, 'fight');
  assert.equal(hasEvent(h.calls.events, 'reflex_alert'), true);

  // Duplicate same-priority signal within debounce is suppressed and does not preempt.
  const debounced = await h.engine.onThreat(hostileSignal({ id: 'sig-1', observedAt: now + 500, expiresAt: now + 12000 }));
  assert.equal(debounced.action, 'none');
  assert.equal(debounced.reason, 'threat_debounced');
  assert.equal(h.calls.preempt.length, 1);
  assert.equal(h.calls.combat.length, 1);

  // After the debounce window the same key alerts again.
  h.clock.advance(3000);
  const refreshed = await h.engine.onThreat(hostileSignal({ id: 'sig-1', observedAt: now + 2000, expiresAt: now + 15000 }));
  assert.equal(refreshed.action, 'fight');
  assert.equal(h.calls.preempt.length, 2);
  assert.equal(h.calls.combat.length, 2);

  // Escalation to critical bypasses the debounce window.
  h.clock.advance(200);
  const critical = await h.engine.onThreat(hostileSignal({
    id: 'sig-1',
    priority: 'critical',
    observedAt: h.clock.nowMs(),
    expiresAt: h.clock.nowMs() + 15000,
  }));
  assert.equal(critical.action, 'fight');
  assert.equal(h.calls.preempt.length, 3);
  assert.equal(h.calls.preempt.at(-1)?.priority, 'critical');
  const criticalEvent = h.calls.events.filter((event) => event.type === 'reflex_alert').at(-1);
  assert.equal(criticalEvent?.data['priority'], 'critical');

  // Expired, low-confidence, low-priority and invalid signals never preempt.
  const preemptsBefore = h.calls.preempt.length;
  const expired = await h.engine.onThreat(hostileSignal({ id: 'sig-expired', observedAt: h.clock.nowMs() - 5000, expiresAt: h.clock.nowMs() - 1 }));
  assert.equal(expired.action, 'none');
  assert.equal(expired.reason, 'threat_expired');
  const lowConfidence = await h.engine.onThreat(hostileSignal({ id: 'sig-lowc', observedAt: h.clock.nowMs(), confidence: 0.1 }));
  assert.equal(lowConfidence.reason, 'threat_low_confidence');
  const lowPriority = await h.engine.onThreat(hostileSignal({ id: 'sig-low', priority: 'medium', observedAt: h.clock.nowMs() }));
  assert.equal(lowPriority.reason, 'threat_low_priority');
  const invalid = await h.engine.onThreat({ kind: 'hostile-entity' });
  assert.equal(invalid.reason, 'threat_invalid');
  assert.equal(h.calls.preempt.length, preemptsBefore);
  assert.equal(h.calls.combat.length, 3);
  assert.equal(h.engine.threats().some((entry) => entry.key === 'id:sig-low'), true, 'low-priority signals are tracked but not alerted');

  // Active escape task is preserved on threat response.
  h.ref.activeTask = { taskId: 'flee-9', state: 'running', goal: { kind: 'flee' } };
  h.clock.advance(4000);
  const duringEscape = await h.engine.onThreat(hostileSignal({ id: 'sig-2', observedAt: h.clock.nowMs(), expiresAt: h.clock.nowMs() + 10000 }));
  assert.equal(duringEscape.action, 'wait');
  assert.equal(duringEscape.reason, 'escape_in_progress');
  assert.equal(h.calls.combat.length, 3);
  h.ref.activeTask = null;

  // Hazard-kind signal without a sensed hazard falls back to signal-driven strategy.
  const hazardDecision = await h.engine.onThreat({
    ...hostileSignal({ id: 'sig-hazard', kind: 'hazard-block', observedAt: h.clock.nowMs(), expiresAt: h.clock.nowMs() + 10000 }),
    target: { id: 'hazard-1', name: 'lava', category: 'hazard' },
  });
  lastDecisionOf(hazardDecision, 'escape_hazard');
  assert.equal(hazardDecision.reason, 'threat_signal:hazard-block');
  assert.equal(threatSignalDecision(hostileSignal({ kind: 'hazard-block' })).action, 'escape_hazard');
  assert.equal(threatSignalDecision(hostileSignal()).action, 'retreat');

  // stop(): unsubscribes, clears board, cancels scheduled work and ends active defense.
  await h.engine.noteUnderAttack({
    damage: 6,
    health: 14,
    attacker: { id: 901, name: 'zombie', position: { x: 2.5, y: 64, z: 0 } },
  });
  assert.equal(h.engine.isDefenseActive(), true);
  h.engine.stop();
  assert.equal(h.feed.unsubscribeCount, 1);
  assert.equal(h.engine.isStarted(), false);
  assert.equal(h.engine.threats().length, 0);
  assert.equal(h.engine.isDefenseActive(), false);
  const stoppedEnd = h.calls.events.find((event) => event.type === 'idle_defense_end' && event.data['reason'] === 'stopped');
  assert.ok(stoppedEnd);
  const preemptsAfterStop = h.calls.preempt.length;
  const combatAfterStop = h.calls.combat.length;
  h.feed.emit(hostileSignal({ id: 'sig-after-stop', observedAt: h.clock.nowMs(), expiresAt: h.clock.nowMs() + 10000 }));
  await tick();
  assert.equal(h.calls.preempt.length, preemptsAfterStop, 'unsubscribed feed emits nothing');
  assert.equal(h.calls.combat.length, combatAfterStop);
  h.engine.dispose();
});

void test('engine surfaces immediately when attacked in water even with high/missing oxygen', async () => {
  const h = createHarness({ state: makeBaseState({ inWater: true, oxygen: 20, health: 14 }) });
  h.ref.moveImpl = (): ReflexMoveResult => ({ ok: true, state: { inWater: false, oxygen: 20 } });
  await h.engine.noteUnderAttack({
    damage: 4,
    health: 10,
    attacker: { id: 777, name: 'modded:ranged_mob', position: { x: 2, y: 65, z: 0 } },
  });
  assert.ok(h.calls.move.length >= 1, 'expected buoyancy move while taking damage in water');
  assert.deepEqual(h.calls.move[0], { jump: true, allowWater: true, forward: 0, ticks: 20 });
  h.engine.dispose();
});
