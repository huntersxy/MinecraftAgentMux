import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResultRow } from 'pg';

import type { PgQueryResult, SqlQueryable } from '../../src/runtime/storage/postgres.ts';
import { applyPostgresMigrations, createPostgresPool } from '../../src/runtime/storage/postgres.ts';

function result<T extends QueryResultRow>(rows: T[], rowCount = rows.length): PgQueryResult<T> {
  return { rows, rowCount, command: 'SELECT', oid: 0, fields: [] };
}

void test('postgres migration runner records applied files and skips them on rerun', async () => {
  const applied = new Set<string>();
  const statements: string[] = [];
  const fake: SqlQueryable = {
    query: <T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<PgQueryResult<T>> => {
      statements.push(text);
      if (text.includes('SELECT name FROM mca_schema_migrations')) {
        return Promise.resolve(result([...applied].map((name) => ({ name })) as unknown as T[]));
      }
      if (text.startsWith('INSERT INTO mca_schema_migrations')) {
        const [name] = values ?? [];
        if (typeof name === 'string') applied.add(name);
      }
      return Promise.resolve(result<T>([]));
    },
  };

  const first = await applyPostgresMigrations(fake);
  assert.ok(first.includes('001_memory_schema.sql'));
  assert.ok(statements.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS memory_world_entries')));
  const countAfterFirst = statements.length;
  const second = await applyPostgresMigrations(fake);
  assert.deepEqual(second, []);
  assert.equal(statements.slice(countAfterFirst).includes('CREATE TABLE IF NOT EXISTS memory_world_entries'), false);
});

const integrationUrl = process.env['MC_AGENT_TEST_DATABASE_URL'];
void test(
  'postgres memory schema round-trips scoped rows and vectors against a real server',
  { skip: integrationUrl === undefined ? 'MC_AGENT_TEST_DATABASE_URL is not configured' : false },
  async () => {
    assert.ok(integrationUrl);
    const pool = createPostgresPool({ connectionString: integrationUrl });
    try {
      await applyPostgresMigrations(pool);
      const suffix = String(Date.now());
      const scope = `test-${suffix}|overworld`;
      await pool.query(
        `INSERT INTO memory_world_entries (scope_key, entry_key, id, server_key, dimension, category, value, pos_x, pos_y, pos_z)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
        [scope, 'home', `mem-${suffix}`, `test-${suffix}`, 'overworld', 'base', JSON.stringify({ door: 'west' }), 10, 64, -2],
      );
      const world = await pool.query<{ entry_key: string; value: { door: string }; pos_y: number }>(
        'SELECT entry_key, value, pos_y FROM memory_world_entries WHERE scope_key = $1',
        [scope],
      );
      const worldRow = world.rows[0];
      assert.ok(worldRow);
      assert.equal(worldRow.value.door, 'west');
      assert.equal(worldRow.pos_y, 64);

      const docId = `doc:${suffix}`;
      await pool.query(
        'INSERT INTO memory_rag_vectors (doc_id, text_hash, model, vector) VALUES ($1, $2, $3, $4)',
        [docId, 'abc', 'text-embedding-3-small', [0.5, 0.25, -0.25]],
      );
      const vectors = await pool.query<{ vector: number[] }>('SELECT vector FROM memory_rag_vectors WHERE doc_id = $1', [docId]);
      const vectorRow = vectors.rows[0];
      assert.ok(vectorRow);
      assert.deepEqual(vectorRow.vector, [0.5, 0.25, -0.25]);

      await pool.query('DELETE FROM memory_world_entries WHERE scope_key = $1', [scope]);
      await pool.query('DELETE FROM memory_rag_vectors WHERE doc_id = $1', [docId]);
    } finally {
      await pool.end();
    }
  },
);
