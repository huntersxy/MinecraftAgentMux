/**
 * Passive perception runtime: pulls adapter-mod snapshots/events into the
 * perception `WorldModel`.
 *
 * Design constraints:
 * - Pure orchestration: all I/O goes through the injected `AdapterContextPort`,
 *   scheduler, logger and memory sink; the module never uses global timers,
 *   `Date.now()` or the network directly.
 * - No adapter / unavailable adapter -> no event or snapshot requests, no error
 *   logs, tick resolves to an `unavailable` result.
 * - Errors from the adapter, sink or callbacks are isolated and reported in the
 *   tick result / logger; `tick()` never rejects for adapter failures.
 * - Only the adapter's declared capabilities are consumed (`player.events`,
 *   `player.snapshot`), and cursors are tracked per epoch with seq dedupe.
 */
import type {
  AdapterCapabilities,
  AdapterContextPort,
  AdapterContextStatus,
  AdapterContextUnavailableReason,
  AdapterEventBatch,
  AdapterPlayerEventsQuery,
  AdapterPlayerRef,
  PlayerSnapshot,
} from '../../ports/context.ts';
import type { ClockPort, LoggerPort } from '../../ports/platform.ts';
import {
  DEFAULT_ADAPTER_EVENT_CONFIDENCE,
  DEFAULT_ADAPTER_EVENT_FRESHNESS_MS,
  DEFAULT_ADAPTER_SNAPSHOT_CONFIDENCE,
  DEFAULT_ADAPTER_SNAPSHOT_FRESHNESS_MS,
  DEFAULT_ADAPTER_THREAT_FRESHNESS_MS,
  canonicalPlayerRef,
  describeNormalizedActionPayload,
  normalizePlayerActionEvent,
  normalizePlayerSnapshot,
  playerRefKey,
  type NormalizeActionEventOptions,
  type NormalizeSnapshotOptions,
  type NormalizedActionEvent,
  type NormalizedSnapshot,
  type PlayerIdentityConfig,
  type UnknownEventPolicy,
} from './adapter-normalizer.ts';
import { compareText, isRecord, positionInBounds } from './geometry.ts';
import type {
  ActorRole,
  OwnershipEvidence,
  PerceivedPlace,
  ThreatSignal,
  WorldSignal,
  WorldSignalScope,
} from './types.ts';
import type { WorldModel } from './world-model.ts';

export const DEFAULT_POLL_INTERVAL_MS = 1000;
export const DEFAULT_EVENT_PAGE_LIMIT = 100;
export const DEFAULT_MAX_PAGES_PER_TICK = 4;
export const DEFAULT_MAX_PENDING_MEMORY_EVENTS = 512;
export const DEFAULT_MAX_SEEN_SEQUENCES = 4096;

/** Minimal injectable timer port; the composition root can back it with `setInterval`. */
export interface PassiveSchedulerPort {
  /** Schedules `callback` repeatedly every `intervalMs`; returns a cancel function. */
  every(intervalMs: number, callback: () => void): () => void;
}

export type PassiveMemoryEventType =
  | 'ownership-evidence'
  | 'place-ownership-changed'
  | 'player-joined'
  | 'player-left'
  | 'dimension-changed'
  | 'death'
  | 'crafted'
  | 'container-opened';

/** Significant change handed to memory (directly or through the pending queue). */
export interface PassiveMemoryEvent {
  readonly id: string;
  readonly type: PassiveMemoryEventType;
  readonly at: number;
  readonly seq?: number;
  readonly scope?: WorldSignalScope;
  readonly summary: string;
  readonly actorRole?: ActorRole;
  /** Original normalized signal carrying provenance and payload. */
  readonly signal: WorldSignal;
  readonly ownership?: OwnershipEvidence;
  readonly placeIds?: readonly string[];
}

/** Injected memory write boundary; the runtime never imports the memory module. */
export interface MemorySinkPort {
  /** Writes significant changes; may be async. Thrown errors keep the events pending for retry. */
  write(events: readonly PassiveMemoryEvent[]): void | Promise<void>;
}

/** Optional protocol/threat-board input pulled once per available tick. */
export interface PassiveThreatSource {
  readThreats(): readonly ThreatSignal[] | Promise<readonly ThreatSignal[]>;
}

export type PassiveTickStatus = 'ok' | 'unavailable' | 'error';
export type PassiveUnavailableReason = AdapterContextUnavailableReason | 'adapter-error';

