import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMapService,
  perceptionScopeKey,
  type AtlasCellFilter,
  type AtlasCellRecord,
  type AtlasCoverageRecord,
  type AtlasHotspotRecord,
  type AtlasRepository,
  type MapService,
} from '../../src/modules/perception/index.ts';
import { renderMapImage } from '../../src/runtime/render/map-png.ts';
import {
  atlasCellsToMapCoverage,
  atlasCellsToMapTerrain,
  atlasCoverageToMapCoverage,
  createAtlasMapDataSource,
  createAtlasMapSource,
  loadAtlasMapData,
  loadAtlasMapLayers,
  terrainCellsToAtlasRecords,
  type AtlasMapReadAtlas,
} from '../../src/runtime/adapters/atlas-map-source.ts';
import {
  createMapApiHandler,
  type MapApiSceneResponse,
  type MapApiServices,
  type MapAtlasReader,
} from '../../src/interfaces/http/index.ts';
import type { SessionIdentity } from '../../src/ports/index.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import { createSessionRuntime } from '../../src/app/session-runtime.ts';

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const UPDATED_AT = '2026-12-24T00:00:00.000Z';

const IDENTITY: SessionIdentity = Object.freeze({
  serverKey: 'Atlas-Map',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'minecraft:Overworld',
  worldId: 'Save A',
});
const SCOPE = perceptionScopeKey(IDENTITY);
const OTHER_SCOPE = perceptionScopeKey({ serverKey: 'other', dimension: 'overworld' });

function makeClock(): { nowMs(): number; nowIso(): string } {
  return {
    nowMs: (): number => NOW,
    nowIso: (): string => new Date(NOW).toISOString(),
  };
}

