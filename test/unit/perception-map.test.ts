import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, inflateSync } from 'node:zlib';

import { createMapScene } from '../../src/modules/perception/builders.ts';
import {
  createMapLayout,
  pixelToWorld,
  resolveHotspotStyle,
  resolveTerrainColor,
  worldToPixel,
} from '../../src/modules/perception/map-layout.ts';
import {
  createMapService,
  type AtlasMapScene,
  type MapClock,
  type MapCoverageInput,
  type MapDataSource,
  type MapLiveEntity,
  type MapSceneRequest,
  type MapService,
  type MapTerrainInput,
} from '../../src/modules/perception/map-service.ts';
import { WorldModel } from '../../src/modules/perception/world-model.ts';
import {
  encodePngRgba,
  renderMapImage,
  renderMapPng,
} from '../../src/runtime/render/map-png.ts';
import type {
  Bounds3D,
  MapHotspot,
  MapScene,
  PerceivedFeature,
  PerceivedPlace,
  Vec2,
  WorldSignalScope,
} from '../../src/modules/perception/types.ts';

const NOW = 10_000;
const OLD_OBSERVED_AT = NOW - 600_000;
const scope: WorldSignalScope = { serverKey: 'test-server', dimension: 'overworld', worldId: 'world-1' };
const FULL_VIEW: MapSceneRequest = { center: { x: 12, z: 10 }, radius: 24, width: 512, height: 512 };
const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SMALL_BOUNDS: Bounds3D = { min: { x: -8, y: 60, z: -8 }, max: { x: 10, y: 70, z: 10 } };

const ownerEntity: MapLiveEntity = {
  id: 'owner-1',
  kind: 'owner',
  label: 'Owner',
  position: { x: 3, y: 64, z: 2 },
  yawDeg: 90,
  confidence: 0.99,
  observedAt: NOW - 100,
  source: 'protocol-observed',
};

const oldEntity: MapLiveEntity = {
  id: 'mob-1',
  kind: 'hostile',
  label: 'Skeleton',
  position: { x: 6, y: 64, z: 5 },
  confidence: 0.7,
  observedAt: OLD_OBSERVED_AT,
  source: 'protocol-observed',
};

const treeFeature: PerceivedFeature = {
  id: 'feature:tree:1',
  kind: 'tree',
  label: 'Oak tree',
  bounds: { min: { x: 12, y: 64, z: 12 }, max: { x: 14, y: 70, z: 14 } },
  anchor: { x: 13, y: 64, z: 13 },
  sampleCount: 18,
  blockCounts: { oak_log: 4, oak_leaves: 14 },
  attributes: { species: ['oak'] },
  confidence: 0.9,
};

const terrainInput: MapTerrainInput = {
  cellSize: 4,
  label: 'Survey terrain',
  palette: { water: '#124466' },
  cells: [
    { x: -8, z: -8, kind: 'grass' },
    { x: -4, z: -8, kind: 'water' },
    { x: 8, z: 4, kind: 'grass' },
    { x: 12, z: 4, kind: 'sand', color: '#c2b280' },
  ],
};

const coverageInput: MapCoverageInput = {
  cellSize: 4,
  cells: [
    { x: -8, z: -8, explored: true, observedAt: NOW - 1000 },
    { x: 32, z: 30, explored: false },
  ],
};

function at<T>(items: readonly T[], index = 0): T {
  const value = items[index];
  assert.ok(value !== undefined, `missing item at index ${index}`);
  return value;
}

function assertClose(actual: number, expected: number, tolerance = 1e-9): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `expected ${actual} to be within ${tolerance} of ${expected}`,
  );
}

interface ClockState {
  now: number;
}

function makeClock(state: ClockState): MapClock & { nowIso(): string } {
  return {
    nowMs: () => state.now,
    nowIso: () => new Date(state.now).toISOString(),
  };
}

function basePlace(
  overrides: Partial<PerceivedPlace> & Pick<PerceivedPlace, 'id' | 'type' | 'label' | 'bounds' | 'centroid'>,
): PerceivedPlace {
  return {
    affiliation: 'discovered',
    evidence: [],
    confidence: 0.9,
    firstSeenAt: NOW - 5000,
    lastSeenAt: NOW - 1000,
    ...overrides,
  };
}

function createFixture(): { state: ClockState; model: WorldModel; service: MapService } {
  const state: ClockState = { now: NOW };
  const clock = makeClock(state);
  const model = new WorldModel({ clock });
  model.upsertPlace(basePlace({
    id: 'place:home',
    type: 'home',
    label: 'Home',
    affiliation: 'owner',
    ownerRef: 'owner-1',
    bounds: { min: { x: -2, y: 64, z: -2 }, max: { x: 4, y: 70, z: 4 } },
    centroid: { x: 1, y: 64, z: 1 },
    evidence: [
      {
        id: 'ev-home-1',
        at: NOW - 5000,
        source: 'adapter-mod',
        action: 'place',
        actorRef: 'owner-1',
        actorName: 'Owner',
        actorRole: 'owner',
        confidence: 0.9,
        position: { x: 1, y: 64, z: 1 },
        blockName: 'oak_planks',
        detail: { memoryRef: 'memory:event:home-1' },
      },
      {
        id: 'ev-home-2',
        at: NOW - 2000,
        source: 'protocol-observed',
        action: 'use',
        actorRole: 'owner',
        actorName: 'Owner',
        confidence: 0.85,
      },
    ],
    confidence: 0.95,
    firstSeenAt: NOW - 5000,
    lastSeenAt: NOW - 1000,
    memoryRef: 'memory:home',
  }));
  model.upsertPlace(basePlace({
    id: 'place:farm',
    type: 'farm',
    label: 'Wheat farm',
    affiliation: 'self',
    bounds: { min: { x: 20, y: 63, z: 10 }, max: { x: 30, y: 66, z: 20 } },
    centroid: { x: 25, y: 63, z: 15 },
    evidence: [
      {
        id: 'ev-farm-1',
        at: NOW - 3000,
        source: 'runtime',
        action: 'plant',
        actorRole: 'self',
        confidence: 0.92,
        position: { x: 24, y: 63, z: 14 },
      },
    ],
    confidence: 0.9,
    firstSeenAt: NOW - 4000,
    lastSeenAt: NOW - 500,
    memoryRef: 'memory:farm',
  }));
  const accepted = model.observeThreat({
    id: 'threat:zombie:1',
    kind: 'hostile-entity',
    priority: 'high',
    target: { id: 'zombie-1', name: 'zombie', category: 'hostile' },
    position: { x: 8, y: 64, z: 6 },
    confidence: 0.8,
    observedAt: NOW - 300,
    expiresAt: NOW + 2000,
    source: 'protocol-observed',
    detail: { health: 20 },
  });
  assert.equal(accepted, true);
  const service = createMapService({ clock, source: model, scope });
  return { state, model, service };
}

function fullScene(service: MapService, extra: Partial<MapSceneRequest> = {}): AtlasMapScene {
  const request: MapSceneRequest = {
    ...FULL_VIEW,
    entities: [ownerEntity, oldEntity],
    features: [treeFeature],
    terrain: terrainInput,
    coverage: coverageInput,
    ...extra,
  };
  return service.scene(request);
}