export interface PassiveTickResult {
  readonly status: PassiveTickStatus;
  readonly available: boolean;
  readonly at: number;
  readonly reason?: PassiveUnavailableReason;
  /** Cursor to pass as `since` on the next poll. */
  readonly cursor: number | null;
  readonly previousCursor: number | null;
  readonly epoch?: string;
  /** True when the adapter epoch changed and the cursor/dedupe state was reset. */
  readonly epochReset: boolean;
  /** True when a cursor far ahead of the server was reset (epoch-less adapters). */
  readonly cursorReset: boolean;
  readonly processedEvents: number;
  readonly duplicateEvents: number;
  readonly ignoredEvents: number;
  readonly appliedSignals: number;
  readonly rejectedSignals: number;
  readonly ownershipEvidence: number;
  readonly ownershipApplied: number;
  readonly unmappedEvidence: number;
  readonly updatedPlaces: readonly string[];
  readonly snapshotsRequested: number;
  readonly snapshotsApplied: number;
  readonly threats: readonly ThreatSignal[];
  readonly threatsApplied: number;
  readonly threatsRejected: number;
  readonly memoryEvents: readonly PassiveMemoryEvent[];
  readonly memoryPending: number;
  /** True when the adapter reported truncated/lost events. */
  readonly truncated: boolean;
  /** True when more event pages were available than fetched in this tick. */
  readonly hasMore: boolean;
  readonly errors: readonly string[];
  /** Signals accepted by the world model during this tick. */
  readonly signals: readonly WorldSignal[];
}

export interface ThreatApplyResult {
  readonly applied: number;
  readonly rejected: number;
  readonly threats: readonly ThreatSignal[];
}

export interface PassivePerceptionOptions {
  readonly world: WorldModel;
  readonly clock: ClockPort;
  /** Adapter-mod bridge; omit or pass `null` when the mod is not installed. */
  readonly adapter?: AdapterContextPort | null;
  readonly logger?: LoggerPort;
  readonly scope?: WorldSignalScope;
  readonly identity?: PlayerIdentityConfig;
  /** Explicit snapshot targets; defaults to identity self/owner/aliases. */
  readonly snapshotTargets?: readonly AdapterPlayerRef[];
  readonly eventLimit?: number;
  readonly maxPagesPerTick?: number;
  readonly eventFreshnessMs?: number;
  readonly snapshotFreshnessMs?: number;
  readonly threatFreshnessMs?: number;
  readonly eventConfidence?: number;
  readonly snapshotConfidence?: number;
  readonly unknownEvents?: UnknownEventPolicy;
  readonly memory?: MemorySinkPort;
  readonly maxPendingMemoryEvents?: number;
  readonly maxSeenSequences?: number;
  readonly threatSource?: PassiveThreatSource;
  /** Custom coordinate -> place matching; defaults to places whose bounds contain the evidence position. */
  readonly resolvePlaceIds?: (evidence: OwnershipEvidence, places: readonly PerceivedPlace[]) => readonly string[];
  readonly onOwnershipEvidence?: (evidence: OwnershipEvidence, placeIds: readonly string[]) => void;
  readonly onEvent?: (event: NormalizedActionEvent) => void;
  readonly onSnapshot?: (snapshot: NormalizedSnapshot) => void;
  readonly onTick?: (result: PassiveTickResult) => void;
  readonly scheduler?: PassiveSchedulerPort;
  readonly intervalMs?: number;
}

interface SnapshotTarget {
  readonly key: string;
  readonly ref: AdapterPlayerRef;
}

interface TickAccumulator {
  readonly errors: string[];
  readonly signals: WorldSignal[];
  readonly updatedPlaces: string[];
  readonly updatedPlaceSet: Set<string>;
  readonly threats: ThreatSignal[];
  readonly memoryEvents: PassiveMemoryEvent[];
  processedEvents: number;
  duplicateEvents: number;
  ignoredEvents: number;
  appliedSignals: number;
  rejectedSignals: number;
  ownershipEvidence: number;
  ownershipApplied: number;
  unmappedEvidence: number;
  snapshotsRequested: number;
  snapshotsApplied: number;
  threatsApplied: number;
  threatsRejected: number;
  truncated: boolean;
  hasMore: boolean;
  epochReset: boolean;
  cursorReset: boolean;
}

const MEMORY_EVENT_TYPES: ReadonlyMap<string, PassiveMemoryEventType> = new Map<string, PassiveMemoryEventType>([
  ['block_placed', 'ownership-evidence'],
  ['block_broken', 'ownership-evidence'],
  ['player_joined', 'player-joined'],
  ['player_left', 'player-left'],
  ['dimension_changed', 'dimension-changed'],
  ['death', 'death'],
  ['crafted', 'crafted'],
  ['container_opened', 'container-opened'],
]);

/** Event types significant enough to hand to memory (joins/leaves/death/attribution/...). */
export function isSignificantActionEvent(event: NormalizedActionEvent): boolean {
  return MEMORY_EVENT_TYPES.has(event.type);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 1 ? fallback : floored;
}

function nonNegativeIntegerOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function readEpochToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function isAdapterCapabilitiesLike(value: unknown): value is AdapterCapabilities {
  if (!isRecord(value)) return false;
  if (typeof value['schemaVersion'] !== 'number' || typeof value['protocolVersion'] !== 'number') return false;
  if (typeof value['modVersion'] !== 'string') return false;
  const tokens = value['capabilities'];
  if (!Array.isArray(tokens)) return false;
  for (const token of tokens) {
    if (typeof token !== 'string') return false;
  }
  const cursor = value['eventCursor'];
  if (!isRecord(cursor)) return false;
  return nonNegativeIntegerOrNull(cursor['firstSeq']) !== null;
}

function isAdapterEventBatchLike(value: unknown): value is AdapterEventBatch {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value['events'])) return false;
  return nonNegativeIntegerOrNull(value['nextSeq']) !== null;
}

