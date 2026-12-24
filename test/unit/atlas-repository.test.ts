import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';

import {
  atlasEpochMsFromIso,
  atlasHotspotFromPlace,
  atlasHotspotToMapHotspot,
  atlasIsoFromEpochMs,
  containerPositionKey,
  perceptionScopeKey,
  type AtlasCellRecord,
  type AtlasCoverageRecord,
  type AtlasHotspotRecord,
  type AtlasRepository,
  type ContainerItemIndexRecord,
  type PerceivedPlace,
} from '../../src/modules/perception/index.ts';
import { createPostgresAtlasRepository } from '../../src/runtime/storage/postgres-atlas-repository.ts';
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

function fakePool(
  handler: (text: string, values: unknown[] | undefined) => FakeResult,
): { pool: SqlQueryable; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  const pool: SqlQueryable = {
    query: <T extends QueryResultRow = QueryResultRow>(
      text: string,
      values?: unknown[],
    ): Promise<PgQueryResult<T>> => {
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

void test('atlas repository skips SQL for empty batches, zero limits and pings with SELECT 1', async () => {
  const { pool, calls } = fakePool(() => ({ rows: [] }));
  const repo = createPostgresAtlasRepository(pool);
  await repo.upsertHotspots([]);
  await repo.upsertCells([]);
  await repo.upsertCoverage([]);
  await repo.upsertContainerItems([]);
  assert.equal(await repo.deleteHotspots('scope|overworld', []), 0);
  assert.deepEqual(await repo.listHotspots('scope|overworld', { limit: 0 }), []);
  assert.deepEqual(await repo.listCells('scope|overworld', { limit: 0 }), []);
  assert.deepEqual(await repo.listCoverage('scope|overworld', { limit: 0 }), []);
  assert.deepEqual(await repo.searchContainerItems({ limit: 0 }), []);
  assert.equal(calls.length, 0);
  await repo.ping();
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.text, 'SELECT 1 AS ok');
});

void test('atlas repository binds hotspot list filters as SQL parameters', async () => {
  const { pool, calls } = fakePool(() => ({ rows: [] }));
  const repo = createPostgresAtlasRepository(pool);
  await repo.listHotspots('srv|overworld', {
    type: 'place',
    status: 'active',
    affiliation: 'owner',
    // Intentionally reversed corners: the repository orders them before binding.
    bbox: { min: { x: 10, y: 0, z: -5 }, max: { x: 0, y: 255, z: 5 } },
    nowIso: '2026-06-01T00:00:00.000Z',
    limit: 25,
  });
  const call = calls[0];
  assert.ok(call);
  assert.deepEqual(call.values, [
    'srv|overworld', 'place', 'active', 'owner', '2026-06-01T00:00:00.000Z',
    0, 10, -5, 5, 25,
  ]);
  assert.match(call.text, /scope_key = \$1/);
  assert.match(call.text, /type = \$2/);
  assert.match(call.text, /status = \$3/);
  assert.match(call.text, /affiliation = \$4/);
  assert.match(call.text, /expires_at > \$5::timestamptz/);
  assert.match(call.text, /ORDER BY updated_at DESC, id ASC/);
  assert.match(call.text, /LIMIT \$10/);

  await repo.listHotspots('srv|overworld', { includeExpired: true, nowIso: 'ignored-when-included' });
  const expiredCall = calls[1];
  assert.ok(expiredCall);
  assert.deepEqual(expiredCall.values, ['srv|overworld']);
  assert.match(expiredCall.text, /WHERE scope_key = \$1\s+ORDER BY updated_at DESC, id ASC/);
  assert.doesNotMatch(expiredCall.text, /LIMIT/);

  // A non-finite bbox can never match and must not reach SQL.
  assert.deepEqual(
    await repo.listHotspots('srv|overworld', {
      bbox: { min: { x: Number.NaN, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
    }),
    [],
  );
  assert.equal(calls.length, 2);
});

void test('atlas repository maps rows from string-encoded jsonb and Date timestamps', async () => {
  const updatedAt = new Date('2026-06-01T00:00:05.000Z');
  const { pool } = fakePool((text) => {
    if (text.includes('FROM atlas_hotspots')) {
      return {
        rows: [{
          scope_key: 'srv|overworld',
          id: 'place-1',
          type: 'place',
          subtype: null,
          label: 'Home',
          affiliation: 'self',
          owner_ref: null,
          bounds: JSON.stringify({ min: { x: 0, y: 60, z: 0 }, max: { x: 4, y: 70, z: 3 } }),
          centroid: JSON.stringify({ x: 2, y: 64, z: 1.5 }),
          confidence: 0.9,
          source: null,
          status: 'active',
          evidence: JSON.stringify([{ action: 'build', at: 1730000000000 }, 'note']),
          memory_ref: null,
          metadata: JSON.stringify({ door: 'west' }),
          first_seen: '2026-06-01T00:00:01.000Z',
          last_seen: new Date('2026-06-01T00:00:04.000Z'),
          expires_at: null,
          updated_at: updatedAt,
        }],
      };
    }
    if (text.includes('FROM atlas_cells')) {
      return {
        rows: [{
          scope_key: 'srv|overworld',
          layer: 'terrain',
          zoom: 1,
          cell_x: 0,
          cell_y: 0,
          cell_z: 0,
          payload: '{"kind":"grass","height":64}',
          updated_at: updatedAt,
          expires_at: new Date('2027-01-01T00:00:00.000Z'),
        }],
      };
    }
    if (text.includes('FROM atlas_coverage')) {
      return {
        rows: [{
          scope_key: 'srv|overworld',
          region_x: -1,
          region_z: 2,
          explored_at: new Date('2026-06-01T00:00:02.000Z'),
          source: 'protocol-observed',
        }],
      };
    }
    return {
      rows: [{
        scope_key: 'srv|overworld',
        item_id: 'minecraft:oak_log',
        container_pos_key: '10,64,-4',
        count: 32,
        container_type: null,
        container_pos: '{"x":10,"y":64,"z":-4}',
        last_verified_at: '2026-06-01T00:00:03.000Z',
        source: 'container-scan',
        confidence: 0.95,
      }],
    };
  });
  const repo = createPostgresAtlasRepository(pool);

  assert.deepEqual(await repo.getHotspot('srv|overworld', 'place-1'), {
    scopeKey: 'srv|overworld',
    id: 'place-1',
    type: 'place',
    label: 'Home',
    affiliation: 'self',
    bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 4, y: 70, z: 3 } },
    centroid: { x: 2, y: 64, z: 1.5 },
    confidence: 0.9,
    status: 'active',
    evidence: [{ action: 'build', at: 1730000000000 }, 'note'],
    metadata: { door: 'west' },
    firstSeen: '2026-06-01T00:00:01.000Z',
    lastSeen: '2026-06-01T00:00:04.000Z',
    updatedAt: '2026-06-01T00:00:05.000Z',
  });
  assert.deepEqual(await repo.listCells('srv|overworld'), [{
    scopeKey: 'srv|overworld',
    layer: 'terrain',
    zoom: 1,
    cellX: 0,
    cellY: 0,
    cellZ: 0,
    payload: { kind: 'grass', height: 64 },
    updatedAt: '2026-06-01T00:00:05.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
  }]);
  assert.deepEqual(await repo.getCoverage('srv|overworld', -1, 2), {
    scopeKey: 'srv|overworld',
    regionX: -1,
    regionZ: 2,
    exploredAt: '2026-06-01T00:00:02.000Z',
    source: 'protocol-observed',
  });
  assert.deepEqual(await repo.searchContainerItems(), [{
    scopeKey: 'srv|overworld',
    itemId: 'minecraft:oak_log',
    containerPosKey: '10,64,-4',
    count: 32,
    containerPos: { x: 10, y: 64, z: -4 },
    lastVerifiedAt: '2026-06-01T00:00:03.000Z',
    source: 'container-scan',
    confidence: 0.95,
  }]);
});

void test('atlas conversion helpers bridge epoch ms, ISO strings and MapHotspot', () => {
  assert.equal(atlasIsoFromEpochMs(0), '1970-01-01T00:00:00.000Z');
  assert.equal(atlasEpochMsFromIso('1970-01-01T00:00:00.000Z'), 0);
  assert.equal(atlasEpochMsFromIso('not-a-date'), undefined);
  assert.equal(atlasEpochMsFromIso(undefined), undefined);
  assert.throws(() => atlasIsoFromEpochMs(Number.NaN), RangeError);
  assert.equal(containerPositionKey({ x: 10.7, y: 64.2, z: -3.9 }), '10,64,-4');
  assert.equal(
    perceptionScopeKey({ serverKey: 'Srv', dimension: 'minecraft:The_Nether', worldId: 'Save A' }),
    'srv|the_nether|Save%20A',
  );

  const place: PerceivedPlace = {
    id: 'place-home',
    type: 'home',
    label: 'Home',
    affiliation: 'self',
    ownerRef: 'owner-uuid',
    bounds: { min: { x: -4, y: 60, z: -4 }, max: { x: 4, y: 72, z: 6 } },
    centroid: { x: 0, y: 64, z: 1 },
    evidence: [{
      id: 'ev-1',
      at: 1_730_000_000_000,
      source: 'adapter-mod',
      action: 'build',
      actorRef: 'owner-uuid',
      actorRole: 'owner',
      affiliation: 'owner',
      confidence: 0.9,
      detail: { block: 'oak_planks' },
    }],
    confidence: 0.85,
    firstSeenAt: 1_730_000_000_000,
    lastSeenAt: 1_730_000_060_000,
    memoryRef: 'mem-home',
    featureIds: ['f-1'],
    attributes: { doors: 2 },
  };
  const record = atlasHotspotFromPlace(place, 'srv|overworld', {
    source: 'world-model',
    expiresAt: '2099-01-01T00:00:00.000Z',
    metadata: { origin: 'test' },
  });
  assert.deepEqual(record, {
    scopeKey: 'srv|overworld',
    id: 'place-home',
    type: 'place',
    subtype: 'home',
    label: 'Home',
    affiliation: 'self',
    ownerRef: 'owner-uuid',
    bounds: place.bounds,
    centroid: place.centroid,
    confidence: 0.85,
    source: 'world-model',
    status: 'active',
    evidence: [{
      id: 'ev-1',
      at: 1_730_000_000_000,
      source: 'adapter-mod',
      action: 'build',
      actorRef: 'owner-uuid',
      actorRole: 'owner',
      affiliation: 'owner',
      confidence: 0.9,
      detail: { block: 'oak_planks' },
    }],
    memoryRef: 'mem-home',
    metadata: { doors: 2, featureIds: ['f-1'], origin: 'test' },
    firstSeen: atlasIsoFromEpochMs(place.firstSeenAt),
    lastSeen: atlasIsoFromEpochMs(place.lastSeenAt),
    expiresAt: '2099-01-01T00:00:00.000Z',
    updatedAt: atlasIsoFromEpochMs(place.lastSeenAt),
  });

  const mapHotspot = atlasHotspotToMapHotspot(record);
  assert.equal(mapHotspot.id, 'place-home');
  assert.equal(mapHotspot.type, 'place');
  assert.equal(mapHotspot.subtype, 'home');
  assert.equal(mapHotspot.label, 'Home');
  assert.equal(mapHotspot.layer, 'places');
  assert.equal(mapHotspot.affiliation, 'self');
  assert.equal(mapHotspot.confidence, 0.85);
  assert.equal(mapHotspot.source, 'world-model');
  assert.equal(mapHotspot.placeId, 'place-home');
  assert.equal(mapHotspot.memoryRef, 'mem-home');
  assert.equal(mapHotspot.observedAt, place.lastSeenAt);
  assert.equal(mapHotspot.expiresAt, Date.parse('2099-01-01T00:00:00.000Z'));
  assert.deepEqual(mapHotspot.bounds, place.bounds);
  assert.deepEqual(mapHotspot.position, place.centroid);
  const metadata = mapHotspot.metadata;
  assert.ok(metadata);
  assert.equal(metadata['ownerRef'], 'owner-uuid');
  assert.equal(metadata['origin'], 'test');
  assert.equal(metadata['firstSeen'], record.firstSeen);
  assert.deepEqual(metadata['evidence'], record.evidence);

  const minimal = atlasHotspotFromPlace(
    { ...place, ownerRef: 'owner-uuid', memoryRef: 'mem-home', featureIds: ['f-1'], attributes: { doors: 2 } },
    'srv|overworld',
    { status: 'stale', updatedAt: '2026-06-01T00:00:09.000Z' },
  );
  assert.equal(minimal.status, 'stale');
  assert.equal(minimal.updatedAt, '2026-06-01T00:00:09.000Z');
  assert.equal('expiresAt' in minimal, false);
  assert.equal('source' in minimal, false);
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
  repo: AtlasRepository;
  suffix: string;
}

async function withIntegrationRepo(run: (ctx: IntegrationContext) => Promise<void>): Promise<void> {
  assert.ok(integrationUrl, 'MC_AGENT_TEST_DATABASE_URL must be configured');
  const pool = createPostgresPool({ connectionString: integrationUrl, max: 2 });
  try {
    await applyPostgresMigrations(pool);
    // A second run must record nothing new and 002 must be tracked.
    assert.deepEqual(await applyPostgresMigrations(pool), []);
    const migrations = await pool.query<{ name: string }>(
      "SELECT name FROM mca_schema_migrations WHERE name = '002_atlas_schema.sql'",
    );
    assert.equal(migrations.rows.length, 1);
    await run({ pool, repo: createPostgresAtlasRepository(pool), suffix: randomUUID().slice(0, 8) });
  } finally {
    await pool.end();
  }
}

async function cleanupScopes(pool: SqlQueryable, scopeKeys: readonly string[]): Promise<void> {
  const tables = ['atlas_hotspots', 'atlas_cells', 'atlas_coverage', 'container_item_index'];
  for (const table of tables) {
    await pool.query(`DELETE FROM ${table} WHERE scope_key = ANY($1::text[])`, [[...scopeKeys]]);
  }
}

void test(
  'postgres atlas repository persists hotspot scopes, filters, expiry and pruning',
  integrationOptions,
  async () => {
    await withIntegrationRepo(async ({ pool, repo, suffix }) => {
      const keyA = perceptionScopeKey({
        serverKey: `atlas-a-${suffix}`,
        dimension: 'overworld',
        worldId: `save-${suffix}`,
      });
      const keyB = perceptionScopeKey({ serverKey: `atlas-b-${suffix}`, dimension: 'overworld' });
      try {
        const homeId = `home-${suffix}`;
        const farmId = `farm-${suffix}`;
        const threatId = `threat-${suffix}`;
        const markerId = `marker-${suffix}`;
        const expiredId = `expired-${suffix}`;
        const home: AtlasHotspotRecord = {
          scopeKey: keyA,
          id: homeId,
          type: 'place',
          subtype: 'home',
          label: 'Home',
          affiliation: 'self',
          ownerRef: 'owner-1',
          bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 70, z: 8 } },
          centroid: { x: 5, y: 64, z: 4 },
          confidence: 0.9,
          source: 'adapter-mod',
          status: 'active',
          evidence: [
            { action: 'build', actorRef: 'owner-1', at: 1_730_000_000_000 },
            'first observation',
          ],
          memoryRef: 'mem-home',
          metadata: { door: 'west', nested: { level: 2 } },
          firstSeen: '2026-06-01T00:00:01.000Z',
          lastSeen: '2026-06-01T00:00:02.000Z',
          updatedAt: '2026-06-01T00:00:05.000Z',
        };
        const farm: AtlasHotspotRecord = {
          ...home,
          id: farmId,
          subtype: 'farm',
          label: 'Farm',
          affiliation: 'owner',
          bounds: { min: { x: 20, y: 60, z: 0 }, max: { x: 30, y: 65, z: 10 } },
          centroid: { x: 25, y: 63, z: 5 },
          confidence: 0.8,
          memoryRef: 'mem-farm',
          updatedAt: '2026-06-01T00:00:06.000Z',
        };
        const threat: AtlasHotspotRecord = {
          scopeKey: keyA,
          id: threatId,
          type: 'threat',
          subtype: 'hostile-spawn',
          label: 'Zombie spawn',
          centroid: { x: 100, y: 64, z: 100 },
          confidence: 0.6,
          source: 'protocol-observed',
          status: 'stale',
          evidence: [],
          metadata: { kind: 'hostile-entity' },
          firstSeen: '2026-06-01T00:00:01.000Z',
          lastSeen: '2026-06-01T00:00:02.000Z',
          expiresAt: '2099-01-01T00:00:00.000Z',
          updatedAt: '2026-06-01T00:00:04.000Z',
        };
        const marker: AtlasHotspotRecord = {
          scopeKey: keyA,
          id: markerId,
          type: 'marker',
          label: 'Waypoint',
          affiliation: 'discovered',
          centroid: { x: 200, y: 64, z: 200 },
          confidence: 0.5,
          status: 'active',
          evidence: [],
          metadata: {},
          firstSeen: '2026-06-01T00:00:01.000Z',
          lastSeen: '2026-06-01T00:00:02.000Z',
          updatedAt: '2026-06-01T00:00:05.000Z',
        };
        const expired: AtlasHotspotRecord = {
          scopeKey: keyA,
          id: expiredId,
          type: 'hazard',
          label: 'Old hazard',
          centroid: { x: 1, y: 64, z: 1 },
          confidence: 0.4,
          status: 'active',
          evidence: [],
          metadata: {},
          firstSeen: '2000-01-01T00:00:00.000Z',
          lastSeen: '2000-01-01T00:00:00.000Z',
          expiresAt: '2000-01-02T00:00:00.000Z',
          updatedAt: '2026-06-01T00:00:07.000Z',
        };
        const otherScopeHome: AtlasHotspotRecord = {
          ...home,
          scopeKey: keyB,
          label: 'Other save home',
          updatedAt: '2026-06-01T00:00:03.000Z',
        };

        await repo.upsertHotspots([home, farm, threat, marker, expired, otherScopeHome]);
        assert.deepEqual(await repo.getHotspot(keyA, homeId), home);
        assert.deepEqual(await repo.getHotspot(keyA, expiredId), expired);
        assert.deepEqual(await repo.getHotspot(keyB, homeId), otherScopeHome);
        assert.equal(await repo.getHotspot(keyA, `missing-${suffix}`), null);

        let listed = await repo.listHotspots(keyA, { nowIso: '2026-06-02T00:00:00.000Z' });
        assert.deepEqual(listed.map((entry) => entry.id), [farmId, homeId, markerId, threatId]);
        assert.deepEqual(listed[0], farm);
        assert.deepEqual(listed[1], home);
        assert.deepEqual(listed[3], threat);

        assert.deepEqual(
          (await repo.listHotspots(keyA, { type: 'place' })).map((entry) => entry.id),
          [farmId, homeId],
        );
        assert.deepEqual(
          (await repo.listHotspots(keyA, { status: 'stale' })).map((entry) => entry.id),
          [threatId],
        );
        assert.deepEqual(
          (await repo.listHotspots(keyA, { affiliation: 'owner' })).map((entry) => entry.id),
          [farmId],
        );
        assert.deepEqual(
          (await repo.listHotspots(keyA, { affiliation: 'discovered' })).map((entry) => entry.id),
          [markerId],
        );
        assert.deepEqual(
          (await repo.listHotspots(keyA, { type: 'place', affiliation: 'self' })).map((entry) => entry.id),
          [homeId],
        );
        assert.deepEqual(
          (await repo.listHotspots(keyA, { includeExpired: true })).map((entry) => entry.id),
          [expiredId, farmId, homeId, markerId, threatId],
        );
        assert.deepEqual(
          (await repo.listHotspots(keyA, { limit: 2 })).map((entry) => entry.id),
          [farmId, homeId],
        );

        const broadView = { min: { x: -2, y: 0, z: -2 }, max: { x: 15, y: 255, z: 12 } };
        assert.deepEqual(
          (await repo.listHotspots(keyA, { bbox: broadView })).map((entry) => entry.id),
          [homeId],
        );
        const touchingView = { min: { x: 10, y: 0, z: 8 }, max: { x: 20, y: 255, z: 15 } };
        assert.deepEqual(
          (await repo.listHotspots(keyA, { bbox: touchingView })).map((entry) => entry.id),
          [farmId, homeId],
        );
        const centroidView = { min: { x: 95, y: 0, z: 95 }, max: { x: 105, y: 255, z: 105 } };
        assert.deepEqual(
          (await repo.listHotspots(keyA, { bbox: centroidView })).map((entry) => entry.id),
          [threatId],
        );
        const invalidView = { min: { x: Number.NaN, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } };
        assert.deepEqual(await repo.listHotspots(keyA, { bbox: invalidView }), []);

        const revisedHome: AtlasHotspotRecord = {
          ...home,
          label: 'Main Home',
          confidence: 0.95,
          expiresAt: '2099-02-01T00:00:00.000Z',
          updatedAt: '2026-06-01T00:00:08.000Z',
        };
        await repo.upsertHotspot(revisedHome);
        assert.deepEqual(await repo.getHotspot(keyA, homeId), revisedHome);
        listed = await repo.listHotspots(keyA, { nowIso: '2026-06-02T00:00:00.000Z' });
        assert.deepEqual(listed.map((entry) => entry.id), [homeId, farmId, markerId, threatId]);
        assert.equal(listed.length, 4);

        assert.equal(await repo.deleteHotspots(keyA, []), 0);
        assert.equal(await repo.deleteHotspots(keyA, [markerId, `missing-${suffix}`]), 1);
        assert.equal(await repo.getHotspot(keyA, markerId), null);
        assert.deepEqual(await repo.listHotspots(keyA, { affiliation: 'discovered' }), []);

        // Same id in two scopes: deleting in A must leave B untouched.
        assert.equal(await repo.deleteHotspots(keyA, [homeId]), 1);
        assert.equal(await repo.getHotspot(keyA, homeId), null);
        assert.deepEqual(await repo.getHotspot(keyB, homeId), otherScopeHome);

        const pruned = await repo.pruneExpiredHotspots('2000-01-03T00:00:00.000Z');
        assert.ok(pruned >= 1);
        assert.equal(await repo.getHotspot(keyA, expiredId), null);
        listed = await repo.listHotspots(keyA, { includeExpired: true, nowIso: '2026-06-02T00:00:00.000Z' });
        assert.deepEqual(listed.map((entry) => entry.id), [farmId, threatId]);
      } finally {
        await cleanupScopes(pool, [keyA, keyB]);
      }
    });
  },
);

void test(
  'postgres atlas repository persists cell layers, filters and expires stale cells',
  integrationOptions,
  async () => {
    await withIntegrationRepo(async ({ pool, repo, suffix }) => {
      const key = perceptionScopeKey({ serverKey: `atlas-cells-${suffix}`, dimension: 'overworld' });
      const otherKey = perceptionScopeKey({ serverKey: `atlas-cells-other-${suffix}`, dimension: 'the_end' });
      try {
        const terrainA: AtlasCellRecord = {
          scopeKey: key,
          layer: 'terrain',
          zoom: 1,
          cellX: 0,
          cellY: 0,
          cellZ: 0,
          payload: {
            kind: 'grass',
            height: 64,
            elevation: { min: 63, max: 70 },
            tags: ['plains', 'open'],
            stale: false,
          },
          updatedAt: '2026-06-01T00:00:03.000Z',
          expiresAt: '2099-01-01T00:00:00.000Z',
        };
        const terrainB: AtlasCellRecord = {
          scopeKey: key,
          layer: 'terrain',
          zoom: 1,
          cellX: 10,
          cellY: 64,
          cellZ: 20,
          payload: { kind: 'water', height: 62, cacheState: 'unloaded-cached', version: 7 },
          updatedAt: '2026-06-01T00:00:02.000Z',
        };
        const semantic: AtlasCellRecord = {
          scopeKey: key,
          layer: 'semantic',
          zoom: 2,
          cellX: 5,
          cellY: 0,
          cellZ: 5,
          payload: { label: 'farmland', confidence: 0.8 },
          updatedAt: '2026-06-01T00:00:01.000Z',
        };
        const expired: AtlasCellRecord = {
          scopeKey: key,
          layer: 'terrain',
          zoom: 1,
          cellX: 1,
          cellY: 0,
          cellZ: 1,
          payload: { kind: 'old' },
          updatedAt: '2026-06-01T00:00:04.000Z',
          expiresAt: '2000-01-01T00:00:00.000Z',
        };
        const other: AtlasCellRecord = {
          ...terrainB,
          scopeKey: otherKey,
          payload: { kind: 'other-scope' },
        };

        await repo.upsertCells([terrainA, terrainB, semantic, expired, other]);
        assert.deepEqual(
          await repo.listCells(key, { nowIso: '2026-06-02T00:00:00.000Z' }),
          [terrainA, terrainB, semantic],
        );
        assert.deepEqual(await repo.listCells(otherKey), [other]);
        assert.deepEqual(
          await repo.listCells(key, { layer: 'terrain', nowIso: '2026-06-02T00:00:00.000Z' }),
          [terrainA, terrainB],
        );
        assert.deepEqual(await repo.listCells(key, { zoom: 2 }), [semantic]);
        const nearOrigin = { min: { x: 0, y: 0, z: 0 }, max: { x: 6, y: 0, z: 6 } };
        assert.deepEqual(
          await repo.listCells(key, { layer: 'terrain', zoom: 1, bbox: nearOrigin }),
          [terrainA],
        );
        assert.deepEqual(await repo.listCells(key, { bbox: nearOrigin }), [terrainA, semantic]);
        const farCell = { min: { x: 10, y: 0, z: 20 }, max: { x: 10, y: 0, z: 20 } };
        assert.deepEqual(await repo.listCells(key, { bbox: farCell }), [terrainB]);
        assert.deepEqual(
          (await repo.listCells(key, { layer: 'terrain' })).map((cell) => cell.cellY),
          [0, 64],
        );
        assert.deepEqual(
          (await repo.listCells(key, { limit: 2 })).map((cell) => cell.cellX),
          [0, 10],
        );
        const withExpired = await repo.listCells(key, { includeExpired: true, nowIso: '2026-06-02T00:00:00.000Z' });
        assert.deepEqual(withExpired.map((cell) => cell.cellX), [1, 0, 10, 5]);

        const revised: AtlasCellRecord = {
          ...terrainA,
          payload: { kind: 'forest', height: 66 },
          updatedAt: '2026-06-01T00:00:05.000Z',
        };
        await repo.upsertCells([revised]);
        assert.deepEqual(
          await repo.listCells(key, { layer: 'terrain', nowIso: '2026-06-02T00:00:00.000Z' }),
          [revised, terrainB],
        );
        assert.deepEqual(await repo.listCells(key, { layer: 'semantic' }), [semantic]);

        const removed = await repo.deleteExpiredCells('2000-01-02T00:00:00.000Z');
        assert.ok(removed >= 1);
        assert.deepEqual(
          await repo.listCells(key, { includeExpired: true, nowIso: '2026-06-02T00:00:00.000Z' }),
          [revised, terrainB, semantic],
        );
      } finally {
        await cleanupScopes(pool, [key, otherKey]);
      }
    });
  },
);

void test(
  'postgres atlas repository upserts, filters and lists explored coverage',
  integrationOptions,
  async () => {
    await withIntegrationRepo(async ({ pool, repo, suffix }) => {
      const keyA = perceptionScopeKey({ serverKey: `atlas-cov-a-${suffix}`, dimension: 'overworld' });
      const keyB = perceptionScopeKey({ serverKey: `atlas-cov-b-${suffix}`, dimension: 'overworld' });
      try {
        const region00: AtlasCoverageRecord = {
          scopeKey: keyA,
          regionX: 0,
          regionZ: 0,
          exploredAt: '2026-06-01T00:00:01.000Z',
          source: 'protocol-observed',
        };
        const region10: AtlasCoverageRecord = {
          scopeKey: keyA,
          regionX: 1,
          regionZ: 0,
          exploredAt: '2026-06-01T00:00:03.000Z',
          source: 'adapter-mod',
        };
        const region01: AtlasCoverageRecord = {
          scopeKey: keyA,
          regionX: 0,
          regionZ: 1,
          exploredAt: '2026-06-01T00:00:02.000Z',
          source: 'protocol-observed',
        };
        const other: AtlasCoverageRecord = {
          scopeKey: keyB,
          regionX: 0,
          regionZ: 0,
          exploredAt: '2026-06-01T00:00:04.000Z',
          source: 'protocol-observed',
        };

        await repo.upsertCoverage([region00, region10, region01, other]);
        assert.deepEqual(await repo.getCoverage(keyA, 0, 0), region00);
        assert.equal(await repo.getCoverage(keyA, 9, 9), null);
        assert.deepEqual(await repo.getCoverage(keyB, 0, 0), other);
        assert.deepEqual(await repo.listCoverage(keyA), [region10, region01, region00]);
        assert.deepEqual(await repo.listCoverage(keyB), [other]);

        const revised: AtlasCoverageRecord = {
          ...region00,
          exploredAt: '2026-06-01T00:00:05.000Z',
          source: 'runtime',
        };
        await repo.upsertCoverage([revised]);
        assert.deepEqual(await repo.getCoverage(keyA, 0, 0), revised);
        assert.deepEqual(await repo.listCoverage(keyA), [revised, region10, region01]);
        assert.deepEqual(await repo.listCoverage(keyA, { source: 'protocol-observed' }), [region01]);
        assert.deepEqual(
          await repo.listCoverage(keyA, { since: region10.exploredAt }),
          [revised, region10],
        );
        const sameRegion = { minRegionX: 0, minRegionZ: 0, maxRegionX: 0, maxRegionZ: 0 };
        assert.deepEqual(await repo.listCoverage(keyA, { bbox: sameRegion }), [revised]);
        assert.deepEqual(await repo.listCoverage(keyA, { limit: 1 }), [revised]);
        assert.deepEqual(await repo.listCoverage('atlas-cov-missing|overworld'), []);
      } finally {
        await cleanupScopes(pool, [keyA, keyB]);
      }
    });
  },
);

void test(
  'postgres atlas repository upserts, searches, updates and deletes container item index rows',
  integrationOptions,
  async () => {
    await withIntegrationRepo(async ({ pool, repo, suffix }) => {
      const keyA = perceptionScopeKey({ serverKey: `atlas-ct-a-${suffix}`, dimension: 'overworld' });
      const keyB = perceptionScopeKey({ serverKey: `atlas-ct-b-${suffix}`, dimension: 'the_nether' });
      try {
        const posA = { x: 10.7, y: 64.2, z: -3.9 };
        const posB = { x: 20, y: 64, z: 4 };
        const posE = { x: 30, y: 32, z: 30 };
        const posKeyA = containerPositionKey(posA);
        const posKeyB = containerPositionKey(posB);
        const posKeyE = containerPositionKey(posE);
        assert.equal(posKeyA, '10,64,-4');

        const logsA: ContainerItemIndexRecord = {
          scopeKey: keyA,
          itemId: 'minecraft:oak_log',
          containerPosKey: posKeyA,
          count: 32,
          containerType: 'chest',
          containerPos: posA,
          lastVerifiedAt: '2026-06-01T00:00:02.000Z',
          source: 'container-scan',
          confidence: 0.95,
        };
        const logsB: ContainerItemIndexRecord = {
          scopeKey: keyA,
          itemId: 'minecraft:oak_log',
          containerPosKey: posKeyB,
          count: 5,
          containerType: 'barrel',
          containerPos: posB,
          lastVerifiedAt: '2026-06-01T00:00:03.000Z',
          source: 'live-observation',
          confidence: 0.8,
        };
        const torchesA: ContainerItemIndexRecord = {
          scopeKey: keyA,
          itemId: 'minecraft:torch',
          containerPosKey: posKeyA,
          count: 16,
          containerType: 'chest',
          containerPos: posA,
          lastVerifiedAt: '2026-06-01T00:00:01.000Z',
          source: 'container-scan',
          confidence: 0.9,
        };
        const coalE: ContainerItemIndexRecord = {
          scopeKey: keyA,
          itemId: 'minecraft:coal',
          containerPosKey: posKeyE,
          count: 7,
          containerPos: posE,
          lastVerifiedAt: '2026-06-01T00:00:04.000Z',
          source: 'container-scan',
          confidence: 1,
        };
        const logsOther: ContainerItemIndexRecord = {
          scopeKey: keyB,
          itemId: 'minecraft:oak_log',
          containerPosKey: posKeyA,
          count: 64,
          containerType: 'chest',
          containerPos: posA,
          lastVerifiedAt: '2026-06-01T00:00:02.000Z',
          source: 'container-scan',
          confidence: 0.9,
        };

        await repo.upsertContainerItems([logsA, logsB, torchesA, coalE, logsOther]);
        let listed = await repo.searchContainerItems({ scopeKey: keyA });
        assert.deepEqual(listed, [coalE, logsB, logsA, torchesA]);
        const coalListed = listed[0];
        assert.ok(coalListed);
        assert.equal('containerType' in coalListed, false);
        assert.deepEqual(
          await repo.searchContainerItems({ itemId: 'minecraft:oak_log' }),
          [logsB, logsA, logsOther],
        );
        assert.deepEqual(
          await repo.searchContainerItems({ scopeKey: keyA, itemId: 'minecraft:oak_log' }),
          [logsB, logsA],
        );
        assert.deepEqual(
          await repo.searchContainerItems({ scopeKey: keyA, minCount: 16 }),
          [logsA, torchesA],
        );
        assert.deepEqual(
          await repo.searchContainerItems({ scopeKey: keyA, containerType: 'barrel' }),
          [logsB],
        );
        const nearPosA = { min: { x: 10, y: 0, z: -5 }, max: { x: 15, y: 255, z: 0 } };
        assert.deepEqual(
          await repo.searchContainerItems({ scopeKey: keyA, bbox: nearPosA }),
          [logsA, torchesA],
        );
        assert.deepEqual(
          await repo.searchContainerItems({ scopeKey: keyA, limit: 2 }),
          [coalE, logsB],
        );
        assert.deepEqual(
          await repo.searchContainerItems({ scopeKey: keyA, itemId: 'minecraft:missing', minCount: 0 }),
          [],
        );

        const logsAUpdated: ContainerItemIndexRecord = {
          ...logsA,
          count: 40,
          lastVerifiedAt: '2026-06-01T00:00:05.000Z',
          source: 'live-observation',
          confidence: 1,
        };
        await repo.upsertContainerItems([logsAUpdated]);
        listed = await repo.searchContainerItems({ scopeKey: keyA });
        assert.deepEqual(listed, [logsAUpdated, coalE, logsB, torchesA]);
        assert.deepEqual(
          await repo.searchContainerItems({
            scopeKey: keyA,
            itemId: 'minecraft:oak_log',
            containerType: 'chest',
          }),
          [logsAUpdated],
        );

        assert.equal(await repo.deleteContainerItem(keyA, 'minecraft:oak_log', posKeyB), true);
        assert.equal(await repo.deleteContainerItem(keyA, 'minecraft:oak_log', posKeyB), false);
        assert.deepEqual(
          await repo.searchContainerItems({ scopeKey: keyA }),
          [logsAUpdated, coalE, torchesA],
        );
        assert.deepEqual(await repo.searchContainerItems({ scopeKey: keyB }), [logsOther]);

        assert.equal(await repo.deleteContainerItemsAt(keyA, posKeyA), 2);
        assert.deepEqual(await repo.searchContainerItems({ scopeKey: keyA }), [coalE]);
        assert.equal(await repo.clearContainerItems(keyA), 1);
        assert.equal(await repo.clearContainerItems(keyA), 0);
        assert.deepEqual(await repo.searchContainerItems({ scopeKey: keyA }), []);
        assert.deepEqual(await repo.searchContainerItems({ scopeKey: keyB }), [logsOther]);
      } finally {
        await cleanupScopes(pool, [keyA, keyB]);
      }
    });
  },
);
