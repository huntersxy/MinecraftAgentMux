import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import {
  atlasHotspotFromPlace,
  atlasHotspotToMapHotspot,
  createMapService,
  perceptionScopeKey,
  type AtlasCellRecord,
  type AtlasCoverageRecord,
  type AtlasHotspotRecord,
  type ContainerItemIndexRecord,
  type MapClock,
  type MapHotspot,
  type PerceivedPlace,
} from '../../src/modules/perception/index.ts';
import { createPostgresAtlasRepository } from '../../src/runtime/storage/postgres-atlas-repository.ts';
import {
  applyPostgresMigrations,
  createPostgresPool,
  type SqlQueryable,
} from '../../src/runtime/storage/postgres.ts';

const integrationUrl = process.env['MC_AGENT_TEST_DATABASE_URL'];
const integrationOptions = {
  skip: integrationUrl === undefined ? 'MC_AGENT_TEST_DATABASE_URL is not configured' : false,
  timeout: 30_000,
};

function first<T>(items: readonly T[]): T {
  const value = items[0];
  assert.ok(value !== undefined, 'expected at least one row');
  return value;
}

async function cleanupScopes(pool: SqlQueryable, scopeKeys: readonly string[]): Promise<void> {
  const tables = ['atlas_hotspots', 'atlas_cells', 'atlas_coverage', 'container_item_index'];
  for (const table of tables) {
    await pool.query(`DELETE FROM ${table} WHERE scope_key = ANY($1::text[])`, [[...scopeKeys]]);
  }
}