function terrainRecord(overrides: Partial<AtlasCellRecord> = {}): AtlasCellRecord {
  return {
    scopeKey: SCOPE,
    layer: 'terrain',
    zoom: 1,
    cellX: 0,
    cellY: 0,
    cellZ: 0,
    payload: {},
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

void test('atlasCellsToMapTerrain projects bundle and single-cell terrain payloads into a visible terrain scene', () => {
  const records: readonly AtlasCellRecord[] = [
    terrainRecord({
      cellX: 2,
      cellZ: -3,
      payload: {
        cellSize: 4,
        label: 'Survey terrain',
        palette: { water: '#124466' },
        cells: [
          {
            x: 0,
            z: 0,
            kind: 'grass',
            color: '#7CB342',
            height: 64,
            blockName: 'short_grass',
            observedAt: 111,
          },
          { x: 4, z: 4, kind: 'water' },
          { x: 1, z: 1 },
        ],
      },
    }),
    terrainRecord({ cellX: -1, cellZ: 1, payload: { kind: 'sand', height: 63 } }),
    terrainRecord({ layer: 'semantic', payload: { kind: 'farmland' } }),
  ];

  const terrain = atlasCellsToMapTerrain(records);
  assert.equal(terrain.cellSize, 4);
  assert.equal(terrain.label, 'Survey terrain');
  assert.deepEqual(terrain.palette, { water: '#124466' });
  assert.equal(terrain.cells.length, 3);
  assert.equal(terrain.stats.records, 3);
  assert.equal(terrain.stats.usedRecords, 2);
  assert.equal(terrain.stats.skippedRecords, 1);
  assert.equal(terrain.stats.skippedCells, 1);
  assert.equal(terrain.stats.reasons['layer-mismatch'], 1);
  assert.equal(terrain.stats.reasons['invalid-cell'], 1);

  const grass = terrain.cells.find((cell) => cell.kind === 'grass');
  assert.ok(grass !== undefined);
  assert.equal(grass.x, 8);
  assert.equal(grass.z, -12);
  assert.equal(grass.color, '#7cb342');
  assert.equal(grass.height, 64);
  assert.equal(grass.blockName, 'short_grass');
  assert.equal(grass.observedAt, 111);

  const water = terrain.cells.find((cell) => cell.kind === 'water');
  assert.ok(water !== undefined);
  assert.equal(water.x, 12);
  assert.equal(water.z, -8);

  const sand = terrain.cells.find((cell) => cell.kind === 'sand');
  assert.ok(sand !== undefined);
  assert.equal(sand.x, -4);
  assert.equal(sand.z, 4);
  assert.equal(sand.height, 63);

  const zoomed = atlasCellsToMapTerrain(records, { zoom: 2 });
  assert.equal(zoomed.cells.length, 0);
  assert.equal(zoomed.stats.reasons['zoom-mismatch'], 2);
  assert.equal(zoomed.stats.reasons['layer-mismatch'], 1);

  const service: MapService = createMapService({
    clock: makeClock(),
    source: { terrain: () => terrain },
  });
  const scene = service.scene({
    bounds: { min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 80, z: 20 } },
    layers: ['terrain'],
    width: 256,
    height: 256,
  });
  assert.ok(scene.terrain !== undefined);
  assert.equal(scene.terrain.cellSize, 4);
  assert.equal(scene.terrain.cells.length, 3);
  assert.ok(scene.terrain.cells.some((cell) => cell.kind === 'grass' && cell.color === '#7cb342'));
  assert.equal(scene.terrain.cells.find((cell) => cell.kind === 'water')?.color, '#124466');
  assert.ok(scene.legend.some((entry) => entry.id === 'terrain:grass'));

  const image = renderMapImage(scene);
  assert.equal(image.mimeType, 'image/png');
  assert.ok(image.width > 0 && image.height > 0);
  assert.ok(image.imageBase64.startsWith('iVBORw0KGgo'));

  const encoded = terrainCellsToAtlasRecords(terrain, { scopeKey: SCOPE, updatedAt: UPDATED_AT });
  assert.ok(encoded.length > 0);
  assert.ok(encoded.every((record) => record.scopeKey === SCOPE && record.layer === 'terrain'));
  const roundTripped = atlasCellsToMapTerrain(encoded);
  const sortCells = <T extends { x: number; z: number }>(cells: readonly T[]): readonly T[] =>
    [...cells].sort((left, right) => left.x - right.x || left.z - right.z);
  assert.deepEqual(sortCells(roundTripped.cells), sortCells(terrain.cells));
});

void test('atlasCellsToMapTerrain safely ignores empty, malformed and unknown payloads and counts them', () => {
  const records: readonly AtlasCellRecord[] = [
    terrainRecord({ payload: {} }),
    terrainRecord({ payload: { cells: [] } }),
    terrainRecord({ payload: { cells: 'not-an-array' } }),
    terrainRecord({ payload: { cells: [null, { x: 'bad', z: 0, kind: 'grass' }, { x: 1, z: 2 }] } }),
    terrainRecord({ payload: { unrelated: true } }),
    terrainRecord({ payload: { color: '#112233' } }),
  ];

  const result = atlasCellsToMapTerrain(records);
  assert.equal(result.cells.length, 0);
  assert.equal(result.stats.records, 6);
  assert.equal(result.stats.usedRecords, 0);
  assert.equal(result.stats.skippedRecords, 6);
  assert.ok(result.stats.skippedCells >= 4);
  assert.equal(result.stats.reasons['empty-payload'], 1);
  assert.equal(result.stats.reasons['invalid-payload'], 1);
  assert.ok((result.stats.reasons['invalid-cell'] ?? 0) >= 4);
  assert.equal(result.cellSize, 1);

  assert.deepEqual(atlasCellsToMapTerrain([]).cells, []);

  const defaulted = atlasCellsToMapTerrain(
    [terrainRecord({ payload: { color: '#112233' } })],
    { defaultKind: 'generic' },
  );
  assert.equal(defaulted.cells.length, 1);
  const defaultedCell = defaulted.cells[0];
  assert.ok(defaultedCell !== undefined);
  assert.equal(defaultedCell.kind, 'generic');
  assert.equal(defaultedCell.color, '#112233');

  const blockNamed = atlasCellsToMapTerrain([
    terrainRecord({ cellX: 3, payload: { block: 'stone', elevation: 70 } }),
  ]);
  const blockNamedCell = blockNamed.cells[0];
  assert.ok(blockNamedCell !== undefined);
  assert.equal(blockNamedCell.kind, 'stone');
  assert.equal(blockNamedCell.blockName, 'stone');
  assert.equal(blockNamedCell.height, 70);
  assert.equal(blockNamedCell.x, 3);

  const conflict = atlasCellsToMapTerrain([
    terrainRecord({ payload: { cellSize: 4, kind: 'grass' } }),
    terrainRecord({ payload: { cellSize: 2, kind: 'water' } }),
  ]);
  assert.equal(conflict.cells.length, 1);
  assert.equal(conflict.stats.reasons['cell-size-conflict'], 1);
});

void test('atlasCoverageToMapCoverage and atlasCellsToMapCoverage project coverage grids for MapService', () => {
  const coverage: readonly AtlasCoverageRecord[] = [
    {
      scopeKey: SCOPE,
      regionX: 0,
      regionZ: 0,
      exploredAt: '2026-06-01T00:00:02.000Z',
      source: 'protocol-observed',
    },
    {
      scopeKey: SCOPE,
      regionX: 1,
      regionZ: 2,
      exploredAt: '2026-06-01T00:00:03.000Z',
      source: 'protocol-observed',
    },
  ];

  const projected = atlasCoverageToMapCoverage(coverage, { regionSize: 8 });
  assert.equal(projected.cellSize, 8);
  assert.equal(projected.cells.length, 2);
  const firstProjected = projected.cells[0];
  const secondProjected = projected.cells[1];
  assert.ok(firstProjected !== undefined);
  assert.ok(secondProjected !== undefined);
  assert.equal(firstProjected.x, 0);
  assert.equal(firstProjected.z, 0);
  assert.equal(firstProjected.explored, true);
  assert.equal(firstProjected.observedAt, Date.parse('2026-06-01T00:00:02.000Z'));
  assert.equal(secondProjected.x, 8);
  assert.equal(secondProjected.z, 16);
  assert.equal(projected.stats.usedRecords, 2);

  const baseCoverage = coverage[0];
  assert.ok(baseCoverage !== undefined);
  const invalid = atlasCoverageToMapCoverage([
    { ...baseCoverage, regionX: Number.NaN },
    { ...baseCoverage, exploredAt: 'not-a-date' },
  ]);
  assert.equal(invalid.cells.length, 1);
  assert.equal(invalid.cells[0]?.observedAt, undefined);
  assert.equal(invalid.stats.reasons['invalid-record'], 1);

  const scene = createMapService({
    clock: makeClock(),
    source: { coverage: () => projected },
  }).scene({
    bounds: { min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 80, z: 20 } },
    layers: ['coverage'],
  });
  assert.ok(scene.coverage !== undefined);
  assert.equal(scene.coverage.exploredCount, 2);
  assert.equal(scene.coverage.unexploredCount, 0);
  assert.ok(scene.legend.some((entry) => entry.id === 'coverage:explored'));

  const cellCoverage = atlasCellsToMapCoverage([
    terrainRecord({
      layer: 'coverage',
      cellX: 1,
      cellZ: 2,
      payload: { cellSize: 4, cells: [{ explored: false }, { x: 4, z: 4 }] },
    }),
  ]);
  assert.equal(cellCoverage.cellSize, 4);
  assert.equal(cellCoverage.cells.length, 2);
  const firstCellCoverage = cellCoverage.cells[0];
  const secondCellCoverage = cellCoverage.cells[1];
  assert.ok(firstCellCoverage !== undefined);
  assert.ok(secondCellCoverage !== undefined);
  assert.equal(firstCellCoverage.x, 4);
  assert.equal(firstCellCoverage.explored, false);
  assert.equal(secondCellCoverage.x, 8);
  assert.equal(secondCellCoverage.explored, true);
});

