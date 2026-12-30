/**
 * PostgreSQL implementation of the memory module's `MemoryRepository` port.
 *
 * Conventions:
 *  - Every table stores the complete domain record in its `payload jsonb`
 *    column (forward-compatible extra fields) while indexing well-known fields
 *    in dedicated columns. Reads start from the payload and overlay the column
 *    values so stale or partial payloads cannot win over normalized columns.
 *  - SQL values are always bound as parameters (`$n`, with explicit `::jsonb`,
 *    `::timestamptz`, `::double precision[]` and `::text[]` casts). Only fixed
 *    column names and placeholder numbers are ever composed into SQL text.
 *  - Timestamps returned by `pg` are `Date` instances; they are normalized to
 *    ISO strings (or omitted when the column/value is nullable and absent).
 */
import {
  normalizeScope,
  scopeKey as toScopeKey,
  type CandidateRecord,
  type ChestItemRecord,
  type ChestRecord,
  type EpisodeQuery,
  type EpisodeRecord,
  type ExperienceRecord,
  type HazardRecord,
  type IncidentRecord,
  type JsonRecord,
  type MemoryRepository,
  type MemoryScope,
  type RagVectorRecord,
  type Vec3,
  type WorldEntryRecord,
} from '../../modules/memory/index.ts';
import type { SqlQueryable } from './postgres.ts';

/* -------------------------------------------------------------------------- */
/* Shared row conversion helpers                                              */
/* -------------------------------------------------------------------------- */

interface ScopeColumns {
  scopeKey: string;
  serverKey: string;
  dimension: string;
  worldId: string | null;
}

function scopeColumns(scope: MemoryScope): ScopeColumns {
  const normalized = normalizeScope(scope);
  return {
    scopeKey: toScopeKey(normalized),
    serverKey: normalized.serverKey,
    dimension: normalized.dimension,
    worldId: normalized.worldId ?? null,
  };
}

