/**
 * Database bootstrap for the composition root.
 *
 * Resolves PostgreSQL first, applies SQL migrations, and when PostgreSQL is
 * unavailable automatically falls back to a local SQLite file (via Node's
 * built-in `node:sqlite`) so memories, atlas data and custom presets still
 * persist across restarts. In-memory repositories are used only if SQLite
 * itself cannot be opened.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { EnvPort } from '../ports/platform.ts';
import type { PgPool } from '../runtime/storage/postgres.ts';
import {
  applyPostgresMigrations,
  createPostgresPool,
  DEFAULT_MIGRATIONS_DIR,
} from '../runtime/storage/postgres.ts';
import {
  defaultSqlitePath,
  openSqliteDatabase,
} from '../runtime/storage/sqlite-repositories.ts';

export const DEFAULT_LOCAL_DATABASE_URL = 'postgresql://postgres@127.0.0.1:55432/mcagent';

export type DatabaseKind = 'postgres' | 'sqlite' | 'memory';

export interface OpenDatabaseOptions {
  env?: EnvPort;
  migrationsDir?: string;
  connectionString?: string;
  sqlitePath?: string;
  max?: number;
  connectionTimeoutMillis?: number;
}

export interface OpenDatabaseResult {
  pool: PgPool | null;
  sqlite?: DatabaseSync | null;
  kind?: DatabaseKind;
  connectionString: string;
  appliedMigrations: string[];
}

export function resolveDatabaseUrl(env: Pick<EnvPort, 'get'>): string {
  const explicit = env.get('MC_AGENT_DATABASE_URL')?.trim();
  if (explicit) return explicit;
  const fallback = env.get('DATABASE_URL')?.trim();
  if (fallback) return fallback;
  return DEFAULT_LOCAL_DATABASE_URL;
}

export function resolveSqlitePath(env?: Pick<EnvPort, 'get'>): string {
  const explicit = env?.get('MC_AGENT_SQLITE_PATH')?.trim();
  if (explicit) return explicit;
  return defaultSqlitePath();
}

const UNAVAILABLE_PG_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  '57P03',
]);

function isDatabaseUnavailableError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && UNAVAILABLE_PG_CODES.has(code)) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /connection terminated|timeout expired|connect econnrefused|server closed the connection/i.test(message);
}

export async function openDatabase(
  options: OpenDatabaseOptions = {},
): Promise<OpenDatabaseResult> {
  const env = options.env;
  const connectionString = options.connectionString
    ?? (env === undefined ? DEFAULT_LOCAL_DATABASE_URL : resolveDatabaseUrl(env));
  const pool = createPostgresPool({
    connectionString,
    ...(options.max !== undefined ? { max: options.max } : {}),
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 3_000,
  });
  try {
    const appliedMigrations = await applyPostgresMigrations(
      pool,
      options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR,
    );
    return { pool, sqlite: null, kind: 'postgres', connectionString, appliedMigrations };
  } catch (error: unknown) {
    await pool.end().catch(() => undefined);
    if (!isDatabaseUnavailableError(error)) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    const sqlitePath = options.sqlitePath ?? resolveSqlitePath(env);
    try {
      const sqlite = openSqliteDatabase(sqlitePath);
      console.warn(
        `[MinecraftAgentMux] PostgreSQL unavailable (${reason}) — falling back to SQLite (${sqlitePath}).`,
      );
      return {
        pool: null,
        sqlite,
        kind: 'sqlite',
        connectionString: `sqlite:${sqlitePath}`,
        appliedMigrations: [],
      };
    } catch (sqliteError: unknown) {
      const sqliteReason = sqliteError instanceof Error ? sqliteError.message : String(sqliteError);
      console.warn(
        `[MinecraftAgentMux] PostgreSQL unavailable (${reason}) and SQLite failed (${sqliteReason}) — using in-memory repositories.`,
      );
      return {
        pool: null,
        sqlite: null,
        kind: 'memory',
        connectionString,
        appliedMigrations: [],
      };
    }
  }
}

export async function closeDatabase(pool: PgPool): Promise<void> {
  await pool.end();
}
