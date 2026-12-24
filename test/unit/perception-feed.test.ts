import test from 'node:test';
import assert from 'node:assert/strict';

import type {
  AdapterArmorPiece,
  AdapterBlockRef,
  AdapterCapabilities,
  AdapterContextPort,
  AdapterContextStatus,
  AdapterEventBatch,
  AdapterGameMode,
  AdapterInventorySummary,
  AdapterItemStack,
  AdapterPlayerEventsQuery,
  AdapterPlayerRef,
  AdapterTimestamp,
  AdapterVehicleRef,
  ClockPort,
  LoggerPort,
  PlayerActionEvent,
  PlayerSnapshot,
} from '../../src/ports/index.ts';
import {
  DEFAULT_ADAPTER_EVENT_CONFIDENCE,
  DEFAULT_ADAPTER_EVENT_FRESHNESS_MS,
  DEFAULT_ADAPTER_SNAPSHOT_FRESHNESS_MS,
  DEFAULT_ADAPTER_THREAT_FRESHNESS_MS,
  matchPlayerRole,
  normalizePlayerActionEvent,
  normalizePlayerActionEvents,
  normalizePlayerSnapshot,
  playerRefKey,
  samePlayerRef,
  type NormalizedSnapshot,
  type PlayerIdentityConfig,
} from '../../src/modules/perception/adapter-normalizer.ts';
import {
  PassivePerceptionRuntime,
  createPassivePerception,
  type MemorySinkPort,
  type PassiveMemoryEvent,
  type PassiveSchedulerPort,
} from '../../src/modules/perception/passive-runtime.ts';
import {
  BUILTIN_CONTEXT_PROVIDER_IDS,
  ContextBroker,
  DEFAULT_AUDIENCE_BUDGETS,
  createContextBroker,
  createPerceptionContextProviders,
  estimateContextItemChars,
  type ContextProvider,
  type ContextProviderQuery,
} from '../../src/modules/perception/context-broker.ts';
import { WorldModel } from '../../src/modules/perception/world-model.ts';
import { placeFromFeature } from '../../src/modules/perception/places.ts';
import type {
  ContextItem,
  OwnershipEvidence,
  ThreatSignal,
  WorldSignalScope,
} from '../../src/modules/perception/types.ts';

const OWNER_UUID = '11111111-1111-4111-8111-111111111111';
const SELF_UUID = '22222222-2222-4222-8222-222222222222';
const OTHER_UUID = '33333333-3333-4333-8333-333333333333';
const STRANGER_UUID = '44444444-4444-4444-8444-444444444444';

const OWNER: AdapterPlayerRef = { uuid: OWNER_UUID, name: 'Alice' };
const SELF: AdapterPlayerRef = { uuid: SELF_UUID, name: 'Helper' };
const OTHER: AdapterPlayerRef = { uuid: OTHER_UUID, name: 'Bob' };
const STRANGER: AdapterPlayerRef = { uuid: STRANGER_UUID, name: 'Carol' };
const IDENTITY: PlayerIdentityConfig = {
  self: SELF,
  owner: OWNER,
  ownerAliases: [{ name: 'AliceOld' }],
};
const SCOPE: WorldSignalScope = { serverKey: 'local', dimension: 'overworld' };
const BASE = 1_800_000_000_000;

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

class FakeClock implements ClockPort {
  currentMs: number;

  constructor(startMs: number) {
    this.currentMs = startMs;
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  advance(ms: number): void {
    this.currentMs += ms;
  }
}

class RecordingLogger implements LoggerPort {
  readonly entries: { level: LogLevel; message: string }[] = [];

  debug(message: string): void {
    this.entries.push({ level: 'debug', message });
  }

  info(message: string): void {
    this.entries.push({ level: 'info', message });
  }

  warn(message: string): void {
    this.entries.push({ level: 'warn', message });
  }

  error(message: string): void {
    this.entries.push({ level: 'error', message });
  }
}

function first<T>(items: readonly T[], index = 0): T {
  const value = items[index];
  assert.ok(value !== undefined, `missing item at index ${index}`);
  return value;
}

interface BatchOptions {
  readonly epoch?: string;
  readonly hasMore?: boolean;
  readonly latestSeq?: number;
  readonly earliestSeq?: number;
  readonly truncated?: boolean;
}

function batchOf(
  events: readonly PlayerActionEvent[],
  nextSeq: number,
  options: BatchOptions = {},
): AdapterEventBatch {
  return {
    schemaVersion: 1,
    source: 'adapter-mod',
    events,
    nextSeq,
    ...(options.epoch !== undefined ? { epoch: options.epoch } : {}),
    ...(options.hasMore !== undefined ? { hasMore: options.hasMore } : {}),
    ...(options.latestSeq !== undefined ? { latestSeq: options.latestSeq } : {}),
    ...(options.earliestSeq !== undefined ? { earliestSeq: options.earliestSeq } : {}),
    ...(options.truncated !== undefined ? { truncated: options.truncated } : {}),
  };
}

function emptyBatch(nextSeq: number, options: BatchOptions = {}): AdapterEventBatch {
  return batchOf([], nextSeq, options);
}

interface CapabilitiesOptions {
  readonly events?: boolean;
  readonly snapshots?: boolean;
  readonly epoch?: string;
  readonly maxLimit?: number;
}

function capabilitiesWith(options: CapabilitiesOptions = {}): AdapterCapabilities {
  const tokens: string[] = [];
  if (options.events !== false) tokens.push('player.events');
  if (options.snapshots !== false) tokens.push('player.snapshot');
  return {
    schemaVersion: 1,
    source: 'adapter-mod',
    protocolVersion: 1,
    modVersion: '0.0.0-test',
    capabilities: tokens,
    eventCursor: { firstSeq: 1, maxLimit: options.maxLimit ?? 500 },
    ...(options.epoch !== undefined ? { eventEpoch: options.epoch } : {}),
  };
}

type EventHandler = (
  query: AdapterPlayerEventsQuery | undefined,
) => AdapterEventBatch | Promise<AdapterEventBatch>;
type SnapshotHandler = (
  player: AdapterPlayerRef,
) => PlayerSnapshot | null | Promise<PlayerSnapshot | null>;

class FakeAdapter implements AdapterContextPort {
  status: AdapterContextStatus = { available: true, capabilities: ['player.events', 'player.snapshot'] };
  capabilities: AdapterCapabilities | null = capabilitiesWith();
  availabilityError: Error | null = null;
  capabilitiesError: Error | null = null;
  eventHandler: EventHandler = (query) => emptyBatch(query?.since ?? 1);
  snapshotHandler: SnapshotHandler = () => null;
  availabilityCalls = 0;
  capabilitiesCalls = 0;
  readonly eventCalls: (AdapterPlayerEventsQuery | undefined)[] = [];
  readonly snapshotCalls: AdapterPlayerRef[] = [];

  availability(): Promise<AdapterContextStatus> {
    this.availabilityCalls += 1;
    if (this.availabilityError !== null) return Promise.reject(this.availabilityError);
    return Promise.resolve(this.status);
  }

  getCapabilities(): Promise<AdapterCapabilities | null> {
    this.capabilitiesCalls += 1;
    if (this.capabilitiesError !== null) return Promise.reject(this.capabilitiesError);
    return Promise.resolve(this.capabilities);
  }

  getPlayerEvents(query?: AdapterPlayerEventsQuery): Promise<AdapterEventBatch> {
    this.eventCalls.push(query);
    return Promise.resolve(this.eventHandler(query));
  }

  getPlayerSnapshot(player: AdapterPlayerRef): Promise<PlayerSnapshot | null> {
    this.snapshotCalls.push(player);
    return Promise.resolve(this.snapshotHandler(player));
  }
}

interface EventOptions {
  readonly seq?: number;
  readonly at?: number;
  readonly player?: AdapterPlayerRef;
  readonly dimension?: string;
  readonly position?: { readonly x: number; readonly y: number; readonly z: number };
  readonly block?: AdapterBlockRef;
  readonly item?: AdapterItemStack;
  readonly payload?: Readonly<Record<string, unknown>>;
}

function makeEvent(type: string, options: EventOptions = {}): PlayerActionEvent {
  return {
    schemaVersion: 1,
    source: 'adapter-mod',
    seq: options.seq ?? 1,
    at: options.at ?? BASE,
    type,
    player: options.player ?? OWNER,
    ...(options.dimension !== undefined ? { dimension: options.dimension } : {}),
    ...(options.position !== undefined ? { position: options.position } : {}),
    ...(options.block !== undefined ? { block: options.block } : {}),
    ...(options.item !== undefined ? { item: options.item } : {}),
    ...(options.payload !== undefined ? { payload: options.payload } : {}),
  };
}

interface SnapshotOverrides {
  readonly player?: AdapterPlayerRef;
  readonly position?: { readonly x: number; readonly y: number; readonly z: number };
  readonly dimension?: string;
  readonly health?: number;
  readonly maxHealth?: number;
  readonly food?: number;
  readonly saturation?: number;
  readonly xpLevel?: number;
  readonly gameMode?: AdapterGameMode;
  readonly sleeping?: boolean;
  readonly vehicle?: AdapterVehicleRef | null;
  readonly selectedHotbarSlot?: number;
  readonly heldItem?: AdapterItemStack | null;
  readonly offhand?: AdapterItemStack | null;
  readonly armor?: readonly AdapterArmorPiece[];
  readonly inventory?: AdapterInventorySummary | null;
  readonly timestamp?: AdapterTimestamp;
}

function makeSnapshot(overrides: SnapshotOverrides = {}): PlayerSnapshot {
  return {
    schemaVersion: 1,
    source: 'adapter-mod',
    player: overrides.player ?? OWNER,
    position: overrides.position ?? { x: 10, y: 64, z: -5 },
    dimension: overrides.dimension ?? 'minecraft:overworld',
    health: overrides.health ?? 18,
    ...(overrides.maxHealth !== undefined ? { maxHealth: overrides.maxHealth } : {}),
    food: overrides.food ?? 16,
    saturation: overrides.saturation ?? 4.5,
    xpLevel: overrides.xpLevel ?? 7,
    gameMode: overrides.gameMode ?? 'survival',
    sleeping: overrides.sleeping ?? false,
    vehicle: overrides.vehicle ?? null,
    selectedHotbarSlot: overrides.selectedHotbarSlot ?? 0,
    heldItem: overrides.heldItem ?? null,
    ...(overrides.offhand !== undefined ? { offhand: overrides.offhand } : {}),
    armor: overrides.armor ?? [],
    inventory: overrides.inventory === undefined
      ? { summaryOnly: false, slots: [{ id: 'minecraft:oak_planks', count: 32 }], usedSlots: 1 }
      : overrides.inventory,
    timestamp: overrides.timestamp ?? { observedAt: BASE, serverTime: BASE - 5 },
  };
}

function requireSnapshot(value: NormalizedSnapshot | null): NormalizedSnapshot {
  assert.ok(value !== null);
  return value;
}

class RecordingMemorySink implements MemorySinkPort {
  readonly written: PassiveMemoryEvent[] = [];
  failNext = false;

