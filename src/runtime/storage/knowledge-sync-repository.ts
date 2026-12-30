/**
 * Persistence adapters for `KnowledgeSyncRepository`:
 *  - SQLite (`node:sqlite`, tables created by `createSqliteKnowledgeSyncRepository`)
 *  - In-Memory fallback (process lifetime only)
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  compareTombstones,
  type KnowledgeSyncRepository,
  type KnowledgeSyncStateRecord,
  type SyncCollection,
  type TombstoneRecord,
} from '../../modules/memory/index.ts';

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
