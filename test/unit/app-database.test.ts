import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_LOCAL_DATABASE_URL, openDatabase, resolveDatabaseUrl } from '../../src/app/database.ts';

function env(values: Record<string, string | undefined>): { get(name: string): string | undefined } {
  return { get: (name: string): string | undefined => values[name] };
}

void test('resolveDatabaseUrl prefers MC_AGENT_DATABASE_URL, then DATABASE_URL, then local default', () => {
  assert.equal(
    resolveDatabaseUrl(env({ MC_AGENT_DATABASE_URL: 'postgresql://a/db', DATABASE_URL: 'postgresql://b/db' })),
    'postgresql://a/db',
  );
  assert.equal(
    resolveDatabaseUrl(env({ MC_AGENT_DATABASE_URL: '  ', DATABASE_URL: 'postgresql://b/db' })),
    'postgresql://b/db',
  );
  assert.equal(resolveDatabaseUrl(env({})), DEFAULT_LOCAL_DATABASE_URL);
});

const integrationUrl = process.env['MC_AGENT_TEST_DATABASE_URL'];
void test(
  'openDatabase connects, applies migrations and closes cleanly',
  { skip: integrationUrl === undefined ? 'MC_AGENT_TEST_DATABASE_URL is not configured' : false },
  async () => {
    if (integrationUrl === undefined) return;
    const db = await openDatabase({ connectionString: integrationUrl });
    try {
      const ping = await db.pool.query<{ ok: number }>('SELECT 1 AS ok');
      assert.equal(ping.rows[0]?.ok, 1);
      assert.ok(Array.isArray(db.appliedMigrations));
    } finally {
      await db.pool.end();
    }
  },
);