  write(events: readonly PassiveMemoryEvent[]): void {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('disk full');
    }
    this.written.push(...events);
  }
}

class FakeScheduler implements PassiveSchedulerPort {
  readonly registrations: { intervalMs: number; callback: () => void; cancelled: boolean }[] = [];

  every(intervalMs: number, callback: () => void): () => void {
    const registration = { intervalMs, callback, cancelled: false };
    this.registrations.push(registration);
    return (): void => {
      registration.cancelled = true;
    };
  }
}

void test('player identity matching resolves self/owner/other by uuid or username', () => {
  assert.equal(matchPlayerRole(SELF, IDENTITY), 'self');
  assert.equal(matchPlayerRole({ uuid: SELF_UUID }, IDENTITY), 'self');
  assert.equal(matchPlayerRole({ name: 'alice' }, IDENTITY), 'owner');
  assert.equal(matchPlayerRole({ name: 'ALICEOLD' }, IDENTITY), 'owner');
  assert.equal(matchPlayerRole(OWNER, IDENTITY), 'owner');
  assert.equal(matchPlayerRole(STRANGER, IDENTITY), 'other');
  assert.equal(matchPlayerRole({}, IDENTITY), 'unknown');
  assert.equal(matchPlayerRole(OWNER, undefined), 'other');
  assert.equal(matchPlayerRole({ uuid: OWNER_UUID, name: 'SomeoneElse' }, IDENTITY), 'owner');
  // A UUID present on both sides overrides a coincidentally equal username.
  assert.equal(matchPlayerRole(OWNER, { owner: { uuid: OTHER_UUID, name: 'Alice' } }), 'other');
  assert.equal(samePlayerRef({ name: 'bob' }, OTHER), true);
  assert.equal(samePlayerRef({ uuid: OWNER_UUID }, { name: 'Alice' }), false);
  assert.equal(samePlayerRef(null, OWNER), false);
  assert.equal(playerRefKey({ name: 'Alice' }), 'name:alice');
  assert.equal(playerRefKey(OWNER), `uuid:${OWNER_UUID}`);
  assert.equal(playerRefKey({}), null);
});

void test('block_placed maps owner attribution to ownership evidence and a WorldSignal', () => {
  const event = makeEvent('block_placed', {
    seq: 7,
    at: BASE + 50,
    player: { name: 'Alice' },
    dimension: 'minecraft:overworld',
    block: { x: 4, y: 64, z: -2, id: 'minecraft:furnace' },
    payload: { face: 'top', hand: 'main_hand' },
  });
  const normalized = normalizePlayerActionEvent(event, { identity: IDENTITY, scope: SCOPE, epoch: 'e1' });
  assert.ok(normalized !== null);
  assert.equal(normalized.type, 'block_placed');
  assert.equal(normalized.known, true);
  assert.equal(normalized.category, 'ownership');
  assert.equal(normalized.actorRole, 'owner');
  // The event carried only a username; identity stays canonical without inventing a UUID.
  assert.equal(normalized.playerKey, 'name:alice');
  assert.equal(normalized.seq, 7);
  assert.equal(normalized.at, BASE + 50);

  const signal = normalized.signal;
  assert.equal(signal.source, 'adapter-mod');
  assert.equal(signal.kind, 'block_placed');
  assert.equal(signal.seq, 7);
  assert.equal(signal.at, BASE + 50);
  assert.equal(signal.confidence, DEFAULT_ADAPTER_EVENT_CONFIDENCE);
  assert.equal(signal.freshnessMs, DEFAULT_ADAPTER_EVENT_FRESHNESS_MS);
  assert.deepEqual(signal.scope, SCOPE);
  assert.equal(signal.id, 'adapter-event:e1:7');
  assert.match(signal.payload.summary, /owner\(Alice\) placed minecraft:furnace at 4,64,-2/);
  assert.deepEqual(signal.payload.payload, { face: 'top', hand: 'main_hand' });
  assert.deepEqual(signal.payload.position, { x: 4, y: 64, z: -2 });
  assert.equal(signal.payload.block?.id, 'minecraft:furnace');
  assert.equal(signal.payload.dimension, 'minecraft:overworld');

  const evidence = normalized.ownership;
  assert.ok(evidence !== undefined);
  assert.equal(evidence.id, 'adapter-evidence:e1:7:block_placed');
  assert.equal(evidence.action, 'place');
  assert.equal(evidence.source, 'adapter-mod');
  assert.equal(evidence.actorRole, 'owner');
  assert.equal(evidence.affiliation, 'owner');
  assert.equal(evidence.actorRef, 'Alice');
  assert.equal(evidence.actorName, 'Alice');
  assert.equal(evidence.blockName, 'minecraft:furnace');
  assert.deepEqual(evidence.position, { x: 4, y: 64, z: -2 });
  assert.equal(evidence.at, BASE + 50);
  assert.equal(evidence.confidence, signal.confidence);
  assert.deepEqual(evidence.scope, SCOPE);
  assert.equal(normalized.threat, undefined);

  const collected = normalizePlayerActionEvents(
    [event, makeEvent('player_joined', { seq: 8, player: SELF })],
    { identity: IDENTITY, scope: SCOPE, epoch: 'e1' },
  );
  assert.equal(collected.length, 2);
  assert.equal(normalizePlayerActionEvents([], { identity: IDENTITY }).length, 0);
});

void test('self and other block events use the matching actor role and evidence id', () => {
  const selfEvent = makeEvent('block_broken', {
    seq: 2,
    player: { uuid: SELF_UUID },
    block: { x: 1, y: 2, z: 3, id: 'minecraft:stone' },
  });
  const selfNorm = normalizePlayerActionEvent(selfEvent, { identity: IDENTITY, epoch: 'e1' });
  assert.ok(selfNorm !== null);
  assert.equal(selfNorm.actorRole, 'self');
  const selfEvidence = selfNorm.ownership;
  assert.ok(selfEvidence !== undefined);
  assert.equal(selfEvidence.action, 'break');
  assert.equal(selfEvidence.affiliation, 'self');
  assert.equal(selfEvidence.actorRef, SELF_UUID);
  assert.equal(selfEvidence.actorName, undefined);
  assert.equal(selfEvidence.blockName, 'minecraft:stone');
  assert.equal(selfEvidence.id, 'adapter-evidence:e1:2:block_broken');
  assert.equal(selfNorm.threat, undefined);

  const otherEvent = makeEvent('block_placed', {
    seq: 3,
    player: OTHER,
    block: { x: 5, y: 65, z: 5, id: 'minecraft:dirt' },
  });
  const otherNorm = normalizePlayerActionEvent(otherEvent, { identity: IDENTITY, epoch: 'e1' });
  assert.ok(otherNorm !== null);
  assert.equal(otherNorm.actorRole, 'other');
  const otherEvidence = otherNorm.ownership;
  assert.ok(otherEvidence !== undefined);
  assert.equal(otherEvidence.actorRole, 'other');
  assert.equal('affiliation' in otherEvidence, false);
  assert.equal(otherEvidence.actorRef, OTHER_UUID);
  assert.equal(otherEvidence.actorName, 'Bob');
  assert.equal(otherEvidence.action, 'place');
  assert.match(otherNorm.signal.payload.summary, /player\(Bob\) placed minecraft:dirt at 5,65,5/);

  // Alias match + evidence falling back to event.position when there is no block ref.
  const aliasNorm = normalizePlayerActionEvent(
    makeEvent('block_placed', { seq: 4, player: { name: 'aliceold' }, position: { x: 9, y: 10, z: 11 } }),
    { identity: IDENTITY },
  );
  assert.ok(aliasNorm !== null);
  assert.equal(aliasNorm.actorRole, 'owner');
  const aliasEvidence = aliasNorm.ownership;
  assert.ok(aliasEvidence !== undefined);
  assert.equal(aliasEvidence.actorName, 'aliceold');
  assert.deepEqual(aliasEvidence.position, { x: 9, y: 10, z: 11 });
  assert.equal(aliasEvidence.blockName, undefined);
  assert.equal(aliasEvidence.id, 'adapter-evidence:unknown:4:block_placed');

  // No coordinates: the signal is still emitted, but no ownership evidence is invented.
  const noPosition = normalizePlayerActionEvent(makeEvent('block_placed', { seq: 5, player: OWNER }), {
    identity: IDENTITY,
  });
  assert.ok(noPosition !== null);
  assert.equal(noPosition.ownership, undefined);
  assert.equal(noPosition.signal.payload.position, undefined);
  assert.equal(noPosition.threat, undefined);
});