void test('MapService projects WorldModel places/threats into a complete render-ready scene', () => {
  const { service } = createFixture();
  assert.deepEqual(service.scope, scope);
  assert.equal('staleAfterMs' in service.config, false);

  const scene = fullScene(service);
  assert.equal(scene.generatedAt, NOW);
  assert.deepEqual(scene.scope, scope);
  assert.deepEqual(scene.center, { x: 12, z: 10 });
  assert.equal(scene.zoom, 1);
  assert.equal(scene.pixelWidth, 512);
  assert.equal(scene.pixelHeight, 512);
  assertClose(scene.pixelsPerBlock, 512 / 48);
  assert.deepEqual(scene.transform.worldOrigin, { x: 12, z: 10 });
  assert.deepEqual(scene.transform.pixelOrigin, { x: 256, y: 256, z: 0 });
  assertClose(scene.transform.pixelsPerBlock, 512 / 48);
  assert.equal(scene.transform.rotationDeg, undefined);
  assert.deepEqual(scene.bounds, { min: { x: -12, y: 63, z: -14 }, max: { x: 36, y: 70, z: 34 } });
  assert.equal(scene.truncated, false);

  // Hotspots: layer rank -> priority desc -> id asc; markers are 1..N.
  assert.deepEqual(
    scene.hotspots.map((hotspot) => hotspot.id),
    [
      'place:farm',
      'place:home',
      'feature:tree:1',
      'threat:zombie:1',
      'live:mob-1',
      'live:owner-1',
    ],
  );
  assert.deepEqual(scene.hotspots.map((hotspot) => hotspot.marker), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(
    scene.hotspots.map((hotspot) => hotspot.layerId),
    ['places', 'places', 'hotspots', 'threats', 'live-entities', 'live-entities'],
  );
  assert.deepEqual(
    scene.hotspots.map((hotspot) => hotspot.status),
    ['active', 'active', 'active', 'active', 'live', 'live'],
  );
  const home = at(scene.hotspots, 1);
  assert.equal(home.type, 'place');
  assert.equal(home.subtype, 'home');
  assert.equal(home.label, 'Home');
  assert.equal(home.affiliation, 'owner');
  assert.equal(home.confidence, 0.95);
  assert.equal(home.memoryRef, 'memory:home');
  assert.equal(home.placeId, 'place:home');
  assert.deepEqual(home.center, { x: 1, z: 1 });
  assert.deepEqual(home.bounds, { min: { x: -2, y: 64, z: -2 }, max: { x: 4, y: 70, z: 4 } });
  const zombie = at(scene.hotspots, 3);
  assert.equal(zombie.layer, 'threats');
  assert.equal(zombie.subtype, 'hostile-entity');
  assert.equal(zombie.priority, 3);
  assert.deepEqual(zombie.center, { x: 8, z: 6 });
  assert.equal(at(scene.hotspots, 4).subtype, 'hostile');
  assert.equal(at(scene.hotspots, 5).subtype, 'owner');

  // Layers (only layers with content after filtering).
  assert.deepEqual(
    scene.layers.map((layer) => layer.id),
    ['terrain', 'coverage', 'places', 'hotspots', 'threats', 'live-entities'],
  );
  assert.deepEqual(
    scene.layers.map((layer) => layer.kind),
    ['terrain', 'terrain', 'places', 'overlay', 'threats', 'realtime'],
  );
  assert.deepEqual(
    scene.layers.map((layer) => layer.hotspots.length),
    [0, 0, 2, 1, 1, 2],
  );
  const terrainLayer = at(scene.layers);
  assert.equal(terrainLayer.label, 'Terrain');
  assert.equal(terrainLayer.visible, true);
  assert.equal(terrainLayer.style?.['cellCount'], 4);
  const liveLayer = at(scene.layers, 5);
  assert.equal(liveLayer.label, 'Live entities');
  assert.deepEqual(liveLayer.hotspots.map((hotspot) => hotspot.marker), [5, 6]);

  // Terrain and coverage payloads.
  const terrainData = scene.terrain;
  const coverageData = scene.coverage;
  assert.ok(terrainData !== undefined);
  assert.ok(coverageData !== undefined);
  assert.equal(terrainData.cellSize, 4);
  assert.equal(terrainData.label, 'Survey terrain');
  assert.equal(terrainData.cells.length, 4);
  const waterCell = terrainData.cells.find((cell) => cell.kind === 'water');
  assert.equal(waterCell?.color, '#124466');
  const sandCell = terrainData.cells.find((cell) => cell.kind === 'sand');
  assert.equal(sandCell?.color, '#c2b280');
  const grassCell = terrainData.cells.find((cell) => cell.kind === 'grass');
  assert.equal(grassCell?.color, '#3f7d3a');
  assert.equal(coverageData.cellSize, 4);
  assert.equal(coverageData.exploredCount, 1);
  assert.equal(coverageData.unexploredCount, 1);
  assert.equal(coverageData.cells.length, 2);

  // Legend: one entry per layer/category (+ terrain kinds + coverage states).
  assert.deepEqual(scene.legend.map((entry) => entry.id), [
    'terrain:grass',
    'terrain:sand',
    'terrain:water',
    'coverage:explored',
    'coverage:unexplored',
    'places:place:farm',
    'places:place:home',
    'hotspots:feature:tree',
    'threats:threat:hostile-entity',
    'live-entities:entity:hostile',
    'live-entities:entity:owner',
  ]);
  assert.deepEqual(
    scene.legend.map((entry) => entry.count),
    [2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  );
  const legendByColor = new Map(scene.legend.map((entry) => [entry.id, entry]));
  assert.equal(legendByColor.get('places:place:farm')?.color, '#84cc16');
  assert.equal(legendByColor.get('places:place:farm')?.label, 'Farm');
  assert.equal(legendByColor.get('places:place:home')?.color, '#f59e0b');
  assert.equal(legendByColor.get('places:place:home')?.icon, 'square');
  assert.equal(legendByColor.get('hotspots:feature:tree')?.color, '#22c55e');
  assert.equal(legendByColor.get('hotspots:feature:tree')?.label, 'Tree');
  assert.equal(legendByColor.get('threats:threat:hostile-entity')?.color, '#ef4444');
  assert.equal(legendByColor.get('threats:threat:hostile-entity')?.icon, 'diamond');
  assert.equal(legendByColor.get('threats:threat:hostile-entity')?.label, 'Hostile entity');
  assert.equal(legendByColor.get('live-entities:entity:hostile')?.color, '#dc2626');
  assert.equal(legendByColor.get('live-entities:entity:hostile')?.icon, 'circle');
  assert.equal(legendByColor.get('live-entities:entity:owner')?.color, '#f472b6');
  assert.equal(legendByColor.get('terrain:water')?.color, '#124466');
  assert.equal(legendByColor.get('coverage:explored')?.color, '#38bdf8');
  assert.equal(legendByColor.get('coverage:unexplored')?.color, '#0f172a');
  for (const entry of scene.legend) {
    assert.match(entry.color, /^#[0-9a-f]{6}$/);
    assert.equal(entry.hotspotType === undefined, entry.layerId === 'terrain' || entry.layerId === 'coverage');
  }
  const legendTotal = scene.legend.reduce((sum, entry) => sum + entry.count, 0);
  assert.equal(legendTotal, scene.hotspots.length + terrainData.cells.length + coverageData.cells.length);

  // Hotspot index matches hotspots and legend colors one-to-one.
  assert.equal(scene.hotspotIndex.length, scene.hotspots.length);
  for (let index = 0; index < scene.hotspots.length; index += 1) {
    const hotspot = at(scene.hotspots, index);
    const entry = at(scene.hotspotIndex, index);
    const style = resolveHotspotStyle(hotspot);
    assert.equal(entry.marker, hotspot.marker);
    assert.equal(entry.marker, index + 1);
    assert.equal(entry.id, hotspot.id);
    assert.equal(entry.type, hotspot.type);
    assert.equal(entry.label, hotspot.label);
    assert.equal(entry.layerId, hotspot.layerId);
    assert.equal(entry.status, hotspot.status);
    assert.equal(entry.color, style.color);
    assert.equal(entry.confidence, hotspot.confidence);
    assert.deepEqual(entry.center, hotspot.center);
    const pixel = worldToPixel(scene.transform, hotspot.center);
    assertClose(entry.pixel.x, pixel.x);
    assertClose(entry.pixel.y, pixel.y);
    assert.equal(entry.inCanvas, true);
    const legendEntry = scene.legend.find((candidate) => candidate.id === `${hotspot.layerId}:${style.categoryId}`);
    assert.ok(legendEntry !== undefined);
    assert.equal(legendEntry.color, entry.color);
    assert.equal(legendEntry.count, 1);
  }
  assert.equal(scene.metadata['source'], 'map-service');
  assert.equal(scene.metadata['totalHotspots'], 6);
  assert.equal(scene.metadata['selectedHotspots'], 6);
  assert.equal(scene.metadata['markerCount'], 6);
  assert.equal(scene.metadata['skippedHotspots'], 0);
  assert.equal(scene.metadata['truncated'], false);
  assert.deepEqual(scene.metadata['layerIds'], ['terrain', 'coverage', 'places', 'hotspots', 'threats', 'live-entities']);

  // legend() convenience wrapper mirrors scene().legend.
  assert.deepEqual(service.legend(FULL_VIEW), service.scene(FULL_VIEW).legend);
});

void test('world<->pixel transform round-trips for both fit layouts and rotated transforms', () => {
  const { service } = createFixture();
  const scene = service.scene({
    bounds: { min: { x: -10, y: 60, z: 5 }, max: { x: 30, y: 70, z: 25 } },
    width: 640,
    height: 320,
  });
  assert.equal(scene.pixelsPerBlock, 16);
  assert.equal(scene.pixelWidth, 640);
  assert.equal(scene.pixelHeight, 320);
  assert.deepEqual(scene.center, { x: 10, z: 15 });
  assert.deepEqual(worldToPixel(scene.transform, { x: -10, z: 5 }), { x: 0, y: 0 });
  assert.deepEqual(worldToPixel(scene.transform, { x: 30, z: 25 }), { x: 640, y: 320 });
  assert.deepEqual(worldToPixel(scene.transform, scene.center), { x: 320, y: 160 });

  const points: readonly Vec2[] = [
    { x: -10, z: 5 },
    { x: 30, z: 25 },
    { x: 10, z: 15 },
    { x: 17.5, z: -3.25 },
    { x: -42.125, z: 99.5 },
  ];
  for (const point of points) {
    const pixel = worldToPixel(scene.transform, point);
    const roundTrip = pixelToWorld(scene.transform, pixel);
    assertClose(roundTrip.x, point.x);
    assertClose(roundTrip.z, point.z);
    const backToPixel = worldToPixel(scene.transform, roundTrip);
    assertClose(backToPixel.x, pixel.x);
    assertClose(backToPixel.y, pixel.y);
  }

  // Letterboxed (contain) layout: square bounds in a 640x320 canvas.
  const letterbox = createMapLayout({
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 0, z: 10 } },
    width: 640,
    height: 320,
  });
  assert.equal(letterbox.pixelsPerBlock, 32);
  assert.deepEqual(letterbox.transform.pixelOrigin, { x: 320, y: 160, z: 0 });
  assert.deepEqual(worldToPixel(letterbox.transform, { x: 0, z: 0 }), { x: 160, y: 0 });
  assert.deepEqual(worldToPixel(letterbox.transform, { x: 10, z: 10 }), { x: 480, y: 320 });

  // Rotated transform: world→pixel→world still round-trips.
  const rotated = {
    worldOrigin: { x: 5, z: 7 },
    pixelOrigin: { x: 100, y: 80, z: 0 },
    pixelsPerBlock: 3.5,
    rotationDeg: 37,
  };
  for (const point of points) {
    const pixel = worldToPixel(rotated, point);
    const roundTrip = pixelToWorld(rotated, pixel);
    assertClose(roundTrip.x, point.x, 1e-9);
    assertClose(roundTrip.z, point.z, 1e-9);
  }
});

void test('scene framing derives bounds from data, center/radius, or the empty fallback', () => {
  const { service } = createFixture();
  const framed = service.scene({ bounds: SMALL_BOUNDS, width: 256, height: 256 });
  assert.deepEqual(framed.bounds, SMALL_BOUNDS);
  assert.deepEqual(framed.hotspots.map((hotspot) => hotspot.id), ['place:home', 'threat:zombie:1']);
  assert.deepEqual(framed.hotspots.map((hotspot) => hotspot.marker), [1, 2]);
  assert.deepEqual(framed.hotspotIndex.map((entry) => entry.marker), [1, 2]);

  // Reversed bounds are normalized; culling result is identical.
  const reversed = service.scene({
    bounds: { min: { x: 10, y: 70, z: 10 }, max: { x: -8, y: 60, z: -8 } },
    width: 256,
    height: 256,
  });
  assert.deepEqual(reversed.bounds, SMALL_BOUNDS);
  assert.deepEqual(reversed.hotspots.map((hotspot) => hotspot.id), ['place:home', 'threat:zombie:1']);

  // center/radius framing (y range comes from the selected data extent).
  const radial = service.scene({ center: { x: 12, z: 10 }, radius: 10, width: 200, height: 200 });
  assert.deepEqual(radial.bounds, { min: { x: 2, y: 63, z: 0 }, max: { x: 22, y: 70, z: 20 } });
  assert.deepEqual(
    radial.hotspots.map((hotspot) => hotspot.id),
    ['place:farm', 'place:home', 'threat:zombie:1'],
  );

  // radius without center uses the data center; invalid radius falls back to config default.
  const centeredOnData = service.scene({ radius: 5, width: 200, height: 200 });
  assert.deepEqual(centeredOnData.center, { x: 14, z: 9 });
  assert.deepEqual(centeredOnData.bounds.min, { x: 9, y: 63, z: 4 });
  assert.deepEqual(centeredOnData.bounds.max, { x: 19, y: 70, z: 14 });
  const fallbackRadius = service.scene({ center: { x: 0, z: 0 }, radius: -5, width: 200, height: 200 });
  assert.deepEqual(fallbackRadius.bounds.min, { x: -32, y: 63, z: -32 });
  assert.deepEqual(fallbackRadius.bounds.max, { x: 32, y: 70, z: 32 });

  // Auto bounds: data extent plus padding.
  const auto = service.scene({ padding: 5 });
  assert.deepEqual(auto.bounds, { min: { x: -7, y: 63, z: -7 }, max: { x: 35, y: 70, z: 25 } });
  assert.equal(auto.hotspots.length, 3);

  // includeOutsideBounds keeps/numbers out-of-view hotspots and flags them in the index.
  const outside = service.scene({
    bounds: SMALL_BOUNDS,
    width: 256,
    height: 256,
    includeOutsideBounds: true,
  });
  assert.deepEqual(outside.hotspots.map((hotspot) => hotspot.id), ['place:farm', 'place:home', 'threat:zombie:1']);
  assert.deepEqual(outside.hotspots.map((hotspot) => hotspot.marker), [1, 2, 3]);
  assert.equal(outside.hotspotIndex.find((entry) => entry.id === 'place:farm')?.inCanvas, false);
  assert.equal(outside.hotspotIndex.find((entry) => entry.id === 'place:home')?.inCanvas, true);

  // Empty data source: deterministic fallback view, no layers/hotspots/legend.
  const empty = createMapService({ clock: makeClock({ now: NOW }) });
  const emptyScene = empty.scene();
  assert.deepEqual(emptyScene.bounds, { min: { x: -32, y: 0, z: -32 }, max: { x: 32, y: 0, z: 32 } });
  assert.deepEqual(emptyScene.center, { x: 0, z: 0 });
  assert.equal(emptyScene.pixelWidth, 1024);
  assert.equal(emptyScene.pixelHeight, 1024);
  assert.deepEqual(emptyScene.hotspots, []);
  assert.deepEqual(emptyScene.layers, []);
  assert.deepEqual(emptyScene.legend, []);
  assert.deepEqual(emptyScene.hotspotIndex, []);
  assert.equal(emptyScene.terrain, undefined);
  assert.equal(emptyScene.coverage, undefined);
  assert.equal(emptyScene.truncated, false);
  assert.equal(emptyScene.metadata['markerCount'], 0);
  assert.deepEqual(empty.hotspots(), []);
  assert.equal(empty.inspectHotspot('place:none'), null);
});

void test('width/height/zoom clamping handles wide, tiny and non-finite requests', () => {
  const { service } = createFixture();
  const wideBounds: Bounds3D = { min: { x: 0, y: 64, z: 0 }, max: { x: 1000, y: 64, z: 1 } };
  const wide = service.scene({ bounds: wideBounds, width: 4096 });
  assert.equal(wide.pixelWidth, 2048);
  assert.equal(wide.pixelHeight, 128);
  assert.equal(wide.pixelsPerBlock, 2.048);

  const tiny = service.scene({ bounds: wideBounds, width: 4, height: 4 });
  assert.equal(tiny.pixelWidth, 128);
  assert.equal(tiny.pixelHeight, 128);
  const huge = service.scene({ bounds: wideBounds, width: 100_000, height: 999_999 });
  assert.equal(huge.pixelWidth, 2048);
  assert.equal(huge.pixelHeight, 2048);

  const tallBounds: Bounds3D = { min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 64, z: 1000 } };
  const tall = service.scene({ bounds: tallBounds, height: 4096 });
  assert.equal(tall.pixelHeight, 2048);
  assert.equal(tall.pixelWidth, 128);

  const aspectBounds: Bounds3D = { min: { x: 0, y: 64, z: 0 }, max: { x: 200, y: 64, z: 100 } };
  const aspect = service.scene({ bounds: aspectBounds });
  assert.equal(aspect.pixelWidth, 1024);
  assert.equal(aspect.pixelHeight, 512);

  const square: Bounds3D = { min: { x: 0, y: 64, z: 0 }, max: { x: 100, y: 64, z: 100 } };
  const zoomed = service.scene({ bounds: square, width: 200, height: 200, zoom: 2 });
  assert.equal(zoomed.zoom, 2);
  assert.equal(zoomed.pixelsPerBlock, 4);
  assert.deepEqual(zoomed.transform.pixelOrigin, { x: 100, y: 100, z: 0 });
  assert.equal(service.scene({ bounds: square, zoom: 1000 }).zoom, 64);
  assert.equal(service.scene({ bounds: square, zoom: -3 }).zoom, 1);
  assert.equal(service.scene({ bounds: square, zoom: 0 }).zoom, 1);
  assert.equal(service.scene({ bounds: square, zoom: Number.NaN }).zoom, 1);

  const badBounds: Bounds3D = { min: { x: Number.NaN, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } };
  const fallback = service.scene({ bounds: badBounds, width: Number.NaN, height: Number.NaN });
  // Auto extent is 36x26 blocks (after default padding), so a 1024-wide canvas yields 740 high.
  assert.equal(fallback.pixelWidth, 1024);
  assert.equal(fallback.pixelHeight, 740);
  assert.deepEqual(fallback.bounds, { min: { x: -4, y: 63, z: -4 }, max: { x: 32, y: 70, z: 22 } });
});

