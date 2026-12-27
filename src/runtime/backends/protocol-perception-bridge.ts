/**
 * Protocol perception bridge: polls protocol-level backend observations into
 * the session `WorldModel` and exposes a protocol-self context provider.
 *
 * The bridge is session-scoped and purely additive:
 *  - it consumes only the narrow `SessionBackendAdapter.world` observation
 *    methods (`observeState` / `readBlockSamples`) and the optional raw
 *    backend `observe`/`entities` entry points for nearby hostile entities;
 *  - every failure is isolated (logged, recorded in stats, surfaced as a
 *    structured tick result) and never rejects out of a tick;
 *  - all timing is injected (`clock` + `scheduler`); the default scheduler is
 *    an unref'ed `setInterval` and stop/dispose cancels every handle;
 *  - it does not implement reflexes, idle behavior or event push — those
 *    layers can consume the resulting `WorldModel` facts when they are wired.
 */
import type { ActionContext, ClockPort, LoggerPort, SessionIdentity } from '../../ports/index.ts';
import { isHostileEntityName } from '../../modules/knowledge/index.ts';
import type {
  BlockProperties,
  BlockPropertyValue,
  BlockSample,
  ContextItem,
  ContextProvider,
  ContextProviderQuery,
  ThreatSignal,
  Vec3,
  WorldModel,
  WorldSignal,
  WorldSignalScope,
} from '../../modules/perception/index.ts';
import type { BackendStateSnapshot, BlockSampleQuery } from './session-backend-adapter.ts';
import type { GameEventEnvelope } from './game-event-bridge.ts';

/* -------------------------------------------------------------------------- */
/* Constants and public contracts                                             */
/* -------------------------------------------------------------------------- */

export const DEFAULT_PROTOCOL_STATE_INTERVAL_MS = 1_500;
export const DEFAULT_PROTOCOL_SAMPLE_INTERVAL_MS = 8_000;
export const DEFAULT_PROTOCOL_BLOCK_RADIUS = 6;
export const DEFAULT_PROTOCOL_BLOCK_VERTICAL_BELOW = 4;
export const DEFAULT_PROTOCOL_BLOCK_VERTICAL_ABOVE = 4;
export const DEFAULT_PROTOCOL_MAX_BLOCK_SAMPLES = 384;
export const DEFAULT_PROTOCOL_HOSTILE_RANGE = 16;
export const DEFAULT_PROTOCOL_THREAT_TTL_MS = 15_000;
export const DEFAULT_PROTOCOL_HOSTILE_CONFIDENCE = 0.8;
export const PROTOCOL_SELF_CONTEXT_PROVIDER_ID = 'protocol.self';

/** Minimal injectable timer port; structurally compatible with `PassiveSchedulerPort`. */
export interface ProtocolPerceptionScheduler {
  /** Schedules `callback` repeatedly every `intervalMs`; returns a cancel function. */
  every(intervalMs: number, callback: () => void): () => void;
}

export interface ProtocolPerceptionOwner {
  readonly name?: string;
  readonly uuid?: string;
}

/**
 * Structural view of the session backend adapter's observation surface.
 * A real `SessionBackendAdapter` is assignable, and small fakes only need
 * `observeState` / `readBlockSamples`.
 */
export interface ProtocolPerceptionWorldReader {
  observeState?(ctx: ActionContext): unknown;
  readBlockSamples?(query: BlockSampleQuery, ctx: ActionContext): unknown;
  entities?(query?: unknown): unknown;
}

export interface ProtocolPerceptionAdapterLike {
  readonly world?: ProtocolPerceptionWorldReader;
  readonly observe?: unknown;
  readonly observeState?: (ctx: ActionContext) => unknown;
  readonly readBlockSamples?: (query: BlockSampleQuery, ctx: ActionContext) => unknown;
  readonly backend?: unknown;
  readonly host?: unknown;
  readonly observeEntities?: (range: number) => unknown;
  readonly entities?: (range: number) => unknown;
}

