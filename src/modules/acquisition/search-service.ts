/**
 * Container search & retrieval domain service (`mc_search` / `mc_get`).
 *
 * `search` merges three layers into one deduplicated, ranked result list:
 *   1. the persistent container item index (`ContainerIndexPort`, usually the
 *      PostgreSQL atlas repository),
 *   2. an optional legacy chest-memory supplement (`MemoryChestPort`),
 *   3. a live scan of nearby loaded containers (`LiveContainerScannerPort`).
 * Hits are tagged `live` (confirmed by the live scan in this call) or
 * `indexed` (persistent index / legacy memory cache). Cached rows only change
 * by overwrite: `lastVerifiedAt` is display/ordering metadata, and no
 * candidate is hidden, expired or skipped because of its age. Every hit gets
 * a deterministic session-unique id (`srch_<fnv64-base36>`) registered in a
 * bounded `SearchResultRegistry`, so `get({id})` resolves across calls.
 *
 * `get` resolves the id (or item/from convenience arguments) to a container,
 * asks the injected `GetItemExecutionPort` to pathfind/open/withdraw/close/
 * verify, and reports success only when the port confirms `ok`, `verified`
 * and `withdrawn >= requested`. It never throws: every failure (invalid
 * args, missing port, port rejection, cancellation, timeout, lost id) is
 * returned as a structured `GetResult` with `ok: false` and a reason.
 */
import type { ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import type { ActionContext } from '../../ports/session.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { normalizeItemName } from '../knowledge/index.ts';
import {
  containerPositionKey,
  normalizePerceptionScope,
  perceptionScopeKey,
  type ContainerItemIndexRecord,
  type ContainerItemSearchQuery,
} from '../perception/index.ts';
import { asRecord, errorMessageOf, isRecord } from './guards.ts';
import type {
  ContainerIndexPort,
  GetItemExecutionPort,
  LiveContainerScanRequest,
  LiveContainerScannerPort,
  MemoryChestPort,
  WithdrawContainerItemOutcome,
  WithdrawContainerItemRequest,
} from './search-ports.ts';
import {
  GET_REASONS,
  SEARCH_WARNINGS,
  type GetContainerRef,
  type GetResult,
  type SearchItemSource,
  type SearchItemStatus,
  type SearchResult,
  type SearchResultItem,
  type SearchScope,
} from './search-types.ts';
import type { Vec3 } from './types.ts';

/* --------------------------------- defaults -------------------------------- */

/** Harbor default for the live scan when `near`/`center` is given without `radius`. */
export const DEFAULT_SEARCH_RADIUS = 32;
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;
export const DEFAULT_SEARCH_REGISTRY_CAPACITY = 512;

/** Upper bound on rows fetched from the persistent index per search. */
const MAX_INDEX_FETCH_LIMIT = 1000;
const MIN_INDEX_FETCH_LIMIT = 64;
const INDEX_FETCH_MULTIPLIER = 4;
/** Timestamp used when an estimated index decrement has no prior verification time. */
const STALE_VERIFIED_AT = '1970-01-01T00:00:00.000Z';
/** Largest delay accepted by the host timer; longer waits reschedule. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/* ---------------------------------- types ---------------------------------- */

export interface SearchServiceDeps {
  readonly clock: ClockPort;
  readonly ids?: IdPort | undefined;
  readonly logger?: LoggerPort | undefined;
  /** Persistent container item index (mirror of `AtlasRepository` subset). */
  readonly index?: ContainerIndexPort | undefined;
  readonly liveScanner?: LiveContainerScannerPort | undefined;
  readonly memoryChests?: MemoryChestPort | undefined;
  readonly getExecutor?: GetItemExecutionPort | undefined;
  /** Optional fallback origin (e.g. current player position) when `near`/`center` is omitted. */
  readonly resolveOrigin?: ((ctx: ActionContext) => Vec3 | null | Promise<Vec3 | null>) | undefined;
  /** Shared registry; when omitted the service creates its own. */
  readonly registry?: SearchResultRegistry | undefined;
  /** Fallback radius when `near`/`center` is given without `radius` (default 32). */
  readonly defaultRadius?: number | undefined;
  /** Default result limit (default 20). */
  readonly defaultLimit?: number | undefined;
  /** Hard cap for the result limit (default 100). */
  readonly maxResults?: number | undefined;
  /** Capacity of the auto-created registry (default 512). */
  readonly registryCapacity?: number | undefined;
}

export interface SearchService {
  search(args: unknown, ctx: ActionContext): Promise<SearchResult>;
  get(args: unknown, ctx: ActionContext): Promise<GetResult>;
  /** Drops every registered search result id (handles become not found). */
  clearRegistry(): void;
}

/** Registered locator for one search hit, resolvable by `get({id})`. */
export interface SearchHandle {
  readonly id: string;
  readonly item: string;
  readonly scopeKey: string;
  readonly containerPosKey: string;
  readonly position: Vec3;
  readonly containerType?: string | undefined;
  readonly count: number;
  readonly status: SearchItemStatus;
  readonly source: SearchItemSource;
  readonly dimension: string;
  readonly lastVerifiedAt?: string | undefined;
  readonly sourceId?: string | undefined;
}

interface ParsedSearchArgs {
  readonly item: string;
  readonly minCount: number;
  readonly origin: Vec3 | null;
  readonly radius?: number | undefined;
  readonly includeLive: boolean;
  readonly includeIndexed: boolean;
  readonly includeUnloaded: boolean;
  readonly limit: number;
}

interface ScopeInfo {
  readonly scope: SearchScope;
  readonly scopeKey: string;
  readonly dimension: string;
}

interface NormalizedRecord {
  readonly item: string;
  readonly count: number;
  readonly containerPosKey: string;
  readonly position: Vec3;
  readonly containerType?: string | undefined;
  readonly lastVerifiedAt?: string | undefined;
  readonly confidence: number;
  readonly sourceId?: string | undefined;
}

interface CandidateBucket {
  readonly live?: NormalizedRecord | undefined;
  readonly indexed?: NormalizedRecord | undefined;
  readonly memory?: NormalizedRecord | undefined;
}

interface SelectedCandidate {
  readonly position: Vec3;
  readonly count: number;
  readonly containerType?: string | undefined;
  readonly confidence: number;
  readonly lastVerifiedAt?: string | undefined;
  readonly sourceId?: string | undefined;
  readonly source: SearchItemSource;
  readonly status: SearchItemStatus;
  readonly reason?: string | undefined;
}

interface MergedCandidate {
  readonly handle: SearchHandle;
  readonly result: SearchResultItem;
}

interface ResolvedTarget {
  readonly item: string;
  readonly container: GetContainerRef;
  readonly searchId?: string | undefined;
  readonly expectedCount?: number | undefined;
  readonly status?: SearchItemStatus | undefined;
  readonly source?: SearchItemSource | undefined;
  readonly lastVerifiedAt?: string | undefined;
}

interface MappedFailure {
  readonly reason: string;
  readonly error: string;
  readonly message: string;
}

interface ParsedOutcome {
  readonly ok: boolean;
  readonly withdrawn: number;
  readonly verified: boolean;
  readonly remaining?: number | undefined;
  readonly reason?: string | undefined;
  readonly error?: string | undefined;
  readonly message?: string | undefined;
  readonly containerPosition?: Vec3 | undefined;
  readonly containerType?: string | undefined;
}

interface GetFailureInput {
  readonly item: string;
  readonly requested: number;
  readonly reason: string;
  readonly message: string;
  readonly error?: string | undefined;
  readonly id?: string | undefined;
  readonly container?: GetContainerRef | undefined;
  readonly status?: SearchItemStatus | undefined;
  readonly source?: SearchItemSource | undefined;
  readonly withdrawn?: number | undefined;
  readonly verified?: boolean | undefined;
  readonly remaining?: number | undefined;
  readonly indexUpdated?: boolean | undefined;
  readonly warnings?: readonly string[] | undefined;
}

interface IndexUpdateInput {
  readonly scopeKey: string;
  readonly item: string;
  readonly container: GetContainerRef;
  readonly withdrawn: number;
  readonly remaining?: number | undefined;
  readonly expectedCount?: number | undefined;
  readonly lastVerifiedAt?: string | undefined;
}

interface IndexUpdateOutcome {
  readonly updated: boolean;
  readonly warnings: readonly string[];
  /** Stock after the update (`0` when the row was deleted), if a plan existed. */
  readonly countAfter?: number | undefined;
}

type IndexUpdatePlan =
  | { readonly kind: 'delete' }
  | { readonly kind: 'upsert'; readonly record: ContainerItemIndexRecord };

type RaceOutcome<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'error'; readonly error: unknown };

