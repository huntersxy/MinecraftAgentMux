/**
 * Persistence adapters for `KnowledgeSyncRepository`:
 *  - PostgreSQL (`knowledge_tombstones` & `knowledge_sync_state` from migration 005)
 *  - SQLite (`node:sqlite`, tables created by `openSqliteDatabase`)
 *  - In-Memory fallback (process lifetime only)
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  compareTombstones,
  isSyncableCollection,
  normalizePortability,
  type KnowledgeSyncRepository,
  type KnowledgeSyncStateRecord,
  type PushedItemWatermark,
  type SyncCollection,
  type TombstoneRecord,
} from '../../modules/memory/index.ts';
import type { SqlQueryable } from './postgres.ts';

function toIsoOrNull(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  return null;
}

function toSafeInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function parseWatermarks(value: unknown): Record<string, PushedItemWatermark> {
  let obj: unknown = value;
  if (typeof value === 'string') {
    try {
      obj = JSON.parse(value) as unknown;
    } catch {
      return {};
    }
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return {};
  const out: Record<string, PushedItemWatermark> = {};
  for (const [k, raw] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const revision = Math.max(1, toSafeInt(rec['revision'], 1));
    const updatedAt = typeof rec['updatedAt'] === 'string' ? rec['updatedAt'] : '';
    const tombstone = rec['tombstone'] === true;
    out[k] = { revision, updatedAt, ...(tombstone ? { tombstone: true } : {}) };
  }
  return out;
}

function mapPgTombstone(row: Record<string, unknown>): TombstoneRecord | null {
  const collectionRaw = typeof row['collection'] === 'string' ? row['collection'] : '';
  const key = typeof row['item_key'] === 'string' ? row['item_key'] : '';
  if (!isSyncableCollection(collectionRaw) || key === '') return null;
  const portability = normalizePortability(row['portability']);
  const deletedAt = toIsoOrNull(row['deleted_at']) ?? new Date(0).toISOString();
  const syncSeqRaw = row['sync_seq'];
  const syncSeq = syncSeqRaw !== null && syncSeqRaw !== undefined ? toSafeInt(syncSeqRaw, 0) : undefined;
  return {
    collection: collectionRaw,
    key,
    ...(typeof row['scope_key'] === 'string' && row['scope_key'] !== '' ? { scopeKey: row['scope_key'] } : {}),
    ...(typeof row['source_server'] === 'string' && row['source_server'] !== '' ? { sourceServer: row['source_server'] } : {}),
    ...(typeof row['source_world_id'] === 'string' && row['source_world_id'] !== '' ? { sourceWorldId: row['source_world_id'] } : {}),
    ...(portability !== undefined ? { portability } : {}),
    revision: Math.max(1, toSafeInt(row['revision'], 1)),
    deletedAt,
    ...(typeof row['deleted_by'] === 'string' && row['deleted_by'] !== '' ? { deletedBy: row['deleted_by'] } : {}),
    ...(typeof row['reason'] === 'string' && row['reason'] !== '' ? { reason: row['reason'] } : {}),
    ...(syncSeq !== undefined && syncSeq > 0 ? { syncSeq } : {}),
  };
}

function mapPgSyncState(row: Record<string, unknown>): KnowledgeSyncStateRecord | null {
  const serverId = typeof row['server_id'] === 'string' ? row['server_id'] : '';
  const worldId = typeof row['world_id'] === 'string' ? row['world_id'] : '';
  const collectionRaw = typeof row['collection'] === 'string' ? row['collection'] : '';
  if (serverId === '' || !isSyncableCollection(collectionRaw)) return null;
  const lastPushedAt = toIsoOrNull(row['last_pushed_at']);
  const compactedBeforeAt = toIsoOrNull(row['compacted_before_at']);
  const updatedAt = toIsoOrNull(row['updated_at']) ?? new Date(0).toISOString();
  return {
    serverId,
    worldId,
    collection: collectionRaw,
    lastPulledSeq: Math.max(0, toSafeInt(row['last_pulled_seq'], 0)),
    ...(lastPushedAt !== null ? { lastPushedAt } : {}),
    ...(typeof row['server_epoch'] === 'string' && row['server_epoch'] !== '' ? { serverEpoch: row['server_epoch'] } : {}),
    compactedBeforeSeq: Math.max(0, toSafeInt(row['compacted_before_seq'], 0)),
    ...(compactedBeforeAt !== null ? { compactedBeforeAt } : {}),
    ...(typeof row['modpack_fingerprint'] === 'string' && row['modpack_fingerprint'] !== ''
      ? { modpackFingerprint: row['modpack_fingerprint'] } : {}),
    pushedWatermarks: parseWatermarks(row['pushed_watermarks']),
    updatedAt,
  };
}

/* -------------------------------------------------------------------------- */
/* PostgreSQL                                                                 */
/* -------------------------------------------------------------------------- */