void test('non-ownership events keep type, seq and payload and map to signals and death threats', () => {
  const cases = [
    ['player_joined', 'player'],
    ['player_left', 'player'],
    ['dimension_changed', 'world'],
    ['item_used', 'inventory'],
    ['container_opened', 'container'],
    ['crafted', 'inventory'],
  ] as const;
  for (const [type, category] of cases) {
    const event = makeEvent(type, {
      seq: 11,
      player: SELF,
      dimension: 'minecraft:the_nether',
      position: { x: 0, y: 70, z: 0 },
      item: { id: 'minecraft:bread', count: 1 },
      block: { x: 0, y: 70, z: 0, id: 'minecraft:chest' },
      payload: { note: type },
    });
    const normalized = normalizePlayerActionEvent(event, { identity: IDENTITY, scope: SCOPE });
    assert.ok(normalized !== null, type);
    assert.equal(normalized.known, true);
    assert.equal(normalized.type, type);
    assert.equal(normalized.category, category);
    assert.equal(normalized.actorRole, 'self');
    assert.equal(normalized.ownership, undefined);
    assert.equal(normalized.threat, undefined);
    assert.equal(normalized.signal.kind, type);
    assert.equal(normalized.signal.seq, 11);
    assert.equal(normalized.signal.source, 'adapter-mod');
    assert.equal(normalized.signal.payload.type, type);
    assert.equal(normalized.signal.payload.known, true);
    assert.deepEqual(normalized.signal.payload.payload, { note: type });
    assert.equal(typeof normalized.signal.payload.summary, 'string');
  }

  const dimensionSignal = normalizePlayerActionEvent(
    makeEvent('dimension_changed', { seq: 12, player: OWNER, dimension: 'minecraft:the_end' }),
    { identity: IDENTITY },
  );
  assert.match(dimensionSignal?.signal.payload.summary ?? '', /changed dimension to minecraft:the_end/);

  const death = normalizePlayerActionEvent(
    makeEvent('death', {
      seq: 13,
      at: BASE + 1000,
      player: OWNER,
      dimension: 'minecraft:overworld',
      position: { x: 5, y: 60, z: 5 },
    }),
    { identity: IDENTITY, scope: SCOPE, threatFreshnessMs: 5000 },
  );
  assert.ok(death !== null);
  assert.equal(death.category, 'death');
  assert.equal(death.actorRole, 'owner');
  assert.equal(death.known, true);
  assert.equal(death.ownership, undefined);
  const threat = death.threat;
  assert.ok(threat !== undefined);
  assert.equal(threat.id, 'adapter-threat:unknown:13');
  assert.equal(threat.kind, 'player-death');
  assert.equal(threat.priority, 'high');
  assert.equal(threat.relativeTo, 'owner');
  assert.equal(threat.target.name, 'Alice');
  assert.equal(threat.target.id, OWNER_UUID);
  assert.equal(threat.target.category, 'player');
  assert.deepEqual(threat.position, { x: 5, y: 60, z: 5 });
  assert.equal(threat.observedAt, BASE + 1000);
  assert.equal(threat.expiresAt, BASE + 1000 + 5000);
  assert.equal(threat.confidence, DEFAULT_ADAPTER_EVENT_CONFIDENCE);
  assert.equal(threat.source, 'adapter-mod');
  assert.deepEqual(threat.scope, SCOPE);

  const selfDeath = normalizePlayerActionEvent(makeEvent('death', { seq: 14, player: SELF }), {
    identity: IDENTITY,
  });
  assert.ok(selfDeath?.threat !== undefined);
  assert.equal(selfDeath.threat.priority, 'high');
  assert.equal(selfDeath.threat.relativeTo, 'self');
  assert.equal(selfDeath.threat.expiresAt, BASE + DEFAULT_ADAPTER_THREAT_FRESHNESS_MS);

  const otherDeath = normalizePlayerActionEvent(makeEvent('death', { seq: 15, player: OTHER }), {
    identity: IDENTITY,
  });
  assert.ok(otherDeath?.threat !== undefined);
  assert.equal(otherDeath.threat.priority, 'medium');
  assert.equal(otherDeath.threat.relativeTo, undefined);
  assert.equal(otherDeath.threat.target.name, 'Bob');
});

void test('unknown extension events are retained by default or explicitly ignored', () => {
  const extension = makeEvent('sleeping', { seq: 21, player: OTHER, payload: { bed: true } });
  const retained = normalizePlayerActionEvent(extension, { identity: IDENTITY });
  assert.ok(retained !== null);
  assert.equal(retained.known, false);
  assert.equal(retained.category, 'extension');
  assert.equal(retained.type, 'sleeping');
  assert.equal(retained.signal.kind, 'sleeping');
  assert.equal(retained.signal.seq, 21);
  assert.deepEqual(retained.signal.payload.payload, { bed: true });
  assert.equal(retained.signal.payload.known, false);
  assert.equal(retained.ownership, undefined);
  assert.equal(retained.threat, undefined);
  assert.equal(normalizePlayerActionEvent(extension, { identity: IDENTITY, unknownEvents: 'ignore' }), null);

  // Malformed records are rejected instead of guessed.
  const badSeq = { ...makeEvent('block_placed'), seq: 0 };
  assert.equal(normalizePlayerActionEvent(badSeq, { identity: IDENTITY }), null);
  const badPlayer = { ...makeEvent('block_placed'), player: {} };
  assert.equal(normalizePlayerActionEvent(badPlayer, { identity: IDENTITY }), null);
  const badAt = { ...makeEvent('block_placed'), at: Number.NaN };
  assert.equal(normalizePlayerActionEvent(badAt, { identity: IDENTITY }), null);
  const badSource = { ...makeEvent('block_placed'), source: 'elsewhere' };
  assert.equal(normalizePlayerActionEvent(badSource as unknown as PlayerActionEvent, { identity: IDENTITY }), null);
});

void test('snapshot normalization maps present fields and never fabricates missing ones', () => {
  const minimal = makeSnapshot({ inventory: null, player: SELF });
  const normalized = normalizePlayerSnapshot(minimal, { identity: IDENTITY, scope: SCOPE });
  assert.ok(normalized !== null);
  assert.equal(normalized.key, `uuid:${SELF_UUID}`);
  assert.equal(normalized.role, 'self');
  assert.equal(normalized.observedAt, BASE);
  assert.equal(normalized.expiresAt, BASE + DEFAULT_ADAPTER_SNAPSHOT_FRESHNESS_MS);
  assert.deepEqual(normalized.scope, SCOPE);
  const payload = normalized.payload;
  assert.deepEqual(payload.position, { x: 10, y: 64, z: -5 });
  assert.equal(payload.dimension, 'minecraft:overworld');
  assert.equal(payload.health, 18);
  assert.equal('maxHealth' in payload, false);
  assert.equal(payload.food, 16);
  assert.equal(payload.saturation, 4.5);
  assert.equal(payload.xpLevel, 7);
  assert.equal(payload.inventory, null);
  assert.equal(payload.inventoryExposure, 'unavailable');
  assert.equal('offhand' in payload, false);
  assert.equal(payload.vehicle, null);
  assert.equal(payload.heldItem, null);
  assert.deepEqual(payload.armor, []);
  assert.equal(payload.timestamp.observedAt, BASE);
  assert.equal(payload.timestamp.serverTime, BASE - 5);
  assert.equal(normalized.signal.source, 'adapter-mod');
  assert.equal(normalized.signal.kind, 'player-snapshot');
  assert.equal(normalized.signal.at, BASE);
  assert.equal(normalized.signal.freshnessMs, DEFAULT_ADAPTER_SNAPSHOT_FRESHNESS_MS);
  assert.equal(normalized.signal.payload.summary, normalized.summary);
  assert.deepEqual(normalized.signal.scope, SCOPE);
  assert.match(normalized.summary, /self Helper at 10,64,-5 in minecraft:overworld/);
  assert.match(normalized.summary, /health 18, food 16, saturation 4\.5/);
  assert.match(normalized.summary, /inventory unavailable/);
  assert.doesNotMatch(normalized.summary, /listed stacks/);
  assert.doesNotMatch(normalized.summary, /maxHealth|offhand|riding/);

  assert.equal(normalizePlayerSnapshot(null, { identity: IDENTITY }), null);
  assert.equal(normalizePlayerSnapshot(undefined, { identity: IDENTITY }), null);
  const malformedHealth: unknown = { ...makeSnapshot(), health: 'many' };
  assert.equal(normalizePlayerSnapshot(malformedHealth as PlayerSnapshot, { identity: IDENTITY }), null);
  const missingPosition: unknown = { ...makeSnapshot(), position: undefined };
  assert.equal(normalizePlayerSnapshot(missingPosition as PlayerSnapshot, { identity: IDENTITY }), null);
  const badInventory: unknown = {
    ...makeSnapshot(),
    inventory: { summaryOnly: true, slots: [], usedSlots: 'many' },
  };
  assert.equal(normalizePlayerSnapshot(badInventory as PlayerSnapshot, { identity: IDENTITY }), null);
  const badTimestamp: unknown = { ...makeSnapshot(), timestamp: { observedAt: 'yesterday' } };
  assert.equal(normalizePlayerSnapshot(badTimestamp as PlayerSnapshot, { identity: IDENTITY }), null);
});

void test('snapshot normalization preserves equipment, inventory exposure and roles', () => {
  const full = makeSnapshot({
    maxHealth: 20,
    health: 20,
    offhand: { id: 'minecraft:shield', count: 1 },
    armor: [
      { slot: 'chest', id: 'minecraft:iron_chestplate', count: 1 },
      { slot: 'head', id: 'minecraft:iron_helmet', count: 1 },
    ],
    vehicle: { type: 'minecraft:oak_boat' },
    heldItem: { id: 'minecraft:iron_pickaxe', count: 1, damage: 10, maxDamage: 250 },
    inventory: { summaryOnly: true, slots: [], totalSlots: 36, usedSlots: 4, itemCount: 12 },
    timestamp: { observedAt: BASE + 250, serverTime: BASE + 200 },
  });
  const owner = normalizePlayerSnapshot(full, { identity: IDENTITY, snapshotFreshnessMs: 5000, confidence: 0.8 });
  assert.ok(owner !== null);
  assert.equal(owner.role, 'owner');
  assert.equal(owner.observedAt, BASE + 250);
  assert.equal(owner.expiresAt, BASE + 250 + 5000);
  assert.equal(owner.signal.confidence, 0.8);
  assert.equal(owner.signal.freshnessMs, 5000);
  assert.equal(owner.payload.maxHealth, 20);
  assert.equal(owner.payload.inventoryExposure, 'summary-only');
  assert.deepEqual(owner.payload.offhand, { id: 'minecraft:shield', count: 1 });
  assert.equal(owner.payload.vehicle?.type, 'minecraft:oak_boat');
  assert.equal(owner.payload.heldItem?.id, 'minecraft:iron_pickaxe');
  assert.equal(owner.payload.armor.length, 2);
  assert.equal(owner.payload.armor[0]?.slot, 'chest');
  assert.equal(owner.payload.timestamp.serverTime, BASE + 200);
  assert.equal(owner.signal.at, BASE + 250);
  assert.match(owner.summary, /owner Alice at 10,64,-5/);
  assert.match(owner.summary, /health 20\/20/);
  assert.match(owner.summary, /main hand minecraft:iron_pickaxe x1/);
  assert.match(owner.summary, /offhand minecraft:shield x1/);
  assert.match(owner.summary, /riding minecraft:oak_boat/);
  assert.match(owner.summary, /armor \[chest:minecraft:iron_chestplate,head:minecraft:iron_helmet\]/);
  assert.match(owner.summary, /summary only \(4\/36 slots used, 12 items\)/);

  const sleeping = normalizePlayerSnapshot(
    makeSnapshot({ player: { name: 'carol' }, sleeping: true, offhand: null, inventory: { summaryOnly: false, slots: [{ id: 'minecraft:dirt', count: 3 }], itemCount: 3, usedSlots: 1 } }),
    { identity: IDENTITY },
  );
  assert.ok(sleeping !== null);
  assert.equal(sleeping.role, 'other');
  assert.equal(sleeping.key, 'name:carol');
  assert.equal(sleeping.payload.offhand, null);
  assert.equal(sleeping.payload.inventoryExposure, 'detailed');
  assert.match(sleeping.summary, /other carol at /);
  assert.match(sleeping.summary, /survival, sleeping/);
  assert.match(sleeping.summary, /detailed \(1 listed stacks, 3 items\)/);
});

