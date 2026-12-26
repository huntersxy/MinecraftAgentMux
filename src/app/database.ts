/**
 * Database bootstrap for the composition root.
 *
 * The repository layer and every domain module only see the `MemoryRepository`
 * port; this module is the single place that resolves the PostgreSQL URL,
 * creates the pool and applies SQL migrations before services start.
 */
import type { EnvPort } from '../ports/platform.ts';
import type { PgPool } from '../runtime/storage/postgres.ts';
import {
  applyPostgresMigrations,
  createMockPostgresPool,
  createPostgresPool,
  DEFAULT_MIGRATIONS_DIR,
} from '../runtime/storage/postgres.ts';

export const DEFAULT_LOCAL_DATABASE_URL = 'postgresql://postgres@127.0.0.1:55432/mcagent';

export interface OpenDatabaseOptions {
  env?: EnvPort;
  migrationsDir?: string;
  connectionString?: string;
  max?: number;
  connectionTimeoutMillis?: number;
}

export interface OpenDatabaseResult {
  pool: PgPool;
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

export async function openDatabase(
  options: OpenDatabaseOptions = {},
): Promise<OpenDatabaseResult> {
  const env = options.env;
  const connectionString = options.connectionString
    ?? (env === undefined ? DEFAULT_LOCAL_DATABASE_URL : resolveDatabaseUrl(env));
  const pool = createPostgresPool({
    connectionString,
    ...(options.max !== undefined ? { max: options.max } : {}),
    ...(options.connectionTimeoutMillis !== undefined
      ? { connectionTimeoutMillis: options.connectionTimeoutMillis }
      : {}),
  });
  try {
    const appliedMigrations = await applyPostgresMigrations(
      pool,
      options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR,
    );
    return { pool, connectionString, appliedMigrations };
  } catch (error: unknown) {
    await pool.end().catch(() => undefined);
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(
      `[MinecraftAgentMux] PostgreSQL unavailable (${reason}) — using in-memory mock pool (data will not persist).`,
    );
    return {
      pool: createMockPostgresPool(),
      connectionString,
      appliedMigrations: [],
    };
  }
}

export async function closeDatabase(pool: PgPool): Promise<void> {
  await pool.end();
}
