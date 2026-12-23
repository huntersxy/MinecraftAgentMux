import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';

import {
  scopeKey as toScopeKey,
  type CandidateRecord,
  type ChestRecord,
  type EpisodeRecord,
  type ExperienceRecord,
  type HazardRecord,
  type IncidentRecord,
  type MemoryRepository,
  type MemoryScope,
  type RagVectorRecord,
  type WorldEntryRecord,
} from '../../src/modules/memory/index.ts';
import { createPostgresMemoryRepository } from '../../src/runtime/storage/postgres-memory-repository.ts';
import {
  applyPostgresMigrations,
  createPostgresPool,
  type PgQueryResult,
  type SqlQueryable,
} from '../../src/runtime/storage/postgres.ts';

/* -------------------------------------------------------------------------- */
/* Pure unit tests (no PostgreSQL required)                                   */
/* -------------------------------------------------------------------------- */

interface QueryCall {
  text: string;
  values: unknown[] | undefined;
}

interface FakeResult {
  rows: unknown[];
  rowCount?: number | null;
}

function fakePool(handler: (text: string, values: unknown[] | undefined) => FakeResult): { pool: SqlQueryable; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  const pool: SqlQueryable = {
    query: <T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<PgQueryResult<T>> => {
      calls.push({ text, values });
      const result = handler(text, values);
      return Promise.resolve({
        rows: result.rows as unknown as T[],
        rowCount: result.rowCount ?? result.rows.length,
        command: 'SELECT',
        oid: 0,
        fields: [],
      });
    },
  };
  return { pool, calls };
}

void test('memory repository skips SQL for empty batches and pings with SELECT 1', async () => {
  const { pool, calls } = fakePool(() => ({ rows: [] }));
  const repo = createPostgresMemoryRepository(pool);
  await repo.upsertWorldEntries([]);
  await repo.insertEpisodes([]);
  await repo.saveVectors('embed-test', []);
  assert.equal(await repo.deleteWorldEntries('scope|overworld', []), 0);
  assert.equal(await repo.deleteExperiences([]), 0);
  assert.equal(await repo.deleteHazards([]), 0);
  assert.equal(await repo.deleteCandidates([]), 0);
  assert.equal(calls.length, 0);
  await repo.ping();
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.text, 'SELECT 1 AS ok');
});

void test('memory repository parses string-encoded vectors and timestamp columns', async () => {
  const updatedAt = new Date('2026-05-06T07:08:09.000Z');
  const { pool } = fakePool((text) => {
    assert.match(text, /FROM memory_rag_vectors/);
    return {
      rows: [
        { doc_id: 'doc:a', text_hash: 'h1', model: 'm', vector: '{0.5,0.25,-0.25}', updated_at: updatedAt },
        { doc_id: 'doc:b', text_hash: 'h2', model: 'm', vector: '[1,0.5]', updated_at: null },
        { doc_id: 'doc:c', text_hash: 'h3', model: 'm', vector: [2, 4], updated_at: '2026-05-06T07:08:09.000Z' },
      ],
    };
  });
  const repo = createPostgresMemoryRepository(pool);
  const rows = await repo.loadVectors('m');
  assert.deepEqual(rows, [
    { docId: 'doc:a', hash: 'h1', vector: [0.5, 0.25, -0.25], model: 'm', updatedAt: '2026-05-06T07:08:09.000Z' },
    { docId: 'doc:b', hash: 'h2', vector: [1, 0.5], model: 'm', updatedAt: null },
    { docId: 'doc:c', hash: 'h3', vector: [2, 4], model: 'm', updatedAt: '2026-05-06T07:08:09.000Z' },
  ]);
});

/* -------------------------------------------------------------------------- */
/* PostgreSQL integration tests                                               */
/* -------------------------------------------------------------------------- */

const integrationUrl = process.env['MC_AGENT_TEST_DATABASE_URL'];
const integrationOptions = {
  skip: integrationUrl === undefined ? 'MC_AGENT_TEST_DATABASE_URL is not configured' : false,
  timeout: 30_000,
};