void test('runtime without an adapter or with an unavailable adapter does not request data', async () => {
  const clock = new FakeClock(BASE);
  const world = new WorldModel({ clock });
  const logger = new RecordingLogger();
  const none = new PassivePerceptionRuntime({ world, clock, logger });
  const r1 = await none.tick();
  assert.equal(r1.status, 'unavailable');
  assert.equal(r1.reason, 'not-configured');
  assert.equal(r1.available, false);
  assert.equal(r1.processedEvents, 0);
  assert.equal(r1.snapshotsRequested, 0);
  assert.equal(r1.signals.length, 0);
  assert.equal(r1.memoryPending, 0);
  assert.equal(logger.entries.filter((entry) => entry.level === 'error' || entry.level === 'warn').length, 0);
  assert.equal(none.start(), false);
  assert.equal(none.lastTick(), r1);

  const adapter = new FakeAdapter();
  adapter.status = { available: false, reason: 'not-configured', capabilities: [] };
  const runtime = new PassivePerceptionRuntime({ world, clock, adapter, logger, identity: IDENTITY });
  const r2 = await runtime.tick();
  assert.equal(r2.status, 'unavailable');
  assert.equal(r2.available, false);
  assert.equal(r2.reason, 'not-configured');
  assert.equal(r2.processedEvents, 0);
  assert.equal(r2.cursor, null);
  assert.equal(adapter.availabilityCalls, 1);
  assert.equal(adapter.capabilitiesCalls, 0);
  assert.equal(adapter.eventCalls.length, 0);
  assert.equal(adapter.snapshotCalls.length, 0);
  assert.equal(logger.entries.filter((entry) => entry.level === 'error' || entry.level === 'warn').length, 0);
  assert.equal(world.signals(clock.nowMs()).length, 0);
  assert.equal(world.places().length, 0);
  assert.equal(world.threats(clock.nowMs()).length, 0);
});

void test('tick advances the cursor, dedupes seqs and applies each event once', async () => {
  const clock = new FakeClock(BASE + 1000);
  const world = new WorldModel({ clock });
  const adapter = new FakeAdapter();
  const runtime = createPassivePerception({
    world,
    clock,
    adapter,
    scope: SCOPE,
    identity: IDENTITY,
    eventFreshnessMs: 60_000,
  });
  const event1 = makeEvent('block_placed', {
    seq: 1,
    at: BASE,
    player: { name: 'Alice' },
    block: { x: 2, y: 64, z: 2, id: 'minecraft:crafting_table' },
  });
  const event2 = makeEvent('crafted', {
    seq: 2,
    at: BASE + 10,
    player: SELF,
    item: { id: 'minecraft:wooden_pickaxe', count: 1 },
  });
  const event3 = makeEvent('player_joined', { seq: 3, at: BASE + 30, player: OTHER });
  let page: AdapterEventBatch = batchOf([event1, event2], 3, { epoch: 'epoch-1' });
  adapter.eventHandler = () => page;

  const firstTick = await runtime.tick();
  assert.equal(firstTick.status, 'ok');
  assert.equal(firstTick.available, true);
  assert.equal(firstTick.processedEvents, 2);
  assert.equal(firstTick.appliedSignals, 2);
  assert.equal(firstTick.duplicateEvents, 0);
  assert.equal(firstTick.cursor, 3);
  assert.equal(firstTick.previousCursor, null);
  assert.equal(firstTick.epoch, 'epoch-1');
  assert.equal(firstTick.epochReset, false);
  assert.deepEqual(adapter.eventCalls[0], { limit: 100 });
  assert.equal(runtime.cursor(), 3);
  const applied = world.signals(clock.nowMs());
  assert.equal(applied.length, 2);
  assert.equal(first(applied).source, 'adapter-mod');
  assert.equal(first(applied).seq, 1);
  assert.deepEqual(first(applied).scope, SCOPE);
  assert.deepEqual(first(firstTick.signals).scope, SCOPE);

  // Same cursor set, empty page: no new events, cursor is echoed.
  page = emptyBatch(3, { epoch: 'epoch-1' });
  const secondTick = await runtime.tick();
  assert.equal(secondTick.processedEvents, 0);
  assert.equal(secondTick.cursor, 3);
  assert.equal(secondTick.previousCursor, 3);
  assert.deepEqual(adapter.eventCalls[1], { since: 3, limit: 100 });

  // A buggy server replays seq 2 together with new seq 3: only seq 3 is new.
  page = batchOf([event2, event3], 4, { epoch: 'epoch-1' });
  const thirdTick = await runtime.tick();
  assert.equal(thirdTick.processedEvents, 1);
  assert.equal(thirdTick.duplicateEvents, 1);
  assert.equal(thirdTick.cursor, 4);
  assert.equal(thirdTick.signals.length, 1);
  assert.equal(first(thirdTick.signals).seq, 3);
  assert.equal(world.signals(clock.nowMs()).length, 3);
  assert.equal(thirdTick.truncated, false);
  assert.equal(thirdTick.hasMore, false);
});

void test('tick follows hasMore pages up to maxPagesPerTick and clamps the page limit', async () => {
  const clock = new FakeClock(BASE + 500);
  const world = new WorldModel({ clock });
  const adapter = new FakeAdapter();
  adapter.capabilities = capabilitiesWith({ maxLimit: 2 });
  const events = [1, 2, 3, 4, 5].map((seq) => makeEvent('crafted', {
    seq,
    at: BASE + seq,
    player: SELF,
    item: { id: 'minecraft:stick', count: seq },
  }));
  const pages = new Map<number, AdapterEventBatch>();
  pages.set(1, batchOf(events.slice(0, 2), 3, { hasMore: true }));
  pages.set(3, batchOf(events.slice(2, 4), 5, { hasMore: true }));
  pages.set(5, batchOf(events.slice(4), 6, { hasMore: false }));
  adapter.eventHandler = (query) => pages.get(query?.since ?? 1) ?? emptyBatch(query?.since ?? 1);
  const runtime = createPassivePerception({
    world,
    clock,
    adapter,
    identity: IDENTITY,
    eventLimit: 50,
    maxPagesPerTick: 2,
  });
  const firstTick = await runtime.tick();
  assert.equal(firstTick.status, 'ok');
  assert.equal(firstTick.processedEvents, 4);
  assert.equal(firstTick.cursor, 5);
  assert.equal(firstTick.hasMore, true);
  assert.equal(adapter.eventCalls.length, 2);
  assert.deepEqual(adapter.eventCalls[0], { limit: 2 });
  assert.deepEqual(adapter.eventCalls[1], { since: 3, limit: 2 });

  const secondTick = await runtime.tick();
  assert.equal(secondTick.processedEvents, 1);
  assert.equal(secondTick.cursor, 6);
  assert.equal(secondTick.hasMore, false);
  assert.deepEqual(adapter.eventCalls[2], { since: 5, limit: 2 });
  assert.equal(world.signals(clock.nowMs()).length, 5);
  assert.equal(first(secondTick.signals).seq, 5);
});

void test('tick resets cursor and dedupe state when the adapter epoch changes', async () => {
  const clock = new FakeClock(BASE + 5000);
  const world = new WorldModel({ clock });
  const logger = new RecordingLogger();
  const adapter = new FakeAdapter();
  const epoch1Events = [
    makeEvent('block_placed', {
      seq: 1,
      at: BASE,
      player: OWNER,
      block: { x: 1, y: 64, z: 1, id: 'minecraft:oak_planks' },
    }),
    makeEvent('block_placed', {
      seq: 2,
      at: BASE + 1,
      player: OWNER,
      block: { x: 1, y: 65, z: 1, id: 'minecraft:oak_planks' },
    }),
  ];
  const epoch2Events = [
    makeEvent('block_placed', {
      seq: 1,
      at: BASE + 4000,
      player: SELF,
      block: { x: 2, y: 64, z: 2, id: 'minecraft:chest' },
    }),
    makeEvent('player_joined', { seq: 2, at: BASE + 4010, player: OWNER }),
  ];
  adapter.capabilities = capabilitiesWith({ epoch: 'epoch-1' });
  let epoch3Calls = 0;
  adapter.eventHandler = (query) => {
    const since = query?.since ?? 1;
    if (adapter.capabilities?.eventEpoch === 'epoch-1') {
      return batchOf(epoch1Events.filter((event) => event.seq >= since), 3, {
        epoch: 'epoch-1',
        latestSeq: 2,
      });
    }
    if (adapter.capabilities?.eventEpoch === 'epoch-2') {
      return batchOf(epoch2Events.filter((event) => event.seq >= since), 3, {
        epoch: 'epoch-2',
        latestSeq: 2,
      });
    }
    epoch3Calls += 1;
    if (query?.since === undefined) {
      return batchOf(
        [makeEvent('player_joined', { seq: 1, at: BASE + 4500, player: SELF })],
        2,
        { epoch: 'epoch-3' },
      );
    }
    return emptyBatch(query.since, { epoch: 'epoch-3' });
  };
  const runtime = createPassivePerception({
    world,
    clock,
    adapter,
    identity: IDENTITY,
    eventFreshnessMs: 60_000,
  });
  const firstTick = await runtime.tick();
  assert.equal(firstTick.epoch, 'epoch-1');
  assert.equal(firstTick.cursor, 3);
  assert.equal(firstTick.processedEvents, 2);
  assert.equal(firstTick.epochReset, false);
  assert.equal(adapter.eventCalls.length, 1);

  // Server restart: capabilities epoch changes and sequences restart at 1.
  adapter.capabilities = capabilitiesWith({ epoch: 'epoch-2' });
  const secondTick = await runtime.tick();
  assert.equal(secondTick.epochReset, true);
  assert.equal(secondTick.epoch, 'epoch-2');
  assert.equal(secondTick.processedEvents, 2);
  assert.equal(secondTick.duplicateEvents, 0);
  assert.equal(secondTick.cursor, 3);
  assert.equal(adapter.eventCalls.length, 2);
  assert.deepEqual(adapter.eventCalls[1], { limit: 100 });
  assert.equal(world.signals(clock.nowMs()).length, 4);
  assert.match(first(secondTick.signals).id ?? '', /epoch-2:1$/);
  assert.equal(first(secondTick.signals).seq, 1);

  // Epoch reported only on the batch (capabilities do not advertise eventEpoch).
  adapter.capabilities = capabilitiesWith();
  const thirdTick = await runtime.tick();
  assert.equal(thirdTick.epochReset, true);
  assert.equal(thirdTick.epoch, 'epoch-3');
  assert.equal(thirdTick.processedEvents, 1);
  assert.equal(thirdTick.cursor, 2);
  assert.equal(epoch3Calls, 2);
  assert.equal(adapter.eventCalls.length, 4);
  assert.equal(world.signals(clock.nowMs()).length, 5);
  assert.match(first(thirdTick.signals).id ?? '', /epoch-3:1$/);
  assert.equal(logger.entries.filter((entry) => entry.level === 'error').length, 0);
});