function toJsonParam(value: unknown): string {
  const normalized = value === undefined ? null : value;
  const json: unknown = JSON.stringify(normalized);
  return typeof json === 'string' ? json : 'null';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a jsonb payload that may arrive as an object, a JSON string or null. */
function readPayload(value: unknown): JsonRecord {
  if (typeof value === 'string') {
    const parsed = parseJson(value);
    return isJsonRecord(parsed) ? parsed : {};
  }
  return isJsonRecord(value) ? { ...value } : {};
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

function isoOrFallback(value: unknown, fallback: unknown): string {
  const iso = isoOrNull(value);
  if (iso !== null) return iso;
  return typeof fallback === 'string' ? fallback : '';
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

function stringOr(value: unknown, fallback: unknown, defaultValue: string): string {
  if (typeof value === 'string') return value;
  return typeof fallback === 'string' ? fallback : defaultValue;
}

function optionalTextValue(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return null;
}

function setOptionalText(target: JsonRecord, key: string, value: unknown): void {
  if (typeof value === 'string') target[key] = value;
  else Reflect.deleteProperty(target, key);
}

function setOptionalNumber(target: JsonRecord, key: string, value: unknown): void {
  const number = finiteNumber(value);
  if (number !== null) target[key] = number;
  else Reflect.deleteProperty(target, key);
}

function setOptionalTimestamp(target: JsonRecord, key: string, value: unknown): void {
  const iso = isoOrNull(value);
  if (iso !== null) target[key] = iso;
  else Reflect.deleteProperty(target, key);
}

function vectorFromColumns(x: unknown, y: unknown, z: unknown): Vec3 | null {
  const px = finiteNumber(x);
  const py = finiteNumber(y);
  const pz = finiteNumber(z);
  if (px === null || py === null || pz === null) return null;
  return { x: px, y: py, z: pz };
}

function scopeFromColumns(serverKey: unknown, dimension: unknown, worldId: unknown): MemoryScope | null {
  if (typeof serverKey !== 'string' || typeof dimension !== 'string') return null;
  if (typeof worldId === 'string' && worldId !== '') return { serverKey, dimension, worldId };
  return { serverKey, dimension };
}

function scopeFromPayload(value: unknown): MemoryScope {
  if (!isJsonRecord(value)) return normalizeScope(null);
  const serverKey = typeof value['serverKey'] === 'string' ? value['serverKey'] : '';
  const dimension = typeof value['dimension'] === 'string' ? value['dimension'] : '';
  const worldId = typeof value['worldId'] === 'string' ? value['worldId'] : '';
  return normalizeScope({ serverKey, dimension, worldId });
}

/** Rebuilds a scope from a canonical `server|dimension[|encodedWorldId]` key. */
function scopeFromKey(key: string): MemoryScope | null {
  const parts = key.split('|');
  const serverKey = parts[0];
  const dimension = parts[1];
  if (serverKey === undefined || dimension === undefined || serverKey === '' || dimension === '') return null;
  const encodedWorldId = parts[2];
  if (encodedWorldId !== undefined && encodedWorldId !== '') {
    let worldId = encodedWorldId;
    try {
      worldId = decodeURIComponent(encodedWorldId);
    } catch {
      worldId = encodedWorldId;
    }
    return normalizeScope({ serverKey, dimension, worldId });
  }
  return normalizeScope({ serverKey, dimension });
}

function resolveScope(serverKey: unknown, dimension: unknown, worldId: unknown, payloadScope: unknown): MemoryScope {
  return scopeFromColumns(serverKey, dimension, worldId) ?? scopeFromPayload(payloadScope);
}

/** Parses a PostgreSQL `double precision[]` literal such as `{0.5,0.25,-0.25}`. */
function parsePgNumberArray(text: string): number[] | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('[')) {
    return toNumberArray(parseJson(trimmed));
  }
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const body = trimmed.slice(1, -1);
  if (body.trim() === '') return [];
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (const ch of body) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (ch === ',' && !quoted) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (escaped || quoted) return null;
  parts.push(current);
  const numbers = parts.map((part) => Number(part.trim()));
  return numbers.every((n) => Number.isFinite(n)) ? numbers : null;
}

function toNumberArray(value: unknown): number[] | null {
  if (typeof value === 'string') return parsePgNumberArray(value);
  if (!Array.isArray(value)) return null;
  const items = value as unknown[];
  const numbers: number[] = [];
  for (const item of items) {
    const number = finiteNumber(item);
    if (number === null) return null;
    numbers.push(number);
  }
  return numbers;
}

function toStringList(value: unknown): string[] | null {
  const parsed = typeof value === 'string' ? parseJson(value) : value;
  if (!Array.isArray(parsed)) return null;
  const items = parsed as unknown[];
  const result: string[] = [];
  for (const item of items) {
    if (typeof item === 'string') result.push(item);
  }
  return result;
}

function toChestItems(value: unknown): ChestItemRecord[] | null {
  const parsed = typeof value === 'string' ? parseJson(value) : value;
  if (!Array.isArray(parsed)) return null;
  const items = parsed as unknown[];
  const result: ChestItemRecord[] = [];
  for (const item of items) {
    if (isJsonRecord(item)) result.push(item as ChestItemRecord);
  }
  return result;
}

function toCounts(value: unknown): Record<string, number> | null {
  const parsed = typeof value === 'string' ? parseJson(value) : value;
  if (!isJsonRecord(parsed)) return null;
  const result: Record<string, number> = {};
  for (const [key, raw] of Object.entries(parsed)) {
    const number = finiteNumber(raw);
    if (number !== null) result[key] = number;
  }
  return result;
}

function chestPosKey(pos: Vec3): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

/** `null` means "no-op" for non-finite limits; otherwise clamp to >= 0. */
function keepCount(limit: number): number | null {
  if (!Number.isFinite(limit)) return null;
  return Math.max(0, Math.trunc(limit));
}

/* -------------------------------------------------------------------------- */
/* Row shapes                                                                 */
/* -------------------------------------------------------------------------- */

interface WorldEntryRow {
  scope_key: string;
  entry_key: string;
  id: string;
  server_key: string;
  dimension: string;
  world_id: string | null;
  category: string;
  value: unknown;
  note: string | null;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
  expires_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  portability: string | null;
  related_mods: unknown;
  explicit_portability: boolean | null;
  source_server: string | null;
  source_world_id: string | null;
  mc_version: string | null;
  modpack_fingerprint: string | null;
  revision: number | null;
  updated_by: string | null;
  recreated_after: Date | string | null;
}

interface EpisodeRow {
  id: string;
  at: Date | string;
  kind: string | null;
  source: string | null;
  scope_key: string | null;
  server_key: string | null;
  dimension: string | null;
  world_id: string | null;
  experience_id: string | null;
  task: string | null;
  tool: string | null;
  target: string | null;
  strategy: string | null;
  task_id: string | null;
  job_id: string | null;
  goal_id: string | null;
  parent_task_id: string | null;
  step_id: string | null;
  attempt_id: string | null;
  outcome: string | null;
  reason: string | null;
  backend: string | null;
  directive_id: string | null;
  payload: unknown;
}

interface ExperienceRow {
  id: string;
  scope_key: string;
  server_key: string;
  dimension: string;
  world_id: string | null;
  dedupe_key: string | null;
  task: string | null;
  summary: string | null;
  outcome: string | null;
  status: string | null;
  source: string | null;
  directive_id: string | null;
  lessons: unknown;
  tags: unknown;
  tools: unknown;
  performance: unknown;
  embedding: unknown;
  embedding_model: string | null;
  attempts: number;
  reuse_count: number;
  created_at: Date | string | null;
  updated_at: Date | string | null;
  portability: string | null;
  related_mods: unknown;
  explicit_portability: boolean | null;
  source_server: string | null;
  source_world_id: string | null;
  mc_version: string | null;
  modpack_fingerprint: string | null;
  revision: number | null;
  updated_by: string | null;
  recreated_after: Date | string | null;
  payload: unknown;
}

interface IncidentRow {
  id: string;
  at: Date | string;
  scope_key: string;
  server_key: string;
  dimension: string;
  world_id: string | null;
  type: string | null;
  source_name: string | null;
  source_kind: string | null;
  confidence: number | null;
  source_id: string | null;
  damage: number | null;
  health: number | null;
  evidence: string | null;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
  details: unknown;
  payload: unknown;
}

interface HazardRow {
  hazard_key: string;
  scope_key: string;
  server_key: string;
  dimension: string;
  world_id: string | null;
  source_name: string | null;
  source_kind: string | null;
  type: string | null;
  confidence: number | null;
  count: number;
  radius: number;
  pos_x: number;
  pos_y: number;
  pos_z: number;
  first_at: Date | string | null;
  last_at: Date | string | null;
  payload: unknown;
}

interface CandidateRow {
  candidate_key: string;
  scope_key: string;
  server_key: string;
  dimension: string;
  world_id: string | null;
  block_name: string;
  state_id: number | null;
  pos_x: number;
  pos_y: number;
  pos_z: number;
  contact_likely: boolean;
  confidence: number;
  observations: number;
  first_at: Date | string | null;
  last_at: Date | string | null;
  payload: unknown;
}

interface ChestRow {
  scope_key: string;
  pos_key: string;
  block: string;
  title: string | null;
  counts: unknown;
  items: unknown;
  total_items: number;
  pos_x: number;
  pos_y: number;
  pos_z: number;
  last_inspected_at: Date | string;
  payload: unknown;
}

interface VectorRow {
  doc_id: string;
  text_hash: string;
  model: string;
  vector: unknown;
  updated_at: Date | string | null;
}

/* -------------------------------------------------------------------------- */
/* Row mappers (payload base + authoritative columns)                         */
/* -------------------------------------------------------------------------- */

function mapWorldEntry(row: WorldEntryRow): WorldEntryRecord {
  // `memory_world_entries` has no `payload` column in the final schema; the
  // normalized columns are the complete persisted shape for world entries.
  const merged: JsonRecord = {};
  merged['id'] = row.id;
  merged['key'] = row.entry_key;
  merged['scope'] = resolveScope(row.server_key, row.dimension, row.world_id, merged['scope']);
  merged['category'] = row.category;
  merged['value'] = row.value;
  setOptionalText(merged, 'note', row.note);
  const pos = vectorFromColumns(row.pos_x, row.pos_y, row.pos_z);
  if (pos !== null) merged['pos'] = pos;
  else delete merged['pos'];
  setOptionalTimestamp(merged, 'expiresAt', row.expires_at);
  merged['createdAt'] = isoOrNull(row.created_at) ?? '';
  merged['updatedAt'] = isoOrNull(row.updated_at) ?? '';
  setOptionalText(merged, 'portability', row.portability);
  const relatedMods = toStringList(row.related_mods);
  if (relatedMods !== null && relatedMods.length > 0) merged['relatedMods'] = relatedMods;
  if (typeof row.explicit_portability === 'boolean') merged['explicitPortability'] = row.explicit_portability;
  setOptionalText(merged, 'sourceServer', row.source_server);
  setOptionalText(merged, 'sourceWorldId', row.source_world_id);
  setOptionalText(merged, 'mcVersion', row.mc_version);
  setOptionalText(merged, 'modpackFingerprint', row.modpack_fingerprint);
  merged['revision'] = Math.max(1, numberOf(row.revision, 1));
  setOptionalText(merged, 'updatedBy', row.updated_by);
  setOptionalTimestamp(merged, 'recreatedAfter', row.recreated_after);
  return merged as WorldEntryRecord;
}

function mapEpisode(row: EpisodeRow): EpisodeRecord {
  const merged = readPayload(row.payload);
  merged['id'] = row.id;
  merged['at'] = isoOrNull(row.at) ?? '';
  merged['scope'] = resolveScope(row.server_key, row.dimension, row.world_id, merged['scope']);
  setOptionalText(merged, 'kind', row.kind);
  setOptionalText(merged, 'source', row.source);
  setOptionalText(merged, 'experienceId', row.experience_id);
  setOptionalText(merged, 'task', row.task);
  setOptionalText(merged, 'tool', row.tool);
  setOptionalText(merged, 'target', row.target);
  setOptionalText(merged, 'strategy', row.strategy);
  setOptionalText(merged, 'taskId', row.task_id);
  setOptionalText(merged, 'jobId', row.job_id);
  setOptionalText(merged, 'goalId', row.goal_id);
  setOptionalText(merged, 'parentTaskId', row.parent_task_id);
  setOptionalText(merged, 'stepId', row.step_id);
  setOptionalText(merged, 'attemptId', row.attempt_id);
  setOptionalText(merged, 'outcome', row.outcome);
  setOptionalText(merged, 'reason', row.reason);
  setOptionalText(merged, 'backend', row.backend);
  setOptionalText(merged, 'directiveId', row.directive_id);
  return merged as EpisodeRecord;
}

function mapExperience(row: ExperienceRow): ExperienceRecord {
  const merged = readPayload(row.payload);
  merged['id'] = row.id;
  merged['scope'] = resolveScope(row.server_key, row.dimension, row.world_id, merged['scope']);
  setOptionalText(merged, 'dedupeKey', row.dedupe_key);
  setOptionalText(merged, 'task', row.task);
  setOptionalText(merged, 'summary', row.summary);
  setOptionalText(merged, 'outcome', row.outcome);
  setOptionalText(merged, 'status', row.status);
  setOptionalText(merged, 'source', row.source);
  setOptionalText(merged, 'directiveId', row.directive_id);
  merged['lessons'] = toStringList(row.lessons) ?? [];
  merged['tags'] = toStringList(row.tags) ?? [];
  merged['tools'] = toStringList(row.tools) ?? [];
  if (isJsonRecord(row.performance)) merged['performance'] = row.performance;
  else delete merged['performance'];
  const embedding = toNumberArray(row.embedding);
  if (embedding !== null) merged['embedding'] = embedding;
  else delete merged['embedding'];
  setOptionalText(merged, 'embeddingModel', row.embedding_model);
  merged['attempts'] = numberOf(row.attempts, 0);
  merged['reuseCount'] = numberOf(row.reuse_count, 0);
  setOptionalTimestamp(merged, 'createdAt', row.created_at);
  setOptionalTimestamp(merged, 'updatedAt', row.updated_at);
  setOptionalText(merged, 'portability', row.portability ?? merged['portability']);
  const relatedMods = toStringList(row.related_mods);
  if (relatedMods !== null) merged['relatedMods'] = relatedMods;
  if (typeof row.explicit_portability === 'boolean') merged['explicitPortability'] = row.explicit_portability;
  setOptionalText(merged, 'sourceServer', row.source_server ?? merged['sourceServer']);
  setOptionalText(merged, 'sourceWorldId', row.source_world_id ?? merged['sourceWorldId']);
  setOptionalText(merged, 'mcVersion', row.mc_version ?? merged['mcVersion']);
  setOptionalText(merged, 'modpackFingerprint', row.modpack_fingerprint ?? merged['modpackFingerprint']);
  merged['revision'] = Math.max(1, numberOf(row.revision, numberOf(merged['revision'], 1)));
  setOptionalText(merged, 'updatedBy', row.updated_by ?? merged['updatedBy']);
  setOptionalTimestamp(merged, 'recreatedAfter', row.recreated_after ?? merged['recreatedAfter']);
  return merged as ExperienceRecord;
}

function mapIncident(row: IncidentRow): IncidentRecord {
  const merged = readPayload(row.payload);
  merged['id'] = row.id;
  merged['at'] = isoOrNull(row.at) ?? '';
  merged['scope'] = resolveScope(row.server_key, row.dimension, row.world_id, merged['scope']);
  merged['type'] = stringOr(row.type, merged['type'], 'unknown_damage');
  merged['sourceName'] = stringOr(row.source_name, merged['sourceName'], 'unknown');
  merged['sourceKind'] = stringOr(row.source_kind, merged['sourceKind'], 'unknown');
  merged['confidence'] = numberOf(row.confidence, numberOf(merged['confidence'], 0));
  setOptionalText(merged, 'sourceId', row.source_id);
  const position = vectorFromColumns(row.pos_x, row.pos_y, row.pos_z);
  if (position !== null) merged['position'] = position;
  else delete merged['position'];
  setOptionalNumber(merged, 'damage', row.damage);
  setOptionalNumber(merged, 'health', row.health);
  setOptionalText(merged, 'evidence', row.evidence);
  if (isJsonRecord(row.details)) merged['details'] = row.details;
  else delete merged['details'];
  return merged as IncidentRecord;
}

function mapHazard(row: HazardRow): HazardRecord {
  const merged = readPayload(row.payload);
  merged['key'] = row.hazard_key;
  merged['scope'] = resolveScope(row.server_key, row.dimension, row.world_id, merged['scope']);
  merged['position'] = vectorFromColumns(row.pos_x, row.pos_y, row.pos_z) ?? { x: 0, y: 0, z: 0 };
  merged['sourceName'] = stringOr(row.source_name, merged['sourceName'], 'unknown');
  merged['sourceKind'] = stringOr(row.source_kind, merged['sourceKind'], 'unknown');
  merged['type'] = stringOr(row.type, merged['type'], 'unknown_damage');
  merged['confidence'] = numberOf(row.confidence, numberOf(merged['confidence'], 0));
  merged['count'] = numberOf(row.count, numberOf(merged['count'], 0));
  merged['radius'] = numberOf(row.radius, numberOf(merged['radius'], 1.25));
  merged['firstAt'] = isoOrFallback(row.first_at, merged['firstAt']);
  merged['lastAt'] = isoOrFallback(row.last_at, merged['lastAt']);
  return merged as HazardRecord;
}

function mapCandidate(row: CandidateRow): CandidateRecord {
  const merged = readPayload(row.payload);
  merged['key'] = row.candidate_key;
  merged['scope'] = resolveScope(row.server_key, row.dimension, row.world_id, merged['scope']);
  merged['position'] = vectorFromColumns(row.pos_x, row.pos_y, row.pos_z) ?? { x: 0, y: 0, z: 0 };
  merged['blockName'] = row.block_name;
  setOptionalNumber(merged, 'stateId', row.state_id);
  merged['contactLikely'] = row.contact_likely;
  merged['confidence'] = numberOf(row.confidence, 0);
  merged['observations'] = numberOf(row.observations, 0);
  merged['firstAt'] = isoOrFallback(row.first_at, merged['firstAt']);
  merged['lastAt'] = isoOrFallback(row.last_at, merged['lastAt']);
  return merged as CandidateRecord;
}

function mapChest(row: ChestRow): ChestRecord {
  const merged = readPayload(row.payload);
  // `memory_chests` has no scope columns; its canonical scope key is the index
  // that pairs with `payload.scope` written by `upsertChest`.
  merged['scope'] = scopeFromKey(row.scope_key) ?? scopeFromPayload(merged['scope']);
  merged['pos'] = vectorFromColumns(row.pos_x, row.pos_y, row.pos_z) ?? { x: 0, y: 0, z: 0 };
  merged['block'] = row.block;
  merged['title'] = typeof row.title === 'string' ? row.title : null;
  merged['items'] = toChestItems(row.items) ?? toChestItems(merged['items']) ?? [];
  merged['counts'] = toCounts(row.counts) ?? toCounts(merged['counts']) ?? {};
  merged['totalItems'] = numberOf(row.total_items, 0);
  merged['lastInspectedAt'] = isoOrNull(row.last_inspected_at) ?? '';
  return merged as ChestRecord;
}

function mapVector(row: VectorRow): RagVectorRecord {
  return {
    docId: row.doc_id,
    hash: row.text_hash,
    vector: toNumberArray(row.vector) ?? [],
    model: row.model,
    updatedAt: isoOrNull(row.updated_at),
  };
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

export class PostgresMemoryRepository implements MemoryRepository {
  private readonly pool: SqlQueryable;

  constructor(pool: SqlQueryable) {
    this.pool = pool;
  }

  /* ------------------------------ World entries ------------------------------ */

  async listWorldEntries(scopeKey: string | null): Promise<WorldEntryRecord[]> {
    const result = scopeKey === null
      ? await this.pool.query<WorldEntryRow>(
        `SELECT scope_key, entry_key, id, server_key, dimension, world_id, category, value, note,
                pos_x, pos_y, pos_z, expires_at, created_at, updated_at,
                portability, related_mods, explicit_portability, source_server, source_world_id,
                mc_version, modpack_fingerprint, revision, updated_by, recreated_after
         FROM memory_world_entries
         ORDER BY updated_at DESC, id DESC`,
      )
      : await this.pool.query<WorldEntryRow>(
        `SELECT scope_key, entry_key, id, server_key, dimension, world_id, category, value, note,
                pos_x, pos_y, pos_z, expires_at, created_at, updated_at,
                portability, related_mods, explicit_portability, source_server, source_world_id,
                mc_version, modpack_fingerprint, revision, updated_by, recreated_after
         FROM memory_world_entries
         WHERE scope_key = $1
         ORDER BY updated_at DESC, id DESC`,
        [scopeKey],
      );
    return result.rows.map(mapWorldEntry);
  }

  async upsertWorldEntry(entry: WorldEntryRecord): Promise<void> {
    const scope = scopeColumns(entry.scope);
    const pos = entry.pos ?? null;
    await this.pool.query(
      `INSERT INTO memory_world_entries (
         scope_key, entry_key, id, server_key, dimension, world_id, category, value, note,
         pos_x, pos_y, pos_z, expires_at, created_at, updated_at,
         portability, related_mods, explicit_portability, source_server, source_world_id,
         mc_version, modpack_fingerprint, revision, updated_by, recreated_after
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9,
         $10, $11, $12, $13::timestamptz, $14::timestamptz, $15::timestamptz,
         $16, $17::jsonb, $18, $19, $20,
         $21, $22, $23, $24, $25::timestamptz
       )
       ON CONFLICT (scope_key, entry_key) DO UPDATE SET
         id = EXCLUDED.id,
         server_key = EXCLUDED.server_key,
         dimension = EXCLUDED.dimension,
         world_id = EXCLUDED.world_id,
         category = EXCLUDED.category,
         value = EXCLUDED.value,
         note = EXCLUDED.note,
         pos_x = EXCLUDED.pos_x,
         pos_y = EXCLUDED.pos_y,
         pos_z = EXCLUDED.pos_z,
         expires_at = EXCLUDED.expires_at,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         portability = EXCLUDED.portability,
         related_mods = EXCLUDED.related_mods,
         explicit_portability = EXCLUDED.explicit_portability,
         source_server = EXCLUDED.source_server,
         source_world_id = EXCLUDED.source_world_id,
         mc_version = EXCLUDED.mc_version,
         modpack_fingerprint = EXCLUDED.modpack_fingerprint,
         revision = EXCLUDED.revision,
         updated_by = EXCLUDED.updated_by,
         recreated_after = EXCLUDED.recreated_after`,
      [
        scope.scopeKey,
        entry.key,
        entry.id,
        scope.serverKey,
        scope.dimension,
        scope.worldId,
        entry.category,
        toJsonParam(entry.value),
        entry.note ?? null,
        pos?.x ?? null,
        pos?.y ?? null,
        pos?.z ?? null,
        entry.expiresAt ?? null,
        entry.createdAt,
        entry.updatedAt,
        entry.portability ?? null,
        toJsonParam(entry.relatedMods ?? []),
        typeof entry.explicitPortability === 'boolean' ? entry.explicitPortability : null,
        entry.sourceServer ?? null,
        entry.sourceWorldId ?? null,
        entry.mcVersion ?? null,
        entry.modpackFingerprint ?? null,
        Math.max(1, Math.trunc(Number(entry.revision) || 1)),
        entry.updatedBy ?? null,
        entry.recreatedAfter ?? null,
      ],
    );
  }

  async upsertWorldEntries(entries: readonly WorldEntryRecord[]): Promise<void> {
    for (const entry of entries) {
      await this.upsertWorldEntry(entry);
    }
  }

  async deleteWorldEntries(scopeKey: string, keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const result = await this.pool.query(
      'DELETE FROM memory_world_entries WHERE scope_key = $1 AND entry_key = ANY($2::text[])',
      [scopeKey, [...keys]],
    );
    return result.rowCount ?? 0;
  }

  async deleteExpiredWorldEntries(nowIso: string): Promise<number> {
    const result = await this.pool.query(
      'DELETE FROM memory_world_entries WHERE expires_at IS NOT NULL AND expires_at <= $1::timestamptz',
      [nowIso],
    );
    return result.rowCount ?? 0;
  }

  async trimWorldEntries(maxEntries: number): Promise<void> {
    const keep = keepCount(maxEntries);
    if (keep === null) return;
    await this.pool.query(
      `DELETE FROM memory_world_entries
       WHERE (scope_key, entry_key) NOT IN (
         SELECT scope_key, entry_key FROM memory_world_entries
         ORDER BY updated_at DESC, id DESC
         LIMIT $1
       )`,
      [keep],
    );
  }

  /* --------------------------------- Episodes -------------------------------- */

  async hasEpisode(id: string): Promise<boolean> {
    const result = await this.pool.query(
      'SELECT 1 AS present FROM memory_episodes WHERE id = $1 LIMIT 1',
      [id],
    );
    return result.rows.length > 0;
  }

  async insertEpisodes(entries: readonly EpisodeRecord[]): Promise<void> {
    for (const entry of entries) {
      const scope = scopeColumns(entry.scope);
      await this.pool.query(
        `INSERT INTO memory_episodes (
           id, at, kind, source, scope_key, server_key, dimension, world_id, experience_id,
           task, tool, target, strategy, task_id, job_id, goal_id, parent_task_id, step_id,
           attempt_id, outcome, reason, backend, directive_id, payload
         ) VALUES (
           $1, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14, $15, $16, $17, $18,
           $19, $20, $21, $22, $23, $24::jsonb
         )
         ON CONFLICT (id) DO NOTHING`,
        [
          entry.id,
          entry.at,
          entry.kind ?? null,
          entry.source ?? null,
          scope.scopeKey,
          scope.serverKey,
          scope.dimension,
          scope.worldId,
          entry.experienceId ?? null,
          entry.task ?? null,
          entry.tool ?? null,
          entry.target ?? null,
          entry.strategy ?? null,
          entry.taskId ?? null,
          entry.jobId ?? null,
          entry.goalId ?? null,
          entry.parentTaskId ?? null,
          entry.stepId ?? null,
          entry.attemptId ?? null,
          entry.outcome ?? null,
          entry.reason ?? null,
          entry.backend ?? null,
          entry.directiveId ?? null,
          toJsonParam(entry),
        ],
      );
    }
  }

  async listEpisodes(query: EpisodeQuery): Promise<EpisodeRecord[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    const filter = (column: string, value: string | undefined): void => {
      if (value === undefined || value === '') return;
      values.push(value);
      conditions.push(`${column} = $${values.length}`);
    };
    filter('scope_key', query.scopeKey);
    filter('experience_id', query.experienceId);
    filter('tool', query.tool);
    filter('target', query.target);
    filter('outcome', query.outcome);
    filter('strategy', query.strategy);
    if (query.taskId !== undefined && query.taskId !== '') {
      values.push(query.taskId);
      const placeholder = `$${values.length}`;
      conditions.push(
        `(task_id = ${placeholder} OR job_id = ${placeholder} OR goal_id = ${placeholder}`
        + ` OR parent_task_id = ${placeholder} OR step_id = ${placeholder} OR attempt_id = ${placeholder})`,
      );
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const result = await this.pool.query<EpisodeRow>(
      `SELECT id, at, kind, source, scope_key, server_key, dimension, world_id, experience_id,
              task, tool, target, strategy, task_id, job_id, goal_id, parent_task_id, step_id,
              attempt_id, outcome, reason, backend, directive_id, payload
       FROM memory_episodes${where}
       ORDER BY at ASC, id ASC`,
      values,
    );
    return result.rows.map(mapEpisode);
  }

  async clearEpisodes(scopeKey: string): Promise<number> {
    const result = await this.pool.query('DELETE FROM memory_episodes WHERE scope_key = $1', [scopeKey]);
    return result.rowCount ?? 0;
  }

  async trimEpisodes(limit: number): Promise<void> {
    const keep = keepCount(limit);
    if (keep === null) return;
    await this.pool.query(
      `DELETE FROM memory_episodes
       WHERE id NOT IN (
         SELECT id FROM memory_episodes
         ORDER BY at DESC, id DESC
         LIMIT $1
       )`,
      [keep],
    );
  }

  /* ------------------------------- Experiences ------------------------------- */

  async listExperiences(scopeKey: string | null): Promise<ExperienceRecord[]> {
    const result = scopeKey === null
      ? await this.pool.query<ExperienceRow>(
        `SELECT id, scope_key, server_key, dimension, world_id, dedupe_key, task, summary, outcome,
                status, source, directive_id, lessons, tags, tools, performance, embedding,
                embedding_model, attempts, reuse_count, created_at, updated_at,
                portability, related_mods, explicit_portability, source_server, source_world_id,
                mc_version, modpack_fingerprint, revision, updated_by, recreated_after, payload
         FROM memory_experiences
         ORDER BY updated_at DESC NULLS LAST, id DESC`,
      )
      : await this.pool.query<ExperienceRow>(
        `SELECT id, scope_key, server_key, dimension, world_id, dedupe_key, task, summary, outcome,
                status, source, directive_id, lessons, tags, tools, performance, embedding,
                embedding_model, attempts, reuse_count, created_at, updated_at,
                portability, related_mods, explicit_portability, source_server, source_world_id,
                mc_version, modpack_fingerprint, revision, updated_by, recreated_after, payload
         FROM memory_experiences
         WHERE scope_key = $1
         ORDER BY updated_at DESC NULLS LAST, id DESC`,
        [scopeKey],
      );
    return result.rows.map(mapExperience);
  }

  async getExperience(id: string): Promise<ExperienceRecord | null> {
    const result = await this.pool.query<ExperienceRow>(
      `SELECT id, scope_key, server_key, dimension, world_id, dedupe_key, task, summary, outcome,
              status, source, directive_id, lessons, tags, tools, performance, embedding,
              embedding_model, attempts, reuse_count, created_at, updated_at,
              portability, related_mods, explicit_portability, source_server, source_world_id,
              mc_version, modpack_fingerprint, revision, updated_by, recreated_after, payload
       FROM memory_experiences
       WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapExperience(row);
  }

  async upsertExperience(entry: ExperienceRecord): Promise<void> {
    const scope = scopeColumns(entry.scope);
    await this.pool.query(
      `INSERT INTO memory_experiences (
         id, scope_key, server_key, dimension, world_id, dedupe_key, task, summary, outcome, status,
         source, directive_id, lessons, tags, tools, performance, embedding, embedding_model,
         attempts, reuse_count, created_at, updated_at,
         portability, related_mods, explicit_portability, source_server, source_world_id,
         mc_version, modpack_fingerprint, revision, updated_by, recreated_after, payload
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
         $11, $12, $13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb, $17::double precision[], $18,
         $19, $20, $21::timestamptz, $22::timestamptz,
         $23, $24::jsonb, $25, $26, $27,
         $28, $29, $30, $31, $32::timestamptz, $33::jsonb
       )
       ON CONFLICT (id) DO UPDATE SET
         scope_key = EXCLUDED.scope_key,
         server_key = EXCLUDED.server_key,
         dimension = EXCLUDED.dimension,
         world_id = EXCLUDED.world_id,
         dedupe_key = EXCLUDED.dedupe_key,
         task = EXCLUDED.task,
         summary = EXCLUDED.summary,
         outcome = EXCLUDED.outcome,
         status = EXCLUDED.status,
         source = EXCLUDED.source,
         directive_id = EXCLUDED.directive_id,
         lessons = EXCLUDED.lessons,
         tags = EXCLUDED.tags,
         tools = EXCLUDED.tools,
         performance = EXCLUDED.performance,
         embedding = EXCLUDED.embedding,
         embedding_model = EXCLUDED.embedding_model,
         attempts = EXCLUDED.attempts,
         reuse_count = EXCLUDED.reuse_count,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         portability = EXCLUDED.portability,
         related_mods = EXCLUDED.related_mods,
         explicit_portability = EXCLUDED.explicit_portability,
         source_server = EXCLUDED.source_server,
         source_world_id = EXCLUDED.source_world_id,
         mc_version = EXCLUDED.mc_version,
         modpack_fingerprint = EXCLUDED.modpack_fingerprint,
         revision = EXCLUDED.revision,
         updated_by = EXCLUDED.updated_by,
         recreated_after = EXCLUDED.recreated_after,
         payload = EXCLUDED.payload`,
      [
        entry.id,
        scope.scopeKey,
        scope.serverKey,
        scope.dimension,
        scope.worldId,
        entry.dedupeKey ?? null,
        entry.task ?? null,
        entry.summary ?? null,
        entry.outcome ?? null,
        entry.status ?? null,
        entry.source ?? null,
        entry.directiveId ?? null,
        toJsonParam(entry.lessons ?? []),
        toJsonParam(entry.tags ?? []),
        toJsonParam(entry.tools ?? []),
        entry.performance !== undefined ? toJsonParam(entry.performance) : null,
        Array.isArray(entry.embedding) ? [...entry.embedding] : null,
        entry.embeddingModel ?? null,
        entry.attempts ?? 0,
        entry.reuseCount ?? 0,
        entry.createdAt ?? null,
        entry.updatedAt ?? null,
        entry.portability ?? null,
        toJsonParam(entry.relatedMods ?? []),
        typeof entry.explicitPortability === 'boolean' ? entry.explicitPortability : null,
        entry.sourceServer ?? null,
        entry.sourceWorldId ?? null,
        entry.mcVersion ?? null,
        entry.modpackFingerprint ?? null,
        Math.max(1, Math.trunc(Number(entry.revision) || 1)),
        entry.updatedBy ?? null,
        entry.recreatedAfter ?? null,
        toJsonParam(entry),
      ],
    );
  }

  async deleteExperiences(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const result = await this.pool.query(
      'DELETE FROM memory_experiences WHERE id = ANY($1::text[])',
      [[...ids]],
    );
    return result.rowCount ?? 0;
  }

  async trimExperiences(maxEntries: number): Promise<void> {
    const keep = keepCount(maxEntries);
    if (keep === null) return;
    await this.pool.query(
      `DELETE FROM memory_experiences
       WHERE id NOT IN (
         SELECT id FROM memory_experiences
         ORDER BY updated_at DESC NULLS LAST, id DESC
         LIMIT $1
       )`,
      [keep],
    );
  }

  /* --------------------------------- Incidents ------------------------------- */

  async listIncidents(scopeKey: string | null): Promise<IncidentRecord[]> {
    const result = scopeKey === null
      ? await this.pool.query<IncidentRow>(
        `SELECT id, at, scope_key, server_key, dimension, world_id, type, source_name, source_kind,
                confidence, source_id, damage, health, evidence, pos_x, pos_y, pos_z, details, payload
         FROM memory_incidents
         ORDER BY at DESC, id DESC`,
      )
      : await this.pool.query<IncidentRow>(
        `SELECT id, at, scope_key, server_key, dimension, world_id, type, source_name, source_kind,
                confidence, source_id, damage, health, evidence, pos_x, pos_y, pos_z, details, payload
         FROM memory_incidents
         WHERE scope_key = $1
         ORDER BY at DESC, id DESC`,
        [scopeKey],
      );
    return result.rows.map(mapIncident);
  }

  async insertIncident(record: IncidentRecord): Promise<void> {
    const scope = scopeColumns(record.scope);
    const pos = record.position ?? null;
    await this.pool.query(
      `INSERT INTO memory_incidents (
         id, at, scope_key, server_key, dimension, world_id, type, source_name, source_kind,
         confidence, source_id, damage, health, evidence, pos_x, pos_y, pos_z, details, payload
       ) VALUES (
         $1, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9,
         $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19::jsonb
       )
       ON CONFLICT (id) DO NOTHING`,
      [
        record.id,
        record.at,
        scope.scopeKey,
        scope.serverKey,
        scope.dimension,
        scope.worldId,
        record.type,
        record.sourceName,
        record.sourceKind,
        record.confidence,
        optionalTextValue(record.sourceId),
        record.damage ?? null,
        record.health ?? null,
        record.evidence ?? null,
        pos?.x ?? null,
        pos?.y ?? null,
        pos?.z ?? null,
        record.details !== undefined ? toJsonParam(record.details) : null,
        toJsonParam(record),
      ],
    );
  }

  async trimIncidents(limit: number): Promise<void> {
    const keep = keepCount(limit);
    if (keep === null) return;
    await this.pool.query(
      `DELETE FROM memory_incidents
       WHERE id NOT IN (
         SELECT id FROM memory_incidents
         ORDER BY at DESC, id DESC
         LIMIT $1
       )`,
      [keep],
    );
  }

  /* ---------------------------------- Hazards -------------------------------- */

  async listHazards(scopeKey: string | null): Promise<HazardRecord[]> {
    const result = scopeKey === null
      ? await this.pool.query<HazardRow>(
        `SELECT hazard_key, scope_key, server_key, dimension, world_id, source_name, source_kind, type,
                confidence, count, radius, pos_x, pos_y, pos_z, first_at, last_at, payload
         FROM memory_hazards
         ORDER BY last_at DESC NULLS LAST, hazard_key DESC`,
      )
      : await this.pool.query<HazardRow>(
        `SELECT hazard_key, scope_key, server_key, dimension, world_id, source_name, source_kind, type,
                confidence, count, radius, pos_x, pos_y, pos_z, first_at, last_at, payload
         FROM memory_hazards
         WHERE scope_key = $1
         ORDER BY last_at DESC NULLS LAST, hazard_key DESC`,
        [scopeKey],
      );
    return result.rows.map(mapHazard);
  }

  async upsertHazard(record: HazardRecord): Promise<void> {
    const scope = scopeColumns(record.scope);
    await this.pool.query(
      `INSERT INTO memory_hazards (
         hazard_key, scope_key, server_key, dimension, world_id, source_name, source_kind, type,
         confidence, count, radius, pos_x, pos_y, pos_z, first_at, last_at, payload
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
         $15::timestamptz, $16::timestamptz, $17::jsonb
       )
       ON CONFLICT (hazard_key) DO UPDATE SET
         scope_key = EXCLUDED.scope_key,
         server_key = EXCLUDED.server_key,
         dimension = EXCLUDED.dimension,
         world_id = EXCLUDED.world_id,
         source_name = EXCLUDED.source_name,
         source_kind = EXCLUDED.source_kind,
         type = EXCLUDED.type,
         confidence = EXCLUDED.confidence,
         count = EXCLUDED.count,
         radius = EXCLUDED.radius,
         pos_x = EXCLUDED.pos_x,
         pos_y = EXCLUDED.pos_y,
         pos_z = EXCLUDED.pos_z,
         first_at = EXCLUDED.first_at,
         last_at = EXCLUDED.last_at,
         payload = EXCLUDED.payload`,
      [
        record.key,
        scope.scopeKey,
        scope.serverKey,
        scope.dimension,
        scope.worldId,
        record.sourceName,
        record.sourceKind,
        record.type,
        record.confidence,
        record.count,
        record.radius,
        record.position.x,
        record.position.y,
        record.position.z,
        record.firstAt,
        record.lastAt,
        toJsonParam(record),
      ],
    );
  }

  async deleteHazards(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const result = await this.pool.query(
      'DELETE FROM memory_hazards WHERE hazard_key = ANY($1::text[])',
      [[...keys]],
    );
    return result.rowCount ?? 0;
  }

  async trimHazards(limit: number): Promise<void> {
    const keep = keepCount(limit);
    if (keep === null) return;
    await this.pool.query(
      `DELETE FROM memory_hazards
       WHERE hazard_key NOT IN (
         SELECT hazard_key FROM memory_hazards
         ORDER BY last_at DESC NULLS LAST, hazard_key DESC
         LIMIT $1
       )`,
      [keep],
    );
  }

  /* ------------------------------ Environment candidates ---------------------- */

  async listCandidates(scopeKey: string | null): Promise<CandidateRecord[]> {
    const result = scopeKey === null
      ? await this.pool.query<CandidateRow>(
        `SELECT candidate_key, scope_key, server_key, dimension, world_id, block_name, state_id,
                pos_x, pos_y, pos_z, contact_likely, confidence, observations, first_at, last_at, payload
         FROM memory_candidates
         ORDER BY last_at DESC NULLS LAST, candidate_key DESC`,
      )
      : await this.pool.query<CandidateRow>(
        `SELECT candidate_key, scope_key, server_key, dimension, world_id, block_name, state_id,
                pos_x, pos_y, pos_z, contact_likely, confidence, observations, first_at, last_at, payload
         FROM memory_candidates
         WHERE scope_key = $1
         ORDER BY last_at DESC NULLS LAST, candidate_key DESC`,
        [scopeKey],
      );
    return result.rows.map(mapCandidate);
  }

  async upsertCandidate(record: CandidateRecord): Promise<void> {
    const scope = scopeColumns(record.scope);
    await this.pool.query(
      `INSERT INTO memory_candidates (
         candidate_key, scope_key, server_key, dimension, world_id, block_name, state_id,
         pos_x, pos_y, pos_z, contact_likely, confidence, observations, first_at, last_at, payload
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
         $14::timestamptz, $15::timestamptz, $16::jsonb
       )
       ON CONFLICT (candidate_key) DO UPDATE SET
         scope_key = EXCLUDED.scope_key,
         server_key = EXCLUDED.server_key,
         dimension = EXCLUDED.dimension,
         world_id = EXCLUDED.world_id,
         block_name = EXCLUDED.block_name,
         state_id = EXCLUDED.state_id,
         pos_x = EXCLUDED.pos_x,
         pos_y = EXCLUDED.pos_y,
         pos_z = EXCLUDED.pos_z,
         contact_likely = EXCLUDED.contact_likely,
         confidence = EXCLUDED.confidence,
         observations = EXCLUDED.observations,
         first_at = EXCLUDED.first_at,
         last_at = EXCLUDED.last_at,
         payload = EXCLUDED.payload`,
      [
        record.key,
        scope.scopeKey,
        scope.serverKey,
        scope.dimension,
        scope.worldId,
        record.blockName,
        record.stateId ?? null,
        record.position.x,
        record.position.y,
        record.position.z,
        record.contactLikely,
        record.confidence,
        record.observations,
        record.firstAt,
        record.lastAt,
        toJsonParam(record),
      ],
    );
  }

  async deleteCandidates(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const result = await this.pool.query(
      'DELETE FROM memory_candidates WHERE candidate_key = ANY($1::text[])',
      [[...keys]],
    );
    return result.rowCount ?? 0;
  }

  async trimCandidates(limit: number): Promise<void> {
    const keep = keepCount(limit);
    if (keep === null) return;
    await this.pool.query(
      `DELETE FROM memory_candidates
       WHERE candidate_key NOT IN (
         SELECT candidate_key FROM memory_candidates
         ORDER BY last_at DESC NULLS LAST, candidate_key DESC
         LIMIT $1
       )`,
      [keep],
    );
  }

  /* ---------------------------------- Chests --------------------------------- */

  async listChests(scopeKey: string): Promise<ChestRecord[]> {
    const result = await this.pool.query<ChestRow>(
      `SELECT scope_key, pos_key, block, title, counts, items, total_items,
              pos_x, pos_y, pos_z, last_inspected_at, payload
       FROM memory_chests
       WHERE scope_key = $1
       ORDER BY last_inspected_at DESC, pos_key ASC`,
      [scopeKey],
    );
    return result.rows.map(mapChest);
  }

  async listAllChests(): Promise<ChestRecord[]> {
    const result = await this.pool.query<ChestRow>(
      `SELECT scope_key, pos_key, block, title, counts, items, total_items,
              pos_x, pos_y, pos_z, last_inspected_at, payload
       FROM memory_chests
       ORDER BY last_inspected_at DESC, scope_key ASC, pos_key ASC`,
    );
    return result.rows.map(mapChest);
  }

  async getChest(scopeKey: string, posKey: string): Promise<ChestRecord | null> {
    const result = await this.pool.query<ChestRow>(
      `SELECT scope_key, pos_key, block, title, counts, items, total_items,
              pos_x, pos_y, pos_z, last_inspected_at, payload
       FROM memory_chests
       WHERE scope_key = $1 AND pos_key = $2`,
      [scopeKey, posKey],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapChest(row);
  }

  async upsertChest(scopeKey: string, record: ChestRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO memory_chests (
         scope_key, pos_key, block, title, counts, items, total_items,
         pos_x, pos_y, pos_z, last_inspected_at, payload
       ) VALUES (
         $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7,
         $8, $9, $10, $11::timestamptz, $12::jsonb
       )
       ON CONFLICT (scope_key, pos_key) DO UPDATE SET
         block = EXCLUDED.block,
         title = EXCLUDED.title,
         counts = EXCLUDED.counts,
         items = EXCLUDED.items,
         total_items = EXCLUDED.total_items,
         pos_x = EXCLUDED.pos_x,
         pos_y = EXCLUDED.pos_y,
         pos_z = EXCLUDED.pos_z,
         last_inspected_at = EXCLUDED.last_inspected_at,
         payload = EXCLUDED.payload`,
      [
        scopeKey,
        chestPosKey(record.pos),
        record.block,
        record.title,
        toJsonParam(record.counts),
        toJsonParam(record.items),
        record.totalItems,
        record.pos.x,
        record.pos.y,
        record.pos.z,
        record.lastInspectedAt,
        toJsonParam(record),
      ],
    );
  }

  async deleteChest(scopeKey: string, posKey: string): Promise<boolean> {
    const result = await this.pool.query(
      'DELETE FROM memory_chests WHERE scope_key = $1 AND pos_key = $2',
      [scopeKey, posKey],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /* ------------------------------- RAG vectors ------------------------------- */

  async loadVectors(model: string): Promise<RagVectorRecord[]> {
    const result = await this.pool.query<VectorRow>(
      `SELECT doc_id, text_hash, model, vector, updated_at
       FROM memory_rag_vectors
       WHERE model = $1
       ORDER BY updated_at DESC, doc_id ASC`,
      [model],
    );
    return result.rows.map(mapVector);
  }

  async saveVectors(model: string, records: readonly RagVectorRecord[]): Promise<void> {
    for (const record of records) {
      await this.pool.query(
        `INSERT INTO memory_rag_vectors (doc_id, text_hash, model, vector, updated_at)
         VALUES ($1, $2, $3, $4::double precision[], COALESCE($5::timestamptz, now()))
         ON CONFLICT (doc_id) DO UPDATE SET
           text_hash = EXCLUDED.text_hash,
           model = EXCLUDED.model,
           vector = EXCLUDED.vector,
           updated_at = EXCLUDED.updated_at`,
        [record.docId, record.hash, model, [...record.vector], record.updatedAt ?? null],
      );
    }
  }

  async trimVectors(model: string, maxVectors: number): Promise<void> {
    const keep = keepCount(maxVectors);
    if (keep === null) return;
    await this.pool.query(
      `DELETE FROM memory_rag_vectors
       WHERE model = $1
         AND doc_id NOT IN (
           SELECT doc_id FROM memory_rag_vectors
           WHERE model = $1
           ORDER BY updated_at DESC, doc_id DESC
           LIMIT $2
         )`,
      [model, keep],
    );
  }

  /* ---------------------------------- Health --------------------------------- */

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1 AS ok');
  }
}

export function createPostgresMemoryRepository(pool: SqlQueryable): MemoryRepository {
  return new PostgresMemoryRepository(pool);
}