interface IntegrationContext {
  pool: SqlQueryable;
  repo: MemoryRepository;
  suffix: string;
}

async function withIntegrationRepo(run: (ctx: IntegrationContext) => Promise<void>): Promise<void> {
  assert.ok(integrationUrl, 'MC_AGENT_TEST_DATABASE_URL must be configured');
  const pool = createPostgresPool({ connectionString: integrationUrl, max: 2 });
  try {
    await applyPostgresMigrations(pool);
    await run({ pool, repo: createPostgresMemoryRepository(pool), suffix: randomUUID().slice(0, 8) });
  } finally {
    await pool.end();
  }
}

async function cleanupScope(pool: SqlQueryable, scopeKey: string): Promise<void> {
  const tables = [
    'memory_world_entries',
    'memory_episodes',
    'memory_experiences',
    'memory_incidents',
    'memory_hazards',
    'memory_candidates',
    'memory_chests',
  ];
  for (const table of tables) {
    await pool.query(`DELETE FROM ${table} WHERE scope_key = $1`, [scopeKey]);
  }
}

void test('postgres memory repository round-trips, trims and expires world entries', integrationOptions, async () => {
  await withIntegrationRepo(async ({ pool, repo, suffix }) => {
    const scope: MemoryScope = { serverKey: `repo-world-${suffix}`, dimension: 'overworld', worldId: `save-${suffix}` };
    const key = toScopeKey(scope);
    try {
      const newest: WorldEntryRecord = {
        id: `mem-${suffix}-newest`, key: 'newest', scope, category: 'base',
        value: { name: 'base', nested: { level: 2 } },
        note: 'newest entry', pos: { x: 10.5, y: 64, z: -3 },
        createdAt: '2099-01-01T01:00:05.000Z', updatedAt: '2099-01-01T01:00:05.000Z',
      };
      const expired: WorldEntryRecord = {
        id: `mem-${suffix}-expired`, key: 'expired', scope, category: 'base', value: { kind: 'expired' },
        expiresAt: '2000-01-01T00:00:00.000Z',
        createdAt: '2099-01-01T01:00:04.000Z', updatedAt: '2099-01-01T01:00:04.000Z',
      };
      const older: WorldEntryRecord = {
        id: `mem-${suffix}-older`, key: 'older', scope, category: 'base', value: 42,
        createdAt: '2099-01-01T01:00:02.000Z', updatedAt: '2099-01-01T01:00:02.000Z',
      };
      const oldest: WorldEntryRecord = {
        id: `mem-${suffix}-oldest`, key: 'oldest', scope, category: 'general', value: ['a', 'b'],
        createdAt: '2099-01-01T01:00:01.000Z', updatedAt: '2099-01-01T01:00:01.000Z',
      };
      await repo.upsertWorldEntries([newest, expired, older, oldest]);
      let listed = await repo.listWorldEntries(key);
      assert.deepEqual(listed, [newest, expired, older, oldest]);
      assert.equal('note' in (listed[3] ?? {}), false);
      assert.equal('pos' in (listed[3] ?? {}), false);
      assert.equal('expiresAt' in (listed[3] ?? {}), false);

      const revisedOlder: WorldEntryRecord = {
        id: older.id, key: 'older', scope, category: 'base', value: { revision: 2 },
        note: 'revised', createdAt: older.createdAt, updatedAt: '2099-01-01T01:00:06.000Z',
      };
      await repo.upsertWorldEntry(revisedOlder);
      listed = await repo.listWorldEntries(key);
      assert.deepEqual(listed.map((entry) => entry.key), ['older', 'newest', 'expired', 'oldest']);
      assert.deepEqual(listed[0], revisedOlder);

      assert.equal(await repo.deleteWorldEntries(key, ['oldest']), 1);
      assert.equal(await repo.deleteWorldEntries(key, []), 0);
      assert.equal(await repo.deleteWorldEntries(key, ['missing']), 0);
      listed = await repo.listWorldEntries(key);
      assert.deepEqual(listed.map((entry) => entry.key), ['older', 'newest', 'expired']);

      const removedExpired = await repo.deleteExpiredWorldEntries(new Date().toISOString());
      assert.ok(removedExpired >= 1);
      listed = await repo.listWorldEntries(key);
      assert.deepEqual(listed.map((entry) => entry.key), ['older', 'newest']);

      const middle: WorldEntryRecord = {
        id: `mem-${suffix}-middle`, key: 'middle', scope, category: 'base', value: { middle: true },
        createdAt: '2099-01-01T01:00:03.000Z', updatedAt: '2099-01-01T01:00:03.000Z',
      };
      await repo.upsertWorldEntry(middle);
      await repo.trimWorldEntries(2);
      listed = await repo.listWorldEntries(key);
      assert.deepEqual(listed, [revisedOlder, newest]);
    } finally {
      await cleanupScope(pool, key);
    }
  });
});