export interface ProtocolSelfSnapshot {
  readonly observedAt: number;
  readonly expiresAt: number;
  readonly state: BackendStateSnapshot;
  readonly scope?: WorldSignalScope;
  readonly summary: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface ProtocolPerceptionStats {
  readonly stateTicks: number;
  readonly blockTicks: number;
  readonly stateSignalsApplied: number;
  readonly blockSamplesIngested: number;
  readonly threatsObserved: number;
  readonly threatCallbacks: number;
  readonly snapshotUpdates: number;
  readonly errors: number;
  readonly lastStateAt: number | null;
  readonly lastBlockAt: number | null;
  readonly lastError: string | null;
  readonly inFlight: boolean;
  readonly running: boolean;
}

export type ProtocolPerceptionTickStatus = 'ok' | 'unavailable' | 'skipped' | 'error';

export interface ProtocolStateTickResult {
  readonly ok: boolean;
  readonly status: ProtocolPerceptionTickStatus;
  readonly at: number;
  readonly applied: boolean;
  readonly threats: number;
  readonly reason?: string;
  readonly error?: string;
}

export interface ProtocolBlockTickResult {
  readonly ok: boolean;
  readonly status: ProtocolPerceptionTickStatus;
  readonly at: number;
  readonly requested: number;
  readonly samples: number;
  readonly ingested: boolean;
  readonly reason?: string;
  readonly error?: string;
}

export interface ProtocolPerceptionTickResult {
  readonly at: number;
  readonly ok: boolean;
  readonly state: ProtocolStateTickResult;
  readonly blocks: ProtocolBlockTickResult;
}

export interface CreateProtocolPerceptionBridgeOptions {
  readonly adapter: ProtocolPerceptionAdapterLike;
  readonly world: WorldModel;
  readonly clock: ClockPort;
  readonly logger?: LoggerPort;
  /** Scope stored on emitted signals/threats; defaults to `ctx.identity`. */
  readonly scope?: WorldSignalScope;
  /** Default `ActionContext.identity` when a tick/start is called without one. */
  readonly identity?: SessionIdentity;
  readonly owner?: ProtocolPerceptionOwner;
  readonly scheduler?: ProtocolPerceptionScheduler;
  readonly stateIntervalMs?: number;
  readonly sampleIntervalMs?: number;
  /** Horizontal sampling radius (alias: `sampleRadius`). */
  readonly blockRadius?: number;
  readonly sampleRadius?: number;
  readonly blockVerticalBelow?: number;
  readonly blockVerticalAbove?: number;
  readonly maxBlockSamples?: number;
  readonly hostileRange?: number;
  readonly threatTtlMs?: number;
  readonly stateFreshnessMs?: number;
  readonly includeBlocks?: boolean;
  readonly includeEntities?: boolean;
  readonly onThreat?: (threat: ThreatSignal) => void;
  readonly onSnapshot?: (snapshot: ProtocolSelfSnapshot) => void;
  /** Called after block samples are ingested (e.g. atlas terrain writer); errors are isolated. */
  readonly onBlockSamples?: (samples: readonly BlockSample[]) => void | Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* Small runtime guards                                                       */
/* -------------------------------------------------------------------------- */

type UnknownFn = (...args: unknown[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asFunction(value: unknown): UnknownFn | null {
  return typeof value === 'function' ? (value as UnknownFn) : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function textValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function boolValue(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function positiveInt(value: number | undefined, fallback: number, minimum = 1): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < minimum ? fallback : floored;
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function readVec3(value: unknown): Vec3 | null {
  if (!isRecord(value)) return null;
  const x = finiteNumber(value['x']);
  const y = finiteNumber(value['y']);
  const z = finiteNumber(value['z']);
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

/* -------------------------------------------------------------------------- */
/* State / block normalization                                                */
/* -------------------------------------------------------------------------- */

function normalizeBackendState(rawValue: Record<string, unknown>): BackendStateSnapshot {
  const game = isRecord(rawValue['game']) ? rawValue['game'] : null;
  return {
    position: readVec3(rawValue['position']) ?? readVec3(rawValue),
    dimension: textValue(rawValue['dimension']) ?? (game !== null ? textValue(game['dimension']) : null),
    inWorld: boolValue(rawValue['inWorld']),
    health: finiteNumber(rawValue['health']),
    food: finiteNumber(rawValue['food']),
    oxygen: finiteNumber(rawValue['oxygen']),
    onGround: boolValue(rawValue['onGround']),
    inWater: boolValue(rawValue['inWater']),
    inLava: boolValue(rawValue['inLava']),
    dead: boolValue(rawValue['dead']),
    flying: boolValue(rawValue['flying']),
    gameMode: textValue(rawValue['gameMode']) ?? (game !== null ? textValue(game['gameMode']) : null),
    yawDeg: finiteNumber(rawValue['yawDeg']),
    pitchDeg: finiteNumber(rawValue['pitchDeg']),
    raw: isRecord(rawValue['raw']) ? rawValue['raw'] : rawValue,
  };
}

function normalizeBlockProperties(value: unknown): BlockProperties | undefined {
  if (!isRecord(value)) return undefined;
  const properties: Record<string, BlockPropertyValue> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string' || typeof raw === 'boolean') {
      properties[key] = raw;
      count += 1;
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      properties[key] = raw;
      count += 1;
    }
  }
  return count === 0 ? undefined : properties;
}

function normalizeBlockTags(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tags: string[] = [];
  for (const tag of value) {
    if (typeof tag === 'string' && tag !== '') tags.push(tag);
  }
  return tags.length === 0 ? undefined : tags;
}

function normalizeBlockSample(value: unknown): BlockSample | null {
  if (!isRecord(value)) return null;
  const position = readVec3(value['position']) ?? readVec3(value);
  if (position === null) return null;
  const name = textValue(value['name']) ?? textValue(value['block']) ?? textValue(value['type']);
  if (name === null) return null;
  const properties = normalizeBlockProperties(value['properties']);
  const tags = normalizeBlockTags(value['tags']);
  const rawState = value['state'];
  const state = isRecord(rawState) ? { ...rawState } : undefined;
  return {
    position: { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) },
    name,
    ...(properties !== undefined ? { properties } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(tags !== undefined ? { tags } : {}),
  };
}

function normalizeBlockSamples(rows: readonly unknown[]): BlockSample[] {
  const samples: BlockSample[] = [];
  for (const row of rows) {
    const sample = normalizeBlockSample(row);
    if (sample !== null) samples.push(sample);
  }
  return samples;
}

/**
 * Builds a deterministic, budget-limited sample set around a block position:
 * a horizontal circle (default radius 6) x a vertical strip (default ±4) sorted
 * by distance, then truncated to `maxSamples`. `maxSamples` is the hard budget
 * that keeps a poll far below a full-area scan.
 */
export function planProtocolBlockSamplePositions(
  center: Vec3,
  options: {
    readonly radius: number;
    readonly verticalBelow: number;
    readonly verticalAbove: number;
    readonly maxSamples: number;
  },
): Vec3[] {
  const cx = Math.floor(center.x);
  const cy = Math.floor(center.y);
  const cz = Math.floor(center.z);
  const radius = Math.max(0, Math.floor(options.radius));
  const below = Math.max(0, Math.floor(options.verticalBelow));
  const above = Math.max(0, Math.floor(options.verticalAbove));
  const maxSamples = Math.max(0, Math.floor(options.maxSamples));
  if (maxSamples === 0) return [];
  const candidates: {
    readonly position: Vec3;
    readonly horizontalScore: number;
    readonly verticalScore: number;
    readonly order: number;
  }[] = [];
  let order = 0;
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      if (dx * dx + dz * dz > radius * radius) continue;
      for (let dy = -below; dy <= above; dy += 1) {
        candidates.push({
          position: { x: cx + dx, y: cy + dy, z: cz + dz },
          horizontalScore: dx * dx + dz * dz,
          verticalScore: dy * dy,
          order,
        });
        order += 1;
      }
    }
  }
  // Horizontal proximity first, then vertical: every selected column keeps its
  // full vertical strip so tree trunks/canopies are not clipped by the budget.
  candidates.sort(
    (a, b) => (a.horizontalScore - b.horizontalScore)
      || (a.verticalScore - b.verticalScore)
      || (a.order - b.order),
  );
  return candidates.slice(0, maxSamples).map((candidate) => candidate.position);
}

/* -------------------------------------------------------------------------- */
/* Entity helpers                                                             */
/* -------------------------------------------------------------------------- */

function extractEntityRows(value: unknown): readonly unknown[] | null {
  const direct = asUnknownArray(value);
  if (direct !== null) return direct;
  if (!isRecord(value)) return null;
  const nearby = value['nearbyEntities'];
  const nearbyArray = asUnknownArray(nearby);
  if (nearbyArray !== null) return nearbyArray;
  if (isRecord(nearby)) {
    const nested = nearby['entities'];
    const nestedArray = asUnknownArray(nested);
    if (nestedArray !== null) return nestedArray;
  }
  const entities = value['entities'];
  const entitiesArray = asUnknownArray(entities);
  if (entitiesArray !== null) return entitiesArray;
  if (isRecord(entities)) {
    const nested = entities['entities'];
    const nestedArray = asUnknownArray(nested);
    if (nestedArray !== null) return nestedArray;
  }
  if (isRecord(value['result'])) return extractEntityRows(value['result']);
  if (isRecord(value['data'])) return extractEntityRows(value['data']);
  return null;
}

function asUnknownArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value)) return null;
  return value as readonly unknown[];
}