void test(
  'postgres map cache persists without time expiry, overwrites on upsert and deletes explicitly',
  integrationOptions,
  async () => {
    assert.ok(integrationUrl, 'MC_AGENT_TEST_DATABASE_URL must be configured');
    const pool = createPostgresPool({ connectionString: integrationUrl, max: 2 });
    const suffix = randomUUID().slice(0, 8);
    const keyA = perceptionScopeKey({
      serverKey: `map-cache-a-${suffix}`,
      dimension: 'overworld',
      worldId: `save-${suffix}`,
    });
    const keyB = perceptionScopeKey({ serverKey: `map-cache-b-${suffix}`, dimension: 'overworld' });
    try {
      // Runner must include 004 and stay idempotent; legacy expiry schema is gone.
      await applyPostgresMigrations(pool);
      assert.deepEqual(await applyPostgresMigrations(pool), []);
      const tracked = await pool.query<{ name: string }>(
        `SELECT name FROM mca_schema_migrations
         WHERE name IN ('002_atlas_schema.sql', '004_map_cache_no_expiry.sql')
         ORDER BY name`,
      );
      assert.deepEqual(tracked.rows.map((row) => row.name), [
        '002_atlas_schema.sql',
        '004_map_cache_no_expiry.sql',
      ]);
      const legacyColumns = await pool.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name IN ('atlas_hotspots', 'atlas_cells')
           AND column_name = 'expires_at'`,
      );
      assert.deepEqual(legacyColumns.rows, []);
      const legacyIndexes = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = current_schema()
           AND indexname IN ('atlas_hotspots_expires_idx', 'atlas_cells_expires_idx')`,
      );
      assert.deepEqual(legacyIndexes.rows, []);

      const repo = createPostgresAtlasRepository(pool);

      /* --------------------------- Cells --------------------------- */
      const oldUpdatedAt = '2001-01-01T00:00:00.000Z';
      const cellOld: AtlasCellRecord = {
        scopeKey: keyA,
        layer: 'terrain',
        zoom: 0,
        cellX: 0,
        cellY: 0,
        cellZ: 0,
        payload: { kind: 'grass', height: 64 },
        updatedAt: oldUpdatedAt,
      };
      const cellNew: AtlasCellRecord = {
        ...cellOld,
        payload: { kind: 'forest', height: 67, tags: ['dense'] },
        updatedAt: '2026-06-01T00:00:00.000Z',
      };
      const cellOther: AtlasCellRecord = {
        ...cellOld,
        scopeKey: keyB,
        payload: { kind: 'other-scope' },
      };
      await repo.upsertCells([cellOld, cellOther]);
      await delay(30);
      assert.deepEqual(await repo.listCells(keyA), [cellOld]);
      assert.deepEqual(await repo.listCells(keyB), [cellOther]);
      await repo.upsertCells([cellNew]);
      assert.deepEqual(await repo.listCells(keyA), [cellNew]);
      const cellRows = await pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM atlas_cells WHERE scope_key = $1',
        [keyA],
      );
      assert.equal(first(cellRows.rows).count, '1');
      assert.deepEqual(await repo.listCells(keyB), [cellOther]);

      /* -------------------------- Hotspots ------------------------- */
      const place: PerceivedPlace = {
        id: `place-home-${suffix}`,
        type: 'home',
        label: 'Home',
        affiliation: 'self',
        bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 6, y: 70, z: 6 } },
        centroid: { x: 3, y: 64, z: 3 },
        evidence: [{
          id: 'ev-1',
          at: Date.parse('2001-01-01T00:00:00.000Z'),
          source: 'adapter-mod',
          action: 'build',
          confidence: 0.9,
        }],
        confidence: 0.9,
        firstSeenAt: Date.parse('2001-01-01T00:00:00.000Z'),
        lastSeenAt: Date.parse('2001-01-01T00:05:00.000Z'),
        memoryRef: 'mem-home',
      };
      const hotspotOld = atlasHotspotFromPlace(place, keyA, {
        source: 'adapter-mod',
        metadata: { observation: 'first' },
      });
      assert.equal('expiresAt' in hotspotOld, false);
      const hotspotOther: AtlasHotspotRecord = {
        ...hotspotOld,
        scopeKey: keyB,
        label: 'Other save home',
      };
      await repo.upsertHotspots([hotspotOld, hotspotOther]);
      await delay(30);
      const persistedHotspots = await repo.listHotspots(keyA);
      assert.deepEqual(persistedHotspots, [hotspotOld]);
      assert.deepEqual(await repo.listHotspots(keyB), [hotspotOther]);

      // A MapService clock far in the future still returns the old hotspot as active.
      const projected: readonly MapHotspot[] = persistedHotspots.map(atlasHotspotToMapHotspot);
      for (const hotspot of projected) assert.equal('expiresAt' in hotspot, false);
      const farFutureClock: MapClock = { nowMs: () => Date.parse('2099-01-01T00:00:00.000Z') };
      const map = createMapService({ clock: farFutureClock, source: { hotspots: () => projected } });
      const scene = map.scene({ center: { x: 3, z: 3 }, radius: 32, width: 256, height: 256 });
      assert.deepEqual(scene.hotspots.map((hotspot) => hotspot.id), [place.id]);
      assert.equal(first(scene.hotspots).status, 'active');
      assert.equal('expiresAt' in first(scene.hotspots), false);

      const revisedPlace: PerceivedPlace = {
        ...place,
        label: 'Main Home',
        confidence: 0.97,
        lastSeenAt: Date.parse('2026-06-01T00:00:00.000Z'),
        attributes: { door: 'north' },
      };
      const hotspotNew = atlasHotspotFromPlace(revisedPlace, keyA, {
        source: 'adapter-mod',
        metadata: { observation: 'second' },
        updatedAt: '2026-06-01T00:00:00.000Z',
      });
      await repo.upsertHotspots([hotspotNew]);
      assert.deepEqual(await repo.listHotspots(keyA), [hotspotNew]);
      assert.equal((await repo.getHotspot(keyA, place.id))?.label, 'Main Home');
      assert.equal((await repo.getHotspot(keyB, place.id))?.label, 'Other save home');
      const hotspotRows = await pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM atlas_hotspots WHERE scope_key = $1',
        [keyA],
      );
      assert.equal(first(hotspotRows.rows).count, '1');

      /* -------------------------- Coverage ------------------------- */
      const regionOld: AtlasCoverageRecord = {
        scopeKey: keyA,
        regionX: 0,
        regionZ: 0,
        exploredAt: oldUpdatedAt,
        source: 'survey',
      };
      const regionNew: AtlasCoverageRecord = {
        ...regionOld,
        exploredAt: '2026-06-01T00:00:00.000Z',
        source: 'runtime',
      };
      await repo.upsertCoverage([regionOld]);
      await delay(30);
      assert.deepEqual(await repo.getCoverage(keyA, 0, 0), regionOld);
      await repo.upsertCoverage([regionNew]);
      assert.deepEqual(await repo.getCoverage(keyA, 0, 0), regionNew);
      assert.deepEqual(await repo.listCoverage(keyA), [regionNew]);

      /* ---------------------- Container index ---------------------- */
      const containerPos = { x: 12, y: 64, z: -7 };
      const containerKey = '12,64,-7';
      const itemOld: ContainerItemIndexRecord = {
        scopeKey: keyA,
        itemId: 'minecraft:oak_log',
        containerPosKey: containerKey,
        count: 8,
        containerType: 'chest',
        containerPos,
        lastVerifiedAt: oldUpdatedAt,
        source: 'container-scan',
        confidence: 0.8,
      };
      await repo.upsertContainerItems([itemOld]);
      await delay(30);
      // Old lastVerifiedAt is freshness metadata: rows stay searchable.
      assert.deepEqual(await repo.searchContainerItems({ scopeKey: keyA }), [itemOld]);
      const itemNew: ContainerItemIndexRecord = {
        ...itemOld,
        count: 32,
        source: 'live-observation',
        lastVerifiedAt: '2026-06-01T00:00:00.000Z',
        confidence: 1,
      };
      await repo.upsertContainerItems([itemNew]);
      assert.deepEqual(await repo.searchContainerItems({ scopeKey: keyA }), [itemNew]);
      assert.deepEqual(
        await repo.searchContainerItems({ scopeKey: keyA, itemId: 'minecraft:oak_log' }),
        [itemNew],
      );
      assert.equal(await repo.deleteContainerItem(keyA, 'minecraft:oak_log', containerKey), true);
      assert.deepEqual(await repo.searchContainerItems({ scopeKey: keyA }), []);

      /* ---------------------- Explicit deletes --------------------- */
      await repo.upsertContainerItems([itemNew]);
      assert.equal(await repo.deleteContainerItemsAt(keyA, containerKey), 1);
      assert.deepEqual(await repo.searchContainerItems({ scopeKey: keyA }), []);
      assert.equal(await repo.deleteHotspots(keyA, [place.id]), 1);
      assert.equal(await repo.getHotspot(keyA, place.id), null);
      // Deleting in scope A leaves scope B untouched.
      assert.deepEqual(await repo.getHotspot(keyB, place.id), hotspotOther);
      assert.deepEqual(await repo.listCells(keyB), [cellOther]);
    } finally {
      try {
        await cleanupScopes(pool, [keyA, keyB]);
      } finally {
        await pool.end();
      }
    }
  },
);
