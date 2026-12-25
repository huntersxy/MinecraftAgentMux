import test from 'node:test';
import assert from 'node:assert/strict';

import { createAtlasTerrainWriter } from '../../src/runtime/adapters/atlas-terrain-writer.ts';
import { atlasCellsToMapTerrain } from '../../src/runtime/adapters/atlas-map-source.ts';
import { createProtocolPerceptionBridge } from '../../src/runtime/backends/index.ts';
import { WorldModel } from '../../src/modules/perception/index.ts';
import type { AtlasCellRecord, AtlasRepository, BlockSample } from '../../src/modules/perception/index.ts';
import type { ClockPort, SessionIdentity } from '../../src/ports/index.ts';

const IDENTITY: SessionIdentity = {
  serverKey: 'atlas-writer-test',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'overworld',
  worldId: 'Writer',
};

class FakeClock implements ClockPort {
  now = Date.UTC(2026, 0, 2, 12, 0, 0);
  nowMs(): number {
    return this.now;
  }
  nowIso(): string {
    return new Date(this.now).toISOString();
  }
}

function stateValue(): Record<string, unknown> {
  return {
    position: { x: 0.5, y: 64, z: 0.5 },
    dimension: 'overworld',
    inWorld: true,
    health: 20,
    food: 20,
    oxygen: 300,
    onGround: true,
    inWater: false,
    inLava: false,
    dead: false,
    flying: false,
    gameMode: 'survival',
    yawDeg: 0,
    pitchDeg: 0,
    raw: {},
  };
}

void test('atlas terrain writer projects highest block per column into terrain cells and round-trips through the map projection', async () => {
  const clock = new FakeClock();
  const upserted: AtlasCellRecord[][] = [];
  const atlas: Pick<AtlasRepository, 'upsertCells'> = {
    upsertCells: (records): Promise<void> => {
      upserted.push([...records]);
      return Promise.resolve();
    },
  };
  const writer = createAtlasTerrainWriter({ atlas, scopeKey: 'scope-key', clock, cellSize: 1, zoom: 2 });
  const samples: BlockSample[] = [
    { position: { x: 1.4, y: 64, z: 2.7 }, name: 'grass_block' },
    { position: { x: 1, y: 70, z: 2 }, name: 'oak_leaves' },
    { position: { x: 1, y: 75, z: 2 }, name: 'air' },
    { position: { x: 2, y: 64, z: 2 }, name: 'stone' },
    { position: { x: 2, y: 68, z: 2 }, name: 'minecraft:cave_air' },
    { position: { x: 3, y: 64, z: 3 }, name: '' },
    { position: { x: 4, y: 64, z: 4 }, name: 'void_air' },
  ];
  const count = await writer.recordBlockSamples(samples);
  assert.equal(count, 2);
  assert.equal(upserted.length, 1);
  const records = upserted[0];
  assert.ok(records !== undefined);
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.scopeKey, 'scope-key');
    assert.equal(record.layer, 'terrain');
    assert.equal(record.zoom, 2);
    assert.equal(record.updatedAt, clock.nowIso());
  }
  const terrain = atlasCellsToMapTerrain(records, { cellSize: 1 });
  const byColumn = new Map(terrain.cells.map((cell) => [`${String(cell.x)},${String(cell.z)}`, cell]));
  assert.equal(byColumn.get('1,2')?.blockName, 'oak_leaves');
  assert.equal(byColumn.get('1,2')?.height, 70);
  assert.equal(byColumn.get('2,2')?.blockName, 'stone');
  assert.equal(byColumn.get('2,2')?.height, 64);
  const snapshot = writer.terrainSnapshot();
  assert.ok(snapshot !== undefined);
  assert.equal(snapshot.cells.length, 2);
  assert.equal(snapshot.cellSize, 1);
  assert.equal(await writer.recordBlockSamples([]), 0);
  assert.equal(upserted.length, 1);
});

void test('protocol perception bridge invokes onBlockSamples after ingesting samples and isolates callback failures', async () => {
  const clock = new FakeClock();
  const world = new WorldModel({ clock });
  const observed: BlockSample[][] = [];
  let fail = false;
  const adapter = {
    world: {
      observeState: (): unknown => ({ available: true, observedAt: clock.nowMs(), state: stateValue() }),
      readBlockSamples: (query: { readonly positions: readonly { readonly x: number; readonly y: number; readonly z: number }[] }): unknown => ({
        available: true,
        samples: query.positions.slice(0, 1).map((position) => ({ position, name: 'grass_block' })),
      }),
    },
  };
  const bridge = createProtocolPerceptionBridge({
    adapter,
    world,
    clock,
    identity: IDENTITY,
    scope: IDENTITY,
    includeEntities: false,
    onBlockSamples: (samples): Promise<void> => {
      if (fail) return Promise.reject(new Error('writer down'));
      observed.push([...samples]);
      return Promise.resolve();
    },
  });
  await bridge.tickState();
  const ok = await bridge.tickBlocks();
  assert.equal(ok.ok, true);
  assert.equal(observed.length, 1);
  assert.ok((observed[0]?.length ?? 0) >= 1);
  fail = true;
  const failedCallback = await bridge.tickBlocks();
  assert.equal(failedCallback.ok, true, 'callback failure must not fail the block tick');
  assert.ok(bridge.stats.errors >= 1);
});
