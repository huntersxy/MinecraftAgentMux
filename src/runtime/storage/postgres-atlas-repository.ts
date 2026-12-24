/**
 * PostgreSQL implementation of the perception module's `AtlasRepository` port.
 *
 * Conventions:
 *  - Well-known fields live in dedicated columns and are authoritative on read;
 *    JSONB columns (`bounds`, `centroid`, `evidence`, `metadata`, cell
 *    `payload`, `container_pos`) are parsed defensively (object, JSON string or
 *    NULL) so string-encoded values cannot break mapping. Optional NULL columns
 *    are omitted from returned records (never set to `undefined`).
 *  - SQL values are always bound as parameters (`$n`, with explicit `::jsonb`
 *    / `::timestamptz` / `::text[]` casts). Only fixed column lists, fixed
 *    ORDER BY clauses and placeholder numbers are composed into SQL text.
 *  - Timestamps returned by `pg` are `Date` instances; they are normalized to
 *    ISO-8601 strings. Records cross this boundary with ISO strings.
 *  - Filters combine equality columns (type/status/affiliation/layer/zoom/item/
 *    container type/source), inclusive x/z bbox tests, expiry
 *    (`expires_at IS NULL OR expires_at > now`) and limit. Every WHERE clause
 *    starts from the caller's canonical `scope_key`.
 */
import {
  type Affiliation,
  type AtlasCellFilter,
  type AtlasCellRecord,
  type AtlasCoverageFilter,
  type AtlasCoverageRecord,
  type AtlasEvidence,
  type AtlasHotspotFilter,
  type AtlasHotspotRecord,
  type AtlasHotspotStatus,
  type AtlasRepository,
  type Bounds3D,
  type ContainerItemIndexRecord,
  type ContainerItemSearchQuery,
  type MapHotspotType,
  type Vec3,
} from '../../modules/perception/index.ts';
import type { SqlQueryable } from './postgres.ts';

/* -------------------------------------------------------------------------- */
/* Fixed column lists                                                         */
/* -------------------------------------------------------------------------- */

const HOTSPOT_COLUMNS = `scope_key, id, type, subtype, label, affiliation, owner_ref, bounds, centroid,
  confidence, source, status, evidence, memory_ref, metadata, first_seen, last_seen, expires_at, updated_at`;

const CELL_COLUMNS = `scope_key, layer, zoom, cell_x, cell_y, cell_z, payload, updated_at, expires_at`;

const COVERAGE_COLUMNS = 'scope_key, region_x, region_z, explored_at, source';

const CONTAINER_COLUMNS = `scope_key, item_id, container_pos_key, count, container_type, container_pos,
  last_verified_at, source, confidence`;

/* -------------------------------------------------------------------------- */
/* Value conversion helpers                                                   */
/* -------------------------------------------------------------------------- */