interface AtlasReaderCalls {
  readonly hotspots: string[];
  readonly cells: { readonly scopeKey: string; readonly filter: AtlasCellFilter | undefined }[];
  readonly coverage: string[];
}

function hotspotRecord(id: string, scopeKey: string): AtlasHotspotRecord {
  return {
    scopeKey,
    id,
    type: 'place',
    subtype: 'home',
    label: `Home ${id}`,
    confidence: 0.8,
    centroid: { x: 0, y: 64, z: 0 },
    status: 'active',
    evidence: [],
    metadata: {},
    firstSeen: '2026-12-20T00:00:00.000Z',
    lastSeen: UPDATED_AT,
    updatedAt: UPDATED_AT,
  };
}

function createAtlasReaderFixture(): { atlas: MapAtlasReader & AtlasMapReadAtlas; calls: AtlasReaderCalls } {
  const calls: AtlasReaderCalls = { hotspots: [], cells: [], coverage: [] };
  const atlas: MapAtlasReader & AtlasMapReadAtlas = {
    listHotspots: (scopeKey: string): Promise<AtlasHotspotRecord[]> => {
      calls.hotspots.push(scopeKey);
      return Promise.resolve([hotspotRecord('home', SCOPE), hotspotRecord('other-home', OTHER_SCOPE)]);
    },
    listCells: (scopeKey: string, filter?: AtlasCellFilter): Promise<AtlasCellRecord[]> => {
      calls.cells.push({ scopeKey, filter });
      return Promise.resolve([
        terrainRecord({ payload: { kind: 'grass' } }),
        terrainRecord({ scopeKey: OTHER_SCOPE, cellX: 99, payload: { kind: 'other-scope' } }),
      ]);
    },
    listCoverage: (scopeKey: string): Promise<AtlasCoverageRecord[]> => {
      calls.coverage.push(scopeKey);
      return Promise.resolve([
        { scopeKey: SCOPE, regionX: 0, regionZ: 0, exploredAt: UPDATED_AT, source: 'test' },
        { scopeKey: OTHER_SCOPE, regionX: 1, regionZ: 1, exploredAt: UPDATED_AT, source: 'test' },
      ]);
    },
  };
  return { atlas, calls };
}

