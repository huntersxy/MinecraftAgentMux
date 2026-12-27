/**
 * Runtime adapter: persisted World Atlas cells -> `MapService` terrain/coverage input.
 *
 * `atlas_cells.payload` is an opaque JSONB object (`AtlasCellRecord.payload`)
 * and, until this adapter existed, nothing projected cells into `MapService`.
 * This module defines the read-side convention (see the design doc §7.2, and
 * the doc comment below) and the scope-scoped loader used by `/api/map/*` and
 * `SessionRuntime`.
 *
 * Convention for `layer: 'terrain'` rows (pure data rules, no block names or
 * coordinates are special-cased):
 *
 *   - `cellX` / `cellZ` are the integer anchor of the atlas grid tile. The
 *     world block coordinate of the tile origin is `cellX * cellSize` /
 *     `cellZ * cellSize`; `cellY` is ignored by the 2D projection.
 *   - `payload.cellSize` (positive finite number) is the block edge length for
 *     this record. When missing, options.cellSize (default 1) is used. All
 *     projected records must agree on one cellSize; conflicting records are
 *     skipped and counted.
 *   - Bundle shape: `{ cellSize?, label?, palette?, cells: [{ x?, z?, kind,
 *     color?, height?, blockName?, observedAt? }] }`. `x` / `z` are local
 *     block offsets inside the tile (default 0), so world x = cellX * cellSize
 *     + x.
 *   - Single-cell shape: the payload itself is one cell, e.g.
 *     `{ kind: 'grass', height: 64 }` or `{ block: 'water' }`; it is treated
 *     as `cells: [{ x: 0, z: 0, ...payload }]`.
 *   - `kind` is a free-form terrain kind; `block` / `blockName` are accepted
 *     as fallbacks for `kind` and copied to `blockName`. `height` accepts the
 *     numeric aliases `elevation` and `y`. `color` must be a hex color and is
 *     passed through (palette resolution stays in `MapService`).
 *
 * `atlas_coverage` rows are region-grid records: world x = regionX *
 * `options.regionSize` (default 16 blocks), z = regionZ * regionSize. Every
 * record means explored; `exploredAt` is projected to `observedAt` (epoch ms).
 *
 * Invalid, empty or unknown payloads never throw: they are skipped and
 * counted in the returned `stats`. Scope isolation is enforced by the loaders
 * (records carrying another scopeKey are ignored defensively).
 */
import { isAirBlockName } from '../../modules/knowledge/index.ts';
import {
  atlasHotspotToMapHotspot,
  isHexColor,
  isRecord,
  isUnknownArray,
  normalizeHexColor,
} from '../../modules/perception/index.ts';
import type {
  AtlasCellFilter,
  AtlasCellRecord,
  AtlasCoverageFilter,
  AtlasCoverageRecord,
  AtlasHotspotFilter,
  AtlasHotspotRecord,
  MapCoverageCell,
  MapCoverageInput,
  MapDataSource,
  MapHotspot,
  MapTerrainCell,
  MapTerrainInput,
} from '../../modules/perception/index.ts';

export const ATLAS_TERRAIN_LAYER = 'terrain';
export const ATLAS_COVERAGE_LAYER = 'coverage';
export const DEFAULT_ATLAS_TERRAIN_CELL_SIZE = 1;
export const DEFAULT_ATLAS_COVERAGE_REGION_SIZE = 16;

/* -------------------------------------------------------------------------- */
/* Projection statistics                                                     */
/* -------------------------------------------------------------------------- */

/** Counts every record/cell considered while projecting atlas rows. */
export interface AtlasMapProjectionStats {
  /** Total records passed to the conversion (before any filtering). */
  readonly records: number;
  /** Records that produced at least one MapService cell. */
  readonly usedRecords: number;
  /** Records ignored (wrong layer/scope/zoom, invalid or empty payload, ...). */
  readonly skippedRecords: number;
  /** MapService cells emitted. */
  readonly cells: number;
  /** Candidate cell entries ignored inside otherwise usable records. */
  readonly skippedCells: number;
  /** True when `maxCells` stopped further projection. */
  readonly truncated: boolean;
  /** Machine-readable reason histogram for skipped records and cells. */
  readonly reasons: Readonly<Record<string, number>>;
}