void test('postgres memory repository inserts, filters, clears and trims episodes', integrationOptions, async () => {
  await withIntegrationRepo(async ({ pool, repo, suffix }) => {
    const scope: MemoryScope = { serverKey: `repo-episodes-${suffix}`, dimension: 'the_nether', worldId: `save-${suffix}` };
    const key = toScopeKey(scope);
    const expId = `exp-${suffix}`;
    try {
      const base: EpisodeRecord = {
        id: `ep-${suffix}-1`, at: '2026-01-01T00:00:02.000Z', scope, kind: 'report', source: 'unit',
        experienceId: expId, task: 'gather wood', tool: 'goto', target: 'oak_log', strategy: 'walk',
        taskId: 'task-shared', outcome: 'success', reason: 'ok', backend: 'mineflayer', directiveId: 'd-1',
        extraField: 'kept',
      };
      const second: EpisodeRecord = {
        id: `ep-${suffix}-2`, at: '2026-01-01T00:00:01.000Z', scope, kind: 'report',
        tool: 'mine', outcome: 'failure', jobId: 'task-shared',
      };
      const third: EpisodeRecord = {
        id: `ep-${suffix}-3`, at: '2026-01-01T00:00:03.000Z', scope, kind: 'report',
        tool: 'craft', outcome: 'success', taskId: 'task-other', stepId: 'step-9',
      };
      assert.equal(await repo.hasEpisode(base.id), false);
      await repo.insertEpisodes([base, second, third]);
      await repo.insertEpisodes([base]);
      await repo.insertEpisodes([]);
      assert.equal(await repo.hasEpisode(base.id), true);
      assert.equal(await repo.hasEpisode(`missing-${suffix}`), false);

      const all = await repo.listEpisodes({ scopeKey: key });
      assert.deepEqual(all, [second, base, third]);
      assert.equal('target' in (all[0] ?? {}), false);
      assert.equal('jobId' in (all[1] ?? {}), false);

      assert.deepEqual(
        (await repo.listEpisodes({ scopeKey: key, tool: 'mine' })).map((entry) => entry.id),
        [second.id],
      );
      assert.deepEqual(
        (await repo.listEpisodes({ scopeKey: key, target: 'oak_log', outcome: 'success', strategy: 'walk' })).map((entry) => entry.id),
        [base.id],
      );
      assert.deepEqual(
        (await repo.listEpisodes({ scopeKey: key, experienceId: expId })).map((entry) => entry.id),
        [base.id],
      );
      assert.deepEqual(
        (await repo.listEpisodes({ scopeKey: key, outcome: 'failure' })).map((entry) => entry.id),
        [second.id],
      );
      assert.deepEqual(
        (await repo.listEpisodes({ scopeKey: key, taskId: 'task-shared' })).map((entry) => entry.id),
        [second.id, base.id],
      );
      assert.deepEqual(
        (await repo.listEpisodes({ scopeKey: key, taskId: 'step-9' })).map((entry) => entry.id),
        [third.id],
      );
      assert.deepEqual(await repo.listEpisodes({ scopeKey: 'other|overworld' }), []);

      const trimEntries: EpisodeRecord[] = [
        { id: `ep-${suffix}-t1`, at: '2099-01-01T00:00:01.000Z', scope, tool: 'trim' },
        { id: `ep-${suffix}-t2`, at: '2099-01-01T00:00:03.000Z', scope, tool: 'trim' },
        { id: `ep-${suffix}-t3`, at: '2099-01-01T00:00:02.000Z', scope, tool: 'trim' },
      ];
      await repo.insertEpisodes(trimEntries);
      await repo.trimEpisodes(2);
      const trimmed = await repo.listEpisodes({ scopeKey: key });
      assert.deepEqual(trimmed.map((entry) => entry.id), [`ep-${suffix}-t3`, `ep-${suffix}-t2`]);
      assert.equal(await repo.hasEpisode(base.id), false);

      assert.equal(await repo.clearEpisodes(key), 2);
      assert.equal(await repo.clearEpisodes(key), 0);
      assert.deepEqual(await repo.listEpisodes({ scopeKey: key }), []);
    } finally {
      await cleanupScope(pool, key);
    }
  });
});