void test('tick isolates adapter, batch, callback and malformed-record errors', async () => {
  const clock = new FakeClock(BASE + 1000);
  const world = new WorldModel({ clock });
  const logger = new RecordingLogger();
  const adapter = new FakeAdapter();
  adapter.availabilityError = new Error('bridge offline');
  const runtime = createPassivePerception({ world, clock, adapter, logger, identity: IDENTITY });

  const failed = await runtime.tick();
  assert.equal(failed.status, 'error');
  assert.equal(failed.available, false);
  assert.equal(failed.reason, 'adapter-error');
  assert.match(first(failed.errors), /bridge offline/);
  assert.equal(adapter.eventCalls.length, 0);
  assert.equal(adapter.snapshotCalls.length, 0);
  assert.ok(logger.entries.some((entry) => entry.level === 'error' && entry.message.includes('bridge offline')));

  adapter.availabilityError = null;
  adapter.eventHandler = () => Promise.reject(new Error('events exploded'));
  const eventFailure = await runtime.tick();
  assert.equal(eventFailure.status, 'ok');
  assert.equal(eventFailure.cursor, null);
  assert.equal(eventFailure.processedEvents, 0);
  assert.ok(eventFailure.errors.some((message) => message.includes('events exploded')));
  assert.equal(adapter.eventCalls.length, 1);

  // Next tick recovers; snapshots still work while an event read failed before.
  adapter.eventHandler = () => batchOf(
    [makeEvent('player_joined', { seq: 1, at: BASE + 900, player: OWNER })],
    2,
  );
  adapter.snapshotHandler = (player) => (player.uuid === OWNER_UUID
    ? makeSnapshot({ player: OWNER, timestamp: { observedAt: BASE + 950 } })
    : null);
  const recovered = await runtime.tick();
  assert.equal(recovered.status, 'ok');
  assert.equal(recovered.processedEvents, 1);
  assert.equal(recovered.snapshotsApplied, 1);
  assert.equal(recovered.snapshotsRequested, 3);
  assert.equal(recovered.cursor, 2);
  assert.equal(recovered.errors.length, 0);
  assert.equal(runtime.latestSnapshots().length, 1);
  assert.equal(first(runtime.latestSnapshots()).role, 'owner');

  // Invalid batch shape leaves the cursor untouched.
  adapter.eventHandler = () => ({
    schemaVersion: 1,
    source: 'adapter-mod',
    events: 'nope',
    nextSeq: 99,
  }) as unknown as AdapterEventBatch;
  const invalidBatch = await runtime.tick();
  assert.equal(invalidBatch.status, 'ok');
  assert.equal(invalidBatch.cursor, 2);
  assert.ok(invalidBatch.errors.some((message) => message.includes('invalid batch')));
  assert.equal(invalidBatch.snapshotsApplied, 1);

  // Malformed individual events are counted and skipped; valid siblings advance the cursor.
  adapter.eventHandler = () => batchOf(
    [{ ...makeEvent('block_placed'), seq: 0 }, makeEvent('crafted', { seq: 3, at: BASE + 980, player: SELF })],
    4,
  );
  const mixed = await runtime.tick();
  assert.equal(mixed.ignoredEvents, 1);
  assert.equal(mixed.processedEvents, 1);
  assert.equal(mixed.cursor, 4);

  // Capabilities failures do not abort the tick; status tokens are the fallback.
  adapter.capabilitiesError = new Error('capabilities exploded');
  const capabilityFailure = await runtime.tick();
  assert.equal(capabilityFailure.status, 'ok');
  assert.equal(capabilityFailure.cursor, 4);
  assert.ok(capabilityFailure.errors.some((message) => message.includes('capabilities exploded')));
  adapter.capabilitiesError = null;

  // Unknown events are ignored when configured.
  const ignoringAdapter = new FakeAdapter();
  ignoringAdapter.eventHandler = () => batchOf([makeEvent('sleeping', { seq: 1, at: BASE + 990 })], 2);
  const ignoredRuntime = createPassivePerception({
    world,
    clock,
    adapter: ignoringAdapter,
    identity: IDENTITY,
    unknownEvents: 'ignore',
  });
  const ignored = await ignoredRuntime.tick();
  assert.equal(ignored.ignoredEvents, 1);
  assert.equal(ignored.processedEvents, 0);
  assert.equal(ignored.cursor, 2);
});

void test('tick applies ownership evidence to places, emits memory events and applies death threats', async () => {
  const clock = new FakeClock(BASE + 2000);
  const world = new WorldModel({ clock });
  const logger = new RecordingLogger();
  const adapter = new FakeAdapter();
  const home = placeFromFeature({
    feature: {
      id: 'feature:home',
      kind: 'building',
      label: 'Home',
      bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 80, z: 10 } },
      anchor: { x: 5, y: 64, z: 5 },
      confidence: 0.8,
      attributes: {},
    },
    id: 'home',
    nowMs: BASE,
  });
  const farm = placeFromFeature({
    feature: {
      id: 'feature:farm',
      kind: 'crop_field',
      label: 'Farm',
      bounds: { min: { x: 20, y: 60, z: 0 }, max: { x: 30, y: 70, z: 10 } },
      anchor: { x: 25, y: 64, z: 5 },
      confidence: 0.7,
      attributes: {},
    },
    id: 'farm',
    nowMs: BASE,
  });
  world.upsertPlace(home);
  world.upsertPlace(farm);
  const sink = new RecordingMemorySink();
  const page = [
    makeEvent('block_placed', {
      seq: 1,
      at: BASE + 1000,
      player: OWNER,
      block: { x: 3, y: 64, z: 3, id: 'minecraft:furnace' },
      payload: { face: 'top' },
    }),
    makeEvent('block_placed', {
      seq: 2,
      at: BASE + 1010,
      player: SELF,
      block: { x: 22, y: 64, z: 3, id: 'minecraft:wheat_seeds' },
    }),
    makeEvent('block_placed', {
      seq: 3,
      at: BASE + 1020,
      player: OTHER,
      block: { x: 5, y: 65, z: 5, id: 'minecraft:dirt' },
    }),
    makeEvent('death', {
      seq: 4,
      at: BASE + 1030,
      player: OWNER,
      position: { x: 4, y: 64, z: 4 },
    }),
    makeEvent('item_used', {
      seq: 5,
      at: BASE + 1040,
      player: OWNER,
      item: { id: 'minecraft:bread', count: 1 },
    }),
    makeEvent('block_placed', {
      seq: 6,
      at: BASE + 1050,
      player: SELF,
      block: { x: 6, y: 64, z: 6, id: 'minecraft:torch' },
    }),
  ];
  adapter.capabilities = capabilitiesWith({ epoch: 'e1' });
  adapter.eventHandler = () => batchOf(page, 7, { epoch: 'e1' });
  adapter.snapshotHandler = (player) => (player.uuid === OWNER_UUID
    ? makeSnapshot({ player: OWNER, timestamp: { observedAt: BASE + 1500 } })
    : null);
  const runtime = createPassivePerception({
    world,
    clock,
    adapter,
    logger,
    identity: IDENTITY,
    scope: SCOPE,
    memory: sink,
    eventFreshnessMs: 60_000,
    snapshotFreshnessMs: 60_000,
  });
  const result = await runtime.tick();
  assert.equal(result.status, 'ok');
  assert.equal(result.processedEvents, 6);
  assert.equal(result.appliedSignals, 7);
  assert.equal(result.snapshotsRequested, 3);
  assert.equal(result.snapshotsApplied, 1);
  assert.equal(result.ownershipEvidence, 4);
  assert.equal(result.ownershipApplied, 4);
  assert.equal(result.unmappedEvidence, 0);
  assert.deepEqual(result.updatedPlaces, ['home', 'farm']);
  assert.equal(result.threatsApplied, 1);
  assert.equal(result.threatsRejected, 0);
  assert.equal(result.signals.length, 7);
  assert.equal(result.errors.length, 0);
  assert.equal(result.memoryPending, 0);
  assert.equal(result.memoryEvents.length, 8);
  assert.equal(sink.written.length, 8);
  assert.equal(runtime.pendingMemoryCount(), 0);

  const threat = first(result.threats);
  assert.equal(threat.kind, 'player-death');
  assert.equal(threat.priority, 'high');
  assert.equal(threat.relativeTo, 'owner');
  assert.deepEqual(threat.scope, SCOPE);

  const homeAfter = world.getPlace('home');
  assert.ok(homeAfter !== undefined);
  assert.equal(homeAfter.affiliation, 'shared');
  assert.equal(homeAfter.ownerRef, OWNER_UUID);
  assert.equal(homeAfter.evidence.length, 3);
  const farmAfter = world.getPlace('farm');
  assert.ok(farmAfter !== undefined);
  assert.equal(farmAfter.affiliation, 'self');
  assert.equal(farmAfter.ownerRef, undefined);
  assert.equal(farmAfter.evidence.length, 1);
  assert.equal(farmAfter.evidence[0]?.action, 'place');
  assert.equal(first(farmAfter.evidence).scope?.serverKey, 'local');

  assert.equal(world.threats(clock.nowMs()).length, 1);
  assert.equal(world.signals(clock.nowMs()).length, 7);
  const memoryTypes = result.memoryEvents.map((event) => event.type);
  assert.equal(memoryTypes.filter((type) => type === 'ownership-evidence').length, 4);
  assert.equal(memoryTypes.filter((type) => type === 'place-ownership-changed').length, 3);
  assert.equal(memoryTypes.filter((type) => type === 'death').length, 1);
  const homeOwnerChange = result.memoryEvents.find((event) => event.type === 'place-ownership-changed' && event.placeIds?.[0] === 'home');
  assert.ok(homeOwnerChange !== undefined);
  assert.match(homeOwnerChange.summary, /place home \(Home\) affiliation discovered -> owner/);
  assert.equal(homeOwnerChange.signal.source, 'adapter-mod');
  const memoryIds = new Set(result.memoryEvents.map((event) => event.id));
  assert.equal(memoryIds.size, 8);
  const placedEvent = result.memoryEvents.find((event) => event.type === 'ownership-evidence' && event.seq === 1);
  assert.ok(placedEvent !== undefined);
  assert.deepEqual(placedEvent.placeIds, ['home']);
  assert.equal(placedEvent.ownership?.blockName, 'minecraft:furnace');

  const snapshots = runtime.latestSnapshots();
  assert.equal(snapshots.length, 1);
  assert.equal(first(snapshots).role, 'owner');
  assert.equal(first(snapshots).expiresAt, BASE + 1500 + 60_000);

  // Runtime can serve as the snapshot source of a ContextBroker.
  const broker = createContextBroker({ clock, world, snapshots: runtime });
  const packet = await broker.build({ audience: 'worker' });
  const kinds = packet.items.map((item) => item.kind);
  assert.ok(kinds.includes('owner'));
  assert.ok(kinds.includes('threat'));
  assert.ok(kinds.includes('place'));
  assert.ok(kinds.includes('signal'));
  assert.ok(!kinds.includes('self'));
});

