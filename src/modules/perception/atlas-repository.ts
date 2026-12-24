/**
 * Persistence port for the perception module's World Atlas (`AtlasRepository`).
 *
 * The PostgreSQL implementation lives in
 * `src/runtime/storage/postgres-atlas-repository.ts`; this module never imports
 * `pg`, SQL, Node built-ins, runtime or core code.
 *
 * Conventions:
 * - Scope: every record carries `scopeKey`, the canonical key produced by
 *   `perceptionScopeKey(scope)` (`serverKey|dimension[|encodedWorldId]`, the
 *   same layout as the memory module's `scopeKey`). Reads/deletes take the same
 *   key as their first argument; the repository never guesses a scope.
 * - Time: every timestamp field on an atlas record (`firstSeen`, `lastSeen`,
 *   `expiresAt`, `updatedAt`, `exploredAt`, `lastVerifiedAt`) is an ISO-8601
 *   UTC string (`Date#toISOString()`). Perception's in-memory records use epoch
 *   milliseconds; `atlasIsoFromEpochMs` / `atlasEpochMsFromIso` are the single
 *   conversion boundary. Opaque JSON members (`evidence`, `metadata`, cell
 *   `payload`) keep whatever convention their producer wrote.
 * - Freshness: list methods hide rows whose `expiresAt <= now` by default;
 *   pass `includeExpired: true` to include them or `nowIso` to pin the clock.
 *   `get*` methods always return the stored row, expired or not.
 * - Ordering: hotspots by `updatedAt DESC, id ASC`; cells by `updatedAt DESC`
 *   then `layer, zoom, cellX, cellY, cellZ ASC`; coverage by `exploredAt DESC`
 *   then `regionX, regionZ ASC`; container items by `lastVerifiedAt DESC` then
 *   `itemId, scopeKey, containerPosKey ASC`. `limit` caps the result; a
 *   non-positive limit yields `[]`, an omitted/non-finite limit is unlimited.
 * - Batches: empty input is a no-op (no SQL is issued). Upserts are idempotent
 *   on each table's primary key and replace the full row payload.
 * - Errors are not swallowed: storage failures reject and belong to the
 *   runtime/consumer.
 */
import { copyBounds, copyVec3 } from './geometry.ts';
import type {
  Affiliation,
  Bounds3D,
  MapHotspot,
  MapHotspotType,
  MapLayerId,
  PerceivedPlace,
  Vec3,
} from './types.ts';

/** One JSON-serializable evidence entry attached to a persisted hotspot. */
export type AtlasEvidence = Readonly<Record<string, unknown>> | string;

/** Persisted hotspot lifecycle state (`active` is the default for new rows). */
export type AtlasHotspotStatus = 'active' | 'stale' | 'archived' | 'resolved';

/**
 * Free-form cell layer name. Well-known layers: `terrain`, `semantic`,
 * `coverage`, `live`; the storage column is text so new layers need no
 * migration.
 */
export type AtlasCellLayer = string;

/**
 * Persisted hotspot: a place, feature, threat, hazard, route or marker.
 * Dynamic entities (live positions of self/owner/players/mobs) belong to the
 * realtime layer and must not be written here as permanent hotspots.
 * Optional fields are omitted (not `undefined`) when absent in storage.
 */
export interface AtlasHotspotRecord {
  readonly scopeKey: string;
  readonly id: string;
  readonly type: MapHotspotType;
  readonly subtype?: string;
  readonly label: string;
  readonly affiliation?: Affiliation;
  readonly ownerRef?: string;
  readonly bounds?: Bounds3D;
  readonly centroid?: Vec3;
  readonly confidence: number;
  readonly source?: string;
  readonly status: AtlasHotspotStatus;
  readonly evidence: readonly AtlasEvidence[];
  readonly memoryRef?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly expiresAt?: string;
  readonly updatedAt: string;
}

export interface AtlasHotspotFilter {
  readonly type?: MapHotspotType;
  readonly status?: AtlasHotspotStatus;
  readonly affiliation?: Affiliation;
  /** Include expired rows (default `false`). */
  readonly includeExpired?: boolean;
  /** Reference time for expiry checks (ISO). Defaults to the repository clock. */
  readonly nowIso?: string;
  /**
   * x/z view bounds; intersects `bounds` when present, otherwise tests the
   * centroid. Touching edges count as overlap.
   */
  readonly bbox?: Bounds3D;
  readonly limit?: number;
}

/**
 * Persisted low-resolution / semantic raster cell or unloaded-chunk snapshot
 * summary. `cellX/cellY/cellZ` are integer grid coordinates for `layer` at
 * `zoom` (not world blocks); `cellY` is the vertical layer index and is `0`
 * for plain 2D map layers. `payload` is an opaque JSON object.
 */