interface StatsAccumulator {
  records: number;
  usedRecords: number;
  skippedRecords: number;
  cells: number;
  skippedCells: number;
  truncated: boolean;
  reasons: Record<string, number>;
}

function createStats(): StatsAccumulator {
  return {
    records: 0,
    usedRecords: 0,
    skippedRecords: 0,
    cells: 0,
    skippedCells: 0,
    truncated: false,
    reasons: {},
  };
}

function bumpReason(stats: StatsAccumulator, reason: string): void {
  stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1;
}

function skipRecord(stats: StatsAccumulator, reason: string): void {
  stats.skippedRecords += 1;
  bumpReason(stats, reason);
}

function skipCell(stats: StatsAccumulator, reason: string): void {
  stats.skippedCells += 1;
  bumpReason(stats, reason);
}

function finishStats(stats: StatsAccumulator): AtlasMapProjectionStats {
  return {
    records: stats.records,
    usedRecords: stats.usedRecords,
    skippedRecords: stats.skippedRecords,
    cells: stats.cells,
    skippedCells: stats.skippedCells,
    truncated: stats.truncated,
    reasons: { ...stats.reasons },
  };
}

/* -------------------------------------------------------------------------- */
/* Small value readers                                                        */
/* -------------------------------------------------------------------------- */

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number > 0 ? number : undefined;
}