void test('memory sink failures retain pending events and drain works without a sink', async () => {
  const clock = new FakeClock(BASE + 1000);
  const world = new WorldModel({ clock });
  const logger = new RecordingLogger();
  const adapter = new FakeAdapter();
  const sink = new RecordingMemorySink();
  sink.failNext = true;
  adapter.eventHandler = () => batchOf(
    [makeEvent('player_joined', { seq: 1, at: BASE + 100, player: OWNER })],
    2,
  );
  const runtime = createPassivePerception({
    world,
    clock,
    adapter,
    logger,
    identity: IDENTITY,
    memory: sink,
    onTick: () => {
      throw new Error('tick callback boom');
    },
  });
  const firstTick = await runtime.tick();
  assert.equal(firstTick.memoryEvents.length, 1);
  assert.equal(firstTick.memoryPending, 1);
  assert.ok(firstTick.errors.some((message) => message.includes('disk full')));
  assert.equal(sink.written.length, 0);
  assert.equal(runtime.pendingMemoryCount(), 1);
  assert.ok(logger.entries.some((entry) => entry.level === 'warn' && entry.message.includes('tick callback boom')));

  const secondTick = await runtime.tick();
  assert.equal(secondTick.memoryPending, 0);
  assert.equal(secondTick.errors.length, 0);
  assert.equal(sink.written.length, 1);
  assert.equal(first(sink.written).type, 'player-joined');
  assert.equal(runtime.pendingMemoryCount(), 0);

  // Without a sink, significant events stay queued for the host to drain.
  const queueAdapter = new FakeAdapter();
  queueAdapter.eventHandler = () => batchOf(
    [
      makeEvent('player_left', { seq: 1, at: BASE + 200, player: OWNER }),
      makeEvent('block_broken', {
        seq: 2,
        at: BASE + 210,
        player: OWNER,
        block: { x: 1, y: 2, z: 3, id: 'minecraft:dirt' },
      }),
      makeEvent('item_used', {
        seq: 3,
        at: BASE + 220,
        player: OWNER,
        item: { id: 'minecraft:bread', count: 1 },
      }),
    ],
    4,
  );
  const queueRuntime = createPassivePerception({ world, clock, adapter: queueAdapter, identity: IDENTITY });
  const queued = await queueRuntime.tick();
  assert.equal(queued.processedEvents, 3);
  assert.equal(queued.memoryEvents.length, 2);
  assert.equal(queued.memoryPending, 2);
  assert.equal(queued.unmappedEvidence, 1);
  assert.equal(queueRuntime.pendingMemoryCount(), 2);
  const drained = queueRuntime.drainPendingMemory(1);
  assert.equal(drained.length, 1);
  assert.equal(first(drained).type, 'player-left');
  assert.equal(queueRuntime.pendingMemoryCount(), 1);
  const remaining = queueRuntime.drainPendingMemory();
  assert.equal(remaining.length, 1);
  assert.equal(first(remaining).type, 'ownership-evidence');
  assert.equal(first(remaining).ownership?.action, 'break');
  assert.equal(queueRuntime.pendingMemoryCount(), 0);
  assert.deepEqual(queueRuntime.drainPendingMemory(), []);
});

void test('ownership mapping honours custom resolvers, reports unmapped evidence and isolates callbacks', async () => {
  const clock = new FakeClock(BASE + 1000);
  const world = new WorldModel({ clock });
  const shed = placeFromFeature({
    feature: {
      id: 'f1',
      kind: 'building',
      label: 'Shed',
      bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 80, z: 10 } },
      anchor: { x: 5, y: 64, z: 5 },
      confidence: 0.8,
      attributes: {},
    },
    id: 'shed',
    nowMs: BASE,
  });
  world.upsertPlace(shed);
  const adapter = new FakeAdapter();
  adapter.eventHandler = () => batchOf(
    [makeEvent('block_placed', {
      seq: 1,
      at: BASE + 500,
      player: OWNER,
      block: { x: 50, y: 64, z: 50, id: 'minecraft:furnace' },
    })],
    2,
  );
  const unmappedRuntime = createPassivePerception({ world, clock, adapter, identity: IDENTITY });
  const unmapped = await unmappedRuntime.tick();
  assert.equal(unmapped.ownershipEvidence, 1);
  assert.equal(unmapped.unmappedEvidence, 1);
  assert.equal(unmapped.ownershipApplied, 0);
  assert.equal(unmapped.updatedPlaces.length, 0);
  assert.equal(world.getPlace('shed')?.affiliation, 'discovered');

  const routedAdapter = new FakeAdapter();
  routedAdapter.eventHandler = () => batchOf(
    [makeEvent('block_placed', {
      seq: 1,
      at: BASE + 600,
      player: OWNER,
      block: { x: 50, y: 64, z: 50, id: 'minecraft:furnace' },
    })],
    2,
  );
  const routed: { evidence: OwnershipEvidence; placeIds: readonly string[] }[] = [];
  const routedRuntime = createPassivePerception({
    world,
    clock,
    adapter: routedAdapter,
    identity: IDENTITY,
    resolvePlaceIds: (evidence, places) => (evidence.position?.x === 50 ? places.map((item) => item.id) : []),
    onOwnershipEvidence: (evidence, placeIds) => {
      routed.push({ evidence, placeIds });
      throw new Error('callback boom');
    },
  });
  const applied = await routedRuntime.tick();
  assert.equal(applied.status, 'ok');
  assert.equal(applied.ownershipApplied, 1);
  assert.equal(applied.unmappedEvidence, 0);
  assert.deepEqual(applied.updatedPlaces, ['shed']);
  assert.ok(applied.errors.some((message) => message.includes('callback boom')));
  assert.equal(routed.length, 1);
  assert.equal(first(routed).placeIds[0], 'shed');
  assert.equal(first(routed).evidence.actorRole, 'owner');
  assert.equal(world.getPlace('shed')?.affiliation, 'owner');
});

void test('threat sources and direct threat facts are applied to the world model', async () => {
  const clock = new FakeClock(BASE + 1000);
  const world = new WorldModel({ clock });
  const adapter = new FakeAdapter();
  adapter.capabilities = capabilitiesWith({ events: false, snapshots: false });
  const threat: ThreatSignal = {
    id: 'hostile:1',
    kind: 'hostile-entity',
    priority: 'critical',
    target: { name: 'zombie', category: 'hostile' },
    position: { x: 5, y: 64, z: 5 },
    distance: 4,
    relativeTo: 'self',
    confidence: 0.9,
    observedAt: BASE + 500,
    expiresAt: BASE + 10_000,
    source: 'protocol-observed',
  };
  const runtime = createPassivePerception({
    world,
    clock,
    adapter,
    threatSource: { readThreats: () => [threat] },
    identity: IDENTITY,
  });
  const result = await runtime.tick();
  assert.equal(result.status, 'ok');
  assert.equal(result.threatsApplied, 1);
  assert.equal(result.threatsRejected, 0);
  assert.equal(result.threats.length, 1);
  assert.equal(adapter.eventCalls.length, 0);
  assert.equal(adapter.snapshotCalls.length, 0);
  assert.equal(world.threats(clock.nowMs()).length, 1);

  const direct = runtime.applyThreats([
    { ...threat, id: 'hazard:2', kind: 'hazard-block', target: { name: 'lava' }, priority: 'high' },
    { ...threat, id: 'expired', observedAt: BASE, expiresAt: BASE + 10, priority: 'low' },
  ]);
  assert.equal(direct.applied, 1);
  assert.equal(direct.rejected, 1);
  assert.equal(direct.threats.length, 1);
  assert.equal(world.threats(clock.nowMs()).length, 2);

  // Unsupported capabilities mean no event/snapshot requests at all.
  adapter.capabilities = capabilitiesWith({ events: false, snapshots: false });
  const noCaps = await runtime.tick();
  assert.equal(noCaps.status, 'ok');
  assert.equal(adapter.eventCalls.length, 0);
  assert.equal(adapter.snapshotCalls.length, 0);
});

