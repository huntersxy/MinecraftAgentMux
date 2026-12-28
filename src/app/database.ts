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
  pool: PgPool | null;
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
    return { pool, connectionString, appliedMigrations };
  } catch (error: unknown) {
    await pool.end().catch(() => undefined);
    if (!isDatabaseUnavailableError(error)) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(
      `[MinecraftAgentMux] PostgreSQL unavailable (${reason}) — using in-memory repositories (data resets on restart).`,
    );
    return {
      pool: null,
      connectionString,
      appliedMigrations: [],
    };
  }
}

export async function closeDatabase(pool: PgPool): Promise<void> {
  await pool.end();
}