/* --------------------------- session result registry ----------------------- */

/**
 * Bounded in-memory registry of search handles (LRU refresh on resolve).
 * Evicted ids are remembered as tombstones so `get` can distinguish an
 * expired search result (`SEARCH_RESULT_STALE`) from an unknown id
 * (`SEARCH_RESULT_NOT_FOUND`).
 */
export class SearchResultRegistry {
  private readonly capacity: number;
  private readonly entries = new Map<string, SearchHandle>();
  private readonly evicted = new Map<string, { readonly item: string; readonly scopeKey: string }>();

  constructor(capacity: number = DEFAULT_SEARCH_REGISTRY_CAPACITY) {
    this.capacity = Number.isFinite(capacity) && capacity >= 1
      ? Math.floor(capacity)
      : DEFAULT_SEARCH_REGISTRY_CAPACITY;
  }

  get size(): number {
    return this.entries.size;
  }

  register(handle: SearchHandle): void {
    if (this.entries.has(handle.id)) this.entries.delete(handle.id);
    this.entries.set(handle.id, handle);
    this.evicted.delete(handle.id);
    this.trim();
  }

  resolve(id: string, scopeKey?: string): SearchHandle | null {
    const handle = this.entries.get(id);
    if (handle === undefined) return null;
    if (scopeKey !== undefined && handle.scopeKey !== scopeKey) return null;
    this.entries.delete(id);
    this.entries.set(id, handle);
    return handle;
  }

  peek(id: string): SearchHandle | null {
    return this.entries.get(id) ?? null;
  }

  /** Drops one handle and remembers it as an expired id (same scope only). */
  remove(id: string): void {
    const handle = this.entries.get(id);
    if (handle === undefined) return;
    this.entries.delete(id);
    this.rememberEvicted(handle);
  }

  wasEvicted(id: string): boolean {
    return this.evicted.has(id);
  }

  /** Minimal info about an evicted id, for scope-checked `SEARCH_RESULT_STALE`. */
  evictedInfo(id: string): { readonly item: string; readonly scopeKey: string } | null {
    return this.evicted.get(id) ?? null;
  }

  clear(): void {
    this.entries.clear();
    this.evicted.clear();
  }

  private rememberEvicted(handle: SearchHandle): void {
    this.evicted.delete(handle.id);
    this.evicted.set(handle.id, { item: handle.item, scopeKey: handle.scopeKey });
    while (this.evicted.size > this.capacity * 2) {
      const oldest = this.evicted.keys().next().value;
      if (oldest === undefined) break;
      this.evicted.delete(oldest);
    }
  }

  private trim(): void {
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const handle = this.entries.get(oldest);
      this.entries.delete(oldest);
      if (handle !== undefined) this.rememberEvicted(handle);
    }
  }
}

/* ------------------------------- id generation ----------------------------- */

/**
 * Deterministic 64-bit FNV-1a hash (base36) of `(scopeKey, item, containerPosKey)`.
 * The same container item always maps to the same id within a session, so
 * repeated searches refresh the registry entry instead of minting new ids.
 */
export function searchResultId(item: string, scopeKey: string, containerPosKey: string): string {
  const text = `${scopeKey}\u0000${normalizeItemName(item)}\u0000${containerPosKey}`;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    hash ^= BigInt(code & 0xff);
    hash = (hash * prime) & mask;
    hash ^= BigInt(code >> 8);
    hash = (hash * prime) & mask;
  }
  return `srch_${hash.toString(36)}`;
}

/* ----------------------------- pure arg helpers ---------------------------- */

function scopeFromContext(ctx: ActionContext): ScopeInfo {
  const normalized = normalizePerceptionScope(ctx.identity);
  const scope: SearchScope = {
    serverKey: normalized.serverKey,
    dimension: normalized.dimension,
    ...(normalized.worldId !== undefined ? { worldId: normalized.worldId } : {}),
  };
  return {
    scope,
    scopeKey: perceptionScopeKey(normalized),
    dimension: normalized.dimension,
  };
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function parseVec3Input(value: unknown): Vec3 | null {
  let rawX: unknown;
  let rawY: unknown;
  let rawZ: unknown;
  if (isUnknownArray(value)) {
    if (value.length < 3) return null;
    rawX = value[0];
    rawY = value[1];
    rawZ = value[2];
  } else if (isRecord(value)) {
    rawX = value['x'];
    rawY = value['y'];
    rawZ = value['z'];
  } else {
    return null;
  }
  if (
    typeof rawX !== 'number' || !Number.isFinite(rawX)
    || typeof rawY !== 'number' || !Number.isFinite(rawY)
    || typeof rawZ !== 'number' || !Number.isFinite(rawZ)
  ) {
    return null;
  }
  return { x: rawX, y: rawY, z: rawZ };
}

function normalizeBlockPosition(value: unknown): Vec3 | null {
  const parsed = parseVec3Input(value);
  if (parsed === null) return null;
  return { x: Math.floor(parsed.x), y: Math.floor(parsed.y), z: Math.floor(parsed.z) };
}

function parseFromInput(value: unknown): Vec3 | null {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    const parts = text.split(/[\s,]+/u);
    if (parts.length !== 3) return null;
    const rawX = parts[0];
    const rawY = parts[1];
    const rawZ = parts[2];
    if (rawX === undefined || rawY === undefined || rawZ === undefined) return null;
    const x = Number(rawX);
    const y = Number(rawY);
    const z = Number(rawZ);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
  }
  return normalizeBlockPosition(value);
}

function parsePositiveInt(value: unknown, fallback: number, field: string): number {
  if (value === undefined || value === null) return fallback;
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN;
  const intValue = Math.floor(numeric);
  if (!Number.isFinite(numeric) || intValue < 1) {
    throw new AgentError(CODES.INVALID_ARGS, `${field} must be a positive integer`);
  }
  return intValue;
}