void test('createAtlasMapSource loads only the requested scope and its data feeds createMapService terrain and coverage', async () => {
  const { atlas, calls } = createAtlasReaderFixture();
  const source = createAtlasMapSource({ atlas, scopeKey: () => SCOPE });
  const data = await loadAtlasMapData(atlas, SCOPE);

  assert.equal(data.scopeKey, SCOPE);
  assert.equal(data.hotspots.length, 1);
  assert.equal(data.hotspots[0]?.id, 'home');
  assert.ok(data.terrain !== undefined);
  assert.equal(data.terrain.cells.length, 1);
  assert.equal(data.terrain.cells[0]?.kind, 'grass');
  assert.ok(data.coverage !== undefined);
  assert.equal(data.coverage.cells.length, 1);
  assert.equal(data.terrain.cells.some((cell) => cell.kind === 'other-scope'), false);

  assert.deepEqual(calls.hotspots, [SCOPE]);
  assert.equal(calls.cells.length, 1);
  const cellCall = calls.cells[0];
  assert.ok(cellCall !== undefined);
  assert.equal(cellCall.scopeKey, SCOPE);
  assert.deepEqual(cellCall.filter, { layer: 'terrain' });
  assert.deepEqual(calls.coverage, [SCOPE]);

  const loaded = await source.load();
  assert.equal(loaded.scopeKey, SCOPE);
  assert.ok(loaded.terrain !== undefined);
  assert.deepEqual(loaded.terrain.cells, data.terrain.cells);
  const layers = await source.loadLayers();
  assert.equal(layers.stats.terrain.records, 2);
  assert.equal(layers.stats.terrain.reasons['scope-mismatch'], 1);

  const service = createMapService({
    clock: makeClock(),
    source: createAtlasMapDataSource(data),
  });
  const scene = service.scene({
    bounds: { min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 80, z: 20 } },
    layers: ['terrain', 'coverage', 'places'],
  });
  assert.equal(scene.terrain?.cells.length, 1);
  assert.equal(scene.coverage?.exploredCount, 1);
  assert.ok(scene.hotspots.some((hotspot) => hotspot.id === 'home'));

  const onlyHotspots: AtlasMapReadAtlas = {
    listHotspots: (): Promise<AtlasHotspotRecord[]> => Promise.resolve([]),
  };
  const layersOnly = await loadAtlasMapLayers(onlyHotspots, SCOPE);
  assert.equal(layersOnly.terrain, undefined);
  assert.equal(layersOnly.coverage, undefined);
  assert.equal((await loadAtlasMapData(onlyHotspots, SCOPE)).stats.terrain.records, 0);
});