void test('start/stop uses the injected scheduler and concurrent ticks are serialized', async () => {
  const clock = new FakeClock(BASE + 1000);
  const world = new WorldModel({ clock });
  const adapter = new FakeAdapter();
  let callCount = 0;
  adapter.eventHandler = (query) => {
    const since = query?.since ?? 1;
    callCount += 1;
    return batchOf(
      [makeEvent('crafted', {
        seq: since,
        at: BASE + callCount,
        player: SELF,
        item: { id: 'minecraft:stick', count: 1 },
      })],
      since + 1,
    );
  };
  const scheduler = new FakeScheduler();
  const runtime = createPassivePerception({
    world,
    clock,
    adapter,
    identity: IDENTITY,
    scheduler,
    intervalMs: 250,
  });
  assert.equal(runtime.isRunning(), false);
  assert.equal(runtime.start(), true);
  assert.equal(runtime.start(), true);
  assert.equal(runtime.isRunning(), true);
  assert.equal(scheduler.registrations.length, 1);
  const registration = first(scheduler.registrations);
  assert.equal(registration.intervalMs, 250);
  registration.callback();
  // Our awaited tick queues behind the scheduled tick.
  const second = await runtime.tick();
  assert.equal(runtime.lastTick(), second);
  assert.equal(adapter.eventCalls.length, 2);
  assert.equal(second.processedEvents, 1);
  assert.equal(second.cursor, 3);
  assert.equal(second.previousCursor, 2);
  assert.equal(world.signals(clock.nowMs()).length, 2);
  assert.equal(runtime.stop(), true);
  assert.equal(runtime.isRunning(), false);
  assert.equal(registration.cancelled, true);
  assert.equal(runtime.stop(), false);

  // No adapter/threat source family -> cannot start, no registration.
  const none = new PassivePerceptionRuntime({ world, clock, scheduler });
  assert.equal(none.start(), false);
  assert.equal(scheduler.registrations.length, 1);
  // No scheduler -> tick-driven only.
  const tickOnly = createPassivePerception({ world, clock, adapter: new FakeAdapter(), identity: IDENTITY });
  assert.equal(tickOnly.start(), false);
});

interface SeedResult {
  readonly world: WorldModel;
  readonly selfSnapshot: NormalizedSnapshot;
  readonly ownerSnapshot: NormalizedSnapshot;
}

function seedBrokerWorld(clock: FakeClock): SeedResult {
  const world = new WorldModel({ clock });
  const now = clock.nowMs();
  const selfSnapshot = requireSnapshot(normalizePlayerSnapshot(
    makeSnapshot({ player: SELF, health: 20, food: 18, timestamp: { observedAt: now } }),
    { identity: IDENTITY, scope: SCOPE },
  ));
  const ownerSnapshot = requireSnapshot(normalizePlayerSnapshot(
    makeSnapshot({ player: OWNER, health: 14, food: 12, timestamp: { observedAt: now } }),
    { identity: IDENTITY, scope: SCOPE },
  ));
  world.applySignal(selfSnapshot.signal);
  world.applySignal(ownerSnapshot.signal);
  world.observeThreat({
    id: 'zombie-near',
    kind: 'hostile-entity',
    priority: 'critical',
    target: { name: 'zombie', category: 'hostile' },
    position: { x: 3, y: 64, z: 3 },
    distance: 3,
    relativeTo: 'self',
    confidence: 0.9,
    observedAt: now,
    expiresAt: now + 60_000,
    source: 'protocol-observed',
    scope: SCOPE,
  });
  world.observeThreat({
    id: 'lava-far',
    kind: 'hazard-block',
    priority: 'low',
    target: { name: 'lava' },
    confidence: 0.6,
    observedAt: now,
    expiresAt: now + 60_000,
    source: 'protocol-observed',
  });
  const homeEvidence: OwnershipEvidence = {
    id: 'ev-home',
    at: now - 1000,
    source: 'adapter-mod',
    action: 'place',
    actorRole: 'owner',
    actorRef: OWNER_UUID,
    affiliation: 'owner',
    confidence: 0.95,
    position: { x: 4, y: 64, z: 4 },
  };
  const home = placeFromFeature({
    feature: {
      id: 'feature:home',
      kind: 'building',
      label: 'Home',
      bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 80, z: 10 } },
      anchor: { x: 5, y: 64, z: 5 },
      confidence: 0.9,
      attributes: {},
    },
    id: 'home',
    nowMs: now - 5000,
    evidence: [homeEvidence],
  });
  world.upsertPlace(home);
  const ruin = placeFromFeature({
    feature: {
      id: 'feature:ruin',
      kind: 'other',
      label: 'Ruins',
      bounds: { min: { x: 100, y: 60, z: 100 }, max: { x: 110, y: 70, z: 110 } },
      anchor: { x: 105, y: 64, z: 105 },
      confidence: 0.5,
      attributes: {},
    },
    id: 'ruin',
    nowMs: now - 100,
  });
  world.upsertPlace(ruin);
  world.applySignal({
    id: 'sig:1',
    kind: 'block_placed',
    source: 'adapter-mod',
    at: now - 500,
    seq: 1,
    confidence: 0.95,
    freshnessMs: 60_000,
    payload: { summary: 'owner(Alice) placed minecraft:furnace at 4,64,4' },
    scope: SCOPE,
  });
  return { world, selfSnapshot, ownerSnapshot };
}

void test('ContextBroker assembles builtin providers, memory hints and orders by priority', async () => {
  const clock = new FakeClock(BASE + 10_000);
  const logger = new RecordingLogger();
  const { world, selfSnapshot, ownerSnapshot } = seedBrokerWorld(clock);
  const memoryProvider: ContextProvider = {
    id: 'memory.hints',
    name: 'MemoryHints',
    audiences: ['chat', 'worker', 'plugin'],
    provide: () => [{
      id: 'hint:1',
      kind: 'memory-hint',
      summary: 'home has a furnace',
      priority: 60,
      provenance: { source: 'memory', confidence: 0.8, observedAt: clock.nowMs() },
    }],
  };
  const broker = createContextBroker({
    clock,
    logger,
    world,
    snapshots: [selfSnapshot, ownerSnapshot],
    memoryHints: [memoryProvider],
  });
  assert.deepEqual(broker.providerIds(), [
    BUILTIN_CONTEXT_PROVIDER_IDS.self,
    BUILTIN_CONTEXT_PROVIDER_IDS.owner,
    BUILTIN_CONTEXT_PROVIDER_IDS.threats,
    BUILTIN_CONTEXT_PROVIDER_IDS.places,
    BUILTIN_CONTEXT_PROVIDER_IDS.recentSignals,
    'memory.hints',
  ]);
  const packet = await broker.build({
    audience: 'worker',
    scope: SCOPE,
    query: 'what changed?',
    budget: { maxItems: 20, maxChars: 2000 },
  });
  assert.equal(packet.audience, 'worker');
  assert.deepEqual(packet.scope, SCOPE);
  assert.equal(packet.generatedAt, clock.nowMs());
  assert.equal(packet.truncated, false);
  const packetBudget = packet.budget;
  assert.ok(packetBudget !== undefined);
  assert.equal(packetBudget.usedItems, packet.items.length);
  assert.equal(packetBudget.usedChars, packet.items.reduce((sum, item) => sum + estimateContextItemChars(item), 0));
  assert.ok(first(packet.items).summary.length > 0);
  assert.deepEqual(packet.items.slice(0, 3).map((item) => item.kind), ['threat', 'self', 'owner']);
  assert.equal(first(packet.items).id, 'threat:zombie-near');
  const kinds = packet.items.map((item) => item.kind);
  assert.ok(kinds.includes('place'));
  assert.ok(kinds.includes('signal'));
  assert.ok(kinds.includes('memory-hint'));
  // 2 threats + self + owner + 2 places + 3 signals (2 snapshots + 1 event) + 1 hint
  assert.equal(packet.items.length, 10);
  for (const item of packet.items) {
    assert.equal(typeof item.provenance.source, 'string');
    assert.ok(Number.isFinite(item.provenance.confidence));
    assert.ok(Number.isFinite(item.provenance.observedAt));
  }
  const ownerItem = packet.items.find((item) => item.kind === 'owner');
  assert.ok(ownerItem !== undefined);
  assert.equal(ownerItem.provenance.source, 'adapter-mod');
  assert.match(ownerItem.summary, /health 14, food 12/);
  const homeItem = packet.items.find((item) => item.id === 'place:home');
  assert.ok(homeItem !== undefined);
  assert.match(homeItem.summary, /place building "Home" \(owner\) at 5,64,5/);
  assert.equal(homeItem.provenance.source, 'adapter-mod');
  const metadata = packet.metadata ?? {};
  assert.equal(metadata['candidateItems'], 10);
  assert.deepEqual(metadata['failedProviders'], []);
  const recorded = metadata['providers'];
  assert.ok(Array.isArray(recorded));
  assert.ok(recorded.includes('memory.hints'));
  assert.equal(logger.entries.filter((entry) => entry.level === 'warn' || entry.level === 'error').length, 0);
});

void test('ContextBroker restricts reflex to threats and trims by item and char budgets', async () => {
  const clock = new FakeClock(BASE + 10_000);
  const { world, selfSnapshot, ownerSnapshot } = seedBrokerWorld(clock);
  const broker = new ContextBroker({ clock, world, snapshots: [selfSnapshot, ownerSnapshot] });

  const reflex = await broker.build({ audience: 'reflex' });
  assert.deepEqual(reflex.items.map((item) => item.kind), ['threat', 'threat']);
  assert.equal(first(reflex.items).id, 'threat:zombie-near');
  const reflexBudget = reflex.budget;
  assert.ok(reflexBudget !== undefined);
  assert.equal(reflexBudget.maxItems, DEFAULT_AUDIENCE_BUDGETS.reflex.maxItems);
  assert.equal(reflexBudget.maxChars, DEFAULT_AUDIENCE_BUDGETS.reflex.maxChars);

  const chatDefaults = await broker.build({ audience: 'chat' });
  const chatBudget = chatDefaults.budget;
  assert.ok(chatBudget !== undefined);
  assert.equal(chatBudget.maxItems, 8);
  assert.equal(chatBudget.maxChars, 800);
  assert.ok(chatDefaults.items.length > 0 && chatDefaults.items.length < 10);
  assert.equal(chatBudget.usedItems, chatDefaults.items.length);
  assert.ok((chatBudget.usedChars ?? Number.POSITIVE_INFINITY) <= 800);
  assert.equal(chatDefaults.truncated, true);

  const trimmed = await broker.build({ audience: 'chat', budget: { maxItems: 2 } });
  assert.equal(trimmed.items.length, 2);
  assert.equal(trimmed.truncated, true);
  const trimmedBudget = trimmed.budget;
  assert.ok(trimmedBudget !== undefined);
  assert.equal(trimmedBudget.usedItems, 2);
  assert.equal(trimmedBudget.truncated, true);
  assert.ok((trimmedBudget.droppedKinds?.length ?? 0) > 0);
  assert.deepEqual(trimmed.items.map((item) => item.kind), ['threat', 'self']);

  const unlimited = await broker.build({ audience: 'chat', budget: { maxItems: 100, maxChars: 100_000 } });
  assert.equal(unlimited.items.length, 9);
  assert.equal(unlimited.truncated, false);
  const firstCandidate = first(unlimited.items);
  const secondCandidate = first(unlimited.items, 1);
  const charBudget = estimateContextItemChars(firstCandidate) + estimateContextItemChars(secondCandidate);
  const trimmedChars = await broker.build({ audience: 'chat', budget: { maxChars: charBudget } });
  assert.equal(trimmedChars.items.length, 2);
  const trimmedCharsBudget = trimmedChars.budget;
  assert.ok(trimmedCharsBudget !== undefined);
  assert.equal(trimmedCharsBudget.usedChars, charBudget);
  assert.equal(trimmedChars.truncated, true);
  assert.ok(trimmedCharsBudget.droppedKinds?.includes('owner') === true);
  assert.deepEqual(trimmedChars.items.map((item) => item.kind), [firstCandidate.kind, secondCandidate.kind]);

  // Zero budget yields an empty, explicitly truncated packet.
  const zero = await broker.build({ audience: 'worker', budget: { maxItems: 0, maxChars: 0 } });
  const zeroBudget = zero.budget;
  assert.ok(zeroBudget !== undefined);
  assert.equal(zero.items.length, 0);
  assert.equal(zero.truncated, true);
  assert.equal(zeroBudget.usedItems, 0);
  assert.equal(zeroBudget.usedChars, 0);
});