export interface AtlasCellRecord {
  readonly scopeKey: string;
  readonly layer: AtlasCellLayer;
  readonly zoom: number;
  readonly cellX: number;
  readonly cellY: number;
  readonly cellZ: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly updatedAt: string;
  readonly expiresAt?: string;
}

export interface AtlasCellFilter {
  readonly layer?: AtlasCellLayer;
  readonly zoom?: number;
  /**
   * Inclusive range in cell coordinates: `cell_x` within `[min.x, max.x]`
   * and `cell_z` within `[min.z, max.z]`; the y axis is not filtered.
   */
  readonly bbox?: Bounds3D;
  /** Include expired rows (default `false`). */
  readonly includeExpired?: boolean;
  readonly nowIso?: string;
  readonly limit?: number;
}

/** Explored coverage of one region (region grid coordinates, not blocks). */
export interface AtlasCoverageRecord {
  readonly scopeKey: string;
  readonly regionX: number;
  readonly regionZ: number;
  readonly exploredAt: string;
  readonly source: string;
}

/** Inclusive 2D box in region coordinates, used to query explored coverage. */
export interface AtlasRegionBounds {
  readonly minRegionX: number;
  readonly minRegionZ: number;
  readonly maxRegionX: number;
  readonly maxRegionZ: number;
}

export interface AtlasCoverageFilter {
  readonly bbox?: AtlasRegionBounds;
  /** Inclusive lower bound for `exploredAt` (ISO). */
  readonly since?: string;
  readonly source?: string;
  readonly limit?: number;
}

/**
 * Inverted container -> item index row backing container search. The primary
 * key is `(scopeKey, itemId, containerPosKey)`. `containerPosKey` should use
 * `containerPositionKey(containerPos)` so it lines up with `memory_chests`
 * (`scope_key, pos_key`).
 */
export interface ContainerItemIndexRecord {
  readonly scopeKey: string;
  readonly itemId: string;
  readonly containerPosKey: string;
  readonly count: number;
  readonly containerType?: string;
  readonly containerPos: Vec3;
  readonly lastVerifiedAt: string;
  readonly source: string;
  readonly confidence: number;
}

export interface ContainerItemSearchQuery {
  readonly scopeKey?: string;
  readonly itemId?: string;
  /** Only rows with `count >= minCount`; defaults to `1` (positive stock only). */
  readonly minCount?: number;
  readonly containerType?: string;
  /** Inclusive x/z bounds tested against `containerPos` (blocks). */
  readonly bbox?: Bounds3D;
  readonly limit?: number;
}

/**
 * Asynchronous storage port for World Atlas facts. All methods are scoped by
 * canonical `scopeKey`; the implementation is injectable so perception never
 * depends on PostgreSQL directly.
 */
export interface AtlasRepository {
  /* --------------------------------- Hotspots -------------------------------- */
  upsertHotspot(record: AtlasHotspotRecord): Promise<void>;
  upsertHotspots(records: readonly AtlasHotspotRecord[]): Promise<void>;
  getHotspot(scopeKey: string, id: string): Promise<AtlasHotspotRecord | null>;
  listHotspots(scopeKey: string, filter?: AtlasHotspotFilter): Promise<AtlasHotspotRecord[]>;
  deleteHotspots(scopeKey: string, ids: readonly string[]): Promise<number>;
  /** Deletes every expired hotspot in every scope; returns the deleted count. */
  pruneExpiredHotspots(nowIso: string): Promise<number>;

  /* ----------------------------------- Cells ---------------------------------- */
  upsertCells(records: readonly AtlasCellRecord[]): Promise<void>;
  listCells(scopeKey: string, filter?: AtlasCellFilter): Promise<AtlasCellRecord[]>;
  /** Deletes every expired cell in every scope; returns the deleted count. */
  deleteExpiredCells(nowIso: string): Promise<number>;

  /* --------------------------------- Coverage --------------------------------- */
  upsertCoverage(records: readonly AtlasCoverageRecord[]): Promise<void>;
  getCoverage(scopeKey: string, regionX: number, regionZ: number): Promise<AtlasCoverageRecord | null>;
  listCoverage(scopeKey: string, filter?: AtlasCoverageFilter): Promise<AtlasCoverageRecord[]>;

  /* ----------------------------- Container item index ------------------------- */
  upsertContainerItems(records: readonly ContainerItemIndexRecord[]): Promise<void>;
  searchContainerItems(query?: ContainerItemSearchQuery): Promise<ContainerItemIndexRecord[]>;
  deleteContainerItem(scopeKey: string, itemId: string, containerPosKey: string): Promise<boolean>;
  /** Removes every indexed item for one container (e.g. the block was broken). */
  deleteContainerItemsAt(scopeKey: string, containerPosKey: string): Promise<number>;
  /** Removes the whole container index of one scope; returns the deleted count. */
  clearContainerItems(scopeKey: string): Promise<number>;