function toJsonParam(value: unknown): string {
  const normalized = value === undefined ? null : value;
  const json: unknown = JSON.stringify(normalized);
  return typeof json === 'string' ? json : 'null';
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a jsonb object that may arrive as an object, a JSON string or null. */
function readObject(value: unknown): Record<string, unknown> {
  const parsed = parseJson(value);
  return isRecord(parsed) ? { ...parsed } : {};
}

/** Converts a timestamp column (`Date`, ISO string) to an ISO string. */
function isoOrNull(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    if (value === '') return null;
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : new Date(time).toISOString();
  }
  return null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function numberOf(value: unknown, fallback: number): number {
  return finiteNumber(value) ?? fallback;
}

function integerOf(value: unknown): number {
  return Math.trunc(numberOf(value, 0));
}

function vec3From(value: unknown): Vec3 | undefined {
  const parsed = parseJson(value);
  if (!isRecord(parsed)) return undefined;
  const x = finiteNumber(parsed['x']);
  const y = finiteNumber(parsed['y']);
  const z = finiteNumber(parsed['z']);
  if (x === null || y === null || z === null) return undefined;
  return { x, y, z };
}

function boundsFrom(value: unknown): Bounds3D | undefined {
  const parsed = parseJson(value);
  if (!isRecord(parsed)) return undefined;
  const min = vec3From(parsed['min']);
  const max = vec3From(parsed['max']);
  if (min === undefined || max === undefined) return undefined;
  return { min, max };
}

/** Keeps evidence entries that are JSON objects or strings; other shapes are dropped. */
function evidenceFrom(value: unknown): AtlasEvidence[] {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return [];
  const items = parsed as unknown[];
  const evidence: AtlasEvidence[] = [];
  for (const item of items) {
    if (isRecord(item)) evidence.push({ ...item });
    else if (typeof item === 'string') evidence.push(item);
  }
  return evidence;
}

function hotspotTypeFrom(value: unknown): MapHotspotType {
  switch (value) {
    case 'place':
    case 'feature':
    case 'threat':
    case 'entity':
    case 'hazard':
    case 'route':
    case 'marker':
    case 'other':
      return value;
    default:
      return 'other';
  }
}

function hotspotStatusFrom(value: unknown): AtlasHotspotStatus {
  switch (value) {
    case 'active':
    case 'stale':
    case 'archived':
    case 'resolved':
      return value;
    default:
      return 'active';
  }
}

function affiliationFrom(value: unknown): Affiliation | undefined {
  switch (value) {
    case 'self':
    case 'owner':
    case 'shared':
    case 'discovered':
      return value;
    default:
      return undefined;
  }
}

/** `null` = unlimited; a finite limit is clamped to an integer >= 0 (0 means "no rows"). */
function normalizeLimit(limit: number | undefined): number | null {
  if (limit === undefined || !Number.isFinite(limit)) return null;
  return Math.max(0, Math.trunc(limit));
}

/* -------------------------------------------------------------------------- */
/* Row shapes                                                                 */
/* -------------------------------------------------------------------------- */

interface HotspotRow {
  scope_key: string;
  id: string;
  type: string;
  subtype: string | null;
  label: string;
  affiliation: string | null;
  owner_ref: string | null;
  bounds: unknown;
  centroid: unknown;
  confidence: number | null;
  source: string | null;
  status: string;
  evidence: unknown;
  memory_ref: string | null;
  metadata: unknown;
  first_seen: Date | string | null;
  last_seen: Date | string | null;
  expires_at: Date | string | null;
  updated_at: Date | string | null;
}

interface CellRow {
  scope_key: string;
  layer: string;
  zoom: number | null;
  cell_x: number | null;
  cell_y: number | null;
  cell_z: number | null;
  payload: unknown;
  updated_at: Date | string | null;
  expires_at: Date | string | null;
}

interface CoverageRow {
  scope_key: string;
  region_x: number | null;
  region_z: number | null;
  explored_at: Date | string | null;
  source: string;
}

interface ContainerItemRow {
  scope_key: string;
  item_id: string;
  container_pos_key: string;
  count: number | null;
  container_type: string | null;
  container_pos: unknown;
  last_verified_at: Date | string | null;
  source: string;
  confidence: number | null;
}

/* -------------------------------------------------------------------------- */
/* Row mappers (columns authoritative; JSONB parsed defensively)              */
/* -------------------------------------------------------------------------- */

function mapHotspot(row: HotspotRow): AtlasHotspotRecord {
  const subtype = row.subtype ?? undefined;
  const affiliation = affiliationFrom(row.affiliation);
  const ownerRef = row.owner_ref ?? undefined;
  const bounds = boundsFrom(row.bounds);
  const centroid = vec3From(row.centroid);
  const source = row.source ?? undefined;
  const memoryRef = row.memory_ref ?? undefined;
  const expiresAt = isoOrNull(row.expires_at);
  return {
    scopeKey: row.scope_key,
    id: row.id,
    type: hotspotTypeFrom(row.type),
    label: row.label,
    confidence: numberOf(row.confidence, 0),
    status: hotspotStatusFrom(row.status),
    evidence: evidenceFrom(row.evidence),
    metadata: readObject(row.metadata),
    firstSeen: isoOrNull(row.first_seen) ?? '',
    lastSeen: isoOrNull(row.last_seen) ?? '',
    updatedAt: isoOrNull(row.updated_at) ?? '',
    ...(subtype !== undefined ? { subtype } : {}),
    ...(affiliation !== undefined ? { affiliation } : {}),
    ...(ownerRef !== undefined ? { ownerRef } : {}),
    ...(bounds !== undefined ? { bounds } : {}),
    ...(centroid !== undefined ? { centroid } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(memoryRef !== undefined ? { memoryRef } : {}),
    ...(expiresAt !== null ? { expiresAt } : {}),
  };
}

function mapCell(row: CellRow): AtlasCellRecord {
  const expiresAt = isoOrNull(row.expires_at);
  return {
    scopeKey: row.scope_key,
    layer: row.layer,
    zoom: integerOf(row.zoom),
    cellX: integerOf(row.cell_x),
    cellY: integerOf(row.cell_y),
    cellZ: integerOf(row.cell_z),
    payload: readObject(row.payload),
    updatedAt: isoOrNull(row.updated_at) ?? '',
    ...(expiresAt !== null ? { expiresAt } : {}),
  };
}

function mapCoverage(row: CoverageRow): AtlasCoverageRecord {
  return {
    scopeKey: row.scope_key,
    regionX: integerOf(row.region_x),
    regionZ: integerOf(row.region_z),
    exploredAt: isoOrNull(row.explored_at) ?? '',
    source: row.source,
  };
}

function mapContainerItem(row: ContainerItemRow): ContainerItemIndexRecord {
  const containerType = row.container_type ?? undefined;
  return {
    scopeKey: row.scope_key,
    itemId: row.item_id,
    containerPosKey: row.container_pos_key,
    count: integerOf(row.count),
    containerPos: vec3From(row.container_pos) ?? { x: 0, y: 0, z: 0 },
    lastVerifiedAt: isoOrNull(row.last_verified_at) ?? '',
    source: row.source,
    confidence: numberOf(row.confidence, 0),
    ...(containerType !== undefined ? { containerType } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

export class PostgresAtlasRepository implements AtlasRepository {
  private readonly pool: SqlQueryable;

  constructor(pool: SqlQueryable) {
    this.pool = pool;
  }

  /* --------------------------------- Hotspots -------------------------------- */

  async upsertHotspot(record: AtlasHotspotRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO atlas_hotspots (
         scope_key, id, type, subtype, label, affiliation, owner_ref, bounds, centroid,
         confidence, source, status, evidence, memory_ref, metadata,
         first_seen, last_seen, expires_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb,
         $10, $11, $12, $13::jsonb, $14, $15::jsonb,
         $16::timestamptz, $17::timestamptz, $18::timestamptz, $19::timestamptz
       )
       ON CONFLICT (scope_key, id) DO UPDATE SET
         type = EXCLUDED.type,
         subtype = EXCLUDED.subtype,
         label = EXCLUDED.label,
         affiliation = EXCLUDED.affiliation,
         owner_ref = EXCLUDED.owner_ref,
         bounds = EXCLUDED.bounds,
         centroid = EXCLUDED.centroid,
         confidence = EXCLUDED.confidence,
         source = EXCLUDED.source,
         status = EXCLUDED.status,
         evidence = EXCLUDED.evidence,
         memory_ref = EXCLUDED.memory_ref,
         metadata = EXCLUDED.metadata,
         first_seen = EXCLUDED.first_seen,
         last_seen = EXCLUDED.last_seen,
         expires_at = EXCLUDED.expires_at,
         updated_at = EXCLUDED.updated_at`,
      [
        record.scopeKey,
        record.id,
        record.type,
        record.subtype ?? null,
        record.label,
        record.affiliation ?? null,
        record.ownerRef ?? null,
        record.bounds === undefined ? null : toJsonParam(record.bounds),
        record.centroid === undefined ? null : toJsonParam(record.centroid),
        record.confidence,
        record.source ?? null,
        record.status,
        toJsonParam(record.evidence),
        record.memoryRef ?? null,
        toJsonParam(record.metadata),
        record.firstSeen,
        record.lastSeen,
        record.expiresAt ?? null,
        record.updatedAt,
      ],
    );
  }

  async upsertHotspots(records: readonly AtlasHotspotRecord[]): Promise<void> {
    for (const record of records) {
      await this.upsertHotspot(record);
    }
  }

  async getHotspot(scopeKey: string, id: string): Promise<AtlasHotspotRecord | null> {
    const result = await this.pool.query<HotspotRow>(
      `SELECT ${HOTSPOT_COLUMNS} FROM atlas_hotspots WHERE scope_key = $1 AND id = $2`,
      [scopeKey, id],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapHotspot(row);
  }

  async listHotspots(
    scopeKey: string,
    filter: AtlasHotspotFilter = {},
  ): Promise<AtlasHotspotRecord[]> {
    const limit = normalizeLimit(filter.limit);
    if (limit === 0) return [];
    const conditions: string[] = ['scope_key = $1'];
    const values: unknown[] = [scopeKey];
    const bind = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };

    if (filter.type !== undefined) conditions.push(`type = ${bind(filter.type)}`);
    if (filter.status !== undefined) conditions.push(`status = ${bind(filter.status)}`);
    if (filter.affiliation !== undefined) conditions.push(`affiliation = ${bind(filter.affiliation)}`);
    if (filter.includeExpired !== true) {
      const nowIso = filter.nowIso ?? new Date().toISOString();
      conditions.push(`(expires_at IS NULL OR expires_at > ${bind(nowIso)}::timestamptz)`);
    }
    if (filter.bbox !== undefined) {
      const { min, max } = filter.bbox;
      if (![min.x, max.x, min.z, max.z].every((value) => Number.isFinite(value))) return [];
      const pMinX = bind(Math.min(min.x, max.x));
      const pMaxX = bind(Math.max(min.x, max.x));
      const pMinZ = bind(Math.min(min.z, max.z));
      const pMaxZ = bind(Math.max(min.z, max.z));
      conditions.push(
        `((bounds IS NOT NULL
            AND (bounds->'min'->>'x')::double precision <= ${pMaxX}
            AND (bounds->'max'->>'x')::double precision >= ${pMinX}
            AND (bounds->'min'->>'z')::double precision <= ${pMaxZ}
            AND (bounds->'max'->>'z')::double precision >= ${pMinZ})
          OR (bounds IS NULL AND centroid IS NOT NULL
            AND (centroid->>'x')::double precision >= ${pMinX}
            AND (centroid->>'x')::double precision <= ${pMaxX}
            AND (centroid->>'z')::double precision >= ${pMinZ}
            AND (centroid->>'z')::double precision <= ${pMaxZ}))`,
      );
    }
    let sql = `SELECT ${HOTSPOT_COLUMNS}
      FROM atlas_hotspots
      WHERE ${conditions.join(' AND ')}
      ORDER BY updated_at DESC, id ASC`;
    if (limit !== null) sql += ` LIMIT ${bind(limit)}`;
    const result = await this.pool.query<HotspotRow>(sql, values);
    return result.rows.map(mapHotspot);
  }

  async deleteHotspots(scopeKey: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const result = await this.pool.query(
      'DELETE FROM atlas_hotspots WHERE scope_key = $1 AND id = ANY($2::text[])',
      [scopeKey, [...ids]],
    );
    return result.rowCount ?? 0;
  }

  async pruneExpiredHotspots(nowIso: string): Promise<number> {
    const result = await this.pool.query(
      'DELETE FROM atlas_hotspots WHERE expires_at IS NOT NULL AND expires_at <= $1::timestamptz',
      [nowIso],
    );
    return result.rowCount ?? 0;
  }

  /* ----------------------------------- Cells ---------------------------------- */

  async upsertCells(records: readonly AtlasCellRecord[]): Promise<void> {
    for (const record of records) {
      await this.pool.query(
        `INSERT INTO atlas_cells (
           scope_key, layer, zoom, cell_x, cell_y, cell_z, payload, updated_at, expires_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz, $9::timestamptz
         )
         ON CONFLICT (scope_key, layer, zoom, cell_x, cell_y, cell_z) DO UPDATE SET
           payload = EXCLUDED.payload,
           updated_at = EXCLUDED.updated_at,
           expires_at = EXCLUDED.expires_at`,
        [
          record.scopeKey,
          record.layer,
          record.zoom,
          record.cellX,
          record.cellY,
          record.cellZ,
          toJsonParam(record.payload),
          record.updatedAt,
          record.expiresAt ?? null,
        ],
      );
    }
  }

  async listCells(
    scopeKey: string,
    filter: AtlasCellFilter = {},
  ): Promise<AtlasCellRecord[]> {
    const limit = normalizeLimit(filter.limit);
    if (limit === 0) return [];
    const conditions: string[] = ['scope_key = $1'];
    const values: unknown[] = [scopeKey];
    const bind = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };

    if (filter.layer !== undefined) conditions.push(`layer = ${bind(filter.layer)}`);
    if (filter.zoom !== undefined) conditions.push(`zoom = ${bind(filter.zoom)}`);
    if (filter.includeExpired !== true) {
      const nowIso = filter.nowIso ?? new Date().toISOString();
      conditions.push(`(expires_at IS NULL OR expires_at > ${bind(nowIso)}::timestamptz)`);
    }
    if (filter.bbox !== undefined) {
      const { min, max } = filter.bbox;
      if (![min.x, max.x, min.z, max.z].every((value) => Number.isFinite(value))) return [];
      const pMinX = bind(Math.min(min.x, max.x));
      const pMaxX = bind(Math.max(min.x, max.x));
      const pMinZ = bind(Math.min(min.z, max.z));
      const pMaxZ = bind(Math.max(min.z, max.z));
      conditions.push(
        `cell_x >= ${pMinX} AND cell_x <= ${pMaxX} AND cell_z >= ${pMinZ} AND cell_z <= ${pMaxZ}`,
      );
    }
    let sql = `SELECT ${CELL_COLUMNS}
      FROM atlas_cells
      WHERE ${conditions.join(' AND ')}
      ORDER BY updated_at DESC, layer ASC, zoom ASC, cell_x ASC, cell_y ASC, cell_z ASC`;
    if (limit !== null) sql += ` LIMIT ${bind(limit)}`;
    const result = await this.pool.query<CellRow>(sql, values);
    return result.rows.map(mapCell);
  }

  async deleteExpiredCells(nowIso: string): Promise<number> {
    const result = await this.pool.query(
      'DELETE FROM atlas_cells WHERE expires_at IS NOT NULL AND expires_at <= $1::timestamptz',
      [nowIso],
    );
    return result.rowCount ?? 0;
  }

  /* --------------------------------- Coverage --------------------------------- */

  async upsertCoverage(records: readonly AtlasCoverageRecord[]): Promise<void> {
    for (const record of records) {
      await this.pool.query(
        `INSERT INTO atlas_coverage (scope_key, region_x, region_z, explored_at, source)
         VALUES ($1, $2, $3, $4::timestamptz, $5)
         ON CONFLICT (scope_key, region_x, region_z) DO UPDATE SET
           explored_at = EXCLUDED.explored_at,
           source = EXCLUDED.source`,
        [record.scopeKey, record.regionX, record.regionZ, record.exploredAt, record.source],
      );
    }
  }

  async getCoverage(
    scopeKey: string,
    regionX: number,
    regionZ: number,
  ): Promise<AtlasCoverageRecord | null> {
    const result = await this.pool.query<CoverageRow>(
      `SELECT ${COVERAGE_COLUMNS}
       FROM atlas_coverage
       WHERE scope_key = $1 AND region_x = $2 AND region_z = $3`,
      [scopeKey, regionX, regionZ],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapCoverage(row);
  }

  async listCoverage(
    scopeKey: string,
    filter: AtlasCoverageFilter = {},
  ): Promise<AtlasCoverageRecord[]> {
    const limit = normalizeLimit(filter.limit);
    if (limit === 0) return [];
    const conditions: string[] = ['scope_key = $1'];
    const values: unknown[] = [scopeKey];
    const bind = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };

    if (filter.source !== undefined) conditions.push(`source = ${bind(filter.source)}`);
    if (filter.since !== undefined) conditions.push(`explored_at >= ${bind(filter.since)}::timestamptz`);
    if (filter.bbox !== undefined) {
      const { minRegionX, maxRegionX, minRegionZ, maxRegionZ } = filter.bbox;
      if (![minRegionX, maxRegionX, minRegionZ, maxRegionZ].every((value) => Number.isFinite(value))) return [];
      const pMinX = bind(Math.min(minRegionX, maxRegionX));
      const pMaxX = bind(Math.max(minRegionX, maxRegionX));
      const pMinZ = bind(Math.min(minRegionZ, maxRegionZ));
      const pMaxZ = bind(Math.max(minRegionZ, maxRegionZ));
      conditions.push(
        `region_x >= ${pMinX} AND region_x <= ${pMaxX} AND region_z >= ${pMinZ} AND region_z <= ${pMaxZ}`,
      );
    }
    let sql = `SELECT ${COVERAGE_COLUMNS}
      FROM atlas_coverage
      WHERE ${conditions.join(' AND ')}
      ORDER BY explored_at DESC, region_x ASC, region_z ASC`;
    if (limit !== null) sql += ` LIMIT ${bind(limit)}`;
    const result = await this.pool.query<CoverageRow>(sql, values);
    return result.rows.map(mapCoverage);
  }

  /* ----------------------------- Container item index ------------------------- */

  async upsertContainerItems(records: readonly ContainerItemIndexRecord[]): Promise<void> {
    for (const record of records) {
      await this.pool.query(
        `INSERT INTO container_item_index (
           scope_key, item_id, container_pos_key, count, container_type, container_pos,
           last_verified_at, source, confidence
         ) VALUES (
           $1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz, $8, $9
         )
         ON CONFLICT (scope_key, item_id, container_pos_key) DO UPDATE SET
           count = EXCLUDED.count,
           container_type = EXCLUDED.container_type,
           container_pos = EXCLUDED.container_pos,
           last_verified_at = EXCLUDED.last_verified_at,
           source = EXCLUDED.source,
           confidence = EXCLUDED.confidence`,
        [
          record.scopeKey,
          record.itemId,
          record.containerPosKey,
          record.count,
          record.containerType ?? null,
          toJsonParam(record.containerPos),
          record.lastVerifiedAt,
          record.source,
          record.confidence,
        ],
      );
    }
  }

  async searchContainerItems(
    query: ContainerItemSearchQuery = {},
  ): Promise<ContainerItemIndexRecord[]> {
    const limit = normalizeLimit(query.limit);
    if (limit === 0) return [];
    const conditions: string[] = [];
    const values: unknown[] = [];
    const bind = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };

    if (query.scopeKey !== undefined) conditions.push(`scope_key = ${bind(query.scopeKey)}`);
    if (query.itemId !== undefined) conditions.push(`item_id = ${bind(query.itemId)}`);
    if (query.containerType !== undefined) conditions.push(`container_type = ${bind(query.containerType)}`);
    const minCount = query.minCount ?? 1;
    if (!Number.isFinite(minCount)) return [];
    conditions.push(`count >= ${bind(minCount)}`);
    if (query.bbox !== undefined) {
      const { min, max } = query.bbox;
      if (![min.x, max.x, min.z, max.z].every((value) => Number.isFinite(value))) return [];
      const pMinX = bind(Math.min(min.x, max.x));
      const pMaxX = bind(Math.max(min.x, max.x));
      const pMinZ = bind(Math.min(min.z, max.z));
      const pMaxZ = bind(Math.max(min.z, max.z));
      conditions.push(
        `(container_pos->>'x')::double precision >= ${pMinX}
         AND (container_pos->>'x')::double precision <= ${pMaxX}
         AND (container_pos->>'z')::double precision >= ${pMinZ}
         AND (container_pos->>'z')::double precision <= ${pMaxZ}`,
      );
    }
    let sql = `SELECT ${CONTAINER_COLUMNS} FROM container_item_index`;
    if (conditions.length > 0) sql += ` WHERE ${conditions.join(' AND ')}`;
    sql += ' ORDER BY last_verified_at DESC, item_id ASC, scope_key ASC, container_pos_key ASC';
    if (limit !== null) sql += ` LIMIT ${bind(limit)}`;
    const result = await this.pool.query<ContainerItemRow>(sql, values);
    return result.rows.map(mapContainerItem);
  }

  async deleteContainerItem(
    scopeKey: string,
    itemId: string,
    containerPosKey: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM container_item_index
       WHERE scope_key = $1 AND item_id = $2 AND container_pos_key = $3`,
      [scopeKey, itemId, containerPosKey],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async deleteContainerItemsAt(scopeKey: string, containerPosKey: string): Promise<number> {
    const result = await this.pool.query(
      'DELETE FROM container_item_index WHERE scope_key = $1 AND container_pos_key = $2',
      [scopeKey, containerPosKey],
    );
    return result.rowCount ?? 0;
  }

  async clearContainerItems(scopeKey: string): Promise<number> {
    const result = await this.pool.query(
      'DELETE FROM container_item_index WHERE scope_key = $1',
      [scopeKey],
    );
    return result.rowCount ?? 0;
  }

  /* ---------------------------------- Health ---------------------------------- */

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1 AS ok');
  }
}

export function createPostgresAtlasRepository(pool: SqlQueryable): AtlasRepository {
  return new PostgresAtlasRepository(pool);
}