void test('postgres memory repository upserts experiences with embeddings and trims them', integrationOptions, async () => {
  await withIntegrationRepo(async ({ pool, repo, suffix }) => {
    const scope: MemoryScope = { serverKey: `repo-exp-${suffix}`, dimension: 'overworld' };
    const key = toScopeKey(scope);
    try {
      const full: ExperienceRecord = {
        id: `exp-${suffix}-full`, scope, dedupeKey: 'gather wood', task: 'gather wood',
        summary: 'walk to trees and mine', outcome: 'success', status: 'completed',
        source: 'worker_report', directiveId: 'dir-1',
        lessons: ['bring axe', 'avoid cliffs'], tags: ['wood', 'gather'], tools: ['goto', 'mine'],
        performance: { tool: 'mine', target: 'oak_log', attempts: 2, successes: 2, customMetric: 42 },
        embedding: [0.5, 0.25, -0.125, 0], embeddingModel: 'test-embed',
        attempts: 2, reuseCount: 3,
        createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:01.000Z',
        extraField: 'kept',
      };
      await repo.upsertExperience(full);
      assert.deepEqual(await repo.getExperience(full.id), full);
      assert.deepEqual(await repo.listExperiences(key), [full]);

      const updated: ExperienceRecord = {
        id: full.id, scope, task: 'gather wood', summary: 'updated summary', outcome: 'failure',
        status: 'failed', source: 'manual', lessons: [], tags: ['wood'], tools: [],
        attempts: 3, reuseCount: 4, updatedAt: '2026-02-01T00:00:05.000Z',
      };
      await repo.upsertExperience(updated);
      assert.deepEqual(await repo.getExperience(full.id), updated);

      const minimal: ExperienceRecord = { id: `exp-${suffix}-min`, scope };
      await repo.upsertExperience(minimal);
      assert.deepEqual(await repo.getExperience(minimal.id), {
        id: minimal.id, scope, lessons: [], tags: [], tools: [], attempts: 0, reuseCount: 0,
      });
      assert.equal(await repo.getExperience(`missing-${suffix}`), null);
      assert.equal(await repo.deleteExperiences([]), 0);
      assert.equal(await repo.deleteExperiences([minimal.id]), 1);
      assert.equal(await repo.getExperience(minimal.id), null);

      const trimEntries: ExperienceRecord[] = [
        { id: `exp-${suffix}-t1`, scope, updatedAt: '2099-01-01T00:00:01.000Z' },
        { id: `exp-${suffix}-t2`, scope, updatedAt: '2099-01-01T00:00:02.000Z' },
        { id: `exp-${suffix}-t3`, scope, updatedAt: '2099-01-01T00:00:03.000Z' },
      ];
      for (const entry of trimEntries) {
        await repo.upsertExperience(entry);
      }
      await repo.trimExperiences(2);
      const remaining = await repo.listExperiences(key);
      assert.deepEqual(remaining.map((entry) => entry.id), [`exp-${suffix}-t3`, `exp-${suffix}-t2`]);
      assert.equal(await repo.getExperience(full.id), null);
      assert.equal(await repo.deleteExperiences(remaining.map((entry) => entry.id)), 2);
      assert.deepEqual(await repo.listExperiences(key), []);
    } finally {
      await cleanupScope(pool, key);
    }
  });
});