  /* ---------------------------------- Health ---------------------------------- */
  ping(): Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* Conversion helpers shared by producers/consumers                           */
/* -------------------------------------------------------------------------- */

/** Converts perception's epoch-millisecond timestamps into an atlas ISO string. */
export function atlasIsoFromEpochMs(ms: number): string {
  if (!Number.isFinite(ms)) throw new RangeError(`atlas: invalid epoch milliseconds: ${String(ms)}`);
  return new Date(ms).toISOString();
}

/** Converts an atlas ISO string back to epoch milliseconds; invalid input yields `undefined`. */
export function atlasEpochMsFromIso(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Canonical container position key (`floor` of each coordinate), matching memory chest keys. */
export function containerPositionKey(position: Vec3): string {
  return `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
}

export interface AtlasHotspotFromPlaceOptions {
  /** Map hotspot type, defaults to `place`. */
  readonly type?: MapHotspotType;
  readonly status?: AtlasHotspotStatus;
  readonly source?: string;
  /** ISO expiry for decaying hotspots; omit for long-lived places. */
  readonly expiresAt?: string;
  /** ISO update time; defaults to the later of the place's first/last seen time. */
  readonly updatedAt?: string;
  /** Extra metadata merged over `place.attributes` and `featureIds`. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Projects a perceived place into its persisted hotspot record. Ownership
 * evidence is copied verbatim (its `at` stays epoch ms as produced by
 * perception); the record's own timestamps become ISO strings.
 */
export function atlasHotspotFromPlace(
  place: PerceivedPlace,
  scopeKey: string,
  options: AtlasHotspotFromPlaceOptions = {},
): AtlasHotspotRecord {
  const evidence: AtlasEvidence[] = place.evidence.map((item): AtlasEvidence => ({ ...item }));
  const metadata: Record<string, unknown> = { ...(place.attributes ?? {}) };
  if (place.featureIds !== undefined) metadata['featureIds'] = [...place.featureIds];
  if (options.metadata !== undefined) Object.assign(metadata, options.metadata);
  const updatedMs = Math.max(place.firstSeenAt, place.lastSeenAt);
  return {
    scopeKey,
    id: place.id,
    type: options.type ?? 'place',
    subtype: place.type,
    label: place.label,
    affiliation: place.affiliation,
    ...(place.ownerRef !== undefined ? { ownerRef: place.ownerRef } : {}),
    bounds: copyBounds(place.bounds),
    centroid: copyVec3(place.centroid),
    confidence: place.confidence,
    ...(options.source !== undefined ? { source: options.source } : {}),
    status: options.status ?? 'active',
    evidence,
    ...(place.memoryRef !== undefined ? { memoryRef: place.memoryRef } : {}),
    metadata,
    firstSeen: atlasIsoFromEpochMs(place.firstSeenAt),
    lastSeen: atlasIsoFromEpochMs(place.lastSeenAt),
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
    updatedAt: options.updatedAt ?? atlasIsoFromEpochMs(updatedMs),
  };
}

/**
 * Rehydrates a persisted hotspot as a `MapHotspot` for `MapService` scenes or
 * `MapScene` overlays. ISO fields become epoch ms (`observedAt` from
 * `lastSeen`, `expiresAt` from the ISO deadline); bounds/centroid are copied.
 * The returned `metadata` carries `ownerRef`, `firstSeen`, non-empty
 * `evidence` and a non-`active` `status` when present.
 */
export function atlasHotspotToMapHotspot(record: AtlasHotspotRecord): MapHotspot {
  const metadata: Record<string, unknown> = { ...record.metadata };
  if (record.ownerRef !== undefined) metadata['ownerRef'] = record.ownerRef;
  if (record.evidence.length > 0) metadata['evidence'] = [...record.evidence];
  metadata['firstSeen'] = record.firstSeen;
  if (record.status !== 'active') metadata['status'] = record.status;

  const layer: MapLayerId = record.type === 'place'
    ? 'places'
    : record.type === 'threat' || record.type === 'hazard'
      ? 'threats'
      : record.type === 'entity'
        ? 'realtime'
        : 'overlay';
  const observedAt = atlasEpochMsFromIso(record.lastSeen);
  const expiresAt = atlasEpochMsFromIso(record.expiresAt);
  return {
    id: record.id,
    type: record.type,
    label: record.label,
    layer,
    confidence: record.confidence,
    ...(record.subtype !== undefined ? { subtype: record.subtype } : {}),
    ...(record.affiliation !== undefined ? { affiliation: record.affiliation } : {}),
    ...(record.bounds !== undefined ? { bounds: copyBounds(record.bounds) } : {}),
    ...(record.centroid !== undefined ? { position: copyVec3(record.centroid) } : {}),
    ...(record.source !== undefined ? { source: record.source } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(record.type === 'place' ? { placeId: record.id } : {}),
    ...(record.memoryRef !== undefined ? { memoryRef: record.memoryRef } : {}),
    metadata,
  };
}
