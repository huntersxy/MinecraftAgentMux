/**
 * PostgreSQL runtime adapter primitives.
 *
 * Domain modules never import `pg` or build SQL; repository implementations in
 * `src/runtime/storage/**` map domain port calls onto these helpers.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export type PgPool = pg.Pool;
export type PgPoolClient = pg.PoolClient;
export type PgQueryResult<T extends pg.QueryResultRow = pg.QueryResultRow> = pg.QueryResult<T>;
export type PgPoolConfig = pg.PoolConfig;

export interface SqlQueryable {
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<PgQueryResult<T>>;
}

export interface PostgresConnectionOptions {
  connectionString: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  applicationName?: string;
}

export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../../../migrations/postgres', import.meta.url));

export function createPostgresPool(options: PostgresConnectionOptions): PgPool {
  const config: PgPoolConfig = {
    connectionString: options.connectionString,
    max: options.max ?? 10,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    application_name: options.applicationName ?? 'minecraft-agent-mux',
  };
  return new pg.Pool(config);
}

/**
 * Applies every `*.sql` migration in lexical order once, tracked in
 * `mca_schema_migrations`. Safe to call on every process start.
 */
export async function applyPostgresMigrations(
  pool: SqlQueryable & { connect?: () => Promise<PgPoolClient> },
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mca_schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const files = readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort();
  const appliedRows = await pool.query<{ name: string }>('SELECT name FROM mca_schema_migrations');
  const applied = new Set(appliedRows.rows.map((row) => row.name));
  const newlyApplied: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(path.join(migrationsDir, file), 'utf8');
    if (typeof pool.connect === 'function') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO mca_schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [file]);
        await client.query('COMMIT');
      } catch (error: unknown) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    } else {
      await pool.query('BEGIN');
      try {
        await pool.query(sql);
        await pool.query('INSERT INTO mca_schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [file]);
        await pool.query('COMMIT');
      } catch (error: unknown) {
        await pool.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }
    newlyApplied.push(file);
  }
  return newlyApplied;
}

/**
 * Creates a no-op in-memory `PgPool` double used when no PostgreSQL instance
 * is reachable (e.g. stateless preview environments). Reads return empty result
 * sets and writes succeed without persisting data.
 */
export function createMockPostgresPool(): PgPool {
  const emptyResult = <T extends pg.QueryResultRow>(): pg.QueryResult<T> => ({
    rows: [],
    rowCount: 0,
    command: '',
    oid: 0,
    fields: [],
  });
  const query = <T extends pg.QueryResultRow = pg.QueryResultRow>(): Promise<pg.QueryResult<T>> =>
    Promise.resolve(emptyResult<T>());
  const mockClient = {
    query,
    release: (): void => undefined,
  };
  return {
    query,
    connect: (): Promise<typeof mockClient> => Promise.resolve(mockClient),
    end: (): Promise<void> => Promise.resolve(),
  } as unknown as PgPool;
}

export async function closePostgresPool(pool: PgPool): Promise<void> {
  await pool.end();
}