function maxCellCount(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function readColor(value: unknown): string | undefined {
  return typeof value === 'string' && isHexColor(value) ? normalizeHexColor(value) : undefined;
}

function observedAtOf(payload: Readonly<Record<string, unknown>>, updatedAt: string): number | undefined {
  const explicit = finiteNumber(payload['observedAt']);
  if (explicit !== undefined) return explicit;
  const parsed = Date.parse(updatedAt);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/* -------------------------------------------------------------------------- */
/* Terrain projection                                                         */
/* -------------------------------------------------------------------------- */

export interface AtlasTerrainProjectionOptions {
  /** Defensive: ignore records whose scopeKey differs from this value. */
  readonly scopeKey?: string;
  /** Only project records at this zoom (all zooms when omitted). */
  readonly zoom?: number;
  /** Fallback block edge length when a payload has no positive `cellSize` (default 1). */
  readonly cellSize?: number;
  /** Fallback kind for payloads that carry a color but omit kind/block. */
  readonly defaultKind?: string;
  /** Optional hard cap for emitted cells. */
  readonly maxCells?: number;
}

export interface AtlasTerrainProjection extends MapTerrainInput {
  readonly stats: AtlasMapProjectionStats;
}

interface TerrainRecordContext {
  readonly record: AtlasCellRecord;
  readonly payload: Record<string, unknown>;
  readonly cellSize: number;
  readonly cells: MapTerrainCell[];
  readonly stats: StatsAccumulator;
  readonly maxCells: number | undefined;
  readonly defaultKind: string | undefined;
  readonly palette: Record<string, string>;
  label: string | undefined;
}

function terrainKindOf(item: Record<string, unknown>, defaultKind: string | undefined): string | undefined {
  return nonEmptyText(item['kind'])
    ?? nonEmptyText(item['block'])
    ?? nonEmptyText(item['blockName'])
    ?? nonEmptyText(defaultKind);
}

function terrainCellOf(
  item: Record<string, unknown>,
  context: TerrainRecordContext,
): MapTerrainCell | undefined {
  const rawX = item['x'];
  const rawZ = item['z'];
  const localX = rawX === undefined ? 0 : finiteNumber(rawX);
  const localZ = rawZ === undefined ? 0 : finiteNumber(rawZ);
  if (localX === undefined || localZ === undefined) return undefined;
  const kind = terrainKindOf(item, context.defaultKind);
  if (kind === undefined) return undefined;

  const block = nonEmptyText(item['block']);
  const blockName = nonEmptyText(item['blockName']) ?? block;
  if (isAirBlockName(blockName ?? kind)) return undefined;
  const color = readColor(item['color']);
  const height = finiteNumber(item['height'])
    ?? finiteNumber(item['elevation'])
    ?? finiteNumber(item['y']);
  const observedAt = observedAtOf(item, context.record.updatedAt);

  return {
    x: context.record.cellX * context.cellSize + localX,
    z: context.record.cellZ * context.cellSize + localZ,
    kind,
    ...(color !== undefined ? { color } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(blockName !== undefined ? { blockName } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
  };
}

function collectTerrainPalette(
  payload: Record<string, unknown>,
  target: Record<string, string>,
): void {
  const raw = payload['palette'];
  if (!isRecord(raw)) return;
  for (const [key, value] of Object.entries(raw)) {
    if (target[key] !== undefined) continue;
    const color = readColor(value);
    if (color !== undefined) target[key] = color;
  }
}

/**
 * Projects `atlas_cells` records into a `MapTerrainInput` for `MapService`.
 *
 * Only `layer === 'terrain'` rows are considered (both bundle and single-cell
 * payload shapes are accepted, see the module comment). Malformed records and
 * payloads never throw: the result has an empty `cells` list when nothing is
 * usable, and `stats` explains what was skipped (`reasons` is a histogram such
 * as `{ 'invalid-payload': 1, 'invalid-cell': 2 }`).
 */
export function atlasCellsToMapTerrain(
  records: readonly AtlasCellRecord[],
  options: AtlasTerrainProjectionOptions = {},
): AtlasTerrainProjection {
  const stats = createStats();
  const cells: MapTerrainCell[] = [];
  const palette: Record<string, string> = {};
  let label: string | undefined;
  let projectionCellSize: number | undefined = positiveNumber(options.cellSize);
  const maxCells = maxCellCount(options.maxCells);

  for (const record of records) {
    stats.records += 1;
    if (options.scopeKey !== undefined && record.scopeKey !== options.scopeKey) {
      skipRecord(stats, 'scope-mismatch');
      continue;
    }
    if (record.layer !== ATLAS_TERRAIN_LAYER) {
      skipRecord(stats, 'layer-mismatch');
      continue;
    }
    if (options.zoom !== undefined && record.zoom !== options.zoom) {
      skipRecord(stats, 'zoom-mismatch');
      continue;
    }
    if (!Number.isFinite(record.cellX) || !Number.isFinite(record.cellZ)) {
      skipRecord(stats, 'invalid-record');
      continue;
    }

    const rawPayload: unknown = record.payload;
    if (!isRecord(rawPayload)) {
      skipRecord(stats, 'invalid-payload');
      continue;
    }
    const payload = rawPayload;
    const declaredSize = positiveNumber(payload['cellSize']);
    const recordSize = declaredSize ?? projectionCellSize ?? DEFAULT_ATLAS_TERRAIN_CELL_SIZE;
    if (projectionCellSize === undefined) projectionCellSize = recordSize;
    else if (recordSize !== projectionCellSize) {
      skipRecord(stats, 'cell-size-conflict');
      continue;
    }

    const rawCells = payload['cells'];
    if (rawCells !== undefined && !isUnknownArray(rawCells)) {
      skipRecord(stats, 'invalid-payload');
      continue;
    }
    const items: readonly unknown[] = rawCells ?? [payload];
    if (items.length === 0) {
      skipRecord(stats, 'empty-payload');
      continue;
    }

    const context: TerrainRecordContext = {
      record,
      payload,
      cellSize: recordSize,
      cells,
      stats,
      maxCells,
      defaultKind: options.defaultKind,
      palette,
      label,
    };
    const before = cells.length;
    for (const rawItem of items) {
      if (maxCells !== undefined && cells.length >= maxCells) {
        stats.truncated = true;
        skipCell(stats, 'limit');
        continue;
      }
      if (!isRecord(rawItem)) {
        skipCell(stats, 'invalid-cell');
        continue;
      }
      const cell = terrainCellOf(rawItem, context);
      if (cell === undefined) {
        skipCell(stats, 'invalid-cell');
        continue;
      }
      cells.push(cell);
      stats.cells += 1;
    }
    if (cells.length > before) {
      stats.usedRecords += 1;
      collectTerrainPalette(payload, palette);
      label ??= nonEmptyText(payload['label']);
    } else {
      stats.skippedRecords += 1;
    }
  }

  return {
    cells,
    cellSize: projectionCellSize ?? positiveNumber(options.cellSize) ?? DEFAULT_ATLAS_TERRAIN_CELL_SIZE,
    ...(label !== undefined ? { label } : {}),
    ...(Object.keys(palette).length > 0 ? { palette } : {}),
    stats: finishStats(stats),
  };
}

/* -------------------------------------------------------------------------- */
/* Terrain encoding (inverse of the bundle projection)                        */
/* -------------------------------------------------------------------------- */

export interface AtlasTerrainEncodeOptions {
  readonly scopeKey: string;
  /** Zoom written to every record (default 1). */
  readonly zoom?: number;
  /** Fallback block edge length when `terrain.cellSize` is absent (default 1). */
  readonly cellSize?: number;
  /** ISO timestamp written to every record (default the epoch). */
  readonly updatedAt?: string;
}

/**
 * Inverse of the bundle-shape terrain projection: groups `MapTerrainInput`
 * cells into atlas grid tiles and produces `AtlasCellRecord`s whose payloads
 * follow the documented convention (bundle shape with `cellSize` and local
 * `x`/`z` offsets). Feeding the result back into `atlasCellsToMapTerrain`
 * yields the same world-space cells.
 */
export function terrainCellsToAtlasRecords(
  terrain: MapTerrainInput,
  options: AtlasTerrainEncodeOptions,
): AtlasCellRecord[] {
  const cellSize = positiveNumber(terrain.cellSize) ?? positiveNumber(options.cellSize) ?? 1;
  const zoom = options.zoom !== undefined && Number.isFinite(options.zoom) ? options.zoom : 1;
  const updatedAt = options.updatedAt ?? '1970-01-01T00:00:00.000Z';
  const groups = new Map<string, { cellX: number; cellZ: number; cells: Record<string, unknown>[] }>();

  for (const cell of terrain.cells) {
    if (!Number.isFinite(cell.x) || !Number.isFinite(cell.z)) continue;
    const cellX = Math.floor(cell.x / cellSize);
    const cellZ = Math.floor(cell.z / cellSize);
    const key = `${cellX},${cellZ}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { cellX, cellZ, cells: [] };
      groups.set(key, group);
    }
    const localX = cell.x - cellX * cellSize;
    const localZ = cell.z - cellZ * cellSize;
    group.cells.push({
      x: localX === 0 ? 0 : localX,
      z: localZ === 0 ? 0 : localZ,
      kind: cell.kind,
      ...(cell.color !== undefined ? { color: cell.color } : {}),
      ...(cell.height !== undefined ? { height: cell.height } : {}),
      ...(cell.blockName !== undefined ? { blockName: cell.blockName } : {}),
      ...(cell.observedAt !== undefined ? { observedAt: cell.observedAt } : {}),
    });
  }

  const records: AtlasCellRecord[] = [];
  const ordered = [...groups.values()].sort((left, right) =>
    left.cellX - right.cellX || left.cellZ - right.cellZ);
  for (const group of ordered) {
    const payload: Record<string, unknown> = {
      cellSize,
      ...(terrain.label !== undefined ? { label: terrain.label } : {}),
      ...(terrain.palette !== undefined ? { palette: { ...terrain.palette } } : {}),
      cells: group.cells,
    };
    records.push({
      scopeKey: options.scopeKey,
      layer: ATLAS_TERRAIN_LAYER,
      zoom,
      cellX: group.cellX,
      cellY: 0,
      cellZ: group.cellZ,
      payload,
      updatedAt,
    });
  }
  return records;
}

/** Alias of `terrainCellsToAtlasRecords` for producers that use the verb-first name. */
export const encodeAtlasTerrainCells: typeof terrainCellsToAtlasRecords = terrainCellsToAtlasRecords;

/* -------------------------------------------------------------------------- */
/* Coverage projection                                                        */
/* -------------------------------------------------------------------------- */

export interface AtlasCoverageProjectionOptions {
  /** Defensive: ignore records whose scopeKey differs from this value. */
  readonly scopeKey?: string;
  /** Blocks per atlas_coverage region-grid cell (default 16). */
  readonly regionSize?: number;
  /** Optional hard cap for emitted cells. */
  readonly maxCells?: number;
}

export interface AtlasCoverageProjection extends MapCoverageInput {
  readonly stats: AtlasMapProjectionStats;
}

/**
 * Projects `atlas_coverage` region rows into a `MapCoverageInput`.
 *
 * `atlas_coverage` has no size column, so the caller supplies the block edge
 * length via `options.regionSize` (default 16, one chunk). Every row means an
 * explored region; `exploredAt` becomes the cell's `observedAt` epoch ms.
 */
export function atlasCoverageToMapCoverage(
  coverage: readonly AtlasCoverageRecord[],
  options: AtlasCoverageProjectionOptions = {},
): AtlasCoverageProjection {
  const stats = createStats();
  const cells: MapCoverageCell[] = [];
  const regionSize = positiveNumber(options.regionSize) ?? DEFAULT_ATLAS_COVERAGE_REGION_SIZE;
  const maxCells = maxCellCount(options.maxCells);

  for (const record of coverage) {
    stats.records += 1;
    if (options.scopeKey !== undefined && record.scopeKey !== options.scopeKey) {
      skipRecord(stats, 'scope-mismatch');
      continue;
    }
    if (!Number.isFinite(record.regionX) || !Number.isFinite(record.regionZ)) {
      skipRecord(stats, 'invalid-record');
      continue;
    }
    if (maxCells !== undefined && cells.length >= maxCells) {
      stats.truncated = true;
      skipRecord(stats, 'limit');
      continue;
    }
    const observedAt = Date.parse(record.exploredAt);
    cells.push({
      x: record.regionX * regionSize,
      z: record.regionZ * regionSize,
      explored: true,
      ...(Number.isNaN(observedAt) ? {} : { observedAt }),
    });
    stats.cells += 1;
    stats.usedRecords += 1;
  }

  return { cells, cellSize: regionSize, stats: finishStats(stats) };
}

/**
 * Optional counterpart for `atlas_cells` rows whose layer is the well-known
 * `coverage` value: payload is a bundle `{ cells: [{ x?, z?, explored?,
 * observedAt? }] }` or a single `{ explored?, observedAt? }` cell anchored at
 * `cellX/cellZ * cellSize`.
 */
export function atlasCellsToMapCoverage(
  records: readonly AtlasCellRecord[],
  options: AtlasTerrainProjectionOptions = {},
): AtlasCoverageProjection {
  const stats = createStats();
  const cells: MapCoverageCell[] = [];
  let projectionCellSize: number | undefined = positiveNumber(options.cellSize);
  const maxCells = maxCellCount(options.maxCells);

  for (const record of records) {
    stats.records += 1;
    if (options.scopeKey !== undefined && record.scopeKey !== options.scopeKey) {
      skipRecord(stats, 'scope-mismatch');
      continue;
    }
    if (record.layer !== ATLAS_COVERAGE_LAYER) {
      skipRecord(stats, 'layer-mismatch');
      continue;
    }
    if (options.zoom !== undefined && record.zoom !== options.zoom) {
      skipRecord(stats, 'zoom-mismatch');
      continue;
    }
    if (!Number.isFinite(record.cellX) || !Number.isFinite(record.cellZ)) {
      skipRecord(stats, 'invalid-record');
      continue;
    }
    const rawPayload: unknown = record.payload;
    if (!isRecord(rawPayload)) {
      skipRecord(stats, 'invalid-payload');
      continue;
    }
    const payload = rawPayload;
    const declaredSize = positiveNumber(payload['cellSize']);
    const recordSize = declaredSize ?? projectionCellSize ?? DEFAULT_ATLAS_TERRAIN_CELL_SIZE;
    if (projectionCellSize === undefined) projectionCellSize = recordSize;
    else if (recordSize !== projectionCellSize) {
      skipRecord(stats, 'cell-size-conflict');
      continue;
    }
    const rawCells = payload['cells'];
    if (rawCells !== undefined && !isUnknownArray(rawCells)) {
      skipRecord(stats, 'invalid-payload');
      continue;
    }
    const items: readonly unknown[] = rawCells ?? [payload];
    if (items.length === 0) {
      skipRecord(stats, 'empty-payload');
      continue;
    }
    const before = cells.length;
    for (const rawItem of items) {
      if (maxCells !== undefined && cells.length >= maxCells) {
        stats.truncated = true;
        skipCell(stats, 'limit');
        continue;
      }
      if (!isRecord(rawItem)) {
        skipCell(stats, 'invalid-cell');
        continue;
      }
      const localX = rawItem['x'] === undefined ? 0 : finiteNumber(rawItem['x']);
      const localZ = rawItem['z'] === undefined ? 0 : finiteNumber(rawItem['z']);
      if (localX === undefined || localZ === undefined) {
        skipCell(stats, 'invalid-cell');
        continue;
      }
      const explored = typeof rawItem['explored'] === 'boolean' ? rawItem['explored'] : true;
      const observedAt = observedAtOf(rawItem, record.updatedAt);
      cells.push({
        x: record.cellX * recordSize + localX,
        z: record.cellZ * recordSize + localZ,
        explored,
        ...(observedAt !== undefined ? { observedAt } : {}),
      });
      stats.cells += 1;
    }
    if (cells.length > before) stats.usedRecords += 1;
    else stats.skippedRecords += 1;
  }

  return { cells, cellSize: projectionCellSize ?? positiveNumber(options.cellSize) ?? 1, stats: finishStats(stats) };
}

/* -------------------------------------------------------------------------- */
/* Scope-scoped loader                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Narrow read surface used by the loader. A full `AtlasRepository` satisfies
 * it; read-only fakes may omit `listCells` / `listCoverage` (those layers are
 * then simply empty, never fabricated).
 */
export interface AtlasMapReadAtlas {
  listHotspots?(scopeKey: string, filter?: AtlasHotspotFilter): Promise<AtlasHotspotRecord[]>;
  listCells?(scopeKey: string, filter?: AtlasCellFilter): Promise<AtlasCellRecord[]>;
  listCoverage?(scopeKey: string, filter?: AtlasCoverageFilter): Promise<AtlasCoverageRecord[]>;
}

export interface AtlasMapLoadOptions {
  readonly terrain?: AtlasTerrainProjectionOptions;
  readonly coverage?: AtlasCoverageProjectionOptions;
}

export interface AtlasMapLayers {
  readonly terrain: MapTerrainInput | undefined;
  readonly coverage: MapCoverageInput | undefined;
  readonly stats: {
    readonly terrain: AtlasMapProjectionStats;
    readonly coverage: AtlasMapProjectionStats;
  };
}

export interface AtlasMapLoadStats {
  readonly hotspotRecords: number;
  readonly hotspots: number;
  readonly skippedHotspots: number;
  readonly terrain: AtlasMapProjectionStats;
  readonly coverage: AtlasMapProjectionStats;
}

export interface AtlasMapData {
  readonly scopeKey: string;
  readonly hotspots: readonly MapHotspot[];
  readonly terrain: MapTerrainInput | undefined;
  readonly coverage: MapCoverageInput | undefined;
  readonly stats: AtlasMapLoadStats;
}

/**
 * Loads terrain + coverage for one scope. Missing reader methods yield empty
 * layers. Storage errors are not swallowed (callers log/degrade like they do
 * for `listHotspots`).
 */
export async function loadAtlasMapLayers(
  atlas: AtlasMapReadAtlas,
  scopeKey: string,
  options: AtlasMapLoadOptions = {},
): Promise<AtlasMapLayers> {
  let cellRecords: readonly AtlasCellRecord[] = [];
  if (atlas.listCells !== undefined) {
    cellRecords = await atlas.listCells(scopeKey, { layer: ATLAS_TERRAIN_LAYER });
  }
  const terrainProjection = atlasCellsToMapTerrain(cellRecords, {
    ...options.terrain,
    scopeKey,
  });

  let coverageRecords: readonly AtlasCoverageRecord[] = [];
  if (atlas.listCoverage !== undefined) {
    coverageRecords = await atlas.listCoverage(scopeKey);
  }
  const coverageProjection = atlasCoverageToMapCoverage(coverageRecords, {
    ...options.coverage,
    scopeKey,
  });

  return {
    terrain: terrainProjection.cells.length > 0 ? terrainProjection : undefined,
    coverage: coverageProjection.cells.length > 0 ? coverageProjection : undefined,
    stats: { terrain: terrainProjection.stats, coverage: coverageProjection.stats },
  };
}

/** Loads hotspots (converted to `MapHotspot`) plus terrain + coverage for one scope. */
export async function loadAtlasMapData(
  atlas: AtlasMapReadAtlas,
  scopeKey: string,
  options: AtlasMapLoadOptions = {},
): Promise<AtlasMapData> {
  const rawHotspots = atlas.listHotspots === undefined ? [] : await atlas.listHotspots(scopeKey);
  const hotspots: MapHotspot[] = [];
  const seen = new Set<string>();
  let skippedHotspots = 0;
  for (const record of rawHotspots) {
    if (record.scopeKey !== scopeKey || seen.has(record.id)) {
      skippedHotspots += 1;
      continue;
    }
    try {
      hotspots.push(atlasHotspotToMapHotspot(record));
      seen.add(record.id);
    } catch {
      skippedHotspots += 1;
    }
  }
  const layers = await loadAtlasMapLayers(atlas, scopeKey, options);
  return {
    scopeKey,
    hotspots,
    terrain: layers.terrain,
    coverage: layers.coverage,
    stats: {
      hotspotRecords: rawHotspots.length,
      hotspots: hotspots.length,
      skippedHotspots,
      terrain: layers.stats.terrain,
      coverage: layers.stats.coverage,
    },
  };
}

export type AtlasScopeKeySource =
  | string
  | (() => string | undefined)
  | (() => Promise<string | undefined>);

export interface AtlasMapSourceOptions {
  readonly atlas: AtlasMapReadAtlas;
  /** Canonical perception scope key (static or getter evaluated per load). */
  readonly scopeKey: AtlasScopeKeySource;
  readonly terrain?: AtlasTerrainProjectionOptions;
  readonly coverage?: AtlasCoverageProjectionOptions;
}

export interface AtlasMapSource {
  /** Re-reads the atlas for the current scope; a new snapshot per call. */
  readonly load: () => Promise<AtlasMapData>;
  readonly loadLayers: () => Promise<AtlasMapLayers>;
}

async function resolveScopeKey(scopeKey: AtlasScopeKeySource): Promise<string> {
  const value = typeof scopeKey === 'function' ? await scopeKey() : scopeKey;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RangeError('atlas map source: a canonical non-empty scopeKey is required');
  }
  return value;
}

/** Creates a scope-based loader: every `load()` reads the atlas for exactly one scope. */
export function createAtlasMapSource(options: AtlasMapSourceOptions): AtlasMapSource {
  return {
    load: async (): Promise<AtlasMapData> => {
      const scopeKey = await resolveScopeKey(options.scopeKey);
      return loadAtlasMapData(options.atlas, scopeKey, {
        ...(options.terrain !== undefined ? { terrain: options.terrain } : {}),
        ...(options.coverage !== undefined ? { coverage: options.coverage } : {}),
      });
    },
    loadLayers: async (): Promise<AtlasMapLayers> => {
      const scopeKey = await resolveScopeKey(options.scopeKey);
      return loadAtlasMapLayers(options.atlas, scopeKey, {
        ...(options.terrain !== undefined ? { terrain: options.terrain } : {}),
        ...(options.coverage !== undefined ? { coverage: options.coverage } : {}),
      });
    },
  };
}

/**
 * Wraps an already-loaded `AtlasMapData` snapshot as a `MapDataSource` so it
 * can be passed to `createMapService({ source })`. The snapshot is immutable;
 * create a fresh one with `createAtlasMapSource().load()` for newer cells.
 */
export function createAtlasMapDataSource(data: AtlasMapData): MapDataSource {
  const terrain = data.terrain;
  const coverage = data.coverage;
  return {
    hotspots: (): readonly MapHotspot[] => data.hotspots,
    ...(terrain !== undefined ? { terrain: (): MapTerrainInput => terrain } : {}),
    ...(coverage !== undefined ? { coverage: (): MapCoverageInput => coverage } : {}),
  };
}