void test('ContextBroker filters providers by audience, forwards query/scope and supports registration', async () => {
  const clock = new FakeClock(BASE + 1000);
  const captured: ContextProviderQuery[] = [];
  const pluginOnly: ContextProvider = {
    id: 'plugin.only',
    audiences: ['plugin'],
    provide(query): readonly ContextItem[] {
      captured.push(query);
      return [{
        id: 'p1',
        kind: 'plugin',
        summary: 'plugin only',
        provenance: { source: 'test', confidence: 1, observedAt: BASE },
      }];
    },
  };
  const allAudiences: ContextProvider = {
    id: 'all',
    provide(query): readonly ContextItem[] {
      captured.push(query);
      return [{
        id: 'a1',
        kind: 'echo',
        summary: `echo ${query.query ?? ''} ${query.audience}`,
        priority: 1,
        provenance: { source: 'test', confidence: 0.5, observedAt: BASE },
      }];
    },
  };
  const broker = createContextBroker({
    clock,
    providers: [pluginOnly, allAudiences],
    defaultBudget: { maxItems: 5, maxChars: 100 },
    audienceBudgets: { chat: { maxChars: 50 } },
  });
  const chat = await broker.build({ audience: 'chat', query: 'find home', scope: SCOPE });
  assert.equal(chat.items.length, 1);
  assert.equal(first(chat.items).kind, 'echo');
  assert.equal(first(chat.items).summary, 'echo find home chat');
  const chatBudget = chat.budget;
  assert.ok(chatBudget !== undefined);
  assert.equal(chatBudget.maxItems, 5);
  assert.equal(chatBudget.maxChars, 50);
  assert.deepEqual(chat.scope, SCOPE);
  assert.equal(captured.filter((query) => query.audience === 'chat').length, 1);
  const chatQuery = captured.find((query) => query.audience === 'chat');
  assert.ok(chatQuery !== undefined);
  assert.equal(chatQuery.query, 'find home');
  assert.deepEqual(chatQuery.scope, SCOPE);
  assert.deepEqual(chatQuery.budget, { maxItems: 5, maxChars: 50 });

  const plugin = await broker.build({ audience: 'plugin' });
  assert.equal(plugin.items.length, 2);
  const pluginBudget = plugin.budget;
  assert.ok(pluginBudget !== undefined);
  assert.equal(pluginBudget.maxItems, 5);
  assert.equal(pluginBudget.maxChars, 100);
  assert.equal(captured.filter((query) => query.audience === 'plugin').length, 2);

  const onlyAll = await broker.build({ audience: 'plugin', providerIds: ['all'] });
  assert.equal(onlyAll.items.length, 1);
  assert.equal(first(onlyAll.items).kind, 'echo');

  assert.throws(() => {
    broker.register(allAudiences);
  }, /already registered/);
  const dispose = broker.register({ id: 'temp', provide: () => [] });
  assert.equal(broker.has('temp'), true);
  dispose();
  dispose();
  assert.equal(broker.has('temp'), false);
  assert.equal(broker.unregister('missing'), false);
  assert.equal(broker.providerIds().length, 2);
});

void test('ContextBroker isolates throwing, rejecting, malformed and invalid providers', async () => {
  const clock = new FakeClock(BASE + 1000);
  const logger = new RecordingLogger();
  const good: ContextProvider = {
    id: 'good',
    provide: () => [{
      id: 'g1',
      kind: 'good',
      summary: 'still here',
      priority: 10,
      provenance: { source: 'test', confidence: 1, observedAt: BASE },
    }],
  };
  const throwing: ContextProvider = {
    id: 'throwing',
    provide: () => {
      throw new Error('sync boom');
    },
  };
  const rejecting: ContextProvider = {
    id: 'rejecting',
    provide: () => Promise.reject(new Error('async boom')),
  };
  const malformed: ContextProvider = {
    id: 'malformed',
    provide: () => 'not-an-array' as unknown as readonly ContextItem[],
  };
  const badItems: ContextProvider = {
    id: 'bad-items',
    provide: () => [
      { id: 'b1', kind: 'bad', summary: 'missing provenance' } as unknown as ContextItem,
      {
        id: 'b2',
        kind: 'bad',
        summary: 'bad priority',
        priority: Number.NaN,
        provenance: { source: 'test', confidence: 1, observedAt: BASE },
      },
      {
        id: 'ok',
        kind: 'ok-item',
        summary: 'valid sibling',
        priority: 5,
        provenance: { source: 'test', confidence: 1, observedAt: BASE },
      },
    ],
  };
  const broker = createContextBroker({
    clock,
    logger,
    providers: [good, throwing, rejecting, malformed, badItems],
  });
  const packet = await broker.build({ audience: 'worker' });
  assert.deepEqual(packet.items.map((item) => item.kind), ['good', 'ok-item']);
  assert.equal(packet.truncated, false);
  const metadata = packet.metadata ?? {};
  const failed = metadata['failedProviders'];
  assert.ok(Array.isArray(failed));
  assert.equal(failed.length, 4);
  const failedText = JSON.stringify(failed);
  assert.match(failedText, /throwing/);
  assert.match(failedText, /sync boom/);
  assert.match(failedText, /rejecting/);
  assert.match(failedText, /async boom/);
  assert.match(failedText, /malformed/);
  assert.match(failedText, /non-array/);
  assert.match(failedText, /bad-items/);
  assert.match(failedText, /malformed item/);
  assert.deepEqual(metadata['providers'], ['good', 'bad-items']);
  assert.equal(logger.entries.filter((entry) => entry.level === 'warn').length, 4);
});

void test('ContextBroker fabricates nothing without data and drops expired items', async () => {
  const clock = new FakeClock(BASE + 100_000);
  const emptyBroker = createContextBroker({ clock });
  const empty = await emptyBroker.build({ audience: 'worker' });
  const emptyBudget = empty.budget;
  assert.ok(emptyBudget !== undefined);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.truncated, false);
  assert.equal(emptyBudget.usedItems, 0);
  assert.equal(emptyBudget.usedChars, 0);
  assert.deepEqual(empty.metadata?.['providers'], []);
  assert.deepEqual(emptyBroker.providerIds(), []);
  assert.equal(emptyBroker.has(BUILTIN_CONTEXT_PROVIDER_IDS.threats), false);

  const world = new WorldModel({ clock });
  const emptyWorldBroker = createContextBroker({ clock, world });
  const emptyWorld = await emptyWorldBroker.build({ audience: 'worker' });
  assert.deepEqual(emptyWorld.items, []);
  assert.equal(emptyWorld.truncated, false);
  const emptyWorldMeta = emptyWorld.metadata ?? {};
  assert.deepEqual(emptyWorldMeta['providers'], [
    BUILTIN_CONTEXT_PROVIDER_IDS.threats,
    BUILTIN_CONTEXT_PROVIDER_IDS.places,
    BUILTIN_CONTEXT_PROVIDER_IDS.recentSignals,
  ]);
  assert.equal(emptyWorldMeta['candidateItems'], 0);

  const staleSnapshot = requireSnapshot(normalizePlayerSnapshot(
    makeSnapshot({ player: OWNER, timestamp: { observedAt: BASE - 60_000 } }),
    { identity: IDENTITY, scope: SCOPE },
  ));
  assert.equal(staleSnapshot.expiresAt, BASE - 60_000 + DEFAULT_ADAPTER_SNAPSHOT_FRESHNESS_MS);
  const providers = createPerceptionContextProviders({ snapshots: [staleSnapshot], world });
  assert.equal(providers.length, 5);
  const withWorldBroker = createContextBroker({ clock, world, snapshots: [staleSnapshot] });
  const noData = await withWorldBroker.build({ audience: 'worker' });
  assert.deepEqual(noData.items, []);
  const noDataMeta = noData.metadata ?? {};
  assert.equal(noDataMeta['candidateItems'], 0);
  assert.deepEqual(noDataMeta['providers'], providers.map((provider) => provider.id));

  const expiredItemProvider: ContextProvider = {
    id: 'expired',
    provide: () => [{
      id: 'old',
      kind: 'expired-kind',
      summary: 'too old',
      priority: 999,
      provenance: { source: 'test', confidence: 1, observedAt: BASE - 1000, expiresAt: BASE - 500 },
    }],
  };
  const staleClock = new FakeClock(BASE);
  const broker = createContextBroker({
    clock: staleClock,
    world,
    snapshots: [staleSnapshot],
    providers: [expiredItemProvider],
  });
  const packet = await broker.build({ audience: 'worker' });
  assert.deepEqual(packet.items, []);
  assert.equal(packet.truncated, false);
  const packetMeta = packet.metadata ?? {};
  assert.equal(packetMeta['expiredItemsRemoved'], 1);
  assert.equal(packetMeta['candidateItems'], 1);
  const failed = packetMeta['failedProviders'];
  assert.ok(Array.isArray(failed));
  assert.equal(failed.length, 0);
});
