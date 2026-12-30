/**
 * Database bootstrap for the composition root.
 *
 * Opens a local SQLite database file (via Node's built-in `node:sqlite`) so
 * memories, atlas data, knowledge sync state and custom presets persist across
 * restarts with zero external daemon. In-memory repositories are used only if
 * SQLite itself cannot be opened.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { EnvPort } from '../ports/platform.ts';
import {
  defaultSqlitePath,
  openSqliteDatabase,
} from '../runtime/storage/sqlite-repositories.ts';

export type DatabaseKind = 'sqlite' | 'memory';

export interface OpenDatabaseOptions {
  env?: EnvPort;
  sqlitePath?: string;
}

export interface OpenDatabaseResult {
  sqlite: DatabaseSync | null;
  kind: DatabaseKind;
  connectionString: string;
}

export function resolveSqlitePath(env?: Pick<EnvPort, 'get'>): string {
  const explicit = env?.get('MC_AGENT_SQLITE_PATH')?.trim();
  if (explicit) return explicit;
  return defaultSqlitePath();
}

export function openDatabase(
  options: OpenDatabaseOptions = {},
): Promise<OpenDatabaseResult> {
  const sqlitePath = options.sqlitePath ?? resolveSqlitePath(options.env);
  try {
    const sqlite = openSqliteDatabase(sqlitePath);
    return Promise.resolve({
      sqlite,
      kind: 'sqlite',
      connectionString: `sqlite:${sqlitePath}`,
    });
  } catch (sqliteError: unknown) {
    const sqliteReason = sqliteError instanceof Error ? sqliteError.message : String(sqliteError);
    console.warn(
      `[MinecraftAgentMux] SQLite failed (${sqliteReason}) — using in-memory repositories.`,
    );
    return Promise.resolve({
      sqlite: null,
      kind: 'memory',
      connectionString: 'memory:',
    });
  }
}

export function closeDatabase(sqlite: DatabaseSync | null): Promise<void> {
  if (sqlite !== null) sqlite.close();
  return Promise.resolve();
}