function defaultResolvePlaceIds(
  evidence: OwnershipEvidence,
  places: readonly PerceivedPlace[],
): readonly string[] {
  const position = evidence.position;
  if (position === undefined) return [];
  const ids: string[] = [];
  for (const place of places) {
    if (positionInBounds(position, place.bounds)) ids.push(place.id);
  }
  return ids;
}

function createAccumulator(): TickAccumulator {
  return {
    errors: [],
    signals: [],
    updatedPlaces: [],
    updatedPlaceSet: new Set<string>(),
    threats: [],
    memoryEvents: [],
    processedEvents: 0,
    duplicateEvents: 0,
    ignoredEvents: 0,
    appliedSignals: 0,
    rejectedSignals: 0,
    ownershipEvidence: 0,
    ownershipApplied: 0,
    unmappedEvidence: 0,
    snapshotsRequested: 0,
    snapshotsApplied: 0,
    threatsApplied: 0,
    threatsRejected: 0,
    truncated: false,
    hasMore: false,
    epochReset: false,
    cursorReset: false,
  };
}

function emptyResult(
  nowMs: number,
  status: PassiveTickStatus,
  previousCursor: number | null,
  cursor: number | null,
): PassiveTickResult {
  return {
    status,
    available: false,
    at: nowMs,
    cursor,
    previousCursor,
    epochReset: false,
    cursorReset: false,
    processedEvents: 0,
    duplicateEvents: 0,
    ignoredEvents: 0,
    appliedSignals: 0,
    rejectedSignals: 0,
    ownershipEvidence: 0,
    ownershipApplied: 0,
    unmappedEvidence: 0,
    updatedPlaces: [],
    snapshotsRequested: 0,
    snapshotsApplied: 0,
    threats: [],
    threatsApplied: 0,
    threatsRejected: 0,
    memoryEvents: [],
    memoryPending: 0,
    truncated: false,
    hasMore: false,
    errors: [],
    signals: [],
  };
}

export class PassivePerceptionRuntime {
  readonly #world: WorldModel;
  readonly #clock: ClockPort;
  readonly #adapter: AdapterContextPort | null;
  readonly #logger: LoggerPort | undefined;
  readonly #scope: WorldSignalScope | undefined;
  readonly #identity: PlayerIdentityConfig | undefined;
  readonly #snapshotTargets: readonly SnapshotTarget[];
  readonly #eventLimit: number;
  readonly #maxPagesPerTick: number;
  readonly #eventFreshnessMs: number;
  readonly #snapshotFreshnessMs: number;
  readonly #threatFreshnessMs: number;
  readonly #eventConfidence: number;
  readonly #snapshotConfidence: number;
  readonly #unknownEvents: UnknownEventPolicy;
  readonly #memory: MemorySinkPort | undefined;
  readonly #maxPendingMemoryEvents: number;
  readonly #maxSeenSequences: number;
  readonly #threatSource: PassiveThreatSource | undefined;
  readonly #resolvePlaceIds: ((evidence: OwnershipEvidence, places: readonly PerceivedPlace[]) => readonly string[]) | undefined;
  readonly #onOwnershipEvidence: ((evidence: OwnershipEvidence, placeIds: readonly string[]) => void) | undefined;
  readonly #onEvent: ((event: NormalizedActionEvent) => void) | undefined;
  readonly #onSnapshot: ((snapshot: NormalizedSnapshot) => void) | undefined;
  readonly #onTick: ((result: PassiveTickResult) => void) | undefined;
  readonly #scheduler: PassiveSchedulerPort | undefined;
  readonly #intervalMs: number;
  #cursor: number | null = null;
  #epoch: string | null = null;
  readonly #seenSeqs = new Set<number>();
  #capabilities: AdapterCapabilities | null = null;
  readonly #snapshots = new Map<string, NormalizedSnapshot>();
  readonly #pendingMemory: PassiveMemoryEvent[] = [];
  #cancel: (() => void) | null = null;
  #running = false;
  #tickChain: Promise<void> = Promise.resolve();
  #lastTick: PassiveTickResult | null = null;
  #lastUnavailableReason: string | null = null;