void test('layer allowlists filter hotspots, terrain, coverage and legend', () => {
  const { service } = createFixture();
  const base: MapSceneRequest = {
    ...FULL_VIEW,
    width: 256,
    height: 256,
    entities: [ownerEntity, oldEntity],
    features: [treeFeature],
    terrain: terrainInput,
    coverage: coverageInput,
  };

  const placesOnly = service.scene({ ...base, layers: ['places'] });
  assert.deepEqual(placesOnly.layers.map((layer) => layer.id), ['places']);
  assert.deepEqual(placesOnly.hotspots.map((hotspot) => hotspot.id), ['place:farm', 'place:home']);
  assert.deepEqual(placesOnly.hotspots.map((hotspot) => hotspot.marker), [1, 2]);
  assert.equal(placesOnly.terrain, undefined);
  assert.equal(placesOnly.coverage, undefined);
  assert.deepEqual(placesOnly.legend.map((entry) => entry.id), ['places:place:farm', 'places:place:home']);
  assert.deepEqual(placesOnly.metadata['requestedLayers'], ['places']);

  // Aliases: overlay -> hotspots, realtime -> live-entities.
  const aliased = service.scene({ ...base, layers: ['overlay', 'realtime'] });
  assert.deepEqual(aliased.layers.map((layer) => layer.id), ['hotspots', 'live-entities']);
  assert.deepEqual(
    aliased.hotspots.map((hotspot) => hotspot.id),
    ['feature:tree:1', 'live:mob-1', 'live:owner-1'],
  );
  assert.deepEqual(aliased.hotspots.map((hotspot) => hotspot.marker), [1, 2, 3]);

  const none = service.scene({ ...base, layers: [] });
  assert.deepEqual(none.layers, []);
  assert.deepEqual(none.hotspots, []);
  assert.deepEqual(none.legend, []);
  assert.equal(none.terrain, undefined);
  assert.equal(none.coverage, undefined);
  assert.equal(none.truncated, false);

  const terrainOnly = service.scene({ ...base, layers: ['terrain', 'coverage'] });
  assert.deepEqual(terrainOnly.layers.map((layer) => layer.id), ['terrain', 'coverage']);
  assert.deepEqual(terrainOnly.layers.map((layer) => layer.kind), ['terrain', 'terrain']);
  assert.deepEqual(terrainOnly.hotspots, []);
  assert.equal(terrainOnly.terrain?.cells.length, 4);
  assert.equal(terrainOnly.coverage?.cells.length, 2);
  assert.deepEqual(terrainOnly.legend.map((entry) => entry.id), [
    'terrain:grass',
    'terrain:sand',
    'terrain:water',
    'coverage:explored',
    'coverage:unexplored',
  ]);

  // Empty buckets are omitted; unknown-content selectors yield no layers.
  const routesOnly = service.scene({ ...base, layers: ['routes'] });
  assert.deepEqual(routesOnly.layers, []);
  assert.deepEqual(routesOnly.hotspots, []);
  const gridOnly = service.scene({ ...base, layers: ['grid'] });
  assert.deepEqual(gridOnly.layers, []);

  // maxHotspots caps numbered hotspots in canonical order and marks truncation.
  const capped = service.scene({
    ...FULL_VIEW,
    entities: [ownerEntity, oldEntity],
    features: [treeFeature],
    layers: ['places', 'hotspots', 'threats', 'live-entities'],
    maxHotspots: 2,
  });
  assert.deepEqual(capped.hotspots.map((hotspot) => hotspot.id), ['place:farm', 'place:home']);
  assert.deepEqual(capped.hotspots.map((hotspot) => hotspot.marker), [1, 2]);
  assert.equal(capped.truncated, true);
  assert.equal(capped.metadata['selectedHotspots'], 6);
  assert.equal(capped.metadata['markerCount'], 2);
  assert.equal(capped.metadata['truncated'], true);
  assert.deepEqual(capped.layers.map((layer) => layer.id), ['places']);
  assert.deepEqual(capped.legend.map((entry) => entry.id), ['places:place:farm', 'places:place:home']);
});