function parseOptionalPositiveNumber(value: unknown, fallback: number, field: string): number {
  if (value === undefined || value === null) return fallback;
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new AgentError(CODES.INVALID_ARGS, `${field} must be a positive number`);
  }
  return numeric;
}

function parseOptionalBoolean(value: unknown, fallback: boolean, field: string): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') {
    throw new AgentError(CODES.INVALID_ARGS, `${field} must be a boolean`);
  }
  return value;
}

/* ---------------------------- value normalization -------------------------- */

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function positiveCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const count = Math.floor(value);
  return count > 0 ? count : null;
}

function clampConfidence(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function validIsoOrUndefined(value: unknown): string | undefined {
  const text = nonEmptyString(value);
  if (text === undefined) return undefined;
  return Number.isNaN(Date.parse(text)) ? undefined : text;
}

function buildNormalizedRecord(input: {
  readonly item: string;
  readonly count: number;
  readonly position: Vec3;
  readonly containerType?: string | undefined;
  readonly lastVerifiedAt?: string | undefined;
  readonly confidence: number;
  readonly sourceId?: string | undefined;
}): NormalizedRecord {
  return {
    item: input.item,
    count: input.count,
    containerPosKey: containerPositionKey(input.position),
    position: input.position,
    ...(input.containerType !== undefined ? { containerType: input.containerType } : {}),
    ...(input.lastVerifiedAt !== undefined ? { lastVerifiedAt: input.lastVerifiedAt } : {}),
    confidence: input.confidence,
    ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
  };
}

function normalizeContainerRow(
  raw: unknown,
  options: {
    readonly expectedScopeKey: string;
    readonly fallbackTimestamp?: string | undefined;
    readonly defaultConfidence: number;
    readonly fallbackSourceId: string;
  },
): NormalizedRecord | null {
  const row = asRecord(raw);
  const rawScope = row['scopeKey'];
  if (typeof rawScope !== 'string' || rawScope !== options.expectedScopeKey) return null;
  const rawItem = row['itemId'];
  if (typeof rawItem !== 'string') return null;
  const item = normalizeItemName(rawItem);
  if (item === '') return null;
  const count = positiveCount(row['count']);
  if (count === null) return null;
  const position = normalizeBlockPosition(row['containerPos']);
  if (position === null) return null;
  const lastVerifiedAt = validIsoOrUndefined(row['lastVerifiedAt']) ?? options.fallbackTimestamp;
  const containerType = nonEmptyString(row['containerType']);
  const confidence = clampConfidence(row['confidence'], options.defaultConfidence);
  const sourceId = nonEmptyString(row['source']) ?? options.fallbackSourceId;
  return buildNormalizedRecord({
    item,
    count,
    position,
    confidence,
    sourceId,
    ...(containerType !== undefined ? { containerType } : {}),
    ...(lastVerifiedAt !== undefined ? { lastVerifiedAt } : {}),
  });
}

function normalizeIndexRow(raw: ContainerItemIndexRecord, expectedScopeKey: string): NormalizedRecord | null {
  return normalizeContainerRow(raw, {
    expectedScopeKey,
    defaultConfidence: 0.5,
    fallbackSourceId: 'container_index',
  });
}

function normalizeLiveRow(
  raw: ContainerItemIndexRecord,
  expectedScopeKey: string,
  nowIso: string,
): NormalizedRecord | null {
  return normalizeContainerRow(raw, {
    expectedScopeKey,
    fallbackTimestamp: nowIso,
    defaultConfidence: 1,
    fallbackSourceId: 'live_scan',
  });
}

function normalizeMemoryRow(
  raw: unknown,
  wantedItem: string,
  expectedScopeKey: string,
): NormalizedRecord | null {
  const chest = asRecord(raw);
  const rawScope = chest['scopeKey'];
  if (typeof rawScope !== 'string' || rawScope !== expectedScopeKey) return null;
  const position = normalizeBlockPosition(chest['position']);
  if (position === null) return null;
  const counts = chest['counts'];
  if (!isRecord(counts)) return null;
  let total = 0;
  for (const [name, value] of Object.entries(counts)) {
    if (normalizeItemName(name) !== wantedItem) continue;
    const count = positiveCount(value);
    if (count !== null) total += count;
  }
  if (total <= 0) return null;
  const lastVerifiedAt = validIsoOrUndefined(chest['lastInspectedAt']);
  const containerType = nonEmptyString(chest['containerType']);
  const sourceId = nonEmptyString(chest['sourceId']) ?? 'memory_chests';
  return buildNormalizedRecord({
    item: wantedItem,
    count: total,
    position,
    confidence: 0.5,
    sourceId,
    ...(containerType !== undefined ? { containerType } : {}),
    ...(lastVerifiedAt !== undefined ? { lastVerifiedAt } : {}),
  });
}

function toIndexRecord(
  record: NormalizedRecord,
  scopeKey: string,
  nowIso: string,
): ContainerItemIndexRecord {
  return {
    scopeKey,
    itemId: record.item,
    containerPosKey: record.containerPosKey,
    count: record.count,
    ...(record.containerType !== undefined ? { containerType: record.containerType } : {}),
    containerPos: record.position,
    lastVerifiedAt: record.lastVerifiedAt ?? nowIso,
    source: record.sourceId ?? 'live_scan',
    confidence: record.confidence,
  };
}

/* -------------------------------- merge/rank ------------------------------- */

/** Timestamp ordering helper only: old values never expire or hide a row. */
function verifiedMs(record: NormalizedRecord): number {
  const raw = record.lastVerifiedAt;
  if (raw === undefined) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function selectCandidate(bucket: CandidateBucket): SelectedCandidate | null {
  const { live, indexed, memory } = bucket;
  if (live !== undefined) {
    const containerType = live.containerType ?? indexed?.containerType ?? memory?.containerType;
    return {
      position: live.position,
      count: live.count,
      confidence: live.confidence,
      source: 'live',
      status: 'live',
      ...(containerType !== undefined ? { containerType } : {}),
      ...(live.lastVerifiedAt !== undefined ? { lastVerifiedAt: live.lastVerifiedAt } : {}),
      ...(live.sourceId !== undefined ? { sourceId: live.sourceId } : {}),
    };
  }
  if (indexed !== undefined && memory !== undefined) {
    /* Both layers describe a cached container; show the more recently verified
     * metadata without dropping or summing the record (no double counting). */
    const primary = verifiedMs(memory) > verifiedMs(indexed) ? memory : indexed;
    const containerType = indexed.containerType ?? memory.containerType;
    const sourceId = primary.sourceId
      ?? (primary === indexed ? memory.sourceId : indexed.sourceId);
    return {
      position: primary.position,
      count: primary.count,
      confidence: primary.confidence,
      source: 'mixed',
      status: 'indexed',
      ...(containerType !== undefined ? { containerType } : {}),
      ...(primary.lastVerifiedAt !== undefined ? { lastVerifiedAt: primary.lastVerifiedAt } : {}),
      ...(sourceId !== undefined ? { sourceId } : {}),
    };
  }
  const record = indexed ?? memory;
  if (record === undefined) return null;
  const source: SearchItemSource = indexed !== undefined ? 'indexed' : 'memory';
  return {
    position: record.position,
    count: record.count,
    confidence: record.confidence,
    source,
    status: 'indexed',
    ...(record.containerType !== undefined ? { containerType: record.containerType } : {}),
    ...(record.lastVerifiedAt !== undefined ? { lastVerifiedAt: record.lastVerifiedAt } : {}),
    ...(record.sourceId !== undefined ? { sourceId: record.sourceId } : {}),
  };
}

function distanceBetween(a: Vec3, b: Vec3): number {
  return Math.round(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) * 100) / 100;
}

function matchesSpatialFilter(position: Vec3, parsed: ParsedSearchArgs): boolean {
  if (parsed.origin === null) return true;
  if (parsed.radius === undefined) return true;
  return distanceBetween(parsed.origin, position) <= parsed.radius;
}

const STATUS_RANK: Readonly<Record<SearchItemStatus, number>> = {
  live: 0,
  indexed: 1,
};

function compareMerged(a: MergedCandidate, b: MergedCandidate): number {
  const statusDiff = STATUS_RANK[a.result.status] - STATUS_RANK[b.result.status];
  if (statusDiff !== 0) return statusDiff;
  const distanceA = a.result.distance;
  const distanceB = b.result.distance;
  if (distanceA !== undefined && distanceB !== undefined && distanceA !== distanceB) {
    return distanceA - distanceB;
  }
  if (a.result.count !== b.result.count) return b.result.count - a.result.count;
  const confidenceA = a.result.confidence ?? 0;
  const confidenceB = b.result.confidence ?? 0;
  if (confidenceA !== confidenceB) return confidenceB - confidenceA;
  if (a.result.containerPosKey < b.result.containerPosKey) return -1;
  if (a.result.containerPosKey > b.result.containerPosKey) return 1;
  if (a.result.id < b.result.id) return -1;
  if (a.result.id > b.result.id) return 1;
  return 0;
}

/* ------------------------------- get helpers ------------------------------- */

function buildResultContainer(base: GetContainerRef, outcome: ParsedOutcome): GetContainerRef {
  const position = outcome.containerPosition ?? base.position;
  const type = outcome.containerType ?? base.type;
  return {
    position,
    containerPosKey: outcome.containerPosition !== undefined
      ? containerPositionKey(position)
      : base.containerPosKey,
    ...(type !== undefined ? { type } : {}),
    ...(base.dimension !== undefined ? { dimension: base.dimension } : {}),
  };
}

function getFailure(input: GetFailureInput): GetResult {
  return {
    ok: false,
    action: 'get',
    ...(input.id !== undefined ? { id: input.id } : {}),
    item: input.item,
    requested: input.requested,
    withdrawn: input.withdrawn ?? 0,
    verified: input.verified ?? false,
    ...(input.remaining !== undefined ? { remaining: input.remaining } : {}),
    ...(input.container !== undefined ? { container: input.container } : {}),
    ...(input.container !== undefined ? { from: input.container.containerPosKey } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.source !== undefined ? { source: input.source } : {}),
    reason: input.reason,
    error: input.error ?? input.reason,
    message: input.message,
    ...(input.indexUpdated === true ? { indexUpdated: true } : {}),
    ...(input.warnings !== undefined && input.warnings.length > 0 ? { warnings: input.warnings } : {}),
  };
}

function parseWithdrawOutcome(raw: unknown): ParsedOutcome {
  const record = asRecord(raw);
  const withdrawnRaw = record['withdrawn'];
  const withdrawnValue = typeof withdrawnRaw === 'number' && Number.isFinite(withdrawnRaw)
    ? Math.floor(withdrawnRaw)
    : 0;
  const withdrawn = withdrawnValue > 0 ? withdrawnValue : 0;
  const remainingRaw = record['remaining'];
  const remainingValue = typeof remainingRaw === 'number' && Number.isFinite(remainingRaw)
    ? Math.floor(remainingRaw)
    : undefined;
  const remaining = remainingValue !== undefined && remainingValue >= 0 ? remainingValue : undefined;
  const reason = nonEmptyString(record['reason']);
  const error = nonEmptyString(record['error']);
  const message = nonEmptyString(record['message']);
  const container = asRecord(record['container']);
  const containerPosition = normalizeBlockPosition(container['position']) ?? undefined;
  const containerType = nonEmptyString(container['type']);
  return {
    ok: record['ok'] === true,
    withdrawn,
    verified: record['verified'] === true,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(containerPosition !== undefined ? { containerPosition } : {}),
    ...(containerType !== undefined ? { containerType } : {}),
  };
}

function deriveGetFailure(outcome: ParsedOutcome, requested: number): MappedFailure {
  if (outcome.reason !== undefined) {
    return {
      reason: outcome.reason,
      error: outcome.error ?? outcome.reason,
      message: outcome.message ?? outcome.error ?? `Container withdrawal failed: ${outcome.reason}`,
    };
  }
  if (outcome.error !== undefined) {
    return {
      reason: outcome.error,
      error: outcome.error,
      message: outcome.message ?? outcome.error,
    };
  }
  if (!outcome.ok) {
    return {
      reason: GET_REASONS.ACTION_FAILED,
      error: GET_REASONS.ACTION_FAILED,
      message: outcome.message ?? 'Container withdrawal failed',
    };
  }
  if (outcome.withdrawn < requested) {
    return {
      reason: GET_REASONS.QUANTITY_SHORTFALL,
      error: GET_REASONS.QUANTITY_SHORTFALL,
      message: outcome.message ?? `Requested ${requested} but only withdrew ${outcome.withdrawn}`,
    };
  }
  if (!outcome.verified) {
    return {
      reason: GET_REASONS.UNVERIFIED_WITHDRAWAL,
      error: GET_REASONS.UNVERIFIED_WITHDRAWAL,
      message: outcome.message ?? 'Withdrawal could not be verified in the inventory',
    };
  }
  return {
    reason: GET_REASONS.ACTION_FAILED,
    error: GET_REASONS.ACTION_FAILED,
    message: outcome.message ?? 'Container withdrawal failed',
  };
}

function mapExecutionError(error: unknown): MappedFailure {
  if (error instanceof AgentError) {
    const details = asRecord(error.details);
    const detailReason = nonEmptyString(details['reason'])
      ?? nonEmptyString(details['error'])
      ?? nonEmptyString(details['code']);
    return {
      reason: detailReason ?? error.code,
      error: error.code,
      message: error.message,
    };
  }
  const record = asRecord(error);
  const recordCode = nonEmptyString(record['code']);
  const recordReason = nonEmptyString(record['reason']);
  return {
    reason: recordReason ?? recordCode ?? GET_REASONS.ACTION_FAILED,
    error: recordCode ?? recordReason ?? GET_REASONS.ACTION_FAILED,
    message: errorMessageOf(error),
  };
}

function planIndexUpdate(input: IndexUpdateInput, nowIso: string): IndexUpdatePlan | null {
  const { container } = input;
  const base = {
    scopeKey: input.scopeKey,
    itemId: input.item,
    containerPosKey: container.containerPosKey,
    ...(container.type !== undefined ? { containerType: container.type } : {}),
    containerPos: container.position,
  };
  if (input.remaining !== undefined) {
    if (input.remaining <= 0) return { kind: 'delete' };
    return {
      kind: 'upsert',
      record: {
        ...base,
        count: input.remaining,
        lastVerifiedAt: nowIso,
        source: 'get_withdraw',
        confidence: 1,
      },
    };
  }
  if (input.withdrawn > 0 && input.expectedCount !== undefined) {
    const count = Math.max(0, input.expectedCount - input.withdrawn);
    if (count <= 0) return { kind: 'delete' };
    const lastVerifiedAt = validIsoOrUndefined(input.lastVerifiedAt) ?? STALE_VERIFIED_AT;
    return {
      kind: 'upsert',
      record: {
        ...base,
        count,
        lastVerifiedAt,
        source: 'get_withdraw_estimated',
        confidence: 0.5,
      },
    };
  }
  return null;
}

/**
 * Races a port promise against `ctx.signal` and `ctx.deadlineMs` (read with
 * the injected clock). The port still receives `ctx` and is expected to stop
 * its own work on cancellation; this wrapper guarantees `get` returns promptly.
 */
function raceWithContext<T>(promise: Promise<T>, ctx: ActionContext, clock: ClockPort): Promise<RaceOutcome<T>> {
  return new Promise<RaceOutcome<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signal = ctx.signal;
    const deadline = ctx.deadlineMs;
    const finish = (outcome: RaceOutcome<T>): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    function onAbort(): void {
      finish({ kind: 'cancelled' });
    }
    const scheduleTimer = (): void => {
      if (deadline === undefined) return;
      const remainingMs = deadline - clock.nowMs();
      if (remainingMs <= 0) {
        finish({ kind: 'timeout' });
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        if (deadline - clock.nowMs() > 0) {
          scheduleTimer();
          return;
        }
        finish({ kind: 'timeout' });
      }, Math.min(Math.ceil(remainingMs), MAX_TIMER_DELAY_MS));
    };
    if (signal?.aborted === true) {
      finish({ kind: 'cancelled' });
      return;
    }
    if (deadline !== undefined && deadline - clock.nowMs() <= 0) {
      finish({ kind: 'timeout' });
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    scheduleTimer();
    promise.then(
      (value) => { finish({ kind: 'value', value }); },
      (error: unknown) => { finish({ kind: 'error', error }); },
    );
  });
}