function entityNameOf(row: Record<string, unknown>): string | null {
  const name = textValue(row['name']) ?? textValue(row['displayName'])
    ?? textValue(row['entityName']) ?? textValue(row['type']);
  return name;
}

function entityPositionOf(row: Record<string, unknown>): Vec3 | null {
  return readVec3(row['position']) ?? readVec3(row['location']) ?? readVec3(row);
}

function entityIdOf(row: Record<string, unknown>): string | null {
  const id = row['id'] ?? row['entityId'];
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return textValue(id);
}

function entityDistance(row: Record<string, unknown>, position: Vec3 | null, selfPosition: Vec3 | null): number | null {
  const raw = finiteNumber(row['distance']);
  if (raw !== null) return raw;
  if (position === null || selfPosition === null) return null;
  const dx = position.x - selfPosition.x;
  const dy = position.y - selfPosition.y;
  const dz = position.z - selfPosition.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/* -------------------------------------------------------------------------- */
/* State summary / context item helpers                                       */
/* -------------------------------------------------------------------------- */

export function summarizeProtocolSelfState(state: BackendStateSnapshot): string {
  const parts: string[] = ['self'];
  if (state.position !== null) {
    parts.push(`at ${state.position.x},${state.position.y},${state.position.z}`);
  }
  if (state.dimension !== null) parts.push(`in ${state.dimension}`);
  const metrics: string[] = [];
  if (state.health !== null) metrics.push(`health ${state.health}`);
  if (state.food !== null) metrics.push(`food ${state.food}`);
  if (state.oxygen !== null) metrics.push(`oxygen ${state.oxygen}`);
  if (metrics.length > 0) parts.push(metrics.join(', '));
  if (state.onGround === true) parts.push('onGround');
  if (state.inWater === true) parts.push('inWater');
  if (state.inLava === true) parts.push('inLava');
  if (state.dead === true) parts.push('dead');
  if (state.gameMode !== null) parts.push(`gameMode ${state.gameMode}`);
  return parts.join(' ');
}

export function protocolSelfSnapshotData(
  state: BackendStateSnapshot,
  observedAt: number,
): Readonly<Record<string, unknown>> {
  return {
    observedAt,
    position: state.position,
    dimension: state.dimension,
    inWorld: state.inWorld,
    health: state.health,
    food: state.food,
    oxygen: state.oxygen,
    onGround: state.onGround,
    inWater: state.inWater,
    inLava: state.inLava,
    dead: state.dead,
    flying: state.flying,
    gameMode: state.gameMode,
    yawDeg: state.yawDeg,
    pitchDeg: state.pitchDeg,
  };
}

/** Creates the protocol-self `ContextProvider` backed by a bridge (or any snapshot source). */
export function createProtocolContextProvider(
  source: { latestSnapshot(): ProtocolSelfSnapshot | null },
): ContextProvider {
  return {
    id: PROTOCOL_SELF_CONTEXT_PROVIDER_ID,
    name: 'ProtocolSelfState',
    provide(query: ContextProviderQuery): readonly ContextItem[] {
      const snapshot = source.latestSnapshot();
      if (snapshot === null) return [];
      if (snapshot.expiresAt <= query.nowMs) return [];
      return [{
        id: `self:protocol:${snapshot.observedAt}`,
        kind: 'self',
        summary: snapshot.summary,
        priority: 95,
        data: snapshot.data,
        provenance: {
          source: 'protocol-self',
          confidence: 1,
          observedAt: snapshot.observedAt,
          expiresAt: snapshot.expiresAt,
        },
      }];
    },
  };
}

/** Plural alias matching `createPerceptionContextProviders` conventions. */
export function createProtocolContextProviders(
  source: { latestSnapshot(): ProtocolSelfSnapshot | null },
): readonly ContextProvider[] {
  return [createProtocolContextProvider(source)];
}

/* -------------------------------------------------------------------------- */
/* Scheduler default                                                          */
/* -------------------------------------------------------------------------- */

/** Default scheduler: unref'ed intervals so a live poll never keeps Node alive. */
export function createProtocolPerceptionScheduler(): ProtocolPerceptionScheduler {
  return {
    every(intervalMs: number, callback: () => void): () => void {
      const timer = setInterval(callback, intervalMs);
      timer.unref();
      return (): void => {
        clearInterval(timer);
      };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Bridge                                                                      */
/* -------------------------------------------------------------------------- */

interface MutableStats {
  stateTicks: number;
  blockTicks: number;
  stateSignalsApplied: number;
  blockSamplesIngested: number;
  threatsObserved: number;
  threatCallbacks: number;
  snapshotUpdates: number;
  errors: number;
  lastStateAt: number | null;
  lastBlockAt: number | null;
  lastError: string | null;
}

function emptyStats(): MutableStats {
  return {
    stateTicks: 0,
    blockTicks: 0,
    stateSignalsApplied: 0,
    blockSamplesIngested: 0,
    threatsObserved: 0,
    threatCallbacks: 0,
    snapshotUpdates: 0,
    errors: 0,
    lastStateAt: null,
    lastBlockAt: null,
    lastError: null,
  };
}

function unknownErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message;
  if (typeof error === 'string' && error !== '') return error;
  return 'unknown protocol perception error';
}

export class ProtocolPerceptionBridge {
  readonly #adapter: ProtocolPerceptionAdapterLike;
  readonly #world: WorldModel;
  readonly #clock: ClockPort;
  readonly #logger: LoggerPort | undefined;
  readonly #scope: WorldSignalScope | undefined;
  readonly #owner: ProtocolPerceptionOwner | undefined;
  readonly #scheduler: ProtocolPerceptionScheduler;
  readonly #stateIntervalMs: number;
  readonly #sampleIntervalMs: number;
  readonly #blockRadius: number;
  readonly #blockVerticalBelow: number;
  readonly #blockVerticalAbove: number;
  readonly #maxBlockSamples: number;
  readonly #hostileRange: number;
  readonly #threatTtlMs: number;
  readonly #stateFreshnessMs: number;
  readonly #includeBlocks: boolean;
  readonly #includeEntities: boolean;
  readonly #onThreat: ((threat: ThreatSignal) => void) | undefined;
  readonly #onSnapshot: ((snapshot: ProtocolSelfSnapshot) => void) | undefined;
  readonly #onBlockSamples: ((samples: readonly BlockSample[]) => void | Promise<void>) | undefined;
  readonly #reader: ProtocolPerceptionWorldReader | null;
  readonly #stats: MutableStats = emptyStats();
  readonly #notifiedThreatIds = new Set<string>();
  readonly #threatListeners = new Set<(threat: ThreatSignal) => void>();

  #defaultContext: ActionContext | null = null;
  #latestSnapshot: ProtocolSelfSnapshot | null = null;
  #lastKnownPosition: Vec3 | null = null;
  readonly #observedHostileNames = new Set<string>();
  #running = false;
  #disposed = false;
  #inFlight = false;
  #cancelState: (() => void) | null = null;
  #cancelBlocks: (() => void) | null = null;

  constructor(options: CreateProtocolPerceptionBridgeOptions) {
    this.#adapter = options.adapter;
    this.#world = options.world;
    this.#clock = options.clock;
    this.#logger = options.logger;
    this.#scope = options.scope;
    this.#owner = options.owner;
    this.#scheduler = options.scheduler ?? createProtocolPerceptionScheduler();
    this.#stateIntervalMs = positiveInt(options.stateIntervalMs, DEFAULT_PROTOCOL_STATE_INTERVAL_MS, 1);
    this.#sampleIntervalMs = positiveInt(options.sampleIntervalMs, DEFAULT_PROTOCOL_SAMPLE_INTERVAL_MS, 1);
    this.#blockRadius = positiveInt(
      options.sampleRadius ?? options.blockRadius,
      DEFAULT_PROTOCOL_BLOCK_RADIUS,
      0,
    );
    this.#blockVerticalBelow = nonNegativeInt(options.blockVerticalBelow, DEFAULT_PROTOCOL_BLOCK_VERTICAL_BELOW);
    this.#blockVerticalAbove = nonNegativeInt(options.blockVerticalAbove, DEFAULT_PROTOCOL_BLOCK_VERTICAL_ABOVE);
    this.#maxBlockSamples = positiveInt(options.maxBlockSamples, DEFAULT_PROTOCOL_MAX_BLOCK_SAMPLES, 1);
    this.#hostileRange = positiveInt(options.hostileRange, DEFAULT_PROTOCOL_HOSTILE_RANGE, 1);
    this.#threatTtlMs = positiveInt(options.threatTtlMs, DEFAULT_PROTOCOL_THREAT_TTL_MS, 1);
    this.#stateFreshnessMs = positiveInt(
      options.stateFreshnessMs,
      Math.max(this.#stateIntervalMs * 3, 5_000),
      1,
    );
    this.#includeBlocks = options.includeBlocks !== false;
    this.#includeEntities = options.includeEntities !== false;
    this.#onThreat = options.onThreat;
    this.#onSnapshot = options.onSnapshot;
    this.#onBlockSamples = options.onBlockSamples;
    this.#reader = pickWorldReader(options.adapter);
    if (options.identity !== undefined) {
      this.#defaultContext = { identity: options.identity };
    } else if (isSessionIdentity(options.scope)) {
      this.#defaultContext = { identity: options.scope };
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Public read surface                                                    */
  /* ---------------------------------------------------------------------- */

  get stats(): ProtocolPerceptionStats {
    return {
      ...this.#stats,
      inFlight: this.#inFlight,
      running: this.#running,
    };
  }

  getStats(): ProtocolPerceptionStats {
    return this.stats;
  }

  isRunning(): boolean {
    return this.#running;
  }

  isDisposed(): boolean {
    return this.#disposed;
  }

  latestSnapshot(): ProtocolSelfSnapshot | null {
    const snapshot = this.#latestSnapshot;
    if (snapshot === null) return null;
    if (snapshot.expiresAt <= this.#clock.nowMs()) return null;
    return snapshot;
  }

  threats(nowMs: number = this.#clock.nowMs()): readonly ThreatSignal[] {
    return this.#world.threats(nowMs).filter(
      (threat) => threat.source === 'protocol-observed' && threat.kind === 'hostile-entity',
    );
  }

  /**
   * Subscribes to newly observed protocol threats (same dedupe/refresh rules
   * as `onThreat`: only a new threat key fires). Returns an unsubscribe
   * function; listener failures are isolated and recorded in stats.
   */
  subscribeThreats(listener: (threat: ThreatSignal) => void): () => void {
    this.#threatListeners.add(listener);
    return (): void => {
      this.#threatListeners.delete(listener);
    };
  }

  /**
   * Pushes a raw game event (from the game-event bridge) into the WorldModel as
   * an immediate `protocol-observed` signal instead of waiting for the next
   * state poll. `under_attack` with a hostile attacker also records a threat.
   * Returns whether any signal/threat was applied. Unknown event types are
   * ignored (the regular polling loop still owns state/block observations).
   */
  ingestGameEvent(event: GameEventEnvelope): boolean {
    if (this.#disposed) return false;
    const scope = this.#scope ?? this.#defaultContext?.identity ?? null;
    if (scope === null) return false;
    const kindByType: Readonly<Record<string, string>> = {
      under_attack: 'player-damaged',
      death: 'player-death',
      respawn: 'player-respawn',
      health_low: 'health-low',
      chat: 'chat',
      disconnected: 'disconnected',
    };
    const kind = kindByType[event.type];
    if (kind === undefined) return false;
    const at = this.#clock.nowMs();
    const data = isRecord(event.data) ? event.data : {};
    const signal: WorldSignal = {
      id: `protocol-event:${event.type}:${at}`,
      kind,
      source: 'protocol-observed',
      at,
      confidence: event.type === 'chat' ? 0.8 : 0.9,
      freshnessMs: this.#stateFreshnessMs,
      scope,
      payload: { ...data, eventType: event.type },
    };
    let applied = this.#world.applySignal(signal);
    if (event.type === 'under_attack') {
      const attacker = isRecord(data['attacker']) ? data['attacker'] : null;
      if (attacker !== null) {
        const name = entityNameOf(attacker);
        const isPlayerAttacker = attacker['player'] === true
          || (typeof attacker['type'] === 'string' && attacker['type'].toLowerCase() === 'player');
        if (name !== null && !isPlayerAttacker) {
          // Dynamically learn any non-player entity that actually harmed the bot (works for all mods).
          const norm = name.toLowerCase().replace(/^minecraft:/, '');
          if (norm !== '' && norm !== 'entity' && norm !== 'projectile') {
            this.#observedHostileNames.add(norm);
          }
          const position = entityPositionOf(attacker);
          const distance = entityDistance(attacker, position, this.#lastKnownPosition);
          const threat: ThreatSignal = {
            id: `protocol-event:threat:${name}`,
            kind: 'hostile-entity',
            priority: 'high',
            target: { name, category: 'hostile' },
            ...(position !== null ? { position } : {}),
            ...(distance !== null ? { distance } : {}),
            relativeTo: 'self',
            confidence: 0.9,
            observedAt: at,
            expiresAt: at + this.#threatTtlMs,
            source: 'protocol-observed',
            scope,
            detail: {
              event: 'under_attack',
              ...(typeof data['damage'] === 'number' ? { damage: data['damage'] } : {}),
            },
          };
          if (this.#world.observeThreat(threat)) {
            applied = true;
            const key = threat.id ?? name;
            if (!this.#notifiedThreatIds.has(key)) {
              this.#notifiedThreatIds.add(key);
              this.#notifyThreat(threat);
            }
          }
        }
      }
    }
    return applied;
  }

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                              */
  /* ---------------------------------------------------------------------- */

  /**
   * Starts periodic polling: an immediate fire-and-forget tick, then state
   * and block intervals. Idempotent; returns false when disposed or when no
   * usable context is available.
   */
  start(ctx?: ActionContext): boolean {
    if (this.#disposed) return false;
    if (this.#running) {
      if (ctx !== undefined) this.#defaultContext = ctx;
      return true;
    }
    if (ctx !== undefined) this.#defaultContext = ctx;
    if (this.#resolveContext(undefined) === null) {
      this.#warn('protocol-perception: start without an ActionContext/identity; polling not started');
      return false;
    }
    let cancelState: (() => void) | null = null;
    let cancelBlocks: (() => void) | null = null;
    try {
      cancelState = this.#scheduler.every(this.#stateIntervalMs, () => {
        void this.tickState().catch((error: unknown) => {
          this.#recordError(`scheduled state tick failed: ${unknownErrorMessage(error)}`);
        });
      });
      cancelBlocks = this.#scheduler.every(this.#sampleIntervalMs, () => {
        void this.tickBlocks().catch((error: unknown) => {
          this.#recordError(`scheduled block tick failed: ${unknownErrorMessage(error)}`);
        });
      });
    } catch (error: unknown) {
      this.#recordError(`protocol-perception scheduler failed to start: ${unknownErrorMessage(error)}`);
      if (typeof cancelState === 'function') safeCancel(cancelState);
      if (typeof cancelBlocks === 'function') safeCancel(cancelBlocks);
      return false;
    }
    if (typeof cancelState !== 'function' || typeof cancelBlocks !== 'function') {
      this.#recordError('protocol-perception scheduler did not return cancel functions');
      if (typeof cancelState === 'function') safeCancel(cancelState);
      if (typeof cancelBlocks === 'function') safeCancel(cancelBlocks);
      return false;
    }
    this.#cancelState = cancelState;
    this.#cancelBlocks = cancelBlocks;
    this.#running = true;
    void this.tick().catch((error: unknown) => {
      this.#recordError(`initial protocol perception tick failed: ${unknownErrorMessage(error)}`);
    });
    return true;
  }

  /** Stops both intervals; in-flight ticks finish normally. Idempotent. */
  stop(): boolean {
    const wasRunning = this.#running;
    this.#running = false;
    const cancelState = this.#cancelState;
    const cancelBlocks = this.#cancelBlocks;
    this.#cancelState = null;
    this.#cancelBlocks = null;
    if (cancelState !== null) safeCancel(cancelState);
    if (cancelBlocks !== null) safeCancel(cancelBlocks);
    return wasRunning;
  }

  /** Stops polling and prevents future starts. Idempotent. */
  dispose(): void {
    this.#disposed = true;
    this.stop();
    this.#latestSnapshot = null;
    this.#threatListeners.clear();
  }

  /* ---------------------------------------------------------------------- */
  /* Ticks                                                                  */
  /* ---------------------------------------------------------------------- */

  async tickState(ctx?: ActionContext): Promise<ProtocolStateTickResult> {
    const at = this.#clock.nowMs();
    const resolved = this.#resolveContext(ctx);
    if (this.#disposed) return skippedState(at, 'disposed');
    if (resolved === null) return skippedState(at, 'missing-context');
    if (this.#inFlight) return skippedState(at, 'in-flight');
    this.#inFlight = true;
    try {
      return await this.#runState(resolved);
    } finally {
      this.#inFlight = false;
    }
  }

  async tickBlocks(ctx?: ActionContext): Promise<ProtocolBlockTickResult> {
    const at = this.#clock.nowMs();
    const resolved = this.#resolveContext(ctx);
    if (this.#disposed) return skippedBlocks(at, 'disposed');
    if (resolved === null) return skippedBlocks(at, 'missing-context');
    if (!this.#includeBlocks) return skippedBlocks(at, 'blocks-disabled');
    if (this.#inFlight) return skippedBlocks(at, 'in-flight');
    this.#inFlight = true;
    try {
      return await this.#runBlocks(resolved);
    } finally {
      this.#inFlight = false;
    }
  }

  async tick(ctx?: ActionContext): Promise<ProtocolPerceptionTickResult> {
    const at = this.#clock.nowMs();
    const resolved = this.#resolveContext(ctx);
    if (this.#disposed) {
      return { at, ok: false, state: skippedState(at, 'disposed'), blocks: skippedBlocks(at, 'disposed') };
    }
    if (resolved === null) {
      return { at, ok: false, state: skippedState(at, 'missing-context'), blocks: skippedBlocks(at, 'missing-context') };
    }
    if (this.#inFlight) {
      return { at, ok: false, state: skippedState(at, 'in-flight'), blocks: skippedBlocks(at, 'in-flight') };
    }
    this.#inFlight = true;
    try {
      const state = await this.#runState(resolved);
      const blocks = this.#includeBlocks ? await this.#runBlocks(resolved) : skippedBlocks(this.#clock.nowMs(), 'blocks-disabled');
      return { at, ok: state.ok || blocks.ok, state, blocks };
    } finally {
      this.#inFlight = false;
    }
  }

  /** Alias used by SessionRuntime.refreshPerception(). */
  async refresh(ctx?: ActionContext): Promise<ProtocolPerceptionTickResult> {
    return await this.tick(ctx);
  }

  /* ---------------------------------------------------------------------- */
  /* State tick                                                             */
  /* ---------------------------------------------------------------------- */

  async #runState(ctx: ActionContext): Promise<ProtocolStateTickResult> {
    const at = this.#clock.nowMs();
    this.#stats.stateTicks += 1;
    const reader = this.#reader;
    if (reader === null || typeof reader.observeState !== 'function') {
      return { ok: false, status: 'unavailable', at, applied: false, threats: 0, reason: 'observeState is not available' };
    }
    try {
      const observation: unknown = await reader.observeState(ctx);
      if (!isRecord(observation)) {
        throw new Error('observeState returned a non-object observation');
      }
      if (observation['available'] === false) {
        const reason = textValue(observation['reason']) ?? 'state observation unavailable';
        this.#debug('protocol-perception: state unavailable', { reason });
        return { ok: false, status: 'unavailable', at, applied: false, threats: 0, reason };
      }
      const stateValue = observation['state'];
      if (!isRecord(stateValue)) {
        return { ok: false, status: 'unavailable', at, applied: false, threats: 0, reason: 'state observation has no state' };
      }
      const observedAt = finiteNumber(observation['observedAt']) ?? at;
      const state = normalizeBackendState(stateValue);
      const scope = this.#scope ?? ctx.identity;
      const signal: WorldSignal<BackendStateSnapshot> = {
        id: `protocol-self:state:${observedAt}`,
        kind: 'player-state',
        source: 'protocol-self',
        at: observedAt,
        confidence: 1,
        freshnessMs: this.#stateFreshnessMs,
        scope,
        payload: state,
      };
      const applied = this.#world.applySignal(signal);
      if (applied) this.#stats.stateSignalsApplied += 1;
      if (state.position !== null) this.#lastKnownPosition = state.position;

      const snapshot = this.#buildSnapshot(state, observedAt, scope);
      this.#latestSnapshot = snapshot;
      this.#stats.snapshotUpdates += 1;
      this.#notifySnapshot(snapshot);

      let threatCount = 0;
      if (this.#includeEntities) {
        threatCount = await this.#observeHostileThreats(ctx, scope, at);
      }
      this.#stats.lastStateAt = at;
      return { ok: applied, status: 'ok', at, applied, threats: threatCount };
    } catch (error: unknown) {
      const message = unknownErrorMessage(error);
      this.#recordError(`state tick failed: ${message}`);
      return { ok: false, status: 'error', at, applied: false, threats: 0, error: message };
    }
  }

  #buildSnapshot(state: BackendStateSnapshot, observedAt: number, scope: WorldSignalScope): ProtocolSelfSnapshot {
    const summary = summarizeProtocolSelfState(state);
    const ownerName = this.#owner?.name;
    const ownerSuffix = ownerName !== undefined ? ` (owner ${ownerName})` : '';
    return {
      observedAt,
      expiresAt: observedAt + this.#stateFreshnessMs,
      state,
      scope,
      summary: ownerSuffix === '' ? summary : `${summary}${ownerSuffix}`,
      data: protocolSelfSnapshotData(state, observedAt),
    };
  }

  #notifySnapshot(snapshot: ProtocolSelfSnapshot): void {
    const callback = this.#onSnapshot;
    if (callback === undefined) return;
    try {
      callback(snapshot);
    } catch (error: unknown) {
      this.#recordError(`onSnapshot callback failed: ${unknownErrorMessage(error)}`);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Block tick                                                             */
  /* ---------------------------------------------------------------------- */

  async #runBlocks(ctx: ActionContext): Promise<ProtocolBlockTickResult> {
    const at = this.#clock.nowMs();
    this.#stats.blockTicks += 1;
    const reader = this.#reader;
    if (reader === null || typeof reader.readBlockSamples !== 'function') {
      return {
        ok: false,
        status: 'unavailable',
        at,
        requested: 0,
        samples: 0,
        ingested: false,
        reason: 'readBlockSamples is not available',
      };
    }
    try {
      let center = this.#latestSnapshot?.state.position ?? this.#lastKnownPosition;
      if (center === null) {
        await this.#runState(ctx);
        center = this.#lastKnownPosition;
      }
      if (center === null) {
        return skippedBlocks(at, 'no state position for block sampling');
      }
      const positions = planProtocolBlockSamplePositions(center, {
        radius: this.#blockRadius,
        verticalBelow: this.#blockVerticalBelow,
        verticalAbove: this.#blockVerticalAbove,
        maxSamples: this.#maxBlockSamples,
      });
      if (positions.length === 0) {
        return { ok: false, status: 'skipped', at, requested: 0, samples: 0, ingested: false, reason: 'empty block sample plan' };
      }
      const query: BlockSampleQuery = { positions };
      const observation: unknown = await reader.readBlockSamples(query, ctx);
      if (!isRecord(observation)) {
        throw new Error('readBlockSamples returned a non-object observation');
      }
      if (observation['available'] === false) {
        const reason = textValue(observation['reason']) ?? 'block samples unavailable';
        this.#debug('protocol-perception: block samples unavailable', { reason });
        return { ok: false, status: 'unavailable', at, requested: positions.length, samples: 0, ingested: false, reason };
      }
      const rawSamples = observation['samples'];
      if (!Array.isArray(rawSamples)) {
        throw new Error('readBlockSamples observation has no samples array');
      }
      const samples = normalizeBlockSamples(rawSamples);
      if (samples.length === 0) {
        this.#stats.lastBlockAt = at;
        return { ok: false, status: 'skipped', at, requested: positions.length, samples: 0, ingested: false, reason: 'no valid block samples' };
      }
      this.#world.ingestBlockSamples(samples);
      if (this.#onBlockSamples !== undefined) {
        try {
          await this.#onBlockSamples(samples);
        } catch (error: unknown) {
          this.#recordError(`onBlockSamples callback failed: ${unknownErrorMessage(error)}`);
        }
      }
      this.#stats.blockSamplesIngested += samples.length;
      this.#stats.lastBlockAt = at;
      return { ok: true, status: 'ok', at, requested: positions.length, samples: samples.length, ingested: true };
    } catch (error: unknown) {
      const message = unknownErrorMessage(error);
      this.#recordError(`block tick failed: ${message}`);
      return { ok: false, status: 'error', at, requested: 0, samples: 0, ingested: false, error: message };
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Hostile entities                                                        */
  /* ---------------------------------------------------------------------- */

  async #observeHostileThreats(ctx: ActionContext, scope: WorldSignalScope, now: number): Promise<number> {
    let rows: readonly unknown[] | null = null;
    try {
      rows = await this.#readEntityRows(ctx);
    } catch (error: unknown) {
      this.#debug('protocol-perception: entity observation failed', { error: unknownErrorMessage(error) });
    }
    if (rows === null || rows.length === 0) return 0;
    const selfPosition = this.#lastKnownPosition;
    let appliedCount = 0;
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const name = entityNameOf(row);
      if (name === null) continue;
      const norm = name.toLowerCase().replace(/^minecraft:/, '');
      if (!isHostileEntityName(name) && !this.#observedHostileNames.has(norm)) continue;
      const position = entityPositionOf(row);
      const distance = entityDistance(row, position, selfPosition);
      if (distance !== null && distance > this.#hostileRange) continue;
      const threat = this.#buildThreat(row, name, position, distance, scope, now);
      if (threat === null) continue;
      if (!this.#world.observeThreat(threat)) continue;
      appliedCount += 1;
      this.#stats.threatsObserved += 1;
      const key = threat.id ?? `${threat.target.name}:${threat.position === undefined ? '' : `${threat.position.x},${threat.position.y},${threat.position.z}`}`;
      if (!this.#notifiedThreatIds.has(key)) {
        this.#notifiedThreatIds.add(key);
        this.#notifyThreat(threat);
      }
    }
    return appliedCount;
  }

  #buildThreat(
    row: Record<string, unknown>,
    name: string,
    position: Vec3 | null,
    distance: number | null,
    scope: WorldSignalScope,
    now: number,
  ): ThreatSignal | null {
    const entityId = entityIdOf(row);
    const idSuffix = entityId ?? `${name}@${position === null ? 'unknown' : `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`}`;
    const target = {
      ...(entityId !== null ? { id: entityId } : {}),
      name,
      category: 'hostile',
    };
    const detail: Record<string, unknown> = { entityId, entityType: row['type'] ?? null };
    if (typeof row['archetype'] === 'string') detail['archetype'] = row['archetype'];
    return {
      id: `protocol-hostile:${idSuffix}`,
      kind: 'hostile-entity',
      priority: 'high',
      target,
      ...(position !== null ? { position } : {}),
      ...(distance !== null ? { distance } : {}),
      relativeTo: 'self',
      confidence: DEFAULT_PROTOCOL_HOSTILE_CONFIDENCE,
      observedAt: now,
      expiresAt: now + this.#threatTtlMs,
      source: 'protocol-observed',
      scope,
      detail,
    };
  }

  #notifyThreat(threat: ThreatSignal): void {
    const callback = this.#onThreat;
    if (callback !== undefined) {
      try {
        callback(threat);
        this.#stats.threatCallbacks += 1;
      } catch (error: unknown) {
        this.#recordError(`onThreat callback failed: ${unknownErrorMessage(error)}`);
      }
    }
    for (const listener of [...this.#threatListeners]) {
      try {
        listener(threat);
        this.#stats.threatCallbacks += 1;
      } catch (error: unknown) {
        this.#recordError(`threat listener failed: ${unknownErrorMessage(error)}`);
      }
    }
  }

  async #readEntityRows(ctx: ActionContext): Promise<readonly unknown[] | null> {
    const attempts: (() => unknown)[] = [];
    const backend = this.#adapter.backend;
    if (isRecord(backend)) {
      const observe = asFunction(backend['observe']);
      const entities = asFunction(backend['entities']);
      if (observe !== null) {
        attempts.push((): unknown => observe.call(backend, {
          includeBlocks: false,
          includeInventory: false,
          includeEntities: true,
          entityRadius: this.#hostileRange,
          chatLimit: 0,
        }));
      }
      if (entities !== null) {
        attempts.push((): unknown => entities.call(backend, { radius: this.#hostileRange }));
      }
    }
    if (typeof this.#adapter.observeEntities === 'function') {
      const observeEntities = this.#adapter.observeEntities;
      attempts.push((): unknown => observeEntities(this.#hostileRange));
    }
    if (typeof this.#adapter.entities === 'function') {
      const entities = this.#adapter.entities;
      attempts.push((): unknown => entities(this.#hostileRange));
    }
    if (isRecord(this.#adapter.host)) {
      const hostObserve = asFunction(this.#adapter.host['observe']);
      if (hostObserve !== null) {
        attempts.push((): unknown => hostObserve.call(this.#adapter.host, {
          includeBlocks: false,
          includeInventory: false,
          includeEntities: true,
          entityRadius: this.#hostileRange,
          chatLimit: 0,
        }, ctx));
      }
    }
    if (typeof this.#adapter.observe === 'function') {
      const directObserve = asFunction(this.#adapter.observe);
      if (directObserve !== null) {
        attempts.push((): unknown => directObserve.call(this.#adapter, {
          includeBlocks: false,
          includeInventory: false,
          includeEntities: true,
          entityRadius: this.#hostileRange,
          chatLimit: 0,
        }));
      }
    }
    if (isRecord(this.#adapter.observe)) {
      const nested = this.#adapter.observe;
      const nestedEntities = asFunction(nested['entities']);
      if (nestedEntities !== null) attempts.push((): unknown => nestedEntities.call(nested, { radius: this.#hostileRange }));
    }
    if (isRecord(this.#adapter.world)) {
      const worldReader = this.#adapter.world;
      const worldEntities = asFunction(worldReader['entities']);
      if (worldEntities !== null) attempts.push((): unknown => worldEntities.call(worldReader, { radius: this.#hostileRange }));
    }
    for (const attempt of attempts) {
      try {
        const result = await attempt();
        const rows = extractEntityRows(result);
        if (rows !== null) return rows;
      } catch (error: unknown) {
        this.#debug('protocol-perception: entity source failed', { error: unknownErrorMessage(error) });
      }
    }
    return null;
  }

  /* ---------------------------------------------------------------------- */
  /* Context / logging helpers                                              */
  /* ---------------------------------------------------------------------- */

  #resolveContext(ctx: ActionContext | undefined): ActionContext | null {
    if (ctx !== undefined) return ctx;
    return this.#defaultContext;
  }

  #debug(message: string, extra?: unknown): void {
    try {
      this.#logger?.debug(message, extra);
    } catch {
      // Logging must never break perception ticks.
    }
  }

  #warn(message: string): void {
    try {
      this.#logger?.warn(message);
    } catch {
      // Logging must never break perception lifecycle.
    }
  }

  #recordError(message: string): void {
    this.#stats.errors += 1;
    this.#stats.lastError = message;
    try {
      this.#logger?.warn(`protocol-perception: ${message}`);
    } catch {
      // Logging must never break perception ticks.
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Factory + small helpers                                                    */
/* -------------------------------------------------------------------------- */

function pickWorldReader(adapter: ProtocolPerceptionAdapterLike): ProtocolPerceptionWorldReader | null {
  const candidates: unknown[] = [adapter.world, adapter, adapter.observe];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate['observeState'] === 'function' || typeof candidate['readBlockSamples'] === 'function') {
      return candidate;
    }
  }
  return null;
}

function isSessionIdentity(value: unknown): value is SessionIdentity {
  return isRecord(value)
    && typeof value['serverKey'] === 'string'
    && typeof value['host'] === 'string'
    && typeof value['port'] === 'number'
    && typeof value['dimension'] === 'string';
}

function safeCancel(cancel: () => void): void {
  try {
    cancel();
  } catch {
    // Cancellation handles are best-effort: a broken scheduler must not break stop().
  }
}

function skippedState(at: number, reason: string): ProtocolStateTickResult {
  return { ok: false, status: 'skipped', at, applied: false, threats: 0, reason };
}

function skippedBlocks(at: number, reason: string): ProtocolBlockTickResult {
  return { ok: false, status: 'skipped', at, requested: 0, samples: 0, ingested: false, reason };
}

export function createProtocolPerceptionBridge(
  options: CreateProtocolPerceptionBridgeOptions,
): ProtocolPerceptionBridge {
  return new ProtocolPerceptionBridge(options);
}