void test('postgres memory repository persists incidents, hazards and candidates', integrationOptions, async () => {
  await withIntegrationRepo(async ({ pool, repo, suffix }) => {
    const scope: MemoryScope = { serverKey: `repo-risk-${suffix}`, dimension: 'overworld', worldId: `save-${suffix}` };
    const key = toScopeKey(scope);
    try {
      const incident: IncidentRecord = {
        id: `incident-${suffix}-1`, at: '2026-03-01T00:00:01.000Z', scope,
        type: 'death', sourceName: 'lava', sourceKind: 'environment', confidence: 0.9,
        sourceId: 42, position: { x: 1.5, y: 64, z: -2.5 }, damage: 4, health: 10,
        evidence: 'bot burned to death', details: { danger: true, nested: { reason: 'lava' } },
        extraField: 'kept',
      };
      const incident2: IncidentRecord = {
        id: `incident-${suffix}-2`, at: '2026-03-01T00:00:02.000Z', scope,
        type: 'damage', sourceName: 'zombie', sourceKind: 'entity', confidence: 0.75,
      };
      await repo.insertIncident(incident);
      await repo.insertIncident(incident2);
      await repo.insertIncident(incident);
      let incidents = await repo.listIncidents(key);
      assert.deepEqual(incidents, [incident2, { ...incident, sourceId: '42' }]);
      assert.equal('sourceId' in (incidents[0] ?? {}), false);
      assert.equal('position' in (incidents[0] ?? {}), false);
      assert.equal('damage' in (incidents[0] ?? {}), false);
      assert.equal('details' in (incidents[0] ?? {}), false);

      const trimIncidentEntries: IncidentRecord[] = [
        {
          id: `incident-${suffix}-t1`, at: '2099-01-01T00:00:01.000Z', scope,
          type: 'death', sourceName: 'lava', sourceKind: 'environment', confidence: 0.9,
        },
        {
          id: `incident-${suffix}-t2`, at: '2099-01-01T00:00:02.000Z', scope,
          type: 'death', sourceName: 'lava', sourceKind: 'environment', confidence: 0.9,
        },
        {
          id: `incident-${suffix}-t3`, at: '2099-01-01T00:00:03.000Z', scope,
          type: 'death', sourceName: 'lava', sourceKind: 'environment', confidence: 0.9,
        },
      ];
      for (const entry of trimIncidentEntries) {
        await repo.insertIncident(entry);
      }
      await repo.trimIncidents(2);
      incidents = await repo.listIncidents(key);
      assert.deepEqual(incidents.map((entry) => entry.id), [`incident-${suffix}-t3`, `incident-${suffix}-t2`]);

      const hazard: HazardRecord = {
        key: `hazard-${suffix}-1`, scope, position: { x: 1.5, y: 64, z: -2.5 },
        sourceName: 'lava', sourceKind: 'environment', type: 'death', confidence: 0.9,
        count: 1, firstAt: '2026-03-01T00:00:01.000Z', lastAt: '2026-03-01T00:00:01.000Z',
        radius: 1.25, extraField: 'kept',
      };
      await repo.upsertHazard(hazard);
      assert.deepEqual(await repo.listHazards(key), [hazard]);
      const hazardUpdated: HazardRecord = {
        ...hazard, count: 2, confidence: 0.95, lastAt: '2026-03-01T00:05:00.000Z', radius: 2.5,
      };
      await repo.upsertHazard(hazardUpdated);
      assert.deepEqual(await repo.listHazards(key), [hazardUpdated]);

      const trimHazards: HazardRecord[] = [1, 2, 3].map((n): HazardRecord => ({
        key: `hazard-${suffix}-t${n}`, scope, position: { x: n, y: 64, z: 0 },
        sourceName: 'lava', sourceKind: 'environment', type: 'death', confidence: 0.9,
        count: 1, firstAt: '2099-01-01T00:00:00.000Z', lastAt: `2099-01-01T00:00:0${n}.000Z`, radius: 1.25,
      }));
      for (const entry of trimHazards) {
        await repo.upsertHazard(entry);
      }
      await repo.trimHazards(2);
      const hazards = await repo.listHazards(key);
      assert.deepEqual(
        hazards.map((entry) => entry.key),
        [`hazard-${suffix}-t3`, `hazard-${suffix}-t2`],
      );
      assert.equal(await repo.deleteHazards([]), 0);
      assert.equal(await repo.deleteHazards(hazards.map((entry) => entry.key)), 2);
      assert.deepEqual(await repo.listHazards(key), []);

      const candidate: CandidateRecord = {
        key: `candidate-${suffix}-1`, scope, position: { x: 2, y: 63, z: -1 }, blockName: 'magma_block',
        contactLikely: true, confidence: 0.2, observations: 1,
        firstAt: '2026-03-01T00:00:01.000Z', lastAt: '2026-03-01T00:00:01.000Z',
        stateId: 7, boundingBox: 'block', solid: true, properties: { axis: 'y' },
        sourceName: 'magma_block', sourceKind: 'environment', type: 'contact_damage',
        extraField: 'kept',
      };
      await repo.upsertCandidate(candidate);
      assert.deepEqual(await repo.listCandidates(key), [candidate]);
      const candidateUpdated: CandidateRecord = {
        ...candidate, contactLikely: false, confidence: 0.32, observations: 2,
        lastAt: '2026-03-01T00:01:00.000Z',
      };
      await repo.upsertCandidate(candidateUpdated);
      assert.deepEqual(await repo.listCandidates(key), [candidateUpdated]);

      const trimCandidates: CandidateRecord[] = [1, 2, 3].map((n): CandidateRecord => ({
        key: `candidate-${suffix}-t${n}`, scope, position: { x: n, y: 63, z: 0 }, blockName: 'magma_block',
        contactLikely: true, confidence: 0.2, observations: 1,
        firstAt: '2099-01-01T00:00:00.000Z', lastAt: `2099-01-01T00:00:0${n}.000Z`,
      }));
      for (const entry of trimCandidates) {
        await repo.upsertCandidate(entry);
      }
      await repo.trimCandidates(2);
      const candidates = await repo.listCandidates(key);
      assert.deepEqual(
        candidates.map((entry) => entry.key),
        [`candidate-${suffix}-t3`, `candidate-${suffix}-t2`],
      );
      assert.equal(await repo.deleteCandidates([]), 0);
      assert.equal(await repo.deleteCandidates(candidates.map((entry) => entry.key)), 2);
      assert.deepEqual(await repo.listCandidates(key), []);
    } finally {
      await cleanupScope(pool, key);
    }
  });
});