function positiveIntOption(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const intValue = Math.floor(value);
  return intValue >= min ? intValue : fallback;
}

function positiveNumberOption(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

/* --------------------------------- service --------------------------------- */

class DefaultSearchService implements SearchService {
  private readonly clock: ClockPort;
  private readonly ids: IdPort | undefined;
  private readonly logger: LoggerPort | undefined;
  private readonly index: ContainerIndexPort | undefined;
  private readonly liveScanner: LiveContainerScannerPort | undefined;
  private readonly memoryChests: MemoryChestPort | undefined;
  private readonly getExecutor: GetItemExecutionPort | undefined;
  private readonly resolveOrigin: ((ctx: ActionContext) => Vec3 | null | Promise<Vec3 | null>) | undefined;
  private readonly registry: SearchResultRegistry;
  private readonly defaultRadius: number;
  private readonly defaultLimit: number;
  private readonly maxResults: number;
  private collisionCounter = 0;

  constructor(deps: SearchServiceDeps) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.logger = deps.logger;
    this.index = deps.index;
    this.liveScanner = deps.liveScanner;
    this.memoryChests = deps.memoryChests;
    this.getExecutor = deps.getExecutor;
    this.resolveOrigin = deps.resolveOrigin;
    this.registry = deps.registry
      ?? new SearchResultRegistry(deps.registryCapacity ?? DEFAULT_SEARCH_REGISTRY_CAPACITY);
    this.maxResults = positiveIntOption(deps.maxResults, MAX_SEARCH_LIMIT, 1);
    this.defaultLimit = Math.min(
      positiveIntOption(deps.defaultLimit, DEFAULT_SEARCH_LIMIT, 1),
      this.maxResults,
    );
    this.defaultRadius = positiveNumberOption(deps.defaultRadius, DEFAULT_SEARCH_RADIUS);
  }

  clearRegistry(): void {
    this.registry.clear();
  }

  async search(args: unknown, ctx: ActionContext): Promise<SearchResult> {
    this.assertActive(ctx, 'Search');
    const rawParsed = this.parseSearchArgs(args, ctx);
    let parsed = rawParsed;
    if (parsed.origin === null && this.resolveOrigin !== undefined) {
      try {
        const resolved = await this.resolveOrigin(ctx);
        const valid = resolved !== null ? parseVec3Input(resolved) : null;
        if (valid !== null) {
          parsed = {
            ...parsed,
            origin: valid,
            radius: parsed.radius ?? this.defaultRadius,
          };
        }
      } catch (error) {
        this.logWarn('acquisition.search: resolveOrigin failed', error);
      }
    }
    return await this.runSearch(parsed, ctx);
  }

  private assertActive(ctx: ActionContext, label: string): void {
    if (ctx.signal?.aborted === true) {
      throw new AgentError(CODES.CANCELLED, `${label} was cancelled`);
    }
    if (ctx.deadlineMs !== undefined && this.clock.nowMs() > ctx.deadlineMs) {
      throw new AgentError(CODES.TIMEOUT, `${label} exceeded its deadline`);
    }
  }

  private inactiveReason(ctx: ActionContext): 'CANCELLED' | 'TIMEOUT' | null {
    if (ctx.signal?.aborted === true) return 'CANCELLED';
    if (ctx.deadlineMs !== undefined && this.clock.nowMs() > ctx.deadlineMs) return 'TIMEOUT';
    return null;
  }

  private logWarn(message: string, error: unknown): void {
    this.logger?.warn(message, { message: errorMessageOf(error) });
  }

  private validateScopeArg(rawScope: unknown, ctx: ActionContext): void {
    if (rawScope === undefined || rawScope === null) return;
    const expected = perceptionScopeKey(ctx.identity);
    let declared: string | null = null;
    if (typeof rawScope === 'string') {
      declared = rawScope.trim();
    } else if (isRecord(rawScope)) {
      const scopeInput: { serverKey?: string; dimension?: string; worldId?: string } = {
        ...(typeof rawScope['serverKey'] === 'string' ? { serverKey: rawScope['serverKey'] } : {}),
        ...(typeof rawScope['dimension'] === 'string' ? { dimension: rawScope['dimension'] } : {}),
        ...(typeof rawScope['worldId'] === 'string' ? { worldId: rawScope['worldId'] } : {}),
      };
      declared = perceptionScopeKey(scopeInput);
    }
    if (declared !== expected) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'scope must match the session identity derived from ActionContext',
      );
    }
  }

  private parseSearchArgs(raw: unknown, ctx: ActionContext): ParsedSearchArgs {
    const record = asRecord(raw);
    const rawItem = record['item'];
    if (typeof rawItem !== 'string') {
      throw new AgentError(CODES.INVALID_ARGS, 'search requires a string item');
    }
    const item = normalizeItemName(rawItem);
    if (item === '') {
      throw new AgentError(CODES.INVALID_ARGS, 'search requires a non-empty item name');
    }
    const minCount = parsePositiveInt(record['count'], 1, 'count');
    const nearRaw = record['near'] ?? record['center'];
    let origin: Vec3 | null = null;
    if (nearRaw !== undefined && nearRaw !== null) {
      const parsedOrigin = parseVec3Input(nearRaw);
      if (parsedOrigin === null) {
        throw new AgentError(
          CODES.INVALID_ARGS,
          'near/center must be {x,y,z} or [x,y,z] with finite numbers',
        );
      }
      origin = parsedOrigin;
    }
    const radius = record['radius'] !== undefined && record['radius'] !== null
      ? parseOptionalPositiveNumber(record['radius'], this.defaultRadius, 'radius')
      : origin !== null
        ? this.defaultRadius
        : undefined;
    const includeUnloaded = parseOptionalBoolean(record['includeUnloaded'], true, 'includeUnloaded');
    const includeIndexed = parseOptionalBoolean(record['includeIndexed'], true, 'includeIndexed');
    const includeLive = parseOptionalBoolean(record['includeLive'], true, 'includeLive');
    const requestedLimit = parsePositiveInt(record['limit'], this.defaultLimit, 'limit');
    const limit = Math.min(requestedLimit, this.maxResults);
    this.validateScopeArg(record['scope'], ctx);
    return {
      item,
      minCount,
      origin,
      ...(radius !== undefined ? { radius } : {}),
      includeLive,
      includeIndexed,
      includeUnloaded,
      limit,
    };
  }

  private assignId(item: string, scopeKey: string, containerPosKey: string): string {
    const base = searchResultId(item, scopeKey, containerPosKey);
    const existing = this.registry.peek(base);
    if (existing === null) return base;
    if (
      existing.item === item
      && existing.scopeKey === scopeKey
      && existing.containerPosKey === containerPosKey
    ) {
      return base;
    }
    // Astronomically unlikely hash collision between two different targets.
    this.collisionCounter += 1;
    const suffix = this.ids !== undefined
      ? this.ids.uuid().replace(/-/g, '').slice(0, 8)
      : String(this.collisionCounter);
    return `${base}_${suffix}`;
  }

  private async runSearch(parsed: ParsedSearchArgs, ctx: ActionContext): Promise<SearchResult> {
    const { scope, scopeKey, dimension } = scopeFromContext(ctx);
    const nowIso = this.clock.nowIso();
    const warnings: string[] = [];
    const buckets = new Map<string, CandidateBucket>();
    let indexedCandidates = 0;
    let liveScanned = 0;
    let liveScanSucceeded = false;
    let liveScanError: string | null = null;
    const liveObserved = new Set<string>();

    /* 1. persistent index + legacy memory supplement */
    if (parsed.includeIndexed) {
      const index = this.index;
      if (index === undefined) {
        if (this.memoryChests === undefined) warnings.push(SEARCH_WARNINGS.INDEX_PORT_UNAVAILABLE);
      } else {
        try {
          const fetchLimit = Math.min(
            Math.max(parsed.limit * INDEX_FETCH_MULTIPLIER, MIN_INDEX_FETCH_LIMIT),
            MAX_INDEX_FETCH_LIMIT,
          );
          const query: ContainerItemSearchQuery = {
            scopeKey,
            itemId: parsed.item,
            minCount: parsed.minCount,
            limit: fetchLimit,
          };
          const rows = await index.searchContainerItems(query);
          indexedCandidates = rows.length;
          for (const row of rows) {
            const normalized = normalizeIndexRow(row, scopeKey);
            if (
              normalized?.item !== parsed.item
              || normalized.count < parsed.minCount
            ) {
              continue;
            }
            /* Cache rows never expire by time: lastVerifiedAt is metadata only. */
            if (!matchesSpatialFilter(normalized.position, parsed)) continue;
            const bucket = buckets.get(normalized.containerPosKey) ?? {};
            const existing = bucket.indexed;
            if (existing === undefined || verifiedMs(normalized) >= verifiedMs(existing)) {
              buckets.set(normalized.containerPosKey, { ...bucket, indexed: normalized });
            }
          }
        } catch (error) {
          indexedCandidates = 0;
          warnings.push(SEARCH_WARNINGS.INDEX_LOOKUP_FAILED);
          this.logWarn('acquisition.search: container index lookup failed', error);
        }
      }

      const memory = this.memoryChests;
      if (memory !== undefined) {
        try {
          const chests = await memory.listMemoryChests(
            { scopeKey, scope, item: parsed.item, minCount: parsed.minCount },
            ctx,
          );
          for (const chest of chests) {
            const normalized = normalizeMemoryRow(chest, parsed.item, scopeKey);
            if (normalized === null || normalized.count < parsed.minCount) continue;
            if (!matchesSpatialFilter(normalized.position, parsed)) continue;
            const bucket = buckets.get(normalized.containerPosKey) ?? {};
            if (bucket.memory === undefined || normalized.count > bucket.memory.count) {
              buckets.set(normalized.containerPosKey, { ...bucket, memory: normalized });
            }
          }
        } catch (error) {
          warnings.push(SEARCH_WARNINGS.MEMORY_LOOKUP_FAILED);
          this.logWarn('acquisition.search: legacy chest memory lookup failed', error);
        }
      }
    }

    /* 2. live scan of nearby loaded containers */
    const origin = parsed.origin;
    if (parsed.includeLive && origin !== null) {
      const scanner = this.liveScanner;
      if (scanner === undefined) {
        warnings.push(SEARCH_WARNINGS.LIVE_SCANNER_UNAVAILABLE);
      } else {
        try {
          const radius = parsed.radius ?? this.defaultRadius;
          const request: LiveContainerScanRequest = {
            scopeKey,
            scope,
            item: parsed.item,
            minCount: parsed.minCount,
            origin,
            radius,
            limit: parsed.limit,
          };
          const rows = await scanner.scanLoadedContainers(request, ctx);
          liveScanSucceeded = true;
          const liveRecords: NormalizedRecord[] = [];
          const containers = new Set<string>();
          for (const row of rows) {
            const normalized = normalizeLiveRow(row, scopeKey, nowIso);
            if (normalized === null) continue;
            liveRecords.push(normalized);
            containers.add(normalized.containerPosKey);
            liveObserved.add(normalized.containerPosKey);
          }
          liveScanned = containers.size;
          for (const normalized of liveRecords) {
            if (
              normalized.item !== parsed.item
              || normalized.count < parsed.minCount
              || !matchesSpatialFilter(normalized.position, parsed)
            ) {
              continue;
            }
            const bucket = buckets.get(normalized.containerPosKey) ?? {};
            buckets.set(normalized.containerPosKey, { ...bucket, live: normalized });
          }
          const index = this.index;
          if (index !== undefined && liveRecords.length > 0) {
            try {
              await index.upsertContainerItems(
                liveRecords.map((record) => toIndexRecord(record, scopeKey, nowIso)),
              );
            } catch (error) {
              warnings.push(SEARCH_WARNINGS.INDEX_UPSERT_FAILED);
              this.logWarn('acquisition.search: container index upsert failed', error);
            }
          }
        } catch (error) {
          liveScanSucceeded = false;
          liveObserved.clear();
          liveScanned = 0;
          warnings.push(SEARCH_WARNINGS.LIVE_SCAN_FAILED);
          const errRec = error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : null;
          const rawDet = errRec?.['details'];
          const det = rawDet && typeof rawDet === 'object' ? (rawDet as Record<string, unknown>) : null;
          const errs = det && Array.isArray(det['errors']) ? (det['errors'] as unknown[]).slice(0, 2).map((x) => String(x)) : [];
          liveScanError = [error instanceof Error ? error.message : String(error), ...errs].filter(Boolean).join(' | ').slice(0, 300);
          this.logWarn('acquisition.search: live container scan failed', error);
        }
      }
    }

    /* 3. merge, sort, cap and register */
    const merged: MergedCandidate[] = [];
    for (const [containerPosKey, bucket] of buckets) {
      /* Optional load preference: after a successful live scan, keep only
       * cached candidates confirmed present in this call. Never age-based. */
      if (!parsed.includeUnloaded && liveScanSucceeded && !liveObserved.has(containerPosKey)) {
        continue;
      }
      const selected = selectCandidate(bucket);
      if (selected === null) continue;
      const distance = parsed.origin !== null
        ? distanceBetween(parsed.origin, selected.position)
        : undefined;
      if (distance !== undefined && parsed.radius !== undefined && distance > parsed.radius) continue;
      const id = this.assignId(parsed.item, scopeKey, containerPosKey);
      const result: SearchResultItem = {
        id,
        item: parsed.item,
        count: selected.count,
        ...(selected.containerType !== undefined ? { containerType: selected.containerType } : {}),
        position: selected.position,
        dimension,
        scopeKey,
        ...(distance !== undefined ? { distance } : {}),
        source: selected.source,
        status: selected.status,
        confidence: selected.confidence,
        ...(selected.lastVerifiedAt !== undefined ? { lastVerifiedAt: selected.lastVerifiedAt } : {}),
        containerPosKey,
        ...(selected.sourceId !== undefined ? { sourceId: selected.sourceId } : {}),
      };
      const handle: SearchHandle = {
        id,
        item: parsed.item,
        scopeKey,
        containerPosKey,
        position: selected.position,
        count: selected.count,
        status: selected.status,
        source: selected.source,
        dimension,
        ...(selected.containerType !== undefined ? { containerType: selected.containerType } : {}),
        ...(selected.lastVerifiedAt !== undefined ? { lastVerifiedAt: selected.lastVerifiedAt } : {}),
        ...(selected.sourceId !== undefined ? { sourceId: selected.sourceId } : {}),
      };
      merged.push({ handle, result });
    }
    merged.sort(compareMerged);
    const total = merged.length;
    const selectedMerged = merged.slice(0, parsed.limit);
    const results: SearchResultItem[] = [];
    for (const entry of selectedMerged) {
      this.registry.register(entry.handle);
      results.push(entry.result);
    }
    const matchedCount = results.reduce((sum, entry) => sum + entry.count, 0);
    this.assertActive(ctx, 'Search');
    return {
      ok: true,
      action: 'search',
      item: parsed.item,
      count: parsed.minCount,
      results,
      total,
      matchedCount,
      indexedCandidates,
      liveScanned,
      scope: scopeKey,
      dimension,
      ...(origin !== null ? { origin } : {}),
      ...(origin !== null && parsed.radius !== undefined ? { radius: parsed.radius } : {}),
      limit: parsed.limit,
      truncated: total > results.length,
      warnings,
      ...(liveScanError !== null ? { liveScanError } : {}),
      searchedAt: nowIso,
    };
  }

  async get(args: unknown, ctx: ActionContext): Promise<GetResult> {
    let item = '';
    let requested = 1;
    let id: string | undefined;
    let container: GetContainerRef | undefined;
    let status: SearchItemStatus | undefined;
    let source: SearchItemSource | undefined;
    try {
      const raw = asRecord(args);
      const rawItem = raw['item'];
      if (typeof rawItem === 'string') {
        item = normalizeItemName(rawItem);
      } else if (rawItem !== undefined && rawItem !== null) {
        throw new AgentError(CODES.INVALID_ARGS, 'get: item must be a string');
      }
      requested = parsePositiveInt(raw['count'], 1, 'count');
      const { dimension, scopeKey } = scopeFromContext(ctx);
      this.validateScopeArg(raw['scope'], ctx);

      const rawId = raw['id'];
      if (rawId !== undefined && rawId !== null && typeof rawId !== 'string') {
        throw new AgentError(CODES.INVALID_ARGS, 'get: id must be a string');
      }
      const requestedId = typeof rawId === 'string' ? rawId.trim() : '';

      let resolved: ResolvedTarget;
      if (requestedId !== '') {
        id = requestedId;
        const handle = this.registry.resolve(requestedId, scopeKey);
        if (handle === null) {
          const evicted = this.registry.evictedInfo(requestedId);
          const stale = evicted?.scopeKey === scopeKey;
          if (stale && item === '') item = evicted.item;
          const reason = stale
            ? GET_REASONS.SEARCH_RESULT_STALE
            : GET_REASONS.SEARCH_RESULT_NOT_FOUND;
          return getFailure({
            item,
            requested,
            id: requestedId,
            reason,
            message: stale
              ? `Search result "${requestedId}" is no longer valid; run search again`
              : `Search result "${requestedId}" was not found in this session; run search again`,
          });
        }
        if (item === '') {
          item = handle.item;
        } else if (item !== handle.item) {
          throw new AgentError(
            CODES.INVALID_ARGS,
            `get: result "${requestedId}" refers to ${handle.item}, not ${item}`,
          );
        }
        const resolvedContainer: GetContainerRef = {
          position: handle.position,
          containerPosKey: handle.containerPosKey,
          ...(handle.containerType !== undefined ? { type: handle.containerType } : {}),
          dimension,
        };
        container = resolvedContainer;
        status = handle.status;
        source = handle.source;
        resolved = {
          item: handle.item,
          container: resolvedContainer,
          searchId: requestedId,
          expectedCount: handle.count,
          status: handle.status,
          source: handle.source,
          ...(handle.lastVerifiedAt !== undefined ? { lastVerifiedAt: handle.lastVerifiedAt } : {}),
        };
      } else if (item === '') {
        throw new AgentError(CODES.INVALID_ARGS, 'get requires either id or item');
      } else {
        const rawFrom = raw['from'];
        if (rawFrom !== undefined && rawFrom !== null) {
          const fromPosition = parseFromInput(rawFrom);
          if (fromPosition === null) {
            throw new AgentError(
              CODES.INVALID_ARGS,
              'get: from must be {x,y,z}, [x,y,z] or "x,y,z"',
            );
          }
          const resolvedContainer: GetContainerRef = {
            position: fromPosition,
            containerPosKey: containerPositionKey(fromPosition),
            dimension,
          };
          container = resolvedContainer;
          resolved = { item, container: resolvedContainer };
        } else {
          const found = await this.runSearch({
            item,
            minCount: 1,
            origin: null,
            includeLive: true,
            includeIndexed: true,
            includeUnloaded: true,
            limit: this.defaultLimit,
          }, ctx);
          const best = found.results[0];
          if (best === undefined) {
            return getFailure({
              item,
              requested,
              reason: GET_REASONS.SEARCH_RESULT_NOT_FOUND,
              message: `No indexed container holds ${item}; run search with a nearby origin for a live scan`,
            });
          }
          id = best.id;
          const resolvedContainer: GetContainerRef = {
            position: best.position,
            containerPosKey: best.containerPosKey,
            ...(best.containerType !== undefined ? { type: best.containerType } : {}),
            dimension,
          };
          container = resolvedContainer;
          status = best.status;
          source = best.source;
          resolved = {
            item,
            container: resolvedContainer,
            searchId: best.id,
            expectedCount: best.count,
            status: best.status,
            source: best.source,
            ...(best.lastVerifiedAt !== undefined ? { lastVerifiedAt: best.lastVerifiedAt } : {}),
          };
        }
      }

      container = resolved.container;
      status = resolved.status;
      source = resolved.source;
      const baseFailure: Omit<GetFailureInput, 'reason' | 'message'> = {
        item: resolved.item,
        requested,
        container: resolved.container,
        ...(resolved.searchId !== undefined ? { id: resolved.searchId } : {}),
        ...(resolved.status !== undefined ? { status: resolved.status } : {}),
        ...(resolved.source !== undefined ? { source: resolved.source } : {}),
      };

      const executor = this.getExecutor;
      if (executor === undefined) {
        return getFailure({
          ...baseFailure,
          reason: GET_REASONS.GET_PORT_UNAVAILABLE,
          message: 'Container withdrawal port is not configured',
        });
      }
      const inactive = this.inactiveReason(ctx);
      if (inactive !== null) {
        return getFailure({
          ...baseFailure,
          reason: inactive,
          message: inactive === GET_REASONS.CANCELLED
            ? 'Get request was cancelled'
            : 'Get request exceeded its deadline',
        });
      }

      const request: WithdrawContainerItemRequest = {
        container: resolved.container,
        item: resolved.item,
        count: requested,
        ...(resolved.searchId !== undefined ? { searchId: resolved.searchId } : {}),
        ...(resolved.expectedCount !== undefined ? { expectedCount: resolved.expectedCount } : {}),
        ...(resolved.status !== undefined ? { status: resolved.status } : {}),
        ...(resolved.source !== undefined ? { source: resolved.source } : {}),
      };

      let pending: Promise<WithdrawContainerItemOutcome>;
      try {
        pending = executor.withdrawContainerItem(request, ctx);
      } catch (error) {
        const mapped = mapExecutionError(error);
        return getFailure({
          ...baseFailure,
          reason: mapped.reason,
          error: mapped.error,
          message: mapped.message,
        });
      }
      const raced = await raceWithContext(pending, ctx, this.clock);
      if (raced.kind === 'cancelled' || raced.kind === 'timeout') {
        return getFailure({
          ...baseFailure,
          reason: raced.kind === 'cancelled' ? GET_REASONS.CANCELLED : GET_REASONS.TIMEOUT,
          message: raced.kind === 'cancelled'
            ? 'Get request was cancelled'
            : 'Get request exceeded its deadline',
        });
      }
      if (raced.kind === 'error') {
        const mapped = mapExecutionError(raced.error);
        return getFailure({
          ...baseFailure,
          reason: mapped.reason,
          error: mapped.error,
          message: mapped.message,
        });
      }

      const outcome = parseWithdrawOutcome(raced.value);
      const success = outcome.ok && outcome.verified && outcome.withdrawn >= requested;
      const update = await this.updateIndexAfterGet({
        scopeKey,
        item: resolved.item,
        container: resolved.container,
        withdrawn: outcome.withdrawn,
        ...(outcome.remaining !== undefined ? { remaining: outcome.remaining } : {}),
        ...(resolved.expectedCount !== undefined ? { expectedCount: resolved.expectedCount } : {}),
        ...(resolved.lastVerifiedAt !== undefined ? { lastVerifiedAt: resolved.lastVerifiedAt } : {}),
      });
      const resultContainer = buildResultContainer(resolved.container, outcome);
      const resultId = resolved.searchId;
      if (update.updated && resultId !== undefined && update.countAfter !== undefined) {
        this.syncHandleAfterGet(resultId, scopeKey, update.countAfter, outcome.remaining !== undefined);
      }

      if (success) {
        return {
          ok: true,
          action: 'get',
          ...(resultId !== undefined ? { id: resultId } : {}),
          item: resolved.item,
          requested,
          withdrawn: outcome.withdrawn,
          verified: true,
          ...(outcome.remaining !== undefined ? { remaining: outcome.remaining } : {}),
          container: resultContainer,
          from: resultContainer.containerPosKey,
          ...(resolved.status !== undefined ? { status: resolved.status } : {}),
          ...(resolved.source !== undefined ? { source: resolved.source } : {}),
          ...(update.updated ? { indexUpdated: true } : {}),
          ...(update.warnings.length > 0 ? { warnings: update.warnings } : {}),
        };
      }
      const failure = deriveGetFailure(outcome, requested);
      return getFailure({
        item: resolved.item,
        requested,
        ...(resultId !== undefined ? { id: resultId } : {}),
        container: resultContainer,
        ...(resolved.status !== undefined ? { status: resolved.status } : {}),
        ...(resolved.source !== undefined ? { source: resolved.source } : {}),
        withdrawn: outcome.withdrawn,
        verified: outcome.verified,
        ...(outcome.remaining !== undefined ? { remaining: outcome.remaining } : {}),
        reason: failure.reason,
        error: failure.error,
        message: failure.message,
        ...(update.updated ? { indexUpdated: true } : {}),
        ...(update.warnings.length > 0 ? { warnings: update.warnings } : {}),
      });
    } catch (error) {
      const mapped = mapExecutionError(error);
      return getFailure({
        item,
        requested,
        ...(id !== undefined ? { id } : {}),
        ...(container !== undefined ? { container } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(source !== undefined ? { source } : {}),
        reason: mapped.reason,
        error: mapped.error,
        message: mapped.message,
      });
    }
  }

  /**
   * Keeps the registered handle in sync with the index after a withdrawal so
   * a follow-up `get({id})` sees the updated count. A drained result is
   * removed and tombstoned: the next `get` reports `SEARCH_RESULT_STALE`.
   */
  private syncHandleAfterGet(
    searchId: string,
    scopeKey: string,
    countAfter: number,
    observedLive: boolean,
  ): void {
    const handle = this.registry.peek(searchId);
    if (handle?.scopeKey !== scopeKey) return;
    if (countAfter <= 0) {
      this.registry.remove(searchId);
      return;
    }
    this.registry.register({
      ...handle,
      count: countAfter,
      ...(observedLive ? { status: 'indexed', lastVerifiedAt: this.clock.nowIso() } : {}),
    });
  }

  private async updateIndexAfterGet(input: IndexUpdateInput): Promise<IndexUpdateOutcome> {
    const index = this.index;
    if (index === undefined) return { updated: false, warnings: [] };
    const plan = planIndexUpdate(input, this.clock.nowIso());
    if (plan === null) return { updated: false, warnings: [] };
    const countAfter = plan.kind === 'delete' ? 0 : plan.record.count;
    try {
      if (plan.kind === 'delete') {
        await index.deleteContainerItem(
          input.scopeKey,
          input.item,
          input.container.containerPosKey,
        );
      } else {
        await index.upsertContainerItems([plan.record]);
      }
      return { updated: true, warnings: [], countAfter };
    } catch (error) {
      this.logWarn('acquisition.search: failed to update container index after get', error);
      return {
        updated: false,
        warnings: [
          plan.kind === 'delete'
            ? SEARCH_WARNINGS.INDEX_DELETE_FAILED
            : SEARCH_WARNINGS.INDEX_UPSERT_FAILED,
        ],
        countAfter,
      };
    }
  }
}

/** Creates the search/get domain service from injected ports and platform services. */
export function createSearchService(deps: SearchServiceDeps): SearchService {
  return new DefaultSearchService(deps);
}