void test('projection is deterministic across input order and priority breaks ties inside a layer', () => {
  const { service } = createFixture();
  const request: MapSceneRequest = {
    ...FULL_VIEW,
    entities: [oldEntity, ownerEntity],
    features: [treeFeature],
  };
  const sceneA = service.scene(request);
  const sceneB = service.scene({ ...request, entities: [ownerEntity, oldEntity] });
  assert.deepEqual(sceneA, sceneB);
  assert.deepEqual(sceneA.hotspots.map((hotspot) => hotspot.marker), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(
    sceneA.hotspotIndex.map((entry) => `${entry.marker}:${entry.id}`),
    [
      '1:place:farm',
      '2:place:home',
      '3:feature:tree:1',
      '4:threat:zombie:1',
      '5:live:mob-1',
      '6:live:owner-1',
    ],
  );

  const lowPriority: MapHotspot = {
    id: 'threat:b',
    type: 'threat',
    subtype: 'hostile-entity',
    label: 'Low',
    layer: 'threats',
    position: { x: 11, y: 64, z: 8 },
    priority: 1,
    confidence: 0.9,
  };
  const highPriority: MapHotspot = {
    id: 'threat:a',
    type: 'threat',
    subtype: 'hostile-entity',
    label: 'High',
    layer: 'threats',
    position: { x: 10, y: 64, z: 8 },
    priority: 4,
    confidence: 0.9,
  };
  const view: MapSceneRequest = {
    center: { x: 10, z: 8 },
    radius: 6,
    width: 256,
    height: 256,
    layers: ['threats'],
  };
  const ordered = service.scene({ ...view, hotspots: [lowPriority, highPriority] });
  const shuffled = service.scene({ ...view, hotspots: [highPriority, lowPriority] });
  assert.deepEqual(ordered.hotspots.map((hotspot) => hotspot.id), ['threat:a', 'threat:zombie:1', 'threat:b']);
  assert.deepEqual(ordered.hotspots.map((hotspot) => hotspot.priority), [4, 3, 1]);
  assert.deepEqual(ordered.hotspots.map((hotspot) => hotspot.marker), [1, 2, 3]);
  assert.deepEqual(shuffled, ordered);
  assert.deepEqual(shuffled.hotspots, ordered.hotspots);
  assert.deepEqual(shuffled.hotspotIndex, ordered.hotspotIndex);
});

void test('hotspots(filter) and inspectHotspot expose evidence, timeline, memory refs and nearby items', () => {
  const { service } = createFixture();
  assert.deepEqual(service.hotspots().map((hotspot) => hotspot.id), ['place:farm', 'place:home', 'threat:zombie:1']);
  assert.deepEqual(service.hotspots({ layers: ['places'] }).map((hotspot) => hotspot.id), ['place:farm', 'place:home']);
  assert.deepEqual(service.hotspots({ layers: ['overlay'] }), []);
  assert.deepEqual(service.hotspots({ types: ['threat'] }).map((hotspot) => hotspot.id), ['threat:zombie:1']);
  assert.deepEqual(service.hotspots({ subtypes: ['farm'] }).map((hotspot) => hotspot.id), ['place:farm']);
  assert.deepEqual(service.hotspots({ affiliations: ['self'] }).map((hotspot) => hotspot.id), ['place:farm']);
  assert.deepEqual(service.hotspots({ minConfidence: 0.92 }).map((hotspot) => hotspot.id), ['place:home']);
  assert.deepEqual(service.hotspots({ text: 'WHEAT' }).map((hotspot) => hotspot.id), ['place:farm']);
  assert.deepEqual(service.hotspots({ ids: ['place:home'] }).map((hotspot) => hotspot.id), ['place:home']);
  assert.equal(service.hotspots({ statuses: ['live'] }).length, 0);
  assert.equal(service.hotspots({ statuses: ['active'] }).length, 3);
  assert.deepEqual(
    service.hotspots({ bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 100, z: 10 } } })
      .map((hotspot) => hotspot.id),
    ['place:home', 'threat:zombie:1'],
  );
  assert.deepEqual(service.hotspots({ placeId: 'place:home' }).map((hotspot) => hotspot.id), ['place:home']);
  assert.deepEqual(service.hotspots({ memoryRef: 'memory:farm' }).map((hotspot) => hotspot.id), ['place:farm']);
  assert.deepEqual(
    service.hotspots({ since: NOW - 600 }).map((hotspot) => hotspot.id),
    ['place:farm', 'threat:zombie:1'],
  );

  const home = service.inspectHotspot('place:home');
  assert.ok(home !== null);
  assert.equal(home.id, 'place:home');
  assert.equal(home.layerId, 'places');
  assert.equal(home.layerLabel, 'Places');
  assert.equal(home.affiliation, 'owner');
  assert.equal(home.memoryRef, 'memory:home');
  assert.deepEqual(home.memoryRefs, ['memory:event:home-1', 'memory:home']);
  assert.equal(home.evidence.length, 2);
  assert.deepEqual(home.evidence.map((item) => item.id), ['ev-home-1', 'ev-home-2']);
  assert.equal(home.place?.ownerRef, 'owner-1');
  assert.equal(home.threat, undefined);
  assert.equal(home.feature, undefined);
  assert.deepEqual(home.timeline.map((entry) => entry.kind), ['last-seen', 'evidence', 'evidence', 'first-seen']);
  const useEvidence = at(home.timeline, 1);
  assert.equal(useEvidence.at, NOW - 2000);
  assert.equal(useEvidence.summary, 'Use by Owner');
  assert.equal(useEvidence.source, 'protocol-observed');
  assert.equal(useEvidence.actorRole, 'owner');
  assert.equal(useEvidence.action, 'use');
  const placeEvidence = at(home.timeline, 2);
  assert.equal(placeEvidence.at, NOW - 5000);
  assert.equal(placeEvidence.summary, 'Place by Owner (oak_planks)');
  assert.equal(placeEvidence.memoryRef, 'memory:event:home-1');
  assert.equal(placeEvidence.source, 'adapter-mod');
  assert.equal(placeEvidence.actorRef, 'owner-1');
  assert.deepEqual(placeEvidence.position, { x: 1, y: 64, z: 1 });
  assert.deepEqual(placeEvidence.detail, { memoryRef: 'memory:event:home-1' });
  assert.equal(at(home.timeline, 3).kind, 'first-seen');
  assert.equal(home.nearby.length, 1);
  const nearbyZombie = at(home.nearby);
  assert.equal(nearbyZombie.id, 'threat:zombie:1');
  assert.equal(nearbyZombie.type, 'threat');
  assert.equal(nearbyZombie.layerId, 'threats');
  assert.equal(nearbyZombie.distance, 8.602);
  assert.deepEqual(nearbyZombie.center, { x: 8, z: 6 });

  const nearbyAll = service.inspectHotspot('place:home', { nearbyRadius: 30, maxNearby: 5 });
  assert.ok(nearbyAll !== null);
  assert.deepEqual(nearbyAll.nearby.map((item) => item.id), ['threat:zombie:1', 'place:farm']);
  assert.equal(at(nearbyAll.nearby, 1).distance, 27.785);
  const noNearby = service.inspectHotspot('place:home', { maxNearby: 0 });
  assert.deepEqual(noNearby?.nearby, []);

  const zombie = service.inspectHotspot('threat:zombie:1');
  assert.ok(zombie !== null);
  assert.equal(zombie.layerId, 'threats');
  assert.equal(zombie.layerLabel, 'Threats');
  assert.equal(zombie.priority, 3);
  const zombieThreat = zombie.threat;
  assert.ok(zombieThreat !== undefined);
  assert.equal(zombieThreat.priority, 'high');
  assert.equal(zombieThreat.target.name, 'zombie');
  assert.equal(zombieThreat.kind, 'hostile-entity');
  assert.deepEqual(zombie.evidence, []);
  assert.deepEqual(zombie.memoryRefs, []);
  assert.deepEqual(zombie.timeline.map((entry) => entry.kind), ['threat']);
  assert.equal(at(zombie.timeline).summary, 'high hostile-entity: zombie');
  assert.equal(at(zombie.timeline).source, 'protocol-observed');
  assert.equal(at(zombie.timeline).confidence, 0.8);

  const farm = service.inspectHotspot('place:farm');
  assert.ok(farm !== null);
  assert.deepEqual(farm.memoryRefs, ['memory:farm']);
  assert.deepEqual(farm.timeline.map((entry) => entry.kind), ['last-seen', 'evidence', 'first-seen']);
  assert.equal(at(farm.timeline, 1).summary, 'Plant');
  assert.equal(at(farm.timeline, 1).source, 'runtime');
  assert.equal(service.inspectHotspot('missing:id'), null);
});