  constructor(options: PassivePerceptionOptions) {
    this.#world = options.world;
    this.#clock = options.clock;
    this.#adapter = options.adapter ?? null;
    this.#logger = options.logger;
    this.#scope = options.scope;
    this.#identity = options.identity;
    this.#snapshotTargets = buildSnapshotTargets(options);
    this.#eventLimit = positiveInteger(options.eventLimit, DEFAULT_EVENT_PAGE_LIMIT);
    this.#maxPagesPerTick = positiveInteger(options.maxPagesPerTick, DEFAULT_MAX_PAGES_PER_TICK);
    this.#eventFreshnessMs = positiveInteger(options.eventFreshnessMs, DEFAULT_ADAPTER_EVENT_FRESHNESS_MS);
    this.#snapshotFreshnessMs = positiveInteger(options.snapshotFreshnessMs, DEFAULT_ADAPTER_SNAPSHOT_FRESHNESS_MS);
    this.#threatFreshnessMs = positiveInteger(options.threatFreshnessMs, DEFAULT_ADAPTER_THREAT_FRESHNESS_MS);
    this.#eventConfidence = options.eventConfidence ?? DEFAULT_ADAPTER_EVENT_CONFIDENCE;
    this.#snapshotConfidence = options.snapshotConfidence ?? DEFAULT_ADAPTER_SNAPSHOT_CONFIDENCE;
    this.#unknownEvents = options.unknownEvents ?? 'retain';
    this.#memory = options.memory;
    this.#maxPendingMemoryEvents = positiveInteger(options.maxPendingMemoryEvents, DEFAULT_MAX_PENDING_MEMORY_EVENTS);
    this.#maxSeenSequences = positiveInteger(options.maxSeenSequences, DEFAULT_MAX_SEEN_SEQUENCES);
    this.#threatSource = options.threatSource;
    this.#resolvePlaceIds = options.resolvePlaceIds;
    this.#onOwnershipEvidence = options.onOwnershipEvidence;
    this.#onEvent = options.onEvent;
    this.#onSnapshot = options.onSnapshot;
    this.#onTick = options.onTick;
    this.#scheduler = options.scheduler;
    this.#intervalMs = positiveInteger(options.intervalMs, DEFAULT_POLL_INTERVAL_MS);
  }

  /** Current inclusive event cursor (next expected seq), or `null` before the first page. */
  cursor(): number | null {
    return this.#cursor;
  }

  /** Adapter event epoch currently tracked, when reported. */
  epoch(): string | null {
    return this.#epoch;
  }

  lastTick(): PassiveTickResult | null {
    return this.#lastTick;
  }

  isRunning(): boolean {
    return this.#running;
  }

