/**
 * SQLite implementations of the storage repository ports
 * (`MemoryRepository`, `AtlasRepository`, `PresetRepository`).
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync` in WAL mode) so all
 * memories, atlas cells/hotspots, container indexes, knowledge sync state and
 * custom presets persist across process restarts without any external
 * dependency or daemon.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { PresetManifest, PresetRepository } from '../../modules/automation/index.ts';
import {
  scopeKey as toScopeKey,
  type CandidateRecord,
  type ChestRecord,
  type EpisodeQuery,
  type EpisodeRecord,
  type ExperienceRecord,
  type HazardRecord,
  type IncidentRecord,
  type MemoryRepository,
  type RagVectorRecord,
  type WorldEntryRecord,
} from '../../modules/memory/index.ts';
import type {
  AtlasCellFilter,
  AtlasCellRecord,
  AtlasCoverageFilter,
  AtlasCoverageRecord,
  AtlasHotspotFilter,
  AtlasHotspotRecord,
  AtlasRepository,
  Bounds3D,
  ContainerItemIndexRecord,
  ContainerItemSearchQuery,
} from '../../modules/perception/index.ts';

export const DEFAULT_SQLITE_FILENAME = 'mcagent.sqlite';

export function defaultSqlitePath(): string {
  return path.resolve('run', DEFAULT_SQLITE_FILENAME);
}

const SQLITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS world_entries (
  scope_key TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope_key, entry_key)
);
CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episodes_scope ON episodes (scope_key);
CREATE TABLE IF NOT EXISTS experiences (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_experiences_scope ON experiences (scope_key);
CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incidents_scope ON incidents (scope_key);
CREATE TABLE IF NOT EXISTS hazards (
  key TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hazards_scope ON hazards (scope_key);
CREATE TABLE IF NOT EXISTS candidates (
  key TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_candidates_scope ON candidates (scope_key);
CREATE TABLE IF NOT EXISTS chests (
  scope_key TEXT NOT NULL,
  pos_key TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope_key, pos_key)
);
CREATE TABLE IF NOT EXISTS rag_vectors (
  model TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (model, doc_id)
);
CREATE TABLE IF NOT EXISTS atlas_hotspots (
  scope_key TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope_key, id)
);
CREATE TABLE IF NOT EXISTS atlas_cells (
  scope_key TEXT NOT NULL,
  layer TEXT NOT NULL,
  zoom INTEGER NOT NULL,
  cell_x INTEGER NOT NULL,
  cell_y INTEGER NOT NULL,
  cell_z INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope_key, layer, zoom, cell_x, cell_y, cell_z)
);
CREATE TABLE IF NOT EXISTS atlas_coverage (
  scope_key TEXT NOT NULL,
  region_x INTEGER NOT NULL,
  region_z INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope_key, region_x, region_z)
);
CREATE TABLE IF NOT EXISTS container_items (
  scope_key TEXT NOT NULL,
  item_id TEXT NOT NULL,
  pos_key TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope_key, item_id, pos_key)
);
CREATE TABLE IF NOT EXISTS presets (
  scope_key TEXT NOT NULL,
  name TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope_key, name)
);
CREATE TABLE IF NOT EXISTS preset_versions (
  scope_key TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope_key, name, version)
);
CREATE TABLE IF NOT EXISTS knowledge_tombstones (
  collection TEXT NOT NULL,
  item_key TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (collection, item_key)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_tombstones_deleted_at ON knowledge_tombstones (deleted_at);
CREATE TABLE IF NOT EXISTS knowledge_sync_state (
  server_id TEXT NOT NULL,
  world_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (server_id, world_id, collection)
);
`;

export function openSqliteDatabase(filePath: string = defaultSqlitePath()): DatabaseSync {
  const resolved = path.resolve(filePath);
  if (filePath !== ':memory:') {
    mkdirSync(path.dirname(resolved), { recursive: true });
  }
  const db = new DatabaseSync(filePath === ':memory:' ? ':memory:' : resolved);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(SQLITE_SCHEMA_SQL);
  return db;
}

interface DataRow {
  readonly data: string;
}

function readRowData(row: unknown): string | null {
  if (typeof row === 'object' && row !== null && 'data' in row) {
    const data = (row as DataRow).data;
    if (typeof data === 'string') return data;
  }
  return null;
}

function parseRows<T>(rows: unknown[]): T[] {
  const out: T[] = [];
  for (const row of rows) {
    const data = readRowData(row);
    if (data !== null) out.push(JSON.parse(data) as T);
  }
  return out;
}

function parseSingle(row: unknown): unknown {
  const data = readRowData(row);
  return data === null ? null : JSON.parse(data) as unknown;
}

function compareIsoDesc(a: string | undefined, b: string | undefined): number {
  const ta = a === undefined || a === '' ? Number.NEGATIVE_INFINITY : Date.parse(a);
  const tb = b === undefined || b === '' ? Number.NEGATIVE_INFINITY : Date.parse(b);
  const na = Number.isNaN(ta) ? Number.NEGATIVE_INFINITY : ta;
  const nb = Number.isNaN(tb) ? Number.NEGATIVE_INFINITY : tb;
  if (na === nb) return 0;
  return nb > na ? 1 : -1;
}

function compareIsoAsc(a: string | undefined, b: string | undefined): number {
  return compareIsoDesc(b, a);
}

function keepLimit(limit: number | undefined): number | null {
  if (limit === undefined || !Number.isFinite(limit)) return null;
  return Math.max(0, Math.trunc(limit));
}

function chestPosKey(x: number, y: number, z: number): string {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function bboxRange(bbox: Bounds3D): {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
} | null {
  const { min, max } = bbox;
  if (![min.x, max.x, min.z, max.z].every((value) => Number.isFinite(value))) return null;
  return {
    minX: Math.min(min.x, max.x),
    maxX: Math.max(min.x, max.x),
    minZ: Math.min(min.z, max.z),
    maxZ: Math.max(min.z, max.z),
  };
}

function withTransaction(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (error: unknown) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw error;
  }
}

// Date.parse never returns an instant earlier than -8.64e15 ms. A finite
// sentinel below that range sorts invalid/missing times exactly as -Infinity
// did; SQL NULL means the row still needs to be interpreted by JavaScript.
const INVALID_EPISODE_TIME = -8_640_000_000_000_001;
// Persist only timezone-independent ISO instants. Date.parse on local-time
// or implementation-defined strings can depend on the process timezone or
// engine version; those records keep using the original comparator.
const ABSOLUTE_EPISODE_ISO = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function episodeRetentionTime(data: string): number | null {
  const record: unknown = JSON.parse(data);
  if (typeof record !== 'object' || record === null || !('id' in record)
      || typeof record.id !== 'string') return null;
  const at = 'at' in record ? record.at : undefined;
  // Preserve unusual legacy shapes by using the original trim path, rather
  // than guessing how SQLite should coerce non-string values.
  if (at !== undefined && typeof at !== 'string') return null;
  if (at !== undefined && at !== '' && !ABSOLUTE_EPISODE_ISO.test(at)) return null;
  const time = at === undefined || at === '' ? Number.NaN : Date.parse(at);
  return Number.isNaN(time) ? INVALID_EPISODE_TIME : time;
}

interface EpisodeRetentionStatements {
  insert: StatementSync;
  uncached: StatementSync;
  cache: StatementSync;
  count: StatementSync;
  boundary: StatementSync;
  candidates: StatementSync;
}

function prepareEpisodeRetention(db: DatabaseSync): EpisodeRetentionStatements | null {
  try {
    withTransaction(db, () => {
      const columns = db.prepare('PRAGMA table_info(episodes)').all();
      const existing = columns.find(column => column['name'] === 'retention_at_ms');
      if (existing === undefined) {
        db.exec('ALTER TABLE episodes ADD COLUMN retention_at_ms INTEGER');
      } else if (existing['type'] !== 'INTEGER' || existing['notnull'] !== 0 || existing['dflt_value'] !== null) {
        throw new Error('Incompatible episode retention cache column');
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_episodes_retention_v1 ON episodes (retention_at_ms);
        CREATE TRIGGER IF NOT EXISTS episodes_retention_data_changed_v1
          AFTER UPDATE OF data ON episodes
          WHEN NEW.retention_at_ms IS NOT NULL
          BEGIN
            UPDATE episodes SET retention_at_ms = NULL WHERE rowid = NEW.rowid;
          END;
      `);
      const index = db.prepare('PRAGMA index_info(idx_episodes_retention_v1)').all();
      if (index.length !== 1 || index[0]?.['name'] !== 'retention_at_ms') {
        throw new Error('Incompatible episode retention cache index');
      }
    });
    return {
      insert: db.prepare('INSERT OR IGNORE INTO episodes (id, scope_key, data, retention_at_ms) VALUES (?, ?, ?, ?)'),
      uncached: db.prepare('SELECT CAST(rowid AS TEXT) AS row_key, data FROM episodes INDEXED BY idx_episodes_retention_v1 WHERE retention_at_ms IS NULL ORDER BY rowid'),
      cache: db.prepare('UPDATE episodes SET retention_at_ms = ? WHERE rowid = ?'),
      count: db.prepare('SELECT COUNT(*) AS count FROM episodes INDEXED BY idx_episodes_retention_v1'),
      boundary: db.prepare('SELECT retention_at_ms AS time FROM episodes INDEXED BY idx_episodes_retention_v1 ORDER BY retention_at_ms ASC LIMIT 1 OFFSET ?'),
      // Explicit rowid order reproduces the stable tie order of the original
      // table scan. Do not replace localeCompare with SQLite's BINARY order.
      candidates: db.prepare('SELECT data FROM episodes INDEXED BY idx_episodes_retention_v1 WHERE retention_at_ms <= ? ORDER BY rowid'),
    };
  } catch {
    // This is optional acceleration, not a requirement for opening an
    // existing SQLite memory. An unavailable migration keeps the legacy path.
    process.emitWarning('Episode retention index unavailable; using legacy retention.');
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* MemoryRepository                                                           */
/* -------------------------------------------------------------------------- */