void test('live entities, world-model sources and generic sources project consistently', () => {
  const state: ClockState = { now: NOW };
  const clock = makeClock(state);
  const liveService = createMapService({
    clock,
    source: { entities: () => [ownerEntity, oldEntity] },
  });
  assert.deepEqual(liveService.hotspots().map((hotspot) => hotspot.id), ['live:mob-1', 'live:owner-1']);
  assert.deepEqual(
    liveService.hotspots({ statuses: ['live'] }).map((hotspot) => hotspot.id),
    ['live:mob-1', 'live:owner-1'],
  );
  const owner = liveService.inspectHotspot('live:owner-1');
  assert.ok(owner !== null);
  assert.equal(owner.status, 'live');
  assert.equal(owner.layerId, 'live-entities');
  assert.equal(owner.layer, 'realtime');
  assert.equal(owner.subtype, 'owner');
  assert.deepEqual(owner.position, { x: 3, y: 64, z: 2 });
  const ownerMetadata = owner.metadata;
  assert.ok(ownerMetadata !== undefined);
  assert.equal(ownerMetadata['entityId'], 'owner-1');
  assert.equal(ownerMetadata['yawDeg'], 90);
  assert.deepEqual(owner.timeline.map((entry) => entry.kind), ['observed']);
  const mob = liveService.inspectHotspot('live:mob-1');
  assert.ok(mob !== null);
  assert.equal(mob.status, 'live');

  const liveScene = liveService.scene({ center: { x: 4, z: 4 }, radius: 10, width: 256, height: 256 });
  assert.deepEqual(liveScene.layers.map((layer) => layer.id), ['live-entities']);
  assert.equal(at(liveScene.layers).kind, 'realtime');
  assert.deepEqual(liveScene.hotspots.map((hotspot) => hotspot.status), ['live', 'live']);
  assert.deepEqual(liveScene.legend.map((entry) => entry.id), [
    'live-entities:entity:hostile',
    'live-entities:entity:owner',
  ]);

  // Decomposed source (places + threats instead of hotspots) yields the same hotspots.
  const { model } = createFixture();
  const decomposedSource: MapDataSource = {
    places: () => model.places(),
    threats: (nowMs) => model.threats(nowMs),
    features: () => [treeFeature],
    entities: () => [ownerEntity, oldEntity],
  };
  const decomposed = createMapService({ clock: makeClock({ now: NOW }), source: decomposedSource });
  const decomposedScene = decomposed.scene(FULL_VIEW);
  const worldScene = createFixture().service.scene({
    ...FULL_VIEW,
    features: [treeFeature],
    entities: [ownerEntity, oldEntity],
  });
  assert.deepEqual(
    decomposedScene.hotspots.map((hotspot) => hotspot.id),
    ['place:farm', 'place:home', 'feature:tree:1', 'threat:zombie:1', 'live:mob-1', 'live:owner-1'],
  );
  assert.deepEqual(
    decomposedScene.hotspots.map((hotspot) => `${hotspot.marker}:${hotspot.id}`),
    worldScene.hotspots.map((hotspot) => `${hotspot.marker}:${hotspot.id}`),
  );

  // Source-level terrain/coverage providers can be overridden per scene.
  const provided = createMapService({
    clock,
    source: { terrain: () => terrainInput, coverage: () => coverageInput },
  });
  const fromSource = provided.scene({ center: { x: 12, z: 10 }, radius: 24, width: 256, height: 256 });
  assert.deepEqual(fromSource.layers.map((layer) => layer.id), ['terrain', 'coverage']);
  assert.equal(fromSource.terrain?.cells.length, 4);
  const overridden = provided.scene({
    center: { x: 12, z: 10 },
    radius: 24,
    width: 256,
    height: 256,
    terrain: { cells: [] },
  });
  assert.deepEqual(overridden.layers.map((layer) => layer.id), ['coverage']);
  assert.equal(overridden.terrain, undefined);
});

void test('realtime signals expire while persistent hotspots ignore age and legacy expiry fields', () => {
  const state: ClockState = { now: NOW };
  const clock = makeClock(state);
  const model = new WorldModel({ clock });
  const accepted = model.observeThreat({
    id: 'threat:temp',
    kind: 'hostile-entity',
    priority: 'low',
    target: { name: 'slime' },
    position: { x: 1, y: 64, z: 1 },
    confidence: 0.6,
    observedAt: NOW,
    expiresAt: NOW + 500,
    source: 'protocol-observed',
  });
  assert.equal(accepted, true);
  const service = createMapService({ clock, source: model });
  assert.deepEqual(service.hotspots().map((hotspot) => hotspot.id), ['threat:temp']);
  assert.equal(service.inspectHotspot('threat:temp')?.status, 'active');

  state.now = NOW + 500;
  assert.equal(service.inspectHotspot('threat:temp'), null);
  assert.deepEqual(service.hotspots(), []);
  assert.deepEqual(service.scene().hotspots, []);

  const withExtras = service.scene({
    center: { x: 0, z: 0 },
    radius: 10,
    width: 200,
    height: 200,
    entities: [
      { id: 'ghost', label: 'Ghost', position: { x: Number.NaN, y: 64, z: 0 } },
      { id: 'gone', label: 'Gone', position: { x: 0, y: 64, z: 0 }, expiresAt: NOW },
      { id: 'ok', label: 'Visible', position: { x: 0, y: 64, z: 0 } },
    ],
    hotspots: [
      { id: 'custom:persistent', type: 'marker', label: 'Old', layer: 'overlay', position: { x: 0, y: 64, z: 0 }, expiresAt: NOW + 500, confidence: 0.5 },
      { id: 'custom:nogeometry', type: 'marker', label: 'Nowhere', layer: 'overlay', confidence: 0.5 },
    ],
  });
  assert.deepEqual(
    withExtras.hotspots.map((hotspot) => hotspot.id),
    ['custom:persistent', 'live:ok'],
  );
  const persistent = at(withExtras.hotspots);
  assert.equal(persistent.status, 'active');
  assert.equal('expiresAt' in persistent, false);
  const live = at(withExtras.hotspots, 1);
  assert.equal(live.status, 'live');
  // skipped: invalid entity, expired live entity, geometry-less custom hotspot.
  assert.equal(withExtras.metadata['skippedHotspots'], 3);
  assert.equal(withExtras.metadata['markerCount'], 2);

  // Duplicate hotspot ids keep the first occurrence; empty ids are skipped.
  const duplicate = service.scene({
    center: { x: 0, z: 0 },
    radius: 10,
    width: 200,
    height: 200,
    hotspots: [
      { id: 'dup', type: 'marker', label: 'First', layer: 'overlay', position: { x: 1, y: 64, z: 1 }, confidence: 0.9 },
      { id: 'dup', type: 'marker', label: 'Second', layer: 'overlay', position: { x: -1, y: 64, z: -1 }, confidence: 0.1 },
      { id: '  ', type: 'marker', label: 'Blank', layer: 'overlay', position: { x: 0, y: 64, z: 0 }, confidence: 0.9 },
    ],
  });
  assert.deepEqual(duplicate.hotspots.map((hotspot) => hotspot.label), ['First']);
  assert.equal(duplicate.metadata['skippedHotspots'], 2);
});