void test('map API atlas-backed scenes include atlas_cells terrain and atlas_coverage when the reader provides listCells/listCoverage', async () => {
  const { atlas, calls } = createAtlasReaderFixture();
  const services: MapApiServices = { clock: makeClock(), atlas };
  const handler = createMapApiHandler(services);
  const response = await handler(new Request(
    `http://local/api/map/scene?scopeKey=${encodeURIComponent(SCOPE)}&bounds=-20,-20,20,20&layers=terrain,coverage`,
  ));
  assert.equal(response.status, 200);
  const body = await response.json() as MapApiSceneResponse;
  assert.equal(body.ok, true);
  const bodyTerrain = body.scene.terrain;
  assert.ok(bodyTerrain !== undefined);
  assert.equal(bodyTerrain.cells.length, 1);
  assert.equal(bodyTerrain.cells[0]?.kind, 'grass');
  assert.equal(body.scene.coverage?.exploredCount, 1);
  const apiCellCall = calls.cells[0];
  assert.ok(apiCellCall !== undefined);
  assert.equal(apiCellCall.scopeKey, SCOPE);
  assert.deepEqual(apiCellCall.filter, { layer: 'terrain' });

  const legacyReader: MapApiServices = {
    clock: makeClock(),
    atlas: { listHotspots: (): Promise<AtlasHotspotRecord[]> => Promise.resolve([]) },
  };
  const legacyResponse = await createMapApiHandler(legacyReader)(
    new Request(`http://local/api/map/scene?scopeKey=${encodeURIComponent(SCOPE)}`),
  );
  assert.equal(legacyResponse.status, 200);
  const legacyBody = await legacyResponse.json() as MapApiSceneResponse;
  assert.equal(legacyBody.scene.terrain, undefined);
  assert.equal(legacyBody.scene.coverage, undefined);
});

void test('SessionRuntime preloads atlas terrain and coverage into its default MapService snapshot', async () => {
  const { atlas, calls } = createAtlasReaderFixture();
  const runtime = await createSessionRuntime({
    core: { platform: { ...nodePlatform, clock: makeClock() }, atlasRepository: atlas as unknown as AtlasRepository },
    identity: IDENTITY,
    passive: { enabled: false },
  });
  try {
    assert.deepEqual(calls.hotspots, [SCOPE]);
    assert.equal(calls.cells.length, 1);
    assert.equal(calls.cells[0]?.scopeKey, SCOPE);
    const scene = runtime.mapService.scene({
      bounds: { min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 80, z: 20 } },
      layers: ['terrain', 'coverage', 'places'],
    });
    assert.equal(scene.terrain?.cells.length, 1);
    assert.equal(scene.coverage?.exploredCount, 1);
    assert.ok(scene.hotspots.some((hotspot) => hotspot.id === 'home'));
  } finally {
    await runtime.dispose();
  }
});