  /** Fresh snapshots currently held by the runtime (sorted by player key). */
  latestSnapshots(): readonly NormalizedSnapshot[] {
    return [...this.#snapshots.values()].sort((a, b) => compareText(a.key, b.key));
  }

  pendingMemoryCount(): number {
    return this.#pendingMemory.length;
  }

  pendingMemory(): readonly PassiveMemoryEvent[] {
    return [...this.#pendingMemory];
  }

  /** Removes and returns pending memory events (for hosts that prefer pulling over a sink). */
  drainPendingMemory(maxEvents?: number): readonly PassiveMemoryEvent[] {
    if (this.#pendingMemory.length === 0) return [];
    const limit = maxEvents === undefined || !Number.isFinite(maxEvents)
      ? this.#pendingMemory.length
      : Math.max(0, Math.floor(maxEvents));
    return this.#pendingMemory.splice(0, limit);
  }

  /** Starts periodic polling using the injected scheduler. Returns false if unsupported. */
  start(): boolean {
    if (this.#running) return true;
    const scheduler = this.#scheduler;
    if (scheduler === undefined) return false;
    if (this.#adapter === null && this.#threatSource === undefined) return false;
    let cancel: (() => void) | null = null;
    try {
      cancel = scheduler.every(this.#intervalMs, () => {
        void this.tick().catch((error: unknown) => {
          this.#logError(`scheduled tick failed: ${errorMessage(error)}`);
        });
      });
    } catch (error: unknown) {
      this.#logError(`scheduler failed to start: ${errorMessage(error)}`);
      return false;
    }
    if (typeof cancel !== 'function') {
      this.#logError('scheduler did not return a cancel function');
      return false;
    }
    this.#cancel = cancel;
    this.#running = true;
    return true;
  }

  /** Stops periodic polling; in-flight ticks finish normally. */
  stop(): boolean {
    const wasRunning = this.#running;
    this.#running = false;
    const cancel = this.#cancel;
    this.#cancel = null;
    if (cancel !== null) {
      try {
        cancel();
      } catch (error: unknown) {
        this.#logError(`scheduler cancel failed: ${errorMessage(error)}`);
      }
    }
    return wasRunning;
  }

  /** Applies externally supplied protocol threat facts immediately. */
  applyThreats(threats: readonly ThreatSignal[]): ThreatApplyResult {
    const applied: ThreatSignal[] = [];
    let rejected = 0;
    for (const threat of threats) {
      if (this.#world.observeThreat(threat)) applied.push(threat);
      else rejected += 1;
    }
    return { applied: applied.length, rejected, threats: applied };
  }

  /**
   * Pulls snapshots/events (when the adapter is available) and applies them to
   * the world model. Multiple concurrent callers are serialized in call order.
   */
  tick(): Promise<PassiveTickResult> {
    const run = this.#tickChain.then(async (): Promise<PassiveTickResult> => {
      try {
        return await this.#runTick();
      } catch (error: unknown) {
        const message = errorMessage(error);
        this.#logError(`tick failed unexpectedly: ${message}`);
        return this.#failureResult(message);
      }
    });
    this.#tickChain = run.then((): void => undefined, (): void => undefined);
    return run;
  }

  #failureResult(message: string): PassiveTickResult {
    let nowMs = 0;
    try {
      nowMs = this.#clock.nowMs();
    } catch {
      nowMs = 0;
    }
    const base = emptyResult(nowMs, 'error', this.#cursor, this.#cursor);
    return {
      ...base,
      reason: 'adapter-error',
      ...(this.#epoch !== null ? { epoch: this.#epoch } : {}),
      errors: [message],
      memoryPending: this.#pendingMemory.length,
    };
  }

  async #runTick(): Promise<PassiveTickResult> {
    const nowMs = this.#clock.nowMs();
    const previousCursor = this.#cursor;
    this.#pruneSnapshots(nowMs);
    const adapter = this.#adapter;
    if (adapter === null) {
      return this.#finishUnavailable(nowMs, 'not-configured', previousCursor);
    }

    let status: AdapterContextStatus;
    try {
      status = await adapter.availability();
    } catch (error: unknown) {
      const message = errorMessage(error);
      this.#logError(`availability probe failed: ${message}`);
      const base = emptyResult(nowMs, 'error', previousCursor, this.#cursor);
      return {
        ...base,
        reason: 'adapter-error',
        ...(this.#epoch !== null ? { epoch: this.#epoch } : {}),
        errors: [`availability: ${message}`],
        memoryPending: this.#pendingMemory.length,
      };
    }
    if (!isRecord(status) || typeof status.available !== 'boolean' || !Array.isArray(status.capabilities)) {
      const message = 'invalid availability response';
      this.#logError(message);
      const base = emptyResult(nowMs, 'error', previousCursor, this.#cursor);
      return {
        ...base,
        reason: 'adapter-error',
        errors: [message],
        memoryPending: this.#pendingMemory.length,
      };
    }
    if (!status.available) {
      const reason = status.reason ?? 'no-capabilities';
      return this.#finishUnavailable(nowMs, reason, previousCursor);
    }
    this.#noteAvailability(null);
    return this.#collectAvailable(adapter, status, nowMs, previousCursor);
  }

  async #collectAvailable(
    adapter: AdapterContextPort,
    status: AdapterContextStatus,
    nowMs: number,
    previousCursor: number | null,
  ): Promise<PassiveTickResult> {
    const acc = createAccumulator();
    let capabilities = this.#capabilities;
    try {
      const fetched: AdapterCapabilities | null = await adapter.getCapabilities();
      if (fetched !== null) {
        if (isAdapterCapabilitiesLike(fetched)) {
          this.#capabilities = fetched;
          capabilities = fetched;
        } else {
          acc.errors.push('capabilities: invalid response');
          this.#logWarn('capabilities response rejected');
        }
      }
    } catch (error: unknown) {
      const message = errorMessage(error);
      acc.errors.push(`capabilities: ${message}`);
      this.#logWarn(`capabilities request failed: ${message}`);
    }

    const capabilityEpoch = readEpochToken(capabilities?.eventEpoch);
    if (capabilityEpoch !== null) {
      if (this.#epoch !== null && this.#epoch !== capabilityEpoch) {
        acc.epochReset = true;
        this.#resetStream(capabilityEpoch);
      } else if (this.#epoch === null) {
        this.#epoch = capabilityEpoch;
      }
    }

    const tokens = new Set<string>(capabilities !== null ? capabilities.capabilities : status.capabilities);
    const capabilityFirstSeq = nonNegativeIntegerOrNull(capabilities?.eventCursor.firstSeq);
    const capMaxLimit = nonNegativeIntegerOrNull(capabilities?.eventCursor.maxLimit);
    const limit = capMaxLimit !== null && capMaxLimit >= 1
      ? Math.max(1, Math.min(this.#eventLimit, capMaxLimit))
      : this.#eventLimit;

    if (tokens.has('player.events')) {
      await this.#pollEvents(adapter, capabilityFirstSeq, limit, nowMs, acc);
    }

    if (tokens.has('player.snapshot')) {
      await this.#pollSnapshots(adapter, nowMs, acc);
    }

    if (this.#threatSource !== undefined) {
      try {
        const pulled = await this.#threatSource.readThreats();
        this.#applyThreatList(pulled, acc);
      } catch (error: unknown) {
        const message = errorMessage(error);
        acc.errors.push(`threats: ${message}`);
        this.#logWarn(`threat source failed: ${message}`);
      }
    }

    this.#enqueueMemory(acc.memoryEvents);
    const sink = this.#memory;
    if (sink !== undefined && this.#pendingMemory.length > 0) {
      const batch = [...this.#pendingMemory];
      try {
        await sink.write(batch);
        this.#pendingMemory.splice(0, batch.length);
      } catch (error: unknown) {
        const message = errorMessage(error);
        acc.errors.push(`memory sink: ${message}`);
        this.#logError(`memory sink write failed: ${message}`);
      }
    }

    const result: PassiveTickResult = {
      status: 'ok',
      available: true,
      at: nowMs,
      cursor: this.#cursor,
      previousCursor,
      ...(this.#epoch !== null ? { epoch: this.#epoch } : {}),
      epochReset: acc.epochReset,
      cursorReset: acc.cursorReset,
      processedEvents: acc.processedEvents,
      duplicateEvents: acc.duplicateEvents,
      ignoredEvents: acc.ignoredEvents,
      appliedSignals: acc.appliedSignals,
      rejectedSignals: acc.rejectedSignals,
      ownershipEvidence: acc.ownershipEvidence,
      ownershipApplied: acc.ownershipApplied,
      unmappedEvidence: acc.unmappedEvidence,
      updatedPlaces: [...acc.updatedPlaces],
      snapshotsRequested: acc.snapshotsRequested,
      snapshotsApplied: acc.snapshotsApplied,
      threats: [...acc.threats],
      threatsApplied: acc.threatsApplied,
      threatsRejected: acc.threatsRejected,
      memoryEvents: [...acc.memoryEvents],
      memoryPending: this.#pendingMemory.length,
      truncated: acc.truncated,
      hasMore: acc.hasMore,
      errors: [...acc.errors],
      signals: [...acc.signals],
    };
    this.#lastTick = result;
    const onTick = this.#onTick;
    if (onTick !== undefined) {
      try {
        onTick(result);
      } catch (error: unknown) {
        this.#logWarn(`onTick callback failed: ${errorMessage(error)}`);
      }
    }
    return result;
  }

  async #pollEvents(
    adapter: AdapterContextPort,
    capabilityFirstSeq: number | null,
    limit: number,
    nowMs: number,
    acc: TickAccumulator,
  ): Promise<void> {
    let since: number | null = this.#cursor;
    let pages = 0;
    let epochRetried = false;
    let cursorRetried = false;

    for (;;) {
      const query: AdapterPlayerEventsQuery = {
        limit,
        ...(since !== null ? { since } : {}),
      };
      let batch: AdapterEventBatch;
      try {
        batch = await adapter.getPlayerEvents(query);
      } catch (error: unknown) {
        const message = errorMessage(error);
        acc.errors.push(`events: ${message}`);
        this.#logError(`getPlayerEvents failed: ${message}`);
        return;
      }
      if (!isAdapterEventBatchLike(batch)) {
        acc.errors.push('events: invalid batch response');
        this.#logError('getPlayerEvents returned an invalid batch');
        return;
      }

      const batchEpoch = readEpochToken(batch.epoch);
      if (batchEpoch !== null) {
        if (this.#epoch === null) {
          this.#epoch = batchEpoch;
        } else if (batchEpoch !== this.#epoch) {
          if (epochRetried) {
            acc.errors.push('events: epoch kept changing during refresh');
            this.#logError('event epoch changed twice during one tick; aborting event poll');
            return;
          }
          epochRetried = true;
          acc.epochReset = true;
          this.#resetStream(batchEpoch);
          since = null;
          continue;
        }
      }

      // Epoch-less adapter whose cursor is ahead of the server's latest seq.
      if (
        batch.events.length === 0
        && since !== null
        && typeof batch.latestSeq === 'number'
        && Number.isSafeInteger(batch.latestSeq)
        && since > batch.latestSeq + 1
      ) {
        const resetTo = capabilityFirstSeq ?? nonNegativeIntegerOrNull(batch.earliestSeq) ?? 1;
        if (!cursorRetried && resetTo < since) {
          cursorRetried = true;
          acc.cursorReset = true;
          this.#cursor = resetTo;
          this.#seenSeqs.clear();
          since = resetTo;
          continue;
        }
      }

      if (batch.truncated === true) acc.truncated = true;
      const epochForEvents = this.#epoch;
      const normalizeOptions = this.#actionNormalizeOptions(epochForEvents);
      let maxSeqInBatch: number | null = null;
      for (const rawEvent of batch.events) {
        const normalized = normalizePlayerActionEvent(rawEvent, normalizeOptions);
        if (normalized === null) {
          acc.ignoredEvents += 1;
          continue;
        }
        if (this.#seenSeqs.has(normalized.seq)) {
          acc.duplicateEvents += 1;
          continue;
        }
        this.#rememberSeq(normalized.seq);
        acc.processedEvents += 1;
        maxSeqInBatch = maxSeqInBatch === null ? normalized.seq : Math.max(maxSeqInBatch, normalized.seq);
        this.#handleActionEvent(normalized, nowMs, acc);
      }

      const echoedNext = batch.nextSeq;
      const nextCursor = Math.max(
        echoedNext,
        maxSeqInBatch !== null ? maxSeqInBatch + 1 : 0,
        since ?? 0,
      );
      this.#cursor = nextCursor;
      since = nextCursor;
      pages += 1;
      acc.hasMore = batch.hasMore === true;
      if (batch.hasMore !== true) break;
      if (pages >= this.#maxPagesPerTick) break;
    }
  }

  #handleActionEvent(event: NormalizedActionEvent, nowMs: number, acc: TickAccumulator): void {
    if (this.#world.applySignal(event.signal)) {
      acc.appliedSignals += 1;
      acc.signals.push(event.signal);
    } else {
      acc.rejectedSignals += 1;
    }

    const appliedPlaceIds: string[] = [];
    const evidence = event.ownership;
    if (evidence !== undefined) {
      acc.ownershipEvidence += 1;
      const places = this.#world.places();
      const resolver = this.#resolvePlaceIds ?? defaultResolvePlaceIds;
      let matched: readonly string[];
      try {
        matched = resolver(evidence, places);
      } catch (error: unknown) {
        const message = errorMessage(error);
        acc.errors.push(`resolvePlaceIds: ${message}`);
        this.#logError(`place resolver failed: ${message}`);
        matched = [];
      }
      const uniqueIds = [...new Set(matched)];
      for (const placeId of uniqueIds) {
        const before = this.#world.getPlace(placeId);
        if (before === undefined) continue;
        const updated = this.#world.applyOwnership(placeId, evidence, nowMs);
        if (updated === undefined) continue;
        acc.ownershipApplied += 1;
        appliedPlaceIds.push(placeId);
        if (!acc.updatedPlaceSet.has(placeId)) {
          acc.updatedPlaceSet.add(placeId);
          acc.updatedPlaces.push(placeId);
        }
        if (updated.affiliation !== before.affiliation || updated.ownerRef !== before.ownerRef) {
          acc.memoryEvents.push(placeOwnershipMemoryEvent(updated, before, event, this.#scope));
        }
      }
      if (appliedPlaceIds.length === 0) {
        acc.unmappedEvidence += 1;
      } else if (this.#onOwnershipEvidence !== undefined) {
        try {
          this.#onOwnershipEvidence(evidence, appliedPlaceIds);
        } catch (error: unknown) {
          const message = errorMessage(error);
          acc.errors.push(`onOwnershipEvidence: ${message}`);
          this.#logWarn(`onOwnershipEvidence callback failed: ${message}`);
        }
      }
    }

    if (event.threat !== undefined) {
      if (this.#world.observeThreat(event.threat)) {
        acc.threatsApplied += 1;
        acc.threats.push(event.threat);
      } else {
        acc.threatsRejected += 1;
      }
    }

    const memoryType = MEMORY_EVENT_TYPES.get(event.type);
    if (memoryType !== undefined) {
      acc.memoryEvents.push(memoryEventForAction(event, memoryType, this.#scope, appliedPlaceIds));
    }

    if (this.#onEvent !== undefined) {
      try {
        this.#onEvent(event);
      } catch (error: unknown) {
        const message = errorMessage(error);
        acc.errors.push(`onEvent: ${message}`);
        this.#logWarn(`onEvent callback failed: ${message}`);
      }
    }
  }

  async #pollSnapshots(adapter: AdapterContextPort, nowMs: number, acc: TickAccumulator): Promise<void> {
    for (const target of this.#snapshotTargets) {
      acc.snapshotsRequested += 1;
      let snapshot: PlayerSnapshot | null;
      try {
        snapshot = await adapter.getPlayerSnapshot(target.ref);
      } catch (error: unknown) {
        const message = errorMessage(error);
        acc.errors.push(`snapshot(${target.key}): ${message}`);
        this.#logWarn(`getPlayerSnapshot failed for ${target.key}: ${message}`);
        continue;
      }
      if (snapshot === null) continue;
      const normalized = normalizePlayerSnapshot(snapshot, this.#snapshotNormalizeOptions());
      if (normalized === null) {
        acc.errors.push(`snapshot(${target.key}): malformed snapshot rejected`);
        this.#logWarn(`snapshot rejected for ${target.key}`);
        continue;
      }
      if (normalized.expiresAt <= nowMs) {
        acc.rejectedSignals += 1;
        this.#logDebug(`snapshot for ${target.key} is stale; ignored`);
        continue;
      }
      if (!this.#world.applySignal(normalized.signal)) {
        acc.rejectedSignals += 1;
        continue;
      }
      acc.appliedSignals += 1;
      acc.snapshotsApplied += 1;
      acc.signals.push(normalized.signal);
      this.#snapshots.set(normalized.key, normalized);
      if (this.#onSnapshot !== undefined) {
        try {
          this.#onSnapshot(normalized);
        } catch (error: unknown) {
          const message = errorMessage(error);
          acc.errors.push(`onSnapshot: ${message}`);
          this.#logWarn(`onSnapshot callback failed: ${message}`);
        }
      }
    }
  }

  #applyThreatList(threats: readonly ThreatSignal[], acc: TickAccumulator): void {
    for (const threat of threats) {
      if (this.#world.observeThreat(threat)) {
        acc.threatsApplied += 1;
        acc.threats.push(threat);
      } else {
        acc.threatsRejected += 1;
      }
    }
  }

  #finishUnavailable(
    nowMs: number,
    reason: PassiveUnavailableReason,
    previousCursor: number | null,
  ): PassiveTickResult {
    this.#noteAvailability(reason);
    const base = emptyResult(nowMs, reason === 'adapter-error' ? 'error' : 'unavailable', previousCursor, this.#cursor);
    const result: PassiveTickResult = {
      ...base,
      reason,
      ...(this.#epoch !== null ? { epoch: this.#epoch } : {}),
      memoryPending: this.#pendingMemory.length,
    };
    this.#lastTick = result;
    return result;
  }

  #resetStream(epoch: string): void {
    this.#epoch = epoch;
    this.#cursor = null;
    this.#seenSeqs.clear();
  }

  #rememberSeq(seq: number): void {
    this.#seenSeqs.add(seq);
    while (this.#seenSeqs.size > this.#maxSeenSequences) {
      const oldest = this.#seenSeqs.values().next();
      if (oldest.done === true) break;
      this.#seenSeqs.delete(oldest.value);
    }
  }

  #pruneSnapshots(nowMs: number): void {
    for (const [key, snapshot] of this.#snapshots) {
      if (snapshot.expiresAt <= nowMs) this.#snapshots.delete(key);
    }
  }

  #enqueueMemory(events: readonly PassiveMemoryEvent[]): void {
    for (const event of events) {
      if (this.#pendingMemory.length >= this.#maxPendingMemoryEvents) {
        const overflow = this.#pendingMemory.length - this.#maxPendingMemoryEvents + 1;
        this.#pendingMemory.splice(0, overflow);
        this.#logWarn('pending memory queue full; dropped oldest pending event(s)');
      }
      this.#pendingMemory.push(event);
    }
  }

  #actionNormalizeOptions(epoch: string | null): NormalizeActionEventOptions {
    return {
      ...(this.#identity !== undefined ? { identity: this.#identity } : {}),
      ...(this.#scope !== undefined ? { scope: this.#scope } : {}),
      ...(epoch !== null ? { epoch } : {}),
      confidence: this.#eventConfidence,
      eventFreshnessMs: this.#eventFreshnessMs,
      threatFreshnessMs: this.#threatFreshnessMs,
      unknownEvents: this.#unknownEvents,
    };
  }

  #snapshotNormalizeOptions(): NormalizeSnapshotOptions {
    return {
      ...(this.#identity !== undefined ? { identity: this.#identity } : {}),
      ...(this.#scope !== undefined ? { scope: this.#scope } : {}),
      confidence: this.#snapshotConfidence,
      snapshotFreshnessMs: this.#snapshotFreshnessMs,
    };
  }

  #noteAvailability(reason: string | null): void {
    if (reason === this.#lastUnavailableReason) return;
    if (reason !== null) {
      this.#logDebug(`adapter context unavailable (${reason})`);
    } else if (this.#lastUnavailableReason !== null) {
      this.#logDebug('adapter context available again');
    }
    this.#lastUnavailableReason = reason;
  }

  #logDebug(message: string): void {
    this.#logger?.debug(`perception.passive: ${message}`);
  }

  #logWarn(message: string): void {
    this.#logger?.warn(`perception.passive: ${message}`);
  }

  #logError(message: string): void {
    this.#logger?.error(`perception.passive: ${message}`);
  }
}

function buildSnapshotTargets(options: PassivePerceptionOptions): readonly SnapshotTarget[] {
  const configured = options.snapshotTargets;
  const raw: readonly AdapterPlayerRef[] = configured ?? [
    ...(options.identity?.self !== undefined ? [options.identity.self] : []),
    ...(options.identity?.owner !== undefined ? [options.identity.owner] : []),
    ...(options.identity?.ownerAliases ?? []),
  ];
  const seen = new Set<string>();
  const targets: SnapshotTarget[] = [];
  for (const ref of raw) {
    const canonical = canonicalPlayerRef(ref);
    const key = playerRefKey(ref);
    if (canonical === null || key === null || seen.has(key)) continue;
    seen.add(key);
    targets.push({ key, ref: canonical });
  }
  return targets;
}

function memoryEventForAction(
  event: NormalizedActionEvent,
  type: PassiveMemoryEventType,
  scope: WorldSignalScope | undefined,
  placeIds: readonly string[],
): PassiveMemoryEvent {
  return {
    id: `memory:${event.signal.id ?? `${event.type}:${event.seq}`}`,
    type,
    at: event.at,
    seq: event.seq,
    ...(scope !== undefined ? { scope } : {}),
    summary: describeNormalizedActionPayload(event.signal.payload),
    actorRole: event.actorRole,
    signal: event.signal,
    ...(event.ownership !== undefined ? { ownership: event.ownership } : {}),
    ...(placeIds.length > 0 ? { placeIds: [...placeIds] } : {}),
  };
}

function placeOwnershipMemoryEvent(
  updated: PerceivedPlace,
  before: PerceivedPlace,
  event: NormalizedActionEvent,
  scope: WorldSignalScope | undefined,
): PassiveMemoryEvent {
  let summary = `place ${updated.id} (${updated.label}) affiliation ${before.affiliation} -> ${updated.affiliation}`;
  if (before.ownerRef !== updated.ownerRef) {
    summary += `, ownerRef ${before.ownerRef ?? 'unknown'} -> ${updated.ownerRef ?? 'unknown'}`;
  }
  return {
    id: `memory:place-ownership:${updated.id}:${event.signal.id ?? `${event.type}:${event.seq}`}`,
    type: 'place-ownership-changed',
    at: event.at,
    seq: event.seq,
    ...(scope !== undefined ? { scope } : {}),
    summary,
    actorRole: event.actorRole,
    signal: event.signal,
    ...(event.ownership !== undefined ? { ownership: event.ownership } : {}),
    placeIds: [updated.id],
  };
}

/** Factory mirroring the other perception constructors. */
export function createPassivePerception(options: PassivePerceptionOptions): PassivePerceptionRuntime {
  return new PassivePerceptionRuntime(options);
}