void test('persistent hotspots with old observedAt stay rendered and overwrites replace them', () => {
  const state: ClockState = { now: NOW };
  const clock = makeClock(state);
  let hotspots: MapHotspot[] = [{
    id: 'place:old-home',
    type: 'place',
    subtype: 'home',
    label: 'Old Home',
    layer: 'places',
    position: { x: 2, y: 64, z: 3 },
    confidence: 0.9,
    observedAt: Date.parse('2001-01-01T00:00:00.000Z'),
    metadata: { revision: 1 },
  }];
  const service = createMapService({ clock, source: { hotspots: () => hotspots } });
  const first = service.scene({ center: { x: 2, z: 3 }, radius: 16, width: 256, height: 256 });
  assert.deepEqual(first.hotspots.map((hotspot) => hotspot.id), ['place:old-home']);
  const old = at(first.hotspots);
  assert.equal(old.status, 'active');
  assert.equal(old.observedAt, Date.parse('2001-01-01T00:00:00.000Z'));
  assert.equal('expiresAt' in old, false);
  assert.equal(service.inspectHotspot('place:old-home')?.status, 'active');

  // Advancing the clock by years neither drops nor invalidates persistent data.
  state.now = Date.parse('2099-01-01T00:00:00.000Z');
  const later = service.scene({ center: { x: 2, z: 3 }, radius: 16, width: 256, height: 256 });
  assert.deepEqual(later.hotspots.map((hotspot) => hotspot.id), ['place:old-home']);
  assert.equal(at(later.hotspots).status, 'active');
  assert.deepEqual(service.hotspots().map((hotspot) => hotspot.id), ['place:old-home']);

  // A newer observation overwrites the same id (label/confidence/observedAt/metadata).
  const revisedObservedAt = Date.parse('2099-01-01T00:00:00.000Z');
  hotspots = [{
    id: 'place:old-home',
    type: 'place',
    subtype: 'home',
    label: 'Renamed Home',
    layer: 'places',
    position: { x: 2, y: 64, z: 3 },
    confidence: 0.99,
    observedAt: revisedObservedAt,
    metadata: { revision: 2 },
  }];
  const revised = service.scene({ center: { x: 2, z: 3 }, radius: 16, width: 256, height: 256 });
  assert.equal(revised.hotspots.length, 1);
  const updated = at(revised.hotspots);
  assert.equal(updated.label, 'Renamed Home');
  assert.equal(updated.confidence, 0.99);
  assert.equal(updated.observedAt, revisedObservedAt);
  assert.deepEqual(updated.metadata, { revision: 2 });
  assert.equal('expiresAt' in updated, false);
});

void test('terrain color resolution, invalid cells and coverage rendering inputs are handled', () => {
  assert.equal(resolveTerrainColor('water'), '#1e3a5f');
  assert.equal(resolveTerrainColor('WATER'), '#1e3a5f');
  assert.equal(resolveTerrainColor('water', '#abc'), '#aabbcc');
  assert.equal(resolveTerrainColor('water', undefined, { water: '#010203' }), '#010203');
  assert.equal(resolveTerrainColor('deep-water'), '#1e3a5f');
  assert.equal(resolveTerrainColor('grass'), '#3f7d3a');
  assert.equal(resolveTerrainColor('unknown-matter'), resolveTerrainColor('unknown-matter'));
  assert.match(resolveTerrainColor('unknown-matter'), /^#[0-9a-f]{6}$/);
  assert.equal(resolveTerrainColor('grass', 'not-a-color'), '#3f7d3a');

  const { service } = createFixture();
  const filtered = service.scene({
    center: { x: 0, z: 0 },
    radius: 10,
    width: 200,
    height: 200,
    layers: ['terrain'],
    terrain: {
      cellSize: 4,
      cells: [
        { x: Number.NaN, z: 0, kind: 'grass' },
        { x: 0, z: 0, kind: 'grass' },
        { x: 0, z: 0, kind: 'grass', color: '#010203' },
        { x: 1000, z: 1000, kind: 'water' },
      ],
    },
  });
  const filteredCells = filtered.terrain?.cells;
  assert.ok(filteredCells !== undefined);
  assert.equal(filteredCells.length, 2);
  assert.equal(at(filteredCells).color, '#3f7d3a');
  assert.equal(at(filteredCells, 1).color, '#010203');
  assert.equal(filtered.layers.length, 1);
  assert.equal(at(filtered.layers).id, 'terrain');
  assert.equal(at(filtered.layers).style?.['cellCount'], 2);

  const coverageScene = service.scene({
    center: { x: 0, z: 0 },
    radius: 10,
    width: 200,
    height: 200,
    layers: ['coverage'],
    coverage: {
      cellSize: 4,
      cells: [
        { x: -4, z: -4, explored: true },
        { x: 4, z: 4, explored: false },
        { x: 4, z: -4 },
        { x: Number.NaN, z: 0, explored: true },
        { x: 1000, z: 1000, explored: true },
      ],
    },
  });
  const resolvedCoverage = coverageScene.coverage;
  assert.ok(resolvedCoverage !== undefined);
  assert.equal(resolvedCoverage.cells.length, 3);
  assert.equal(resolvedCoverage.exploredCount, 2);
  assert.equal(resolvedCoverage.unexploredCount, 1);
  assert.deepEqual(coverageScene.legend.map((entry) => entry.id), ['coverage:explored', 'coverage:unexplored']);
  assert.deepEqual(coverageScene.legend.map((entry) => entry.count), [2, 1]);

  // Cell cap truncates terrain and surfaces the truncated flag.
  const capped = service.scene({
    center: { x: 0, z: 0 },
    radius: 10,
    width: 200,
    height: 200,
    layers: ['terrain'],
    terrain: {
      cells: [
        { x: 0, z: 0, kind: 'grass' },
        { x: 2, z: 0, kind: 'grass' },
        { x: 4, z: 0, kind: 'grass' },
      ],
    },
  });
  const cappedService = createMapService({
    clock: makeClock({ now: NOW }),
    source: { terrain: () => ({ cells: [{ x: 0, z: 0, kind: 'grass' }, { x: 2, z: 0, kind: 'grass' }, { x: 4, z: 0, kind: 'grass' }] }) },
    config: { maxTerrainCells: 2 },
  });
  const cappedScene = cappedService.scene({ center: { x: 0, z: 0 }, radius: 10, width: 200, height: 200 });
  assert.equal(capped.layers.length, 1);
  const cappedTerrain = cappedScene.terrain;
  assert.ok(cappedTerrain !== undefined);
  assert.equal(cappedTerrain.cells.length, 2);
  assert.equal(cappedTerrain.truncated, true);
  assert.equal(cappedScene.truncated, true);
});

interface ParsedPng {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly chunkTypes: readonly string[];
  readonly pixels: Uint8Array;
}

function parsePng(png: Buffer): ParsedPng {
  assert.deepEqual([...png.subarray(0, 8)], PNG_SIGNATURE_BYTES);
  const chunkTypes: string[] = [];
  const idatParts: Buffer[] = [];
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = -1;
  let colorType = -1;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    assert.ok(dataEnd + 4 <= png.length, `chunk ${type} overruns PNG`);
    const storedCrc = png.readUInt32BE(dataEnd);
    const computedCrc = crc32(png.subarray(offset + 4, dataEnd)) >>> 0;
    assert.equal(storedCrc, computedCrc, `CRC mismatch in ${type}`);
    const data = png.subarray(dataStart, dataEnd);
    chunkTypes.push(type);
    if (type === 'IHDR') {
      assert.equal(length, 13);
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? -1;
      colorType = data[9] ?? -1;
      assert.equal(data[10], 0);
      assert.equal(data[11], 0);
      assert.equal(data[12], 0);
    } else if (type === 'IDAT') {
      idatParts.push(Buffer.from(data));
    } else if (type === 'IEND') {
      assert.equal(length, 0);
    }
    offset = dataEnd + 4;
  }
  assert.equal(offset, png.length);
  assert.deepEqual(chunkTypes, ['IHDR', 'IDAT', 'IEND']);
  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = width * 4;
  assert.equal(raw.length, height * (stride + 1));
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    assert.equal(raw[rowStart], 0);
    pixels.set(raw.subarray(rowStart + 1, rowStart + 1 + stride), y * stride);
  }
  return { width, height, bitDepth, colorType, chunkTypes, pixels };
}