export function createPostgresKnowledgeSyncRepository(pool: SqlQueryable): KnowledgeSyncRepository {
  const upsertTomb = async (record: TombstoneRecord): Promise<void> => {
    const existingRes = await pool.query<Record<string, unknown>>(
      `SELECT collection, item_key, scope_key, source_server, source_world_id, portability,
              revision, deleted_at, deleted_by, reason, sync_seq
       FROM knowledge_tombstones
       WHERE collection = $1 AND item_key = $2`,
      [record.collection, record.key],
    );
    const existing = existingRes.rows[0] ? mapPgTombstone(existingRes.rows[0]) : null;
    if (existing !== null && compareTombstones(record, existing) < 0) return;
    await pool.query(
      `INSERT INTO knowledge_tombstones (
         collection, item_key, scope_key, source_server, source_world_id, portability,
         revision, deleted_at, deleted_by, reason, sync_seq
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9, $10, $11)
       ON CONFLICT (collection, item_key) DO UPDATE SET
         scope_key = EXCLUDED.scope_key,
         source_server = EXCLUDED.source_server,
         source_world_id = EXCLUDED.source_world_id,
         portability = EXCLUDED.portability,
         revision = EXCLUDED.revision,
         deleted_at = EXCLUDED.deleted_at,
         deleted_by = EXCLUDED.deleted_by,
         reason = EXCLUDED.reason,
         sync_seq = COALESCE(EXCLUDED.sync_seq, knowledge_tombstones.sync_seq)`,
      [
        record.collection,
        record.key,
        record.scopeKey ?? null,
        record.sourceServer ?? null,
        record.sourceWorldId ?? null,
        record.portability ?? null,
        Math.max(1, Math.trunc(record.revision)),
        record.deletedAt,
        record.deletedBy ?? null,
        record.reason ?? null,
        record.syncSeq ?? null,
      ],
    );
  };

  return {
    async getTombstone(collection: SyncCollection, key: string): Promise<TombstoneRecord | null> {
      const res = await pool.query<Record<string, unknown>>(
        `SELECT collection, item_key, scope_key, source_server, source_world_id, portability,
                revision, deleted_at, deleted_by, reason, sync_seq
         FROM knowledge_tombstones
         WHERE collection = $1 AND item_key = $2`,
        [collection, key],
      );
      return res.rows[0] ? mapPgTombstone(res.rows[0]) : null;
    },

    async listTombstones(collection?: SyncCollection): Promise<TombstoneRecord[]> {
      const res = collection !== undefined
        ? await pool.query<Record<string, unknown>>(
          `SELECT collection, item_key, scope_key, source_server, source_world_id, portability,
                  revision, deleted_at, deleted_by, reason, sync_seq
           FROM knowledge_tombstones
           WHERE collection = $1
           ORDER BY deleted_at DESC, item_key ASC`,
          [collection],
        )
        : await pool.query<Record<string, unknown>>(
          `SELECT collection, item_key, scope_key, source_server, source_world_id, portability,
                  revision, deleted_at, deleted_by, reason, sync_seq
           FROM knowledge_tombstones
           ORDER BY deleted_at DESC, item_key ASC`,
        );
      const out: TombstoneRecord[] = [];
      for (const row of res.rows) {
        const mapped = mapPgTombstone(row);
        if (mapped !== null) out.push(mapped);
      }
      return out;
    },

    upsertTombstone: upsertTomb,

    async upsertTombstones(records: readonly TombstoneRecord[]): Promise<void> {
      for (const rec of records) await upsertTomb(rec);
    },

    async deleteTombstone(collection: SyncCollection, key: string): Promise<boolean> {
      const res = await pool.query(
        'DELETE FROM knowledge_tombstones WHERE collection = $1 AND item_key = $2',
        [collection, key],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async pruneTombstonesOlderThan(cutoffIso: string): Promise<number> {
      const res = await pool.query(
        'DELETE FROM knowledge_tombstones WHERE deleted_at < $1::timestamptz',
        [cutoffIso],
      );
      return res.rowCount ?? 0;
    },

    async getSyncState(
      serverId: string,
      worldId: string,
      collection: SyncCollection,
    ): Promise<KnowledgeSyncStateRecord | null> {
      const res = await pool.query<Record<string, unknown>>(
        `SELECT server_id, world_id, collection, last_pulled_seq, last_pushed_at,
                server_epoch, compacted_before_seq, compacted_before_at, modpack_fingerprint,
                pushed_watermarks, updated_at
         FROM knowledge_sync_state
         WHERE server_id = $1 AND world_id = $2 AND collection = $3`,
        [serverId, worldId, collection],
      );
      return res.rows[0] ? mapPgSyncState(res.rows[0]) : null;
    },

    async upsertSyncState(state: KnowledgeSyncStateRecord): Promise<void> {
      await pool.query(
        `INSERT INTO knowledge_sync_state (
           server_id, world_id, collection, last_pulled_seq, last_pushed_at,
           server_epoch, compacted_before_seq, compacted_before_at, modpack_fingerprint,
           pushed_watermarks, updated_at
         ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8::timestamptz, $9, $10::jsonb, $11::timestamptz)
         ON CONFLICT (server_id, world_id, collection) DO UPDATE SET
           last_pulled_seq = EXCLUDED.last_pulled_seq,
           last_pushed_at = EXCLUDED.last_pushed_at,
           server_epoch = EXCLUDED.server_epoch,
           compacted_before_seq = EXCLUDED.compacted_before_seq,
           compacted_before_at = EXCLUDED.compacted_before_at,
           modpack_fingerprint = EXCLUDED.modpack_fingerprint,
           pushed_watermarks = EXCLUDED.pushed_watermarks,
           updated_at = EXCLUDED.updated_at`,
        [
          state.serverId,
          state.worldId,
          state.collection,
          Math.max(0, Math.trunc(state.lastPulledSeq)),
          state.lastPushedAt ?? null,
          state.serverEpoch ?? null,
          Math.max(0, Math.trunc(state.compactedBeforeSeq)),
          state.compactedBeforeAt ?? null,
          state.modpackFingerprint ?? null,
          JSON.stringify(state.pushedWatermarks),
          state.updatedAt,
        ],
      );
    },

    async listSyncStates(serverId?: string): Promise<KnowledgeSyncStateRecord[]> {
      const res = serverId !== undefined
        ? await pool.query<Record<string, unknown>>(
          `SELECT server_id, world_id, collection, last_pulled_seq, last_pushed_at,
                  server_epoch, compacted_before_seq, compacted_before_at, modpack_fingerprint,
                  pushed_watermarks, updated_at
           FROM knowledge_sync_state
           WHERE server_id = $1
           ORDER BY updated_at DESC`,
          [serverId],
        )
        : await pool.query<Record<string, unknown>>(
          `SELECT server_id, world_id, collection, last_pulled_seq, last_pushed_at,
                  server_epoch, compacted_before_seq, compacted_before_at, modpack_fingerprint,
                  pushed_watermarks, updated_at
           FROM knowledge_sync_state
           ORDER BY updated_at DESC`,
        );
      const out: KnowledgeSyncStateRecord[] = [];
      for (const row of res.rows) {
        const mapped = mapPgSyncState(row);
        if (mapped !== null) out.push(mapped);
      }
      return out;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* SQLite                                                                     */
/* -------------------------------------------------------------------------- */

function readSqliteData(row: unknown): string | null {
  if (typeof row === 'object' && row !== null && 'data' in row) {
    const data = (row as { readonly data: unknown }).data;
    if (typeof data === 'string') return data;
  }
  return null;
}

export function createSqliteKnowledgeSyncRepository(db: DatabaseSync): KnowledgeSyncRepository {
  db.exec(`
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
  `);

  const upsertTombStmt = db.prepare(
    'INSERT INTO knowledge_tombstones (collection, item_key, deleted_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(collection, item_key) DO UPDATE SET deleted_at = excluded.deleted_at, data = excluded.data',
  );
  const getTombStmt = db.prepare(
    'SELECT data FROM knowledge_tombstones WHERE collection = ? AND item_key = ?',
  );
  const deleteTombStmt = db.prepare(
    'DELETE FROM knowledge_tombstones WHERE collection = ? AND item_key = ?',
  );
  const upsertStateStmt = db.prepare(
    'INSERT INTO knowledge_sync_state (server_id, world_id, collection, data) VALUES (?, ?, ?, ?) ON CONFLICT(server_id, world_id, collection) DO UPDATE SET data = excluded.data',
  );
  const getStateStmt = db.prepare(
    'SELECT data FROM knowledge_sync_state WHERE server_id = ? AND world_id = ? AND collection = ?',
  );

  const saveOneTomb = (record: TombstoneRecord): void => {
    const rawExisting = readSqliteData(getTombStmt.get(record.collection, record.key));
    if (rawExisting !== null) {
      const existing = JSON.parse(rawExisting) as TombstoneRecord;
      if (compareTombstones(record, existing) < 0) return;
    }
    upsertTombStmt.run(record.collection, record.key, record.deletedAt, JSON.stringify(record));
  };

  return {
    getTombstone(collection: SyncCollection, key: string): Promise<TombstoneRecord | null> {
      const raw = readSqliteData(getTombStmt.get(collection, key));
      return Promise.resolve(raw === null ? null : (JSON.parse(raw) as TombstoneRecord));
    },

    listTombstones(collection?: SyncCollection): Promise<TombstoneRecord[]> {
      const rows = collection !== undefined
        ? db.prepare('SELECT data FROM knowledge_tombstones WHERE collection = ? ORDER BY deleted_at DESC').all(collection)
        : db.prepare('SELECT data FROM knowledge_tombstones ORDER BY deleted_at DESC').all();
      const out: TombstoneRecord[] = [];
      for (const row of rows) {
        const raw = readSqliteData(row);
        if (raw !== null) out.push(JSON.parse(raw) as TombstoneRecord);
      }
      return Promise.resolve(out);
    },

    upsertTombstone(record: TombstoneRecord): Promise<void> {
      saveOneTomb(record);
      return Promise.resolve();
    },

    upsertTombstones(records: readonly TombstoneRecord[]): Promise<void> {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const rec of records) saveOneTomb(rec);
        db.exec('COMMIT');
      } catch (error: unknown) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw error;
      }
      return Promise.resolve();
    },

    deleteTombstone(collection: SyncCollection, key: string): Promise<boolean> {
      const info = deleteTombStmt.run(collection, key);
      return Promise.resolve(Number(info.changes) > 0);
    },

    pruneTombstonesOlderThan(cutoffIso: string): Promise<number> {
      const cutoffMs = Date.parse(cutoffIso);
      if (Number.isNaN(cutoffMs)) return Promise.resolve(0);
      const rows = db.prepare('SELECT collection, item_key, deleted_at FROM knowledge_tombstones').all();
      let deleted = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of rows) {
          if (typeof row !== 'object') continue;
          const r = row as { readonly collection?: unknown; readonly item_key?: unknown; readonly deleted_at?: unknown };
          if (typeof r.collection !== 'string' || typeof r.item_key !== 'string' || typeof r.deleted_at !== 'string') continue;
          const ms = Date.parse(r.deleted_at);
          if (!Number.isNaN(ms) && ms < cutoffMs) {
            deleted += Number(deleteTombStmt.run(r.collection, r.item_key).changes);
          }
        }
        db.exec('COMMIT');
      } catch (error: unknown) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw error;
      }
      return Promise.resolve(deleted);
    },

    getSyncState(
      serverId: string,
      worldId: string,
      collection: SyncCollection,
    ): Promise<KnowledgeSyncStateRecord | null> {
      const raw = readSqliteData(getStateStmt.get(serverId, worldId, collection));
      return Promise.resolve(raw === null ? null : (JSON.parse(raw) as KnowledgeSyncStateRecord));
    },

    upsertSyncState(state: KnowledgeSyncStateRecord): Promise<void> {
      upsertStateStmt.run(state.serverId, state.worldId, state.collection, JSON.stringify(state));
      return Promise.resolve();
    },

    listSyncStates(serverId?: string): Promise<KnowledgeSyncStateRecord[]> {
      const rows = serverId !== undefined
        ? db.prepare('SELECT data FROM knowledge_sync_state WHERE server_id = ?').all(serverId)
        : db.prepare('SELECT data FROM knowledge_sync_state').all();
      const out: KnowledgeSyncStateRecord[] = [];
      for (const row of rows) {
        const raw = readSqliteData(row);
        if (raw !== null) out.push(JSON.parse(raw) as KnowledgeSyncStateRecord);
      }
      return Promise.resolve(out);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* In-Memory                                                                  */
/* -------------------------------------------------------------------------- */

export function createInMemoryKnowledgeSyncRepository(): KnowledgeSyncRepository {
  const tombstones = new Map<string, TombstoneRecord>();
  const syncStates = new Map<string, KnowledgeSyncStateRecord>();
  const tombKey = (collection: SyncCollection, key: string): string => `${collection}\0${key}`;
  const stateKey = (serverId: string, worldId: string, collection: SyncCollection): string =>
    `${serverId}\0${worldId}\0${collection}`;

  return {
    getTombstone(collection: SyncCollection, key: string): Promise<TombstoneRecord | null> {
      const found = tombstones.get(tombKey(collection, key));
      return Promise.resolve(found ? structuredClone(found) : null);
    },

    listTombstones(collection?: SyncCollection): Promise<TombstoneRecord[]> {
      const out: TombstoneRecord[] = [];
      for (const rec of tombstones.values()) {
        if (collection === undefined || rec.collection === collection) {
          out.push(structuredClone(rec));
        }
      }
      out.sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt));
      return Promise.resolve(out);
    },

    upsertTombstone(record: TombstoneRecord): Promise<void> {
      const k = tombKey(record.collection, record.key);
      const existing = tombstones.get(k);
      if (existing !== undefined && compareTombstones(record, existing) < 0) return Promise.resolve();
      tombstones.set(k, structuredClone(record));
      return Promise.resolve();
    },

    upsertTombstones(records: readonly TombstoneRecord[]): Promise<void> {
      for (const record of records) {
        const k = tombKey(record.collection, record.key);
        const existing = tombstones.get(k);
        if (existing !== undefined && compareTombstones(record, existing) < 0) continue;
        tombstones.set(k, structuredClone(record));
      }
      return Promise.resolve();
    },

    deleteTombstone(collection: SyncCollection, key: string): Promise<boolean> {
      return Promise.resolve(tombstones.delete(tombKey(collection, key)));
    },

    pruneTombstonesOlderThan(cutoffIso: string): Promise<number> {
      const cutoffMs = Date.parse(cutoffIso);
      if (Number.isNaN(cutoffMs)) return Promise.resolve(0);
      let removed = 0;
      for (const [k, rec] of tombstones.entries()) {
        const ms = Date.parse(rec.deletedAt);
        if (!Number.isNaN(ms) && ms < cutoffMs) {
          tombstones.delete(k);
          removed += 1;
        }
      }
      return Promise.resolve(removed);
    },

    getSyncState(
      serverId: string,
      worldId: string,
      collection: SyncCollection,
    ): Promise<KnowledgeSyncStateRecord | null> {
      const found = syncStates.get(stateKey(serverId, worldId, collection));
      return Promise.resolve(found ? structuredClone(found) : null);
    },

    upsertSyncState(state: KnowledgeSyncStateRecord): Promise<void> {
      syncStates.set(stateKey(state.serverId, state.worldId, state.collection), structuredClone(state));
      return Promise.resolve();
    },

    listSyncStates(serverId?: string): Promise<KnowledgeSyncStateRecord[]> {
      const out: KnowledgeSyncStateRecord[] = [];
      for (const state of syncStates.values()) {
        if (serverId === undefined || state.serverId === serverId) {
          out.push(structuredClone(state));
        }
      }
      return Promise.resolve(out);
    },
  };
}