export function createSqliteMemoryRepository(db: DatabaseSync): MemoryRepository {
  const upsertWorldStmt = db.prepare(
    'INSERT INTO world_entries (scope_key, entry_key, data) VALUES (?, ?, ?) ON CONFLICT(scope_key, entry_key) DO UPDATE SET data = excluded.data',
  );
  const deleteWorldStmt = db.prepare('DELETE FROM world_entries WHERE scope_key = ? AND entry_key = ?');
  const insertEpisodeStmt = db.prepare(
    'INSERT OR IGNORE INTO episodes (id, scope_key, data) VALUES (?, ?, ?)',
  );
  const deleteEpisodeStmt = db.prepare('DELETE FROM episodes WHERE id = ?');
  const episodeRetention = prepareEpisodeRetention(db);
  const upsertExpStmt = db.prepare(
    'INSERT INTO experiences (id, scope_key, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET scope_key = excluded.scope_key, data = excluded.data',
  );
  const deleteExpStmt = db.prepare('DELETE FROM experiences WHERE id = ?');
  const insertIncidentStmt = db.prepare(
    'INSERT OR IGNORE INTO incidents (id, scope_key, data) VALUES (?, ?, ?)',
  );
  const deleteIncidentStmt = db.prepare('DELETE FROM incidents WHERE id = ?');
  const upsertHazardStmt = db.prepare(
    'INSERT INTO hazards (key, scope_key, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET scope_key = excluded.scope_key, data = excluded.data',
  );
  const deleteHazardStmt = db.prepare('DELETE FROM hazards WHERE key = ?');
  const upsertCandidateStmt = db.prepare(
    'INSERT INTO candidates (key, scope_key, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET scope_key = excluded.scope_key, data = excluded.data',
  );
  const deleteCandidateStmt = db.prepare('DELETE FROM candidates WHERE key = ?');
  const upsertChestStmt = db.prepare(
    'INSERT INTO chests (scope_key, pos_key, data) VALUES (?, ?, ?) ON CONFLICT(scope_key, pos_key) DO UPDATE SET data = excluded.data',
  );
  const upsertVectorStmt = db.prepare(
    'INSERT INTO rag_vectors (model, doc_id, data) VALUES (?, ?, ?) ON CONFLICT(model, doc_id) DO UPDATE SET data = excluded.data',
  );
  const deleteVectorStmt = db.prepare('DELETE FROM rag_vectors WHERE model = ? AND doc_id = ?');

  return {
    listWorldEntries(scopeKey: string | null): Promise<WorldEntryRecord[]> {
      const rows = scopeKey === null
        ? db.prepare('SELECT data FROM world_entries').all()
        : db.prepare('SELECT data FROM world_entries WHERE scope_key = ?').all(scopeKey);
      const items = parseRows<WorldEntryRecord>(rows);
      items.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id.localeCompare(a.id));
      return Promise.resolve(items);
    },

    upsertWorldEntry(entry: WorldEntryRecord): Promise<void> {
      upsertWorldStmt.run(toScopeKey(entry.scope), entry.key, JSON.stringify(entry));
      return Promise.resolve();
    },

    upsertWorldEntries(entries: readonly WorldEntryRecord[]): Promise<void> {
      withTransaction(db, () => {
        for (const entry of entries) {
          upsertWorldStmt.run(toScopeKey(entry.scope), entry.key, JSON.stringify(entry));
        }
      });
      return Promise.resolve();
    },

    deleteWorldEntries(scopeKey: string, keys: readonly string[]): Promise<number> {
      let deleted = 0;
      withTransaction(db, () => {
        for (const key of keys) {
          const info = deleteWorldStmt.run(scopeKey, key);
          deleted += Number(info.changes);
        }
      });
      return Promise.resolve(deleted);
    },

    deleteExpiredWorldEntries(nowIso: string): Promise<number> {
      const now = Date.parse(nowIso);
      if (Number.isNaN(now)) return Promise.resolve(0);
      const items = parseRows<WorldEntryRecord>(db.prepare('SELECT data FROM world_entries').all());
      let deleted = 0;
      withTransaction(db, () => {
        for (const entry of items) {
          if (entry.expiresAt === undefined || entry.expiresAt === '') continue;
          const expires = Date.parse(entry.expiresAt);
          if (!Number.isNaN(expires) && expires <= now) {
            deleted += Number(deleteWorldStmt.run(toScopeKey(entry.scope), entry.key).changes);
          }
        }
      });
      return Promise.resolve(deleted);
    },

    trimWorldEntries(maxEntries: number): Promise<void> {
      const keep = keepLimit(maxEntries);
      if (keep === null) return Promise.resolve();
      const items = parseRows<WorldEntryRecord>(db.prepare('SELECT data FROM world_entries').all());
      if (items.length <= keep) return Promise.resolve();
      items.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id.localeCompare(a.id));
      withTransaction(db, () => {
        for (let i = keep; i < items.length; i += 1) {
          const entry = items[i];
          if (entry !== undefined) deleteWorldStmt.run(toScopeKey(entry.scope), entry.key);
        }
      });
      return Promise.resolve();
    },

    hasEpisode(id: string): Promise<boolean> {
      const row = db.prepare('SELECT 1 AS found FROM episodes WHERE id = ?').get(id);
      return Promise.resolve(row !== undefined);
    },

    insertEpisodes(entries: readonly EpisodeRecord[]): Promise<void> {
      withTransaction(db, () => {
        for (const entry of entries) {
          const data = JSON.stringify(entry);
          if (episodeRetention === null) {
            insertEpisodeStmt.run(entry.id, toScopeKey(entry.scope), data);
          } else {
            episodeRetention.insert.run(entry.id, toScopeKey(entry.scope), data, episodeRetentionTime(data));
          }
        }
      });
      return Promise.resolve();
    },

    listEpisodes(query: EpisodeQuery): Promise<EpisodeRecord[]> {
      const rows = query.scopeKey !== undefined && query.scopeKey !== ''
        ? db.prepare('SELECT data FROM episodes WHERE scope_key = ?').all(query.scopeKey)
        : db.prepare('SELECT data FROM episodes').all();
      const items = parseRows<EpisodeRecord>(rows).filter((entry) => {
        if (query.experienceId !== undefined && query.experienceId !== '' && entry.experienceId !== query.experienceId) return false;
        if (query.tool !== undefined && query.tool !== '' && entry.tool !== query.tool) return false;
        if (query.target !== undefined && query.target !== '' && entry.target !== query.target) return false;
        if (query.outcome !== undefined && query.outcome !== '' && entry.outcome !== query.outcome) return false;
        if (query.strategy !== undefined && query.strategy !== '' && entry.strategy !== query.strategy) return false;
        if (query.taskId !== undefined && query.taskId !== '') {
          const matchesTask = entry.taskId === query.taskId
            || entry.jobId === query.taskId
            || entry.goalId === query.taskId
            || entry.parentTaskId === query.taskId
            || entry.stepId === query.taskId
            || entry.attemptId === query.taskId;
          if (!matchesTask) return false;
        }
        return true;
      });
      items.sort((a, b) => compareIsoAsc(a.at, b.at) || a.id.localeCompare(b.id));
      return Promise.resolve(items);
    },

    clearEpisodes(scopeKey: string): Promise<number> {
      const info = db.prepare('DELETE FROM episodes WHERE scope_key = ?').run(scopeKey);
      return Promise.resolve(Number(info.changes));
    },

    trimEpisodes(limit: number): Promise<void> {
      const keep = keepLimit(limit);
      if (keep === null) return Promise.resolve();
      const legacyItems = (): EpisodeRecord[] => {
        const items = parseRows<EpisodeRecord>(db.prepare('SELECT data FROM episodes').all());
        if (items.length > keep) {
          items.sort((a, b) => compareIsoDesc(a.at, b.at) || b.id.localeCompare(a.id));
        }
        return items;
      };
      const deleteTail = (items: EpisodeRecord[], start: number): void => {
        for (let i = start; i < items.length; i += 1) {
          const entry = items[i];
          if (entry !== undefined) deleteEpisodeStmt.run(entry.id);
        }
      };
      if (episodeRetention === null) {
        const items = legacyItems();
        if (items.length > keep) withTransaction(db, () => { deleteTail(items, keep); });
        return Promise.resolve();
      }
      withTransaction(db, () => {
        const trimLegacy = (): void => { deleteTail(legacyItems(), keep); };
        // Inserts by older versions omit the nullable column. Fill those
        // rows lazily; the index makes the usual empty lookup inexpensive.
        for (const row of episodeRetention.uncached.all()) {
          const data = readRowData(row);
          const time = data === null ? null : episodeRetentionTime(data);
          if (time === null || typeof row['row_key'] !== 'string') {
            trimLegacy();
            return;
          }
          episodeRetention.cache.run(time, row['row_key']);
        }
        const count = episodeRetention.count.get()?.['count'];
        if (typeof count !== 'number' || !Number.isSafeInteger(count)) {
          trimLegacy();
          return;
        }
        const excess = count - keep;
        if (excess <= 0) return;
        const time = episodeRetention.boundary.get(excess - 1)?.['time'];
        if (typeof time !== 'number') {
          trimLegacy();
          return;
        }
        // All older rows and the complete boundary-time tie group are
        // sufficient. Sort this subset with the same comparator as before.
        const items = parseRows<EpisodeRecord>(episodeRetention.candidates.all(time));
        if (items.length < excess) {
          trimLegacy();
          return;
        }
        items.sort((a, b) => compareIsoDesc(a.at, b.at) || b.id.localeCompare(a.id));
        deleteTail(items, items.length - excess);
      });
      return Promise.resolve();
    },

    listExperiences(scopeKey: string | null): Promise<ExperienceRecord[]> {
      const rows = scopeKey === null
        ? db.prepare('SELECT data FROM experiences').all()
        : db.prepare('SELECT data FROM experiences WHERE scope_key = ?').all(scopeKey);
      const items = parseRows<ExperienceRecord>(rows);
      items.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id.localeCompare(a.id));
      return Promise.resolve(items);
    },

    getExperience(id: string): Promise<ExperienceRecord | null> {
      return Promise.resolve(parseSingle(db.prepare('SELECT data FROM experiences WHERE id = ?').get(id)) as ExperienceRecord | null);
    },

    upsertExperience(entry: ExperienceRecord): Promise<void> {
      upsertExpStmt.run(entry.id, toScopeKey(entry.scope), JSON.stringify(entry));
      return Promise.resolve();
    },

    deleteExperiences(ids: readonly string[]): Promise<number> {
      let deleted = 0;
      withTransaction(db, () => {
        for (const id of ids) {
          deleted += Number(deleteExpStmt.run(id).changes);
        }
      });
      return Promise.resolve(deleted);
    },

    trimExperiences(maxEntries: number): Promise<void> {
      const keep = keepLimit(maxEntries);
      if (keep === null) return Promise.resolve();
      const items = parseRows<ExperienceRecord>(db.prepare('SELECT data FROM experiences').all());
      if (items.length <= keep) return Promise.resolve();
      items.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id.localeCompare(a.id));
      withTransaction(db, () => {
        for (let i = keep; i < items.length; i += 1) {
          const entry = items[i];
          if (entry !== undefined) deleteExpStmt.run(entry.id);
        }
      });
      return Promise.resolve();
    },

    listIncidents(scopeKey: string | null): Promise<IncidentRecord[]> {
      const rows = scopeKey === null
        ? db.prepare('SELECT data FROM incidents').all()
        : db.prepare('SELECT data FROM incidents WHERE scope_key = ?').all(scopeKey);
      const items = parseRows<IncidentRecord>(rows);
      items.sort((a, b) => compareIsoDesc(a.at, b.at) || b.id.localeCompare(a.id));
      return Promise.resolve(items);
    },

    insertIncident(record: IncidentRecord): Promise<void> {
      insertIncidentStmt.run(record.id, toScopeKey(record.scope), JSON.stringify(record));
      return Promise.resolve();
    },

    trimIncidents(limit: number): Promise<void> {
      const keep = keepLimit(limit);
      if (keep === null) return Promise.resolve();
      const items = parseRows<IncidentRecord>(db.prepare('SELECT data FROM incidents').all());
      if (items.length <= keep) return Promise.resolve();
      items.sort((a, b) => compareIsoDesc(a.at, b.at) || b.id.localeCompare(a.id));
      withTransaction(db, () => {
        for (let i = keep; i < items.length; i += 1) {
          const entry = items[i];
          if (entry !== undefined) deleteIncidentStmt.run(entry.id);
        }
      });
      return Promise.resolve();
    },

    listHazards(scopeKey: string | null): Promise<HazardRecord[]> {
      const rows = scopeKey === null
        ? db.prepare('SELECT data FROM hazards').all()
        : db.prepare('SELECT data FROM hazards WHERE scope_key = ?').all(scopeKey);
      const items = parseRows<HazardRecord>(rows);
      items.sort((a, b) => compareIsoDesc(a.lastAt, b.lastAt) || b.key.localeCompare(a.key));
      return Promise.resolve(items);
    },

    upsertHazard(record: HazardRecord): Promise<void> {
      upsertHazardStmt.run(record.key, toScopeKey(record.scope), JSON.stringify(record));
      return Promise.resolve();
    },

    deleteHazards(keys: readonly string[]): Promise<number> {
      let deleted = 0;
      withTransaction(db, () => {
        for (const key of keys) {
          deleted += Number(deleteHazardStmt.run(key).changes);
        }
      });
      return Promise.resolve(deleted);
    },

    trimHazards(limit: number): Promise<void> {
      const keep = keepLimit(limit);
      if (keep === null) return Promise.resolve();
      const items = parseRows<HazardRecord>(db.prepare('SELECT data FROM hazards').all());
      if (items.length <= keep) return Promise.resolve();
      items.sort((a, b) => compareIsoDesc(a.lastAt, b.lastAt) || b.key.localeCompare(a.key));
      withTransaction(db, () => {
        for (let i = keep; i < items.length; i += 1) {
          const entry = items[i];
          if (entry !== undefined) deleteHazardStmt.run(entry.key);
        }
      });
      return Promise.resolve();
    },

    listCandidates(scopeKey: string | null): Promise<CandidateRecord[]> {
      const rows = scopeKey === null
        ? db.prepare('SELECT data FROM candidates').all()
        : db.prepare('SELECT data FROM candidates WHERE scope_key = ?').all(scopeKey);
      const items = parseRows<CandidateRecord>(rows);
      items.sort((a, b) => compareIsoDesc(a.lastAt, b.lastAt) || b.key.localeCompare(a.key));
      return Promise.resolve(items);
    },

    upsertCandidate(record: CandidateRecord): Promise<void> {
      upsertCandidateStmt.run(record.key, toScopeKey(record.scope), JSON.stringify(record));
      return Promise.resolve();
    },

    deleteCandidates(keys: readonly string[]): Promise<number> {
      let deleted = 0;
      withTransaction(db, () => {
        for (const key of keys) {
          deleted += Number(deleteCandidateStmt.run(key).changes);
        }
      });
      return Promise.resolve(deleted);
    },

    trimCandidates(limit: number): Promise<void> {
      const keep = keepLimit(limit);
      if (keep === null) return Promise.resolve();
      const items = parseRows<CandidateRecord>(db.prepare('SELECT data FROM candidates').all());
      if (items.length <= keep) return Promise.resolve();
      items.sort((a, b) => compareIsoDesc(a.lastAt, b.lastAt) || b.key.localeCompare(a.key));
      withTransaction(db, () => {
        for (let i = keep; i < items.length; i += 1) {
          const entry = items[i];
          if (entry !== undefined) deleteCandidateStmt.run(entry.key);
        }
      });
      return Promise.resolve();
    },

    listChests(scopeKey: string): Promise<ChestRecord[]> {
      const items = parseRows<ChestRecord>(db.prepare('SELECT data FROM chests WHERE scope_key = ?').all(scopeKey));
      items.sort(
        (a, b) =>
          compareIsoDesc(a.lastInspectedAt, b.lastInspectedAt)
          || chestPosKey(a.pos.x, a.pos.y, a.pos.z).localeCompare(chestPosKey(b.pos.x, b.pos.y, b.pos.z)),
      );
      return Promise.resolve(items);
    },

    listAllChests(): Promise<ChestRecord[]> {
      const items = parseRows<ChestRecord>(db.prepare('SELECT data FROM chests').all());
      items.sort(
        (a, b) =>
          compareIsoDesc(a.lastInspectedAt, b.lastInspectedAt)
          || toScopeKey(a.scope).localeCompare(toScopeKey(b.scope))
          || chestPosKey(a.pos.x, a.pos.y, a.pos.z).localeCompare(chestPosKey(b.pos.x, b.pos.y, b.pos.z)),
      );
      return Promise.resolve(items);
    },

    getChest(scopeKey: string, posKey: string): Promise<ChestRecord | null> {
      return Promise.resolve(
        parseSingle(db.prepare('SELECT data FROM chests WHERE scope_key = ? AND pos_key = ?').get(scopeKey, posKey)) as ChestRecord | null,
      );
    },

    upsertChest(scopeKey: string, record: ChestRecord): Promise<void> {
      upsertChestStmt.run(scopeKey, chestPosKey(record.pos.x, record.pos.y, record.pos.z), JSON.stringify(record));
      return Promise.resolve();
    },

    deleteChest(scopeKey: string, posKey: string): Promise<boolean> {
      const info = db.prepare('DELETE FROM chests WHERE scope_key = ? AND pos_key = ?').run(scopeKey, posKey);
      return Promise.resolve(Number(info.changes) > 0);
    },

    loadVectors(model: string): Promise<RagVectorRecord[]> {
      const items = parseRows<RagVectorRecord>(db.prepare('SELECT data FROM rag_vectors WHERE model = ?').all(model));
      items.sort((a, b) => compareIsoDesc(a.updatedAt ?? undefined, b.updatedAt ?? undefined) || a.docId.localeCompare(b.docId));
      return Promise.resolve(items);
    },

    saveVectors(model: string, records: readonly RagVectorRecord[]): Promise<void> {
      const now = new Date().toISOString();
      withTransaction(db, () => {
        for (const record of records) {
          const saved: RagVectorRecord = { ...record, model, updatedAt: record.updatedAt ?? now };
          upsertVectorStmt.run(model, record.docId, JSON.stringify(saved));
        }
      });
      return Promise.resolve();
    },

    trimVectors(model: string, maxVectors: number): Promise<void> {
      const keep = keepLimit(maxVectors);
      if (keep === null) return Promise.resolve();
      const items = parseRows<RagVectorRecord>(db.prepare('SELECT data FROM rag_vectors WHERE model = ?').all(model));
      if (items.length <= keep) return Promise.resolve();
      items.sort((a, b) => compareIsoDesc(a.updatedAt ?? undefined, b.updatedAt ?? undefined) || a.docId.localeCompare(b.docId));
      withTransaction(db, () => {
        for (let i = keep; i < items.length; i += 1) {
          const entry = items[i];
          if (entry !== undefined) deleteVectorStmt.run(model, entry.docId);
        }
      });
      return Promise.resolve();
    },

    ping(): Promise<void> {
      db.prepare('SELECT 1').get();
      return Promise.resolve();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* AtlasRepository                                                            */
/* -------------------------------------------------------------------------- */

export function createSqliteAtlasRepository(db: DatabaseSync): AtlasRepository {
  const upsertHotspotStmt = db.prepare(
    'INSERT INTO atlas_hotspots (scope_key, id, data) VALUES (?, ?, ?) ON CONFLICT(scope_key, id) DO UPDATE SET data = excluded.data',
  );
  const deleteHotspotStmt = db.prepare('DELETE FROM atlas_hotspots WHERE scope_key = ? AND id = ?');
  const upsertCellStmt = db.prepare(
    'INSERT INTO atlas_cells (scope_key, layer, zoom, cell_x, cell_y, cell_z, data) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(scope_key, layer, zoom, cell_x, cell_y, cell_z) DO UPDATE SET data = excluded.data',
  );
  const upsertCoverageStmt = db.prepare(
    'INSERT INTO atlas_coverage (scope_key, region_x, region_z, data) VALUES (?, ?, ?, ?) ON CONFLICT(scope_key, region_x, region_z) DO UPDATE SET data = excluded.data',
  );
  const upsertContainerStmt = db.prepare(
    'INSERT INTO container_items (scope_key, item_id, pos_key, data) VALUES (?, ?, ?, ?) ON CONFLICT(scope_key, item_id, pos_key) DO UPDATE SET data = excluded.data',
  );

  return {
    upsertHotspot(record: AtlasHotspotRecord): Promise<void> {
      upsertHotspotStmt.run(record.scopeKey, record.id, JSON.stringify(record));
      return Promise.resolve();
    },

    upsertHotspots(records: readonly AtlasHotspotRecord[]): Promise<void> {
      withTransaction(db, () => {
        for (const record of records) {
          upsertHotspotStmt.run(record.scopeKey, record.id, JSON.stringify(record));
        }
      });
      return Promise.resolve();
    },

    getHotspot(scopeKey: string, id: string): Promise<AtlasHotspotRecord | null> {
      return Promise.resolve(
        parseSingle(db.prepare('SELECT data FROM atlas_hotspots WHERE scope_key = ? AND id = ?').get(scopeKey, id)) as AtlasHotspotRecord | null,
      );
    },

    listHotspots(scopeKey: string, filter: AtlasHotspotFilter = {}): Promise<AtlasHotspotRecord[]> {
      const limit = keepLimit(filter.limit);
      if (limit === 0) return Promise.resolve([]);
      const range = filter.bbox !== undefined ? bboxRange(filter.bbox) : null;
      if (filter.bbox !== undefined && range === null) return Promise.resolve([]);
      const items = parseRows<AtlasHotspotRecord>(db.prepare('SELECT data FROM atlas_hotspots WHERE scope_key = ?').all(scopeKey))
        .filter((record) => {
          if (filter.type !== undefined && record.type !== filter.type) return false;
          if (filter.status !== undefined && record.status !== filter.status) return false;
          if (filter.affiliation !== undefined && record.affiliation !== filter.affiliation) return false;
          if (range !== null) {
            if (record.bounds !== undefined) {
              const overlaps = record.bounds.min.x <= range.maxX
                && record.bounds.max.x >= range.minX
                && record.bounds.min.z <= range.maxZ
                && record.bounds.max.z >= range.minZ;
              if (!overlaps) return false;
            } else if (record.centroid !== undefined) {
              const inside = record.centroid.x >= range.minX
                && record.centroid.x <= range.maxX
                && record.centroid.z >= range.minZ
                && record.centroid.z <= range.maxZ;
              if (!inside) return false;
            } else {
              return false;
            }
          }
          return true;
        });
      items.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || a.id.localeCompare(b.id));
      return Promise.resolve(limit === null ? items : items.slice(0, limit));
    },

    deleteHotspots(scopeKey: string, ids: readonly string[]): Promise<number> {
      let deleted = 0;
      withTransaction(db, () => {
        for (const id of ids) {
          deleted += Number(deleteHotspotStmt.run(scopeKey, id).changes);
        }
      });
      return Promise.resolve(deleted);
    },

    upsertCells(records: readonly AtlasCellRecord[]): Promise<void> {
      withTransaction(db, () => {
        for (const record of records) {
          upsertCellStmt.run(
            record.scopeKey,
            record.layer,
            record.zoom,
            record.cellX,
            record.cellY,
            record.cellZ,
            JSON.stringify(record),
          );
        }
      });
      return Promise.resolve();
    },

    listCells(scopeKey: string, filter: AtlasCellFilter = {}): Promise<AtlasCellRecord[]> {
      const limit = keepLimit(filter.limit);
      if (limit === 0) return Promise.resolve([]);
      const range = filter.bbox !== undefined ? bboxRange(filter.bbox) : null;
      if (filter.bbox !== undefined && range === null) return Promise.resolve([]);
      const items = parseRows<AtlasCellRecord>(db.prepare('SELECT data FROM atlas_cells WHERE scope_key = ?').all(scopeKey))
        .filter((record) => {
          if (filter.layer !== undefined && record.layer !== filter.layer) return false;
          if (filter.zoom !== undefined && record.zoom !== filter.zoom) return false;
          if (range !== null) {
            if (
              record.cellX < range.minX
              || record.cellX > range.maxX
              || record.cellZ < range.minZ
              || record.cellZ > range.maxZ
            ) {
              return false;
            }
          }
          return true;
        });
      items.sort(
        (a, b) =>
          compareIsoDesc(a.updatedAt, b.updatedAt)
          || a.layer.localeCompare(b.layer)
          || a.zoom - b.zoom
          || a.cellX - b.cellX
          || a.cellY - b.cellY
          || a.cellZ - b.cellZ,
      );
      return Promise.resolve(limit === null ? items : items.slice(0, limit));
    },

    upsertCoverage(records: readonly AtlasCoverageRecord[]): Promise<void> {
      withTransaction(db, () => {
        for (const record of records) {
          upsertCoverageStmt.run(record.scopeKey, record.regionX, record.regionZ, JSON.stringify(record));
        }
      });
      return Promise.resolve();
    },

    getCoverage(scopeKey: string, regionX: number, regionZ: number): Promise<AtlasCoverageRecord | null> {
      return Promise.resolve(
        parseSingle(
          db.prepare('SELECT data FROM atlas_coverage WHERE scope_key = ? AND region_x = ? AND region_z = ?').get(scopeKey, regionX, regionZ),
        ) as AtlasCoverageRecord | null,
      );
    },

    listCoverage(scopeKey: string, filter: AtlasCoverageFilter = {}): Promise<AtlasCoverageRecord[]> {
      const limit = keepLimit(filter.limit);
      if (limit === 0) return Promise.resolve([]);
      const sinceMs = filter.since !== undefined ? Date.parse(filter.since) : Number.NaN;
      const bbox = filter.bbox;
      let minX = Number.NEGATIVE_INFINITY;
      let maxX = Number.POSITIVE_INFINITY;
      let minZ = Number.NEGATIVE_INFINITY;
      let maxZ = Number.POSITIVE_INFINITY;
      if (bbox !== undefined) {
        if (![bbox.minRegionX, bbox.maxRegionX, bbox.minRegionZ, bbox.maxRegionZ].every((v) => Number.isFinite(v))) {
          return Promise.resolve([]);
        }
        minX = Math.min(bbox.minRegionX, bbox.maxRegionX);
        maxX = Math.max(bbox.minRegionX, bbox.maxRegionX);
        minZ = Math.min(bbox.minRegionZ, bbox.maxRegionZ);
        maxZ = Math.max(bbox.minRegionZ, bbox.maxRegionZ);
      }
      const items = parseRows<AtlasCoverageRecord>(db.prepare('SELECT data FROM atlas_coverage WHERE scope_key = ?').all(scopeKey))
        .filter((record) => {
          if (filter.source !== undefined && record.source !== filter.source) return false;
          if (filter.since !== undefined && !Number.isNaN(sinceMs)) {
            const exploredMs = Date.parse(record.exploredAt);
            if (Number.isNaN(exploredMs) || exploredMs < sinceMs) return false;
          }
          if (record.regionX < minX || record.regionX > maxX || record.regionZ < minZ || record.regionZ > maxZ) {
            return false;
          }
          return true;
        });
      items.sort(
        (a, b) =>
          compareIsoDesc(a.exploredAt, b.exploredAt)
          || a.regionX - b.regionX
          || a.regionZ - b.regionZ,
      );
      return Promise.resolve(limit === null ? items : items.slice(0, limit));
    },

    upsertContainerItems(records: readonly ContainerItemIndexRecord[]): Promise<void> {
      withTransaction(db, () => {
        for (const record of records) {
          upsertContainerStmt.run(record.scopeKey, record.itemId, record.containerPosKey, JSON.stringify(record));
        }
      });
      return Promise.resolve();
    },

    searchContainerItems(query: ContainerItemSearchQuery = {}): Promise<ContainerItemIndexRecord[]> {
      const limit = keepLimit(query.limit);
      if (limit === 0) return Promise.resolve([]);
      const minCount = query.minCount ?? 1;
      if (!Number.isFinite(minCount)) return Promise.resolve([]);
      const range = query.bbox !== undefined ? bboxRange(query.bbox) : null;
      if (query.bbox !== undefined && range === null) return Promise.resolve([]);
      const rows = query.scopeKey !== undefined
        ? db.prepare('SELECT data FROM container_items WHERE scope_key = ?').all(query.scopeKey)
        : db.prepare('SELECT data FROM container_items').all();
      const items = parseRows<ContainerItemIndexRecord>(rows).filter((record) => {
        if (query.itemId !== undefined && record.itemId !== query.itemId) return false;
        if (query.containerType !== undefined && record.containerType !== query.containerType) return false;
        if (record.count < minCount) return false;
        if (range !== null) {
          if (
            record.containerPos.x < range.minX
            || record.containerPos.x > range.maxX
            || record.containerPos.z < range.minZ
            || record.containerPos.z > range.maxZ
          ) {
            return false;
          }
        }
        return true;
      });
      items.sort(
        (a, b) =>
          compareIsoDesc(a.lastVerifiedAt, b.lastVerifiedAt)
          || a.itemId.localeCompare(b.itemId)
          || a.scopeKey.localeCompare(b.scopeKey)
          || a.containerPosKey.localeCompare(b.containerPosKey),
      );
      return Promise.resolve(limit === null ? items : items.slice(0, limit));
    },

    deleteContainerItem(scopeKey: string, itemId: string, containerPosKey: string): Promise<boolean> {
      const info = db.prepare('DELETE FROM container_items WHERE scope_key = ? AND item_id = ? AND pos_key = ?').run(
        scopeKey,
        itemId,
        containerPosKey,
      );
      return Promise.resolve(Number(info.changes) > 0);
    },

    deleteContainerItemsAt(scopeKey: string, containerPosKey: string): Promise<number> {
      const info = db.prepare('DELETE FROM container_items WHERE scope_key = ? AND pos_key = ?').run(
        scopeKey,
        containerPosKey,
      );
      return Promise.resolve(Number(info.changes));
    },

    clearContainerItems(scopeKey: string): Promise<number> {
      const info = db.prepare('DELETE FROM container_items WHERE scope_key = ?').run(scopeKey);
      return Promise.resolve(Number(info.changes));
    },

    ping(): Promise<void> {
      db.prepare('SELECT 1').get();
      return Promise.resolve();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* PresetRepository                                                           */
/* -------------------------------------------------------------------------- */

export function createSqlitePresetRepository(db: DatabaseSync): PresetRepository {
  const upsertPresetStmt = db.prepare(
    'INSERT INTO presets (scope_key, name, data) VALUES (?, ?, ?) ON CONFLICT(scope_key, name) DO UPDATE SET data = excluded.data',
  );
  const upsertVersionStmt = db.prepare(
    'INSERT INTO preset_versions (scope_key, name, version, data) VALUES (?, ?, ?, ?) ON CONFLICT(scope_key, name, version) DO UPDATE SET data = excluded.data',
  );

  const archiveCurrent = (scopeKey: string, name: string): void => {
    const existing = parseSingle(
      db.prepare('SELECT data FROM presets WHERE scope_key = ? AND name = ?').get(scopeKey, name),
    ) as PresetManifest | null;
    if (existing !== null) {
      upsertVersionStmt.run(scopeKey, name, existing.version, JSON.stringify(existing));
    }
  };

  return {
    list(scopeKey: string): Promise<PresetManifest[]> {
      const items = parseRows<PresetManifest>(db.prepare('SELECT data FROM presets WHERE scope_key = ?').all(scopeKey));
      items.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
      return Promise.resolve(items);
    },

    get(scopeKey: string, name: string): Promise<PresetManifest | null> {
      return Promise.resolve(
        parseSingle(db.prepare('SELECT data FROM presets WHERE scope_key = ? AND name = ?').get(scopeKey, name)) as PresetManifest | null,
      );
    },

    upsert(scopeKey: string, preset: PresetManifest): Promise<void> {
      withTransaction(db, () => {
        archiveCurrent(scopeKey, preset.name);
        upsertPresetStmt.run(scopeKey, preset.name, JSON.stringify(preset));
      });
      return Promise.resolve();
    },

    delete(scopeKey: string, name: string): Promise<boolean> {
      let deleted = false;
      withTransaction(db, () => {
        archiveCurrent(scopeKey, name);
        const info = db.prepare('DELETE FROM presets WHERE scope_key = ? AND name = ?').run(scopeKey, name);
        deleted = Number(info.changes) > 0;
      });
      return Promise.resolve(deleted);
    },

    setEnabled(scopeKey: string, name: string, enabled: boolean): Promise<PresetManifest | null> {
      const existing = parseSingle(
        db.prepare('SELECT data FROM presets WHERE scope_key = ? AND name = ?').get(scopeKey, name),
      ) as PresetManifest | null;
      if (existing === null) return Promise.resolve(null);
      const updated: PresetManifest = {
        ...existing,
        enabled,
        updatedAt: new Date().toISOString(),
      };
      upsertPresetStmt.run(scopeKey, name, JSON.stringify(updated));
      return Promise.resolve(updated);
    },

    listVersions(scopeKey: string, name: string): Promise<PresetManifest[]> {
      const items = parseRows<PresetManifest>(
        db.prepare('SELECT data FROM preset_versions WHERE scope_key = ? AND name = ?').all(scopeKey, name),
      );
      items.sort((a, b) => b.version - a.version);
      return Promise.resolve(items);
    },

    getVersion(scopeKey: string, name: string, version: number): Promise<PresetManifest | null> {
      const archived = parseSingle(
        db.prepare('SELECT data FROM preset_versions WHERE scope_key = ? AND name = ? AND version = ?').get(scopeKey, name, version),
      ) as PresetManifest | null;
      if (archived !== null) return Promise.resolve(archived);
      const active = parseSingle(
        db.prepare('SELECT data FROM presets WHERE scope_key = ? AND name = ?').get(scopeKey, name),
      ) as PresetManifest | null;
      if (active?.version === version) return Promise.resolve(active);
      return Promise.resolve(null);
    },
  };
}