void test('postgres memory repository persists chests and RAG vectors', integrationOptions, async () => {
  await withIntegrationRepo(async ({ pool, repo, suffix }) => {
    const scope: MemoryScope = { serverKey: `repo-chest-${suffix}`, dimension: 'overworld', worldId: `save-${suffix}` };
    const key = toScopeKey(scope);
    const model = `embed-${suffix}`;
    const otherModel = `embed-other-${suffix}`;
    const docA = `doc:${suffix}:a`;
    const docB = `doc:${suffix}:b`;
    const docC = `doc:${suffix}:c`;
    const docD = `doc:${suffix}:d`;
    const docOther = `doc:${suffix}:other`;
    try {
      const chest: ChestRecord = {
        scope, pos: { x: 10.7, y: 64.2, z: -3.9 }, block: 'chest', title: 'Base storage',
        items: [
          { slot: 0, name: 'oak_log', count: 16, displayName: 'Oak Log' },
          { slot: null, name: 'torch', count: 32 },
        ],
        counts: { oak_log: 16, torch: 32 }, totalItems: 48,
        lastInspectedAt: '2026-04-01T00:00:00.000Z', extraField: 'kept',
      };
      const posKey = '10,64,-4';
      await repo.upsertChest(key, chest);
      assert.deepEqual(await repo.getChest(key, posKey), chest);
      assert.equal(await repo.getChest(key, '0,0,0'), null);
      assert.equal(await repo.getChest('other|overworld', posKey), null);

      const chest2: ChestRecord = {
        ...chest, pos: { x: 20, y: 64, z: 4 }, title: null, items: [], counts: {},
        totalItems: 0, lastInspectedAt: '2026-04-01T00:01:00.000Z',
      };
      await repo.upsertChest(key, chest2);
      assert.deepEqual(await repo.listChests(key), [chest2, chest]);
      const allChests = await repo.listAllChests();
      assert.deepEqual(
        allChests.filter((entry) => toScopeKey(entry.scope) === key).map((entry) => entry.pos),
        [chest2.pos, chest.pos],
      );
      assert.ok(allChests.some((entry) => entry.title === 'Base storage'));

      const chestUpdated: ChestRecord = {
        ...chest, title: 'Renamed', totalItems: 64, lastInspectedAt: '2026-04-01T00:02:00.000Z',
      };
      await repo.upsertChest(key, chestUpdated);
      assert.deepEqual(await repo.getChest(key, posKey), chestUpdated);
      assert.equal((await repo.listChests(key)).length, 2);
      assert.equal(await repo.deleteChest(key, posKey), true);
      assert.equal(await repo.deleteChest(key, posKey), false);
      assert.deepEqual(await repo.listChests(key), [chest2]);

      await repo.saveVectors(model, []);
      const initialVectors: RagVectorRecord[] = [
        { docId: docA, hash: 'hash-a', vector: [0.5, -0.25, 0.125], model, updatedAt: '2026-05-01T00:00:01.000Z' },
        { docId: docB, hash: 'hash-b', vector: [1, 0, 0], model },
      ];
      await repo.saveVectors(model, initialVectors);
      let vectors = await repo.loadVectors(model);
      assert.deepEqual(vectors.find((entry) => entry.docId === docA), {
        docId: docA, hash: 'hash-a', vector: [0.5, -0.25, 0.125], model, updatedAt: '2026-05-01T00:00:01.000Z',
      });
      const vectorB = vectors.find((entry) => entry.docId === docB);
      assert.ok(vectorB);
      assert.deepEqual(vectorB.vector, [1, 0, 0]);
      assert.equal(vectorB.hash, 'hash-b');
      assert.equal(vectorB.model, model);
      assert.equal(typeof vectorB.updatedAt, 'string');

      await repo.saveVectors(model, [
        { docId: docA, hash: 'hash-a2', vector: [0.9, 0.1, 0], model, updatedAt: '2026-05-01T00:00:05.000Z' },
      ]);
      vectors = await repo.loadVectors(model);
      assert.deepEqual(vectors.find((entry) => entry.docId === docA), {
        docId: docA, hash: 'hash-a2', vector: [0.9, 0.1, 0], model, updatedAt: '2026-05-01T00:00:05.000Z',
      });

      await repo.saveVectors(model, [
        { docId: docC, hash: 'hash-c', vector: [0.1, 0.2], model, updatedAt: '2099-01-01T00:00:01.000Z' },
        { docId: docD, hash: 'hash-d', vector: [0.3, 0.4], model, updatedAt: '2099-01-01T00:00:03.000Z' },
      ]);
      await repo.saveVectors(otherModel, [
        { docId: docOther, hash: 'hash-other', vector: [0.6, 0.8], model: otherModel, updatedAt: '2099-01-01T00:00:02.000Z' },
      ]);
      await repo.trimVectors(model, 2);
      vectors = await repo.loadVectors(model);
      assert.deepEqual(vectors.map((entry) => entry.docId), [docD, docC]);
      assert.deepEqual(await repo.loadVectors(otherModel), [{
        docId: docOther, hash: 'hash-other', vector: [0.6, 0.8], model: otherModel, updatedAt: '2099-01-01T00:00:02.000Z',
      }]);
    } finally {
      await cleanupScope(pool, key);
      await pool.query(
        'DELETE FROM memory_rag_vectors WHERE doc_id = ANY($1::text[])',
        [[docA, docB, docC, docD, docOther]],
      );
    }
  });
});