function pixelAt(parsed: ParsedPng, x: number, y: number): readonly number[] {
  const index = (y * parsed.width + x) * 4;
  return [
    parsed.pixels[index] ?? -1,
    parsed.pixels[index + 1] ?? -1,
    parsed.pixels[index + 2] ?? -1,
    parsed.pixels[index + 3] ?? -1,
  ];
}

void test('PNG output has a valid signature, IHDR, CRC-checked chunks and deterministic pixels', () => {
  const { service } = createFixture();
  const scene = fullScene(service);
  const rendered = renderMapPng(scene, { backgroundColor: '#112233' });
  assert.deepEqual([...rendered.png.subarray(0, 8)], PNG_SIGNATURE_BYTES);
  const parsed = parsePng(rendered.png);
  assert.equal(parsed.width, 512);
  assert.equal(parsed.height, 512);
  assert.equal(rendered.width, 512);
  assert.equal(rendered.height, 512);
  assert.equal(parsed.bitDepth, 8);
  assert.equal(parsed.colorType, 6);
  assert.deepEqual(parsed.chunkTypes, ['IHDR', 'IDAT', 'IEND']);
  assert.equal(rendered.drawnMarkers, 6);
  assert.deepEqual(rendered.markerIndex.map((placement) => placement.marker), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(
    rendered.markerIndex.map((placement) => placement.id),
    ['place:farm', 'place:home', 'feature:tree:1', 'threat:zombie:1', 'live:mob-1', 'live:owner-1'],
  );
  for (const placement of rendered.markerIndex) {
    assert.equal(placement.drawn, true);
    assert.equal(placement.reason, undefined);
    assert.ok(placement.x >= 0 && placement.x < rendered.width);
    assert.ok(placement.y >= 0 && placement.y < rendered.height);
  }

  // Identical inputs => byte-identical PNGs; marker coords come from the transform.
  const again = renderMapPng(scene, { backgroundColor: '#112233' });
  assert.ok(rendered.png.equals(again.png));
  const homePlacement = at(rendered.markerIndex, 1);
  const homePixel = worldToPixel(scene.transform, at(scene.hotspots, 1).center);
  assertClose(homePlacement.x, Math.floor(homePixel.x), 8);
  assertClose(homePlacement.y, Math.floor(homePixel.y), 8);
  assert.deepEqual(rendered.worldBounds, scene.bounds);
  assert.deepEqual(rendered.transform, scene.transform);

  // Empty scene corner pixels are the exact background, fully opaque.
  const emptyScene = createMapService({ clock: makeClock({ now: NOW }) }).scene();
  const emptyPng = renderMapPng(emptyScene, { backgroundColor: '#112233', grid: false });
  const parsedEmpty = parsePng(emptyPng.png);
  assert.equal(parsedEmpty.width, 1024);
  assert.equal(parsedEmpty.height, 1024);
  assert.deepEqual(pixelAt(parsedEmpty, 0, 0), [0x11, 0x22, 0x33, 255]);
  assert.deepEqual(pixelAt(parsedEmpty, 1023, 1023), [0x11, 0x22, 0x33, 255]);
  assert.equal(emptyPng.drawnMarkers, 0);
  assert.deepEqual(emptyPng.markerIndex, []);
  const withGrid = renderMapPng(emptyScene, { backgroundColor: '#112233' });
  assert.equal(withGrid.png.equals(emptyPng.png), false);

  // Layer/size/decoration options produce distinct images and matching IHDR sizes.
  const fullPng = renderMapPng(scene);
  const small = renderMapPng(scene, { width: 256, height: 256 });
  assert.equal(small.width, 256);
  assert.equal(small.height, 256);
  assert.equal(small.png.equals(fullPng.png), false);
  assert.equal(parsePng(small.png).width, 256);
  assert.equal(parsePng(small.png).height, 256);
  const placesScene = service.scene({
    ...FULL_VIEW,
    entities: [ownerEntity, oldEntity],
    features: [treeFeature],
    terrain: terrainInput,
    coverage: coverageInput,
    layers: ['places'],
  });
  assert.equal(renderMapPng(placesScene).png.equals(fullPng.png), false);
  assert.equal(renderMapPng(scene, { showTerrain: false }).png.equals(fullPng.png), false);
  assert.equal(renderMapPng(scene, { showCoverage: false }).png.equals(fullPng.png), false);
  assert.equal(renderMapPng(scene, { grid: false }).png.equals(fullPng.png), false);
  assert.equal(renderMapPng(scene, { showHotspots: false }).png.equals(fullPng.png), false);
  const noMarkers = renderMapPng(scene, { showMarkers: false });
  assert.equal(noMarkers.png.equals(fullPng.png), false);
  assert.equal(noMarkers.drawnMarkers, 0);
  assert.ok(noMarkers.markerIndex.every((placement) => !placement.drawn && placement.reason === 'hidden'));

  // maxMarkers limits badges while keeping every marker listed inside the canvas.
  const limited = renderMapPng(scene, { maxMarkers: 2 });
  assert.equal(limited.drawnMarkers, 2);
  assert.deepEqual(limited.markerIndex.map((placement) => placement.drawn), [true, true, false, false, false, false]);
  assert.deepEqual(
    limited.markerIndex.map((placement) => placement.reason),
    [undefined, undefined, 'limit', 'limit', 'limit', 'limit'],
  );
  for (const placement of limited.markerIndex) {
    assert.ok(placement.x >= 0 && placement.x < limited.width);
    assert.ok(placement.y >= 0 && placement.y < limited.height);
  }

  // Render-time layer allowlist hides non-matching layers.
  const liveOnly = renderMapPng(scene, { layers: ['live-entities'] });
  assert.deepEqual(
    liveOnly.markerIndex.map((placement) => placement.drawn),
    [false, false, false, false, true, true],
  );
  assert.deepEqual(liveOnly.markerIndex.map((placement) => placement.reason), [
    'layer', 'layer', 'layer', 'layer', undefined, undefined,
  ]);

  // Hotspots outside the canvas are not drawn and their index coords stay clamped in-bounds.
  const croppedScene = service.scene({
    bounds: SMALL_BOUNDS,
    width: 256,
    height: 256,
    includeOutsideBounds: true,
  });
  const cropped = renderMapPng(croppedScene, { grid: false });
  assert.equal(cropped.markerIndex.length, 3);
  const farmPlacement = at(cropped.markerIndex, 0);
  assert.equal(farmPlacement.id, 'place:farm');
  assert.equal(farmPlacement.drawn, false);
  assert.equal(farmPlacement.reason, 'outside-canvas');
  assert.equal(farmPlacement.x, 255);
  assert.equal(farmPlacement.y, 255);
  assert.equal(at(cropped.markerIndex, 1).drawn, true);
  assert.equal(at(cropped.markerIndex, 2).drawn, true);

  // Direct encoder: validation + 2x2 RGBA round-trip.
  const directPixels = new Uint8Array(16);
  directPixels.fill(255);
  const direct = parsePng(encodePngRgba(2, 2, directPixels));
  assert.equal(direct.width, 2);
  assert.equal(direct.height, 2);
  assert.deepEqual(pixelAt(direct, 1, 1), [255, 255, 255, 255]);
  assert.throws(() => encodePngRgba(0, 4, new Uint8Array(16)), RangeError);
  assert.throws(() => encodePngRgba(2, 2, new Uint8Array(4)), RangeError);
});

void test('marker badges use the hotspot color and terrain cells paint their resolved colors', () => {
  const { service } = createFixture();
  const hotspot: MapHotspot = {
    id: 'place:marked',
    type: 'place',
    subtype: 'home',
    label: 'Marked home',
    layer: 'places',
    position: { x: 0, y: 64, z: 0 },
    confidence: 0.9,
  };
  const markerService = createMapService({ clock: makeClock({ now: NOW }) });
  const markerScene = markerService.scene({
    center: { x: 0, z: 0 },
    radius: 2,
    width: 256,
    height: 256,
    layers: ['places'],
    hotspots: [hotspot],
  });
  assert.equal(markerScene.hotspots.length, 1);
  const markerPng = renderMapPng(markerScene, {
    backgroundColor: '#000000',
    grid: false,
    showHotspots: false,
    markerScale: 1,
  });
  const parsedMarker = parsePng(markerPng.png);
  const placement = at(markerPng.markerIndex);
  assert.equal(placement.drawn, true);
  assert.equal(placement.marker, 1);
  assert.equal(placement.x, 128);
  assert.equal(placement.y, 128);
  // Badge metrics at scale 1, marker "1": 11x13 incl. 1px border; inner fill starts at (125, 124).
  assert.deepEqual(pixelAt(parsedMarker, placement.x - 3, placement.y - 4), [0xf5, 0x9e, 0x0b, 255]);

  const terrainScene = service.scene({
    bounds: { min: { x: -8, y: 0, z: -8 }, max: { x: 0, y: 0, z: 0 } },
    width: 256,
    height: 256,
    layers: ['terrain'],
    terrain: {
      cellSize: 4,
      cells: [
        { x: -8, z: -8, kind: 'grass' },
        { x: -4, z: -8, kind: 'water', color: '#124466' },
      ],
    },
  });
  const parsedTerrain = parsePng(renderMapPng(terrainScene, { grid: false }).png);
  // World (-2, -6) is inside the water cell -> pixel (192, 64); (-6, -6) -> grass at (64, 64).
  assert.deepEqual(pixelAt(parsedTerrain, 192, 64), [0x12, 0x44, 0x66, 255]);
  assert.deepEqual(pixelAt(parsedTerrain, 64, 64), [0x3f, 0x7d, 0x3a, 255]);
  // Coverage overlay changes pixels in covered cells.
  const coverageScene = service.scene({
    bounds: { min: { x: -8, y: 0, z: -8 }, max: { x: 0, y: 0, z: 0 } },
    width: 256,
    height: 256,
    layers: ['coverage'],
    coverage: {
      cellSize: 4,
      cells: [{ x: -8, z: -8, explored: false }],
    },
  });
  const coveragePng = renderMapPng(coverageScene, { grid: false, backgroundColor: '#ffffff' });
  const plainPng = renderMapPng(
    service.scene({
      bounds: { min: { x: -8, y: 0, z: -8 }, max: { x: 0, y: 0, z: 0 } },
      width: 256,
      height: 256,
      layers: [],
    }),
    { grid: false, backgroundColor: '#ffffff' },
  );
  assert.equal(coveragePng.png.equals(plainPng.png), false);
  const parsedCoverage = parsePng(coveragePng.png);
  const coveredPixel = pixelAt(parsedCoverage, 32, 32);
  assert.notDeepEqual(coveredPixel, [255, 255, 255, 255]);
  assert.equal(coveredPixel[3], 255);
});

void test('renderMapImage returns base64 PNG with legend, hotspotIndex, transform and world bounds', () => {
  const { service } = createFixture();
  const scene = fullScene(service);
  const options = { width: 384, height: 384 };
  const image = renderMapImage(scene, options);
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.width, 384);
  assert.equal(image.height, 384);
  assert.equal(image.generatedAt, scene.generatedAt);
  const png = Buffer.from(image.imageBase64, 'base64');
  assert.ok(png.equals(renderMapPng(scene, options).png));
  assert.deepEqual(image.legend, scene.legend);
  assert.deepEqual(image.worldBounds, scene.bounds);
  assert.deepEqual(image.transform, renderMapPng(scene, options).transform);
  assert.deepEqual(image.markerIndex, renderMapPng(scene, options).markerIndex);
  const parsed = parsePng(png);
  assert.equal(parsed.width, 384);
  assert.equal(parsed.height, 384);

  assert.equal(image.hotspotIndex.length, 6);
  assert.deepEqual(image.hotspotIndex.map((entry) => entry.marker), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(
    image.hotspotIndex.map((entry) => entry.id),
    ['place:farm', 'place:home', 'feature:tree:1', 'threat:zombie:1', 'live:mob-1', 'live:owner-1'],
  );
  for (const entry of image.hotspotIndex) {
    const sceneEntry = scene.hotspotIndex.find((candidate) => candidate.marker === entry.marker);
    assert.ok(sceneEntry !== undefined);
    assert.equal(entry.id, sceneEntry.id);
    assert.equal(entry.label, sceneEntry.label);
    assert.equal(entry.color, sceneEntry.color);
    assert.equal(entry.status, sceneEntry.status);
    assert.equal(entry.subtype, sceneEntry.subtype);
    assert.equal(entry.affiliation, sceneEntry.affiliation);
    // pixel coords are recomputed for the rendered 384px canvas.
    const pixel = worldToPixel(image.transform, entry.center);
    assertClose(entry.pixel.x, pixel.x);
    assertClose(entry.pixel.y, pixel.y);
    assert.notDeepEqual(entry.pixel, sceneEntry.pixel);
    assert.equal(entry.inCanvas, true);
    const placement = image.markerIndex.find((candidate) => candidate.marker === entry.marker);
    assert.ok(placement !== undefined);
    assert.equal(placement.id, entry.id);
    assert.equal(placement.drawn, true);
    assert.ok(placement.x >= 0 && placement.x < image.width);
    assert.ok(placement.y >= 0 && placement.y < image.height);
  }
  assert.equal(image.imageBase64, png.toString('base64'));
});

void test('renderer accepts base MapScene from builders and empty scenes without crashing', () => {
  const emptyBase = createMapScene({ generatedAt: 1234 });
  const emptyRender = renderMapPng(emptyBase, { backgroundColor: '#010203', grid: false });
  const parsedEmpty = parsePng(emptyRender.png);
  assert.equal(parsedEmpty.width, 1024);
  assert.equal(parsedEmpty.height, 1024);
  assert.deepEqual(pixelAt(parsedEmpty, 0, 0), [1, 2, 3, 255]);
  assert.deepEqual(emptyRender.markerIndex, []);
  const emptyImage = renderMapImage(emptyBase);
  assert.equal(emptyImage.hotspotIndex.length, 0);
  assert.deepEqual(emptyImage.legend, []);
  assert.equal(Buffer.from(emptyImage.imageBase64, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

  const baseScene: MapScene = createMapScene({
    generatedAt: 5678,
    hotspots: [{
      id: 'marker:one',
      type: 'marker',
      subtype: 'default',
      label: 'Camp',
      layer: 'overlay',
      position: { x: 2, y: 64, z: 3 },
      confidence: 0.8,
    }],
  });
  const result = renderMapPng(baseScene, { width: 256, height: 256 });
  assert.equal(result.width, 256);
  assert.equal(result.height, 256);
  const parsed = parsePng(result.png);
  assert.equal(parsed.width, 256);
  assert.equal(parsed.height, 256);
  assert.equal(result.markerIndex.length, 1);
  const placement = at(result.markerIndex);
  assert.equal(placement.marker, 1);
  assert.equal(placement.id, 'marker:one');
  assert.equal(placement.drawn, true);
  assert.ok(placement.x >= 0 && placement.x < 256);
  assert.ok(placement.y >= 0 && placement.y < 256);
  const image = renderMapImage(baseScene, { width: 256, height: 256 });
  assert.equal(image.hotspotIndex.length, 1);
  const entry = at(image.hotspotIndex);
  assert.equal(entry.marker, 1);
  assert.equal(entry.id, 'marker:one');
  assert.equal(entry.label, 'Camp');
  assert.equal(entry.color, '#eab308');
  assert.equal(entry.layerId, 'hotspots');
  assert.deepEqual(entry.center, { x: 2, z: 3 });
  assert.equal(entry.status, 'active');
});

void test('empty and explicitly framed scenes render PNGs of the requested size', () => {
  const emptyService = createMapService({ clock: makeClock({ now: NOW }) });
  const framed = emptyService.scene({ center: { x: 100, z: -50 }, radius: 8, width: 300, height: 180 });
  assert.deepEqual(framed.bounds.min, { x: 92, y: 0, z: -58 });
  assert.deepEqual(framed.bounds.max, { x: 108, y: 0, z: -42 });
  assert.deepEqual(framed.layers, []);
  const rendered = renderMapPng(framed, { markerScale: 1 });
  const parsed = parsePng(rendered.png);
  assert.equal(parsed.width, 300);
  assert.equal(parsed.height, 180);
  assert.equal(rendered.drawnMarkers, 0);
  assert.deepEqual(rendered.markerIndex, []);

  const image = renderMapImage(framed);
  assert.equal(image.width, 300);
  assert.equal(image.height, 180);
  assert.deepEqual(image.hotspotIndex, []);
  assert.equal(image.imageBase64.length > 0, true);

  // Oversized render options are clamped to the shared pixel limits.
  const clamped = renderMapPng(framed, { width: 5000, height: 16 });
  assert.equal(clamped.width, 2048);
  assert.equal(clamped.height, 128);
  assert.equal(parsePng(clamped.png).width, 2048);
  assert.equal(parsePng(clamped.png).height, 128);
});

void test('scenes are deterministic for the same data and clock', () => {
  const first = createFixture();
  const second = createFixture();
  const request = FULL_VIEW;
  const sceneA = first.service.scene(request);
  const sceneB = second.service.scene(request);
  assert.deepEqual(sceneA, sceneB);
  const pngA = renderMapPng(sceneA);
  const pngB = renderMapPng(sceneB);
  assert.ok(pngA.png.equals(pngB.png));
  // Advancing the clock changes generatedAt (and realtime expiry), never persistent cache validity.
  first.state.now = NOW + 10;
  const later = first.service.scene(request);
  assert.equal(later.generatedAt, NOW + 10);
  assert.equal(second.service.scene(request).generatedAt, NOW);
});
