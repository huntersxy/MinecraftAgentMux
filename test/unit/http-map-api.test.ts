import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMapService,
  perceptionScopeKey,
  type AtlasHotspotRecord,
  type MapHotspot,
  type MapService,
} from '../../src/modules/perception/index.ts';
import type { ClockPort, LoggerPort } from '../../src/ports/index.ts';
import {
  createMapApiHandler,
  handleMapRequest,
  type MapApiHealthResponse,
  type MapApiHotspotResponse,
  type MapApiHotspotsResponse,
  type MapApiImageMetaResponse,
  type MapApiLegendResponse,
  type MapApiRefreshResponse,
  type MapApiSceneResponse,
  type MapApiScopesResponse,
  type MapApiServices,
  type MapAtlasReader,
  type MapRefreshRequest,
} from '../../src/interfaces/http/index.ts';

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const OLD_FIRST_SEEN = '2001-01-01T00:00:00.000Z';
const OLD_LAST_SEEN = '2001-01-02T00:00:00.000Z';
const OLD_OBSERVED_AT = Date.parse(OLD_LAST_SEEN);
const RECENT_LAST_SEEN = '2026-01-01T00:00:00.000Z';
const SCOPE_A = perceptionScopeKey({ serverKey: 'alpha', dimension: 'overworld', worldId: 'save-1' });
const SCOPE_B = perceptionScopeKey({ serverKey: 'beta', dimension: 'overworld' });
const SCOPE_EMPTY = perceptionScopeKey({ serverKey: 'empty', dimension: 'the_end' });
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/* -------------------------------------------------------------------------- */
/* Test helpers                                                               */
/* -------------------------------------------------------------------------- */

interface LogRecord {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  readonly extra?: unknown;
}

interface CapturedLogger extends LoggerPort {
  readonly records: LogRecord[];
}

function createLogger(): CapturedLogger {
  const records: LogRecord[] = [];
  const push = (level: LogRecord['level'], message: string, extra?: unknown): void => {
    records.push({ level, message, ...(extra !== undefined ? { extra } : {}) });
  };
  return {
    records,
    debug: (message: string, extra?: unknown): void => {
      push('debug', message, extra);
    },
    info: (message: string, extra?: unknown): void => {
      push('info', message, extra);
    },
    warn: (message: string, extra?: unknown): void => {
      push('warn', message, extra);
    },
    error: (message: string, extra?: unknown): void => {
      push('error', message, extra);
    },
  };
}

function createClock(nowMs: number = NOW): ClockPort {
  return {
    nowMs: (): number => nowMs,
    nowIso: (): string => new Date(nowMs).toISOString(),
  };
}

function makeRecord(
  scopeKey: string,
  id: string,
  overrides: Partial<AtlasHotspotRecord> = {},
): AtlasHotspotRecord {
  return {
    scopeKey,
    id,
    type: 'marker',
    subtype: 'marker',
    label: `Label ${id}`,
    affiliation: 'discovered',
    confidence: 0.5,
    status: 'active',
    evidence: [],
    metadata: {},
    firstSeen: OLD_FIRST_SEEN,
    lastSeen: OLD_LAST_SEEN,
    updatedAt: OLD_LAST_SEEN,
    ...overrides,
  };
}

const RECORDS_A: readonly AtlasHotspotRecord[] = [
  makeRecord(SCOPE_A, 'home', {
    type: 'place',
    subtype: 'home',
    label: 'Home Base',
    affiliation: 'owner',
    ownerRef: 'owner-1',
    bounds: { min: { x: -2, y: 60, z: -2 }, max: { x: 4, y: 70, z: 4 } },
    centroid: { x: 1, y: 64, z: 1 },
    confidence: 0.95,
    source: 'adapter-mod',
    memoryRef: 'memory:home',
    evidence: [{ action: 'claim', confidence: 0.9 }],
    metadata: { note: 'persistent' },
  }),
  makeRecord(SCOPE_A, 'farm', {
    type: 'place',
    subtype: 'farm',
    label: 'Wheat Farm',
    affiliation: 'self',
    bounds: { min: { x: 20, y: 62, z: 20 }, max: { x: 30, y: 66, z: 30 } },
    centroid: { x: 25, y: 64, z: 25 },
    confidence: 0.8,
    source: 'runtime',
    memoryRef: 'memory:farm',
    lastSeen: RECENT_LAST_SEEN,
    updatedAt: RECENT_LAST_SEEN,
  }),
  makeRecord(SCOPE_A, 'well:1', {
    type: 'marker',
    subtype: 'water_source',
    label: 'Old Well',
    affiliation: 'shared',
    centroid: { x: -12, y: 64, z: -8 },
    confidence: 0.55,
    status: 'stale',
  }),
  makeRecord(SCOPE_A, 'danger', {
    type: 'threat',
    subtype: 'hostile-entity',
    label: 'Creeper',
    affiliation: 'shared',
    bounds: { min: { x: 36, y: 64, z: 36 }, max: { x: 38, y: 66, z: 38 } },
    centroid: { x: 37, y: 64, z: 37 },
    confidence: 0.7,
  }),
  makeRecord(SCOPE_A, 'mob', {
    type: 'entity',
    subtype: 'hostile',
    label: 'Zombie',
    affiliation: 'discovered',
    centroid: { x: 8, y: 64, z: 8 },
    confidence: 0.6,
    status: 'archived',
    source: 'protocol-observed',
  }),
];

const RECORDS_B: readonly AtlasHotspotRecord[] = [
  makeRecord(SCOPE_B, 'other-home', {
    type: 'place',
    subtype: 'home',
    label: 'Beta Outpost',
    affiliation: 'discovered',
    bounds: { min: { x: 100, y: 60, z: 100 }, max: { x: 104, y: 70, z: 104 } },
    centroid: { x: 102, y: 64, z: 102 },
    confidence: 0.5,
  }),
];

function createAtlas(
  entries: Readonly<Record<string, readonly AtlasHotspotRecord[]>> = {
    [SCOPE_A]: RECORDS_A,
    [SCOPE_B]: RECORDS_B,
  },
): { atlas: MapAtlasReader; calls: string[] } {
  const calls: string[] = [];
  const atlas: MapAtlasReader = {
    listHotspots: (scopeKey: string): Promise<AtlasHotspotRecord[]> => {
      calls.push(scopeKey);
      return Promise.resolve([...(entries[scopeKey] ?? [])]);
    },
  };
  return { atlas, calls };
}

interface ServiceParts {
  readonly atlas?: MapAtlasReader | undefined;
  readonly mapService?: MapApiServices['mapService'];
  readonly clock?: ClockPort;
  readonly logger?: LoggerPort;
  readonly session?: MapApiServices['session'];
  readonly resolveScope?: MapApiServices['resolveScope'];
  readonly listScopes?: MapApiServices['listScopes'];
  readonly refresh?: MapApiServices['refresh'];
}

function buildServices(parts: ServiceParts = {}): MapApiServices {
  return {
    clock: parts.clock ?? createClock(),
    ...(parts.atlas !== undefined ? { atlas: parts.atlas } : {}),
    ...(parts.mapService !== undefined ? { mapService: parts.mapService } : {}),
    ...(parts.logger !== undefined ? { logger: parts.logger } : {}),
    ...(parts.session !== undefined ? { session: parts.session } : {}),
    ...(parts.resolveScope !== undefined ? { resolveScope: parts.resolveScope } : {}),
    ...(parts.listScopes !== undefined ? { listScopes: parts.listScopes } : {}),
    ...(parts.refresh !== undefined ? { refresh: parts.refresh } : {}),
  };
}

interface Fixture {
  readonly services: MapApiServices;
  readonly calls: string[];
  readonly logger: CapturedLogger;
  readonly atlas: MapAtlasReader;
}

function createFixture(): Fixture {
  const { atlas, calls } = createAtlas();
  const logger = createLogger();
  const services = buildServices({
    atlas,
    logger,
    session: { currentScope: () => SCOPE_A },
  });
  return { services, calls, logger, atlas };
}

function mapRequest(
  path: string,
  init?: { readonly method?: string; readonly headers?: Record<string, string> },
): Request {
  return new Request(`http://local${path}`, init);
}

function scopedPath(pathname: string, scopeKey: string, extra = ''): string {
  const query = `scopeKey=${encodeURIComponent(scopeKey)}${extra === '' ? '' : `&${extra}`}`;
  return `${pathname}?${query}`;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, label: string): Readonly<Record<string, unknown>> {
  if (!isPlainRecord(value)) assert.fail(`${label} must be an object`);
  return value;
}

async function readJson<T>(response: Response): Promise<T> {
  const value: unknown = await response.json();
  return value as T;
}

async function expectError(
  response: Response,
  status: number,
  code: string,
  forbidden: readonly string[] = [],
): Promise<Readonly<Record<string, unknown>>> {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = expectRecord(await readJson<unknown>(response), 'error response');
  assert.equal(body['ok'], false);
  assert.deepEqual(Object.keys(body).sort(), ['error', 'ok']);
  const error = expectRecord(body['error'], 'error');
  assert.equal(error['code'], code);
  assert.deepEqual(Object.keys(error).sort(), ['code', 'message']);
  const message = error['message'];
  assert.equal(typeof message, 'string');
  assert.ok(typeof message === 'string' && message.length > 0);
  const text = JSON.stringify(body);
  assert.ok(!/\n\s*at\s/.test(text), 'response must not look like a stack trace');
  assert.ok(!text.includes('node:internal'), 'response must not include internal stack frames');
  for (const forbiddenText of forbidden) {
    assert.ok(!text.includes(forbiddenText), `response must not include ${forbiddenText}`);
  }
  return body;
}

function assertJsonSafe(value: unknown, path = '$'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} must be a finite number`);
    return;
  }
  if (typeof value === 'undefined') assert.fail(`${path} must not be undefined`);
  if (typeof value !== 'object') assert.fail(`${path} must be JSON-serializable`);
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      assertJsonSafe(entry, `${path}[${index}]`);
    });
    return;
  }
  if (!isPlainRecord(value)) assert.fail(`${path} must be an object`);
  for (const [key, entry] of Object.entries(value)) {
    assert.notEqual(entry, undefined, `${path}.${key} must not be undefined`);
    assertJsonSafe(entry, `${path}.${key}`);
  }
  assert.doesNotThrow(() => JSON.stringify(value));
}

function requireItem<T>(items: readonly T[], predicate: (item: T) => boolean, label: string): T {
  const found = items.find(predicate);
  if (found === undefined) assert.fail(`missing ${label}`);
  return found;
}

function expectPng(response: Response): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  return response.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    assert.deepEqual(Array.from(bytes.slice(0, 8)), PNG_SIGNATURE);
    const view = new DataView(buffer);
    return { bytes, width: view.getUint32(16, false), height: view.getUint32(20, false) };
  });
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/* -------------------------------------------------------------------------- */
/* /scopes                                                                    */
/* -------------------------------------------------------------------------- */

void test('GET /api/map/scopes returns empty list, injected scopes and session fallback', async () => {
  const emptyHandler = createMapApiHandler(buildServices());
  const emptyResponse = await emptyHandler(mapRequest('/api/map/scopes'));
  assert.equal(emptyResponse.status, 200);
  assert.match(emptyResponse.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(emptyResponse.headers.get('cache-control'), 'no-store');
  const emptyBody = await readJson<MapApiScopesResponse>(emptyResponse);
  assert.deepEqual(emptyBody, { ok: true, scopes: [] });
  assertJsonSafe(emptyBody);

  const listed = buildServices({
    listScopes: () => [
      { scopeKey: SCOPE_B, label: 'Beta' },
      { scopeKey: SCOPE_A, label: 'Alpha' },
      { scopeKey: SCOPE_A, label: 'Duplicate Alpha' },
      null,
      { scopeKey: '' },
    ],
    session: { currentScope: () => SCOPE_A },
  });
  const listedResponse = await handleMapRequest(mapRequest('/api/map/scopes'), listed);
  assert.equal(listedResponse.status, 200);
  const listedBody = await readJson<MapApiScopesResponse>(listedResponse);
  assert.equal(listedBody.ok, true);
  assert.deepEqual(listedBody.scopes.map((scope) => scope.scopeKey), [SCOPE_A, SCOPE_B]);
  assert.deepEqual(listedBody.scopes[0], {
    scopeKey: SCOPE_A,
    serverKey: 'alpha',
    dimension: 'overworld',
    worldId: 'save-1',
    label: 'Alpha',
    active: true,
  });
  assert.deepEqual(listedBody.scopes[1], {
    scopeKey: SCOPE_B,
    serverKey: 'beta',
    dimension: 'overworld',
    label: 'Beta',
  });
  assertJsonSafe(listedBody);

  const identityOnly = buildServices({
    session: {
      identity: () => ({
        serverKey: 'Gamma',
        host: '127.0.0.1',
        port: 25565,
        dimension: 'minecraft:the_nether',
      }),
    },
  });
  const identityResponse = await handleMapRequest(mapRequest('/api/map/scopes'), identityOnly);
  assert.equal(identityResponse.status, 200);
  const identityBody = await readJson<MapApiScopesResponse>(identityResponse);
  assert.deepEqual(identityBody.scopes, [
    {
      scopeKey: 'gamma|the_nether',
      serverKey: 'gamma',
      dimension: 'the_nether',
      active: true,
    },
  ]);
});

/* -------------------------------------------------------------------------- */
/* /scene                                                                     */
/* -------------------------------------------------------------------------- */

void test('GET /api/map/scene composes persisted atlas hotspots without time expiry', async () => {
  const fixture = createFixture();
  const handler = createMapApiHandler(fixture.services);
  const response = await handler(mapRequest('/api/map/scene'));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(fixture.calls, [SCOPE_A]);
  const body = await readJson<MapApiSceneResponse>(response);
  assert.equal(body.ok, true);
  assert.equal(body.scopeKey, SCOPE_A);
  const scene = body.scene;
  assert.equal(scene.generatedAt, NOW);
  assert.deepEqual(scene.scope, { serverKey: 'alpha', dimension: 'overworld', worldId: 'save-1' });
  assert.deepEqual(scene.hotspots.map((hotspot) => hotspot.id), ['farm', 'home', 'well:1', 'danger', 'mob']);
  assert.deepEqual(scene.hotspots.map((hotspot) => hotspot.marker), [1, 2, 3, 4, 5]);
  assert.deepEqual(scene.hotspotIndex.map((entry) => entry.marker), [1, 2, 3, 4, 5]);
  assert.deepEqual(scene.hotspotIndex.map((entry) => entry.id), scene.hotspots.map((hotspot) => hotspot.id));

  const home = requireItem(scene.hotspots, (hotspot) => hotspot.id === 'home', 'home hotspot');
  assert.equal(home.status, 'active');
  assert.equal(home.confidence, 0.95);
  assert.equal(home.observedAt, OLD_OBSERVED_AT);
  assert.equal(home.layerId, 'places');
  const danger = requireItem(scene.hotspots, (hotspot) => hotspot.id === 'danger', 'danger hotspot');
  assert.equal(danger.status, 'active');
  assert.equal(danger.observedAt, OLD_OBSERVED_AT);
  const mob = requireItem(scene.hotspots, (hotspot) => hotspot.id === 'mob', 'mob hotspot');
  assert.equal(mob.status, 'live');
  assert.equal(mob.observedAt, OLD_OBSERVED_AT);
  const farm = requireItem(scene.hotspots, (hotspot) => hotspot.id === 'farm', 'farm hotspot');
  assert.equal(farm.observedAt, Date.parse(RECENT_LAST_SEEN));

  assert.deepEqual(scene.bounds, {
    min: { x: -14, y: 60, z: -10 },
    max: { x: 40, y: 70, z: 40 },
  });
  assert.equal(scene.pixelWidth, 1024);
  assert.equal(scene.pixelHeight, 948);
  assert.deepEqual(scene.layers.map((layer) => layer.id), ['places', 'hotspots', 'threats', 'live-entities']);
  assert.equal(scene.truncated, false);
  assert.ok(scene.legend.length > 0);
  assertJsonSafe(body);

  const second = await handler(mapRequest('/api/map/scene'));
  assert.deepEqual(await readJson<MapApiSceneResponse>(second), body);
  const alias = await handler(mapRequest('/api/map/snapshot'));
  assert.deepEqual(await readJson<MapApiSceneResponse>(alias), body);

  // URL origin is ignored; header scope is honored without any session.
  const headerOnly = buildServices({ atlas: fixture.atlas, logger: fixture.logger });
  const crossOrigin = await handleMapRequest(
    new Request('https://remote.example/api/map/scene', { headers: { 'x-map-scope-key': SCOPE_A } }),
    headerOnly,
  );
  assert.equal(crossOrigin.status, 200);
  assert.deepEqual(await readJson<MapApiSceneResponse>(crossOrigin), body);
});

void test('GET /api/map/scene supports bounds, layers, center/radius, clamping and aliases', async () => {
  const fixture = createFixture();
  const handler = createMapApiHandler(fixture.services);

  const boundedResponse = await handler(mapRequest(
    scopedPath('/api/map/scene', SCOPE_A, 'bounds=0,-10,10,10&layers=places&width=300&height=99999&maxHotspots=2'),
  ));
  assert.equal(boundedResponse.status, 200);
  const bounded = await readJson<MapApiSceneResponse>(boundedResponse);
  assert.deepEqual(bounded.scene.bounds, {
    min: { x: 0, y: 0, z: -10 },
    max: { x: 10, y: 0, z: 10 },
  });
  assert.equal(bounded.scene.pixelWidth, 300);
  assert.equal(bounded.scene.pixelHeight, 2048);
  assert.deepEqual(bounded.scene.hotspots.map((hotspot) => hotspot.id), ['home']);
  assert.deepEqual(bounded.scene.hotspots.map((hotspot) => hotspot.marker), [1]);
  assert.deepEqual(bounded.scene.layers.map((layer) => layer.id), ['places']);
  assert.equal(bounded.scene.truncated, false);
  assertJsonSafe(bounded);

  const framedResponse = await handler(mapRequest(
    scopedPath(
      '/api/map/scene',
      SCOPE_A,
      'center=0,0&radius=100&maxHotspots=1&width=10&height=99999&layers=places',
    ),
  ));
  assert.equal(framedResponse.status, 200);
  const framed = await readJson<MapApiSceneResponse>(framedResponse);
  assert.deepEqual(framed.scene.bounds, {
    min: { x: -100, y: 60, z: -100 },
    max: { x: 100, y: 70, z: 100 },
  });
  assert.equal(framed.scene.pixelWidth, 128);
  assert.equal(framed.scene.pixelHeight, 2048);
  assert.deepEqual(framed.scene.hotspots.map((hotspot) => hotspot.id), ['farm']);
  assert.equal(framed.scene.hotspots[0]?.marker, 1);
  assert.equal(framed.scene.hotspotIndex.length, 1);
  assert.equal(framed.scene.truncated, true);
  assert.equal(framed.scene.metadata['markerCount'], 1);
  assertJsonSafe(framed);

  const overlayResponse = await handler(mapRequest(scopedPath('/api/map/scene', SCOPE_A, 'layers=overlay')));
  const overlay = await readJson<MapApiSceneResponse>(overlayResponse);
  assert.deepEqual(overlay.scene.hotspots.map((hotspot) => hotspot.id), ['well:1']);
  assert.deepEqual(overlay.scene.layers.map((layer) => layer.id), ['hotspots']);

  const realtimeResponse = await handler(mapRequest(scopedPath('/api/map/scene', SCOPE_A, 'layers=realtime')));
  const realtime = await readJson<MapApiSceneResponse>(realtimeResponse);
  assert.deepEqual(realtime.scene.hotspots.map((hotspot) => hotspot.id), ['mob']);
  assert.deepEqual(realtime.scene.layers.map((layer) => layer.id), ['live-entities']);

  const terrainResponse = await handler(mapRequest(scopedPath('/api/map/scene', SCOPE_A, 'layers=terrain')));
  assert.equal(terrainResponse.status, 200);
  const terrain = await readJson<MapApiSceneResponse>(terrainResponse);
  assert.deepEqual(terrain.scene.hotspots, []);
  assert.deepEqual(terrain.scene.layers, []);

  const outsideResponse = await handler(mapRequest(
    scopedPath('/api/map/scene', SCOPE_A, 'bounds=0,-10,10,10&layers=places&includeOutsideBounds=true'),
  ));
  const outside = await readJson<MapApiSceneResponse>(outsideResponse);
  assert.deepEqual(outside.scene.hotspots.map((hotspot) => hotspot.id), ['farm', 'home']);
  assert.deepEqual(outside.scene.hotspots.map((hotspot) => hotspot.marker), [1, 2]);

  const invertedResponse = await handler(mapRequest(
    scopedPath('/api/map/scene', SCOPE_A, 'bounds=10,5,0,-5'),
  ));
  const inverted = await readJson<MapApiSceneResponse>(invertedResponse);
  assert.deepEqual(inverted.scene.bounds, {
    min: { x: 0, y: 0, z: -5 },
    max: { x: 10, y: 0, z: 5 },
  });

  const multiLayerResponse = await handler(mapRequest(
    scopedPath('/api/map/scene', SCOPE_A, 'layers=places,threats'),
  ));
  const multiLayer = await readJson<MapApiSceneResponse>(multiLayerResponse);
  assert.deepEqual(multiLayer.scene.layers.map((layer) => layer.id), ['places', 'threats']);
  assert.deepEqual(multiLayer.scene.hotspots.map((hotspot) => hotspot.id), ['farm', 'home', 'danger']);
});

void test('scope resolution honors explicit query/header, resolver, session and rejects missing/conflicting scope', async () => {
  const fixture = createFixture();
  const { atlas, logger } = fixture;

  const headerKey = 'x-map-scope-key';
  const headerServices = buildServices({ atlas, logger });
  const headerResponse = await handleMapRequest(
    mapRequest('/api/map/scene', { headers: { [headerKey]: SCOPE_B } }),
    headerServices,
  );
  assert.equal(headerResponse.status, 200);
  const headerBody = await readJson<MapApiSceneResponse>(headerResponse);
  assert.equal(headerBody.scopeKey, SCOPE_B);
  assert.deepEqual(headerBody.scene.hotspots.map((hotspot) => hotspot.id), ['other-home']);
  assert.deepEqual(headerBody.scene.scope, { serverKey: 'beta', dimension: 'overworld' });
  assert.deepEqual(fixture.calls, [SCOPE_B]);

  const aliasAtlas = createAtlas();
  const aliasResponse = await handleMapRequest(
    mapRequest('/api/map/scene', { headers: { 'x-map-scope': SCOPE_B } }),
    buildServices({ atlas: aliasAtlas.atlas, logger }),
  );
  assert.equal(aliasResponse.status, 200);
  const aliasBody = await readJson<MapApiSceneResponse>(aliasResponse);
  assert.equal(aliasBody.scopeKey, SCOPE_B);
  assert.deepEqual(aliasAtlas.calls, [SCOPE_B]);

  const overrideAtlas = createAtlas();
  const overrideResponse = await handleMapRequest(
    mapRequest(scopedPath('/api/map/scene', SCOPE_B)),
    buildServices({ atlas: overrideAtlas.atlas, logger, session: { currentScope: () => SCOPE_A } }),
  );
  assert.equal(overrideResponse.status, 200);
  assert.equal((await readJson<MapApiSceneResponse>(overrideResponse)).scopeKey, SCOPE_B);
  assert.deepEqual(overrideAtlas.calls, [SCOPE_B]);

  const resolverAtlas = createAtlas();
  const resolverResponse = await handleMapRequest(
    mapRequest('/api/map/scene'),
    buildServices({
      atlas: resolverAtlas.atlas,
      logger,
      session: { currentScope: () => SCOPE_A },
      resolveScope: () => SCOPE_B,
    }),
  );
  assert.equal(resolverResponse.status, 200);
  assert.equal((await readJson<MapApiSceneResponse>(resolverResponse)).scopeKey, SCOPE_B);
  assert.deepEqual(resolverAtlas.calls, [SCOPE_B]);

  const identityAtlas = createAtlas();
  const identityResponse = await handleMapRequest(
    mapRequest('/api/map/scene'),
    buildServices({
      atlas: identityAtlas.atlas,
      logger,
      session: {
        identity: () => ({
          serverKey: 'alpha',
          host: '127.0.0.1',
          port: 25565,
          dimension: 'overworld',
          worldId: 'save-1',
        }),
      },
    }),
  );
  assert.equal(identityResponse.status, 200);
  assert.equal((await readJson<MapApiSceneResponse>(identityResponse)).scopeKey, SCOPE_A);
  assert.deepEqual(identityAtlas.calls, [SCOPE_A]);

  const noSessionAtlas = createAtlas();
  const missingResponse = await handleMapRequest(
    mapRequest('/api/map/scene'),
    buildServices({ atlas: noSessionAtlas.atlas, logger }),
  );
  await expectError(missingResponse, 400, 'INVALID_ARGS');
  assert.deepEqual(noSessionAtlas.calls, []);

  const emptyScopeResponse = await handleMapRequest(
    mapRequest('/api/map/scene?scopeKey='),
    buildServices({ atlas: noSessionAtlas.atlas, logger }),
  );
  await expectError(emptyScopeResponse, 400, 'INVALID_ARGS');

  const conflictResponse = await handleMapRequest(
    mapRequest(scopedPath('/api/map/scene', SCOPE_A), { headers: { [headerKey]: SCOPE_B } }),
    buildServices({ atlas: noSessionAtlas.atlas, logger }),
  );
  await expectError(conflictResponse, 400, 'INVALID_ARGS');
  assert.deepEqual(noSessionAtlas.calls, []);
});

void test('GET /api/map/scene rejects invalid query arguments without touching the atlas', async () => {
  const fixture = createFixture();
  const handler = createMapApiHandler(fixture.services);
  const invalidQueries = [
    'width=abc',
    'height=Infinity',
    'width=1&width=2',
    'width=',
    'center=1',
    'center=NaN,0',
    'radius=0',
    'radius=-5',
    'zoom=0',
    'padding=-1',
    'bounds=1,2,3',
    'bounds=1,2,3,abc',
    'layers=unknown',
    'layers=places,',
    'maxHotspots=abc',
    'includeOutsideBounds=maybe',
  ];
  for (const query of invalidQueries) {
    const response = await handler(mapRequest(scopedPath('/api/map/scene', SCOPE_A, query)));
    await expectError(response, 400, 'INVALID_ARGS', ['Error:', 'at Object']);
  }
  assert.deepEqual(fixture.calls, []);
});

/* -------------------------------------------------------------------------- */
/* /image                                                                     */
/* -------------------------------------------------------------------------- */

void test('GET /api/map/image returns deterministic PNG with headers and supports format=json / meta', async () => {
  const fixture = createFixture();
  const handler = createMapApiHandler(fixture.services);
  const baseQuery = 'width=256&height=128&layers=places';

  const pngResponse = await handler(mapRequest(scopedPath('/api/map/image', SCOPE_A, baseQuery)));
  assert.equal(pngResponse.status, 200);
  assert.equal(pngResponse.headers.get('content-type'), 'image/png');
  assert.equal(pngResponse.headers.get('cache-control'), 'no-store');
  assert.equal(pngResponse.headers.get('x-map-hotspot-count'), '2');
  assert.equal(pngResponse.headers.get('x-map-drawn-markers'), '2');
  assert.equal(pngResponse.headers.get('x-map-width'), '256');
  assert.equal(pngResponse.headers.get('x-map-height'), '128');
  assert.equal(pngResponse.headers.get('x-map-generated-at'), String(NOW));
  const png = await expectPng(pngResponse);
  assert.equal(png.width, 256);
  assert.equal(png.height, 128);

  const repeated = await handler(mapRequest(scopedPath('/api/map/image', SCOPE_A, baseQuery)));
  const repeatedPng = await expectPng(repeated);
  assert.deepEqual(Array.from(repeatedPng.bytes), Array.from(png.bytes));

  const alias = await handler(mapRequest(scopedPath('/api/map/image.png', SCOPE_A, baseQuery)));
  assert.equal(alias.status, 200);
  assert.equal(alias.headers.get('content-type'), 'image/png');
  const aliasPng = await expectPng(alias);
  assert.deepEqual(Array.from(aliasPng.bytes), Array.from(png.bytes));
  assert.deepEqual(fixture.calls, [SCOPE_A, SCOPE_A, SCOPE_A]);

  const jsonResponse = await handler(
    mapRequest(scopedPath('/api/map/image', SCOPE_A, `${baseQuery}&format=json`)),
  );
  assert.equal(jsonResponse.status, 200);
  assert.match(jsonResponse.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(jsonResponse.headers.get('cache-control'), 'no-store');
  const jsonBody = await readJson<MapApiImageMetaResponse>(jsonResponse);
  assert.equal(jsonBody.ok, true);
  assert.equal(jsonBody.scopeKey, SCOPE_A);
  const image = jsonBody.image;
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.width, 256);
  assert.equal(image.height, 128);
  assert.equal(image.generatedAt, NOW);
  assert.deepEqual(image.hotspotIndex.map((entry) => entry.id), ['farm', 'home']);
  assert.deepEqual(image.hotspotIndex.map((entry) => entry.marker), [1, 2]);
  assert.equal(image.markerIndex.length, 2);
  assert.ok(image.markerIndex.every((entry) => entry.drawn));
  assert.ok(image.legend.length > 0);
  assert.ok(Number.isFinite(image.transform.pixelsPerBlock));
  assert.ok(image.transform.pixelsPerBlock > 0);
  assertJsonSafe(jsonBody);
  const decoded = decodeBase64(image.imageBase64);
  assert.deepEqual(Array.from(decoded), Array.from(png.bytes));

  const metaResponse = await handler(
    mapRequest(scopedPath('/api/map/image', SCOPE_A, `${baseQuery}&meta=1`)),
  );
  assert.equal(metaResponse.status, 200);
  assert.match(metaResponse.headers.get('content-type') ?? '', /^application\/json/);
  const metaBody = await readJson<MapApiImageMetaResponse>(metaResponse);
  assert.equal(metaBody.ok, true);
  assert.equal(metaBody.image.imageBase64, image.imageBase64);

  const emptyAtlas = createAtlas();
  const emptyResponse = await handleMapRequest(
    mapRequest(scopedPath('/api/map/image', SCOPE_EMPTY, 'width=128&height=128')),
    buildServices({ atlas: emptyAtlas.atlas, logger: fixture.logger }),
  );
  assert.equal(emptyResponse.status, 200);
  assert.equal(emptyResponse.headers.get('content-type'), 'image/png');
  assert.equal(emptyResponse.headers.get('x-map-hotspot-count'), '0');
  assert.equal(emptyResponse.headers.get('x-map-drawn-markers'), '0');
  const emptyPng = await expectPng(emptyResponse);
  assert.equal(emptyPng.width, 128);
  assert.equal(emptyPng.height, 128);
  assert.deepEqual(emptyAtlas.calls, [SCOPE_EMPTY]);

  const invalidFormat = await handler(mapRequest(scopedPath('/api/map/image', SCOPE_A, 'format=gif')));
  await expectError(invalidFormat, 400, 'INVALID_ARGS');
  const invalidMeta = await handler(mapRequest(scopedPath('/api/map/image', SCOPE_A, 'meta=maybe')));
  await expectError(invalidMeta, 400, 'INVALID_ARGS');
  const invalidSize = await handler(mapRequest(scopedPath('/api/map/image', SCOPE_A, 'width=abc')));
  await expectError(invalidSize, 400, 'INVALID_ARGS');
});

/* -------------------------------------------------------------------------- */
/* /hotspots                                                                  */
/* -------------------------------------------------------------------------- */

void test('GET /api/map/hotspots lists structured hotspots and supports filters, lifecycle and pagination', async () => {
  const fixture = createFixture();
  const handler = createMapApiHandler(fixture.services);

  const listResponse = await handler(mapRequest('/api/map/hotspots'));
  assert.equal(listResponse.status, 200);
  assert.equal(listResponse.headers.get('cache-control'), 'no-store');
  const list = await readJson<MapApiHotspotsResponse>(listResponse);
  assert.equal(list.ok, true);
  assert.equal(list.scopeKey, SCOPE_A);
  assert.equal(list.total, 5);
  assert.equal(list.limit, 100);
  assert.equal(list.offset, 0);
  assert.equal(list.truncated, false);
  assert.deepEqual(list.hotspots.map((item) => item.id), ['farm', 'home', 'well:1', 'danger', 'mob']);
  assert.deepEqual(list.hotspots.map((item) => item.marker), [1, 2, 3, 4, 5]);
  assertJsonSafe(list);

  const home = requireItem(list.hotspots, (item) => item.id === 'home', 'home item');
  assert.equal(home.marker, 2);
  assert.equal(home.type, 'place');
  assert.equal(home.subtype, 'home');
  assert.equal(home.label, 'Home Base');
  assert.equal(home.affiliation, 'owner');
  assert.deepEqual(home.center, { x: 1, z: 1 });
  assert.deepEqual(home.bounds, { min: { x: -2, y: 60, z: -2 }, max: { x: 4, y: 70, z: 4 } });
  assert.equal(home.status, 'active');
  assert.equal(home.lifecycleStatus, 'active');
  assert.equal(home.confidence, 0.95);
  assert.equal(home.observedAt, OLD_OBSERVED_AT);
  assert.equal(home.source, 'adapter-mod');
  assert.equal(home.placeId, 'home');
  assert.equal(home.memoryRef, 'memory:home');

  const well = requireItem(list.hotspots, (item) => item.id === 'well:1', 'well item');
  assert.equal(well.lifecycleStatus, 'stale');
  assert.deepEqual(well.center, { x: -12, z: -8 });
  assert.equal(well.status, 'active');

  const danger = requireItem(list.hotspots, (item) => item.id === 'danger', 'danger item');
  assert.equal(danger.affiliation, 'shared');
  assert.equal(danger.observedAt, OLD_OBSERVED_AT);

  const mob = requireItem(list.hotspots, (item) => item.id === 'mob', 'mob item');
  assert.equal(mob.status, 'live');
  assert.equal(mob.lifecycleStatus, 'archived');
  assert.deepEqual(mob.center, { x: 8, z: 8 });
  assert.equal(mob.bounds, undefined);
  assert.equal(mob.observedAt, OLD_OBSERVED_AT);

  const filterCases: readonly (readonly [string, readonly string[]])[] = [
    ['type=place', ['farm', 'home']],
    ['type=place,threat', ['farm', 'home', 'danger']],
    ['subtype=home', ['home']],
    ['affiliation=self', ['farm']],
    ['status=live', ['mob']],
    ['status=active', ['farm', 'home', 'well:1', 'danger']],
    ['lifecycleStatus=archived', ['mob']],
    ['lifecycleStatus=active,stale', ['farm', 'home', 'well:1', 'danger']],
    ['atlasStatus=stale', ['well:1']],
    ['bounds=19,19,26,26', ['farm']],
    ['placeId=home', ['home']],
    ['memoryRef=memory:home', ['home']],
    ['minConfidence=0.9', ['home']],
    ['text=well', ['well:1']],
    ['since=2025-01-01T00:00:00.000Z', ['farm']],
    ['layers=places', ['farm', 'home']],
  ];
  for (const [query, expectedIds] of filterCases) {
    const response = await handler(mapRequest(scopedPath('/api/map/hotspots', SCOPE_A, query)));
    assert.equal(response.status, 200, query);
    const body = await readJson<MapApiHotspotsResponse>(response);
    assert.equal(body.total, expectedIds.length, query);
    assert.deepEqual(body.hotspots.map((item) => item.id), [...expectedIds], query);
    assert.equal(body.truncated, false, query);
  }

  const pageResponse = await handler(
    mapRequest(scopedPath('/api/map/hotspots', SCOPE_A, 'limit=2&offset=1')),
  );
  const page = await readJson<MapApiHotspotsResponse>(pageResponse);
  assert.deepEqual(page.hotspots.map((item) => item.id), ['home', 'well:1']);
  assert.deepEqual(page.hotspots.map((item) => item.marker), [2, 3]);
  assert.equal(page.total, 5);
  assert.equal(page.limit, 2);
  assert.equal(page.offset, 1);
  assert.equal(page.truncated, true);
  assertJsonSafe(page);

  const lastPageResponse = await handler(
    mapRequest(scopedPath('/api/map/hotspots', SCOPE_A, 'limit=2&offset=4')),
  );
  const lastPage = await readJson<MapApiHotspotsResponse>(lastPageResponse);
  assert.deepEqual(lastPage.hotspots.map((item) => item.id), ['mob']);
  assert.equal(lastPage.hotspots[0]?.marker, 5);
  assert.equal(lastPage.truncated, false);

  const pastEndResponse = await handler(
    mapRequest(scopedPath('/api/map/hotspots', SCOPE_A, 'offset=10')),
  );
  const pastEnd = await readJson<MapApiHotspotsResponse>(pastEndResponse);
  assert.deepEqual(pastEnd.hotspots, []);
  assert.equal(pastEnd.total, 5);
  assert.equal(pastEnd.truncated, false);

  const cappedResponse = await handler(
    mapRequest(scopedPath('/api/map/hotspots', SCOPE_A, 'limit=99999')),
  );
  const capped = await readJson<MapApiHotspotsResponse>(cappedResponse);
  assert.equal(capped.limit, 1000);
  assert.equal(capped.hotspots.length, 5);
  assert.equal(capped.truncated, false);

  const scopeBAtlas = createAtlas();
  const scopeBResponse = await handleMapRequest(
    mapRequest(scopedPath('/api/map/hotspots', SCOPE_B)),
    buildServices({ atlas: scopeBAtlas.atlas, logger: fixture.logger }),
  );
  assert.equal(scopeBResponse.status, 200);
  const scopeB = await readJson<MapApiHotspotsResponse>(scopeBResponse);
  assert.equal(scopeB.total, 1);
  assert.deepEqual(scopeB.hotspots.map((item) => item.id), ['other-home']);
  assert.equal(scopeB.hotspots[0]?.marker, 1);
  assert.deepEqual(scopeBAtlas.calls, [SCOPE_B]);

  const emptyAtlas = createAtlas();
  const emptyResponse = await handleMapRequest(
    mapRequest(scopedPath('/api/map/hotspots', SCOPE_EMPTY)),
    buildServices({ atlas: emptyAtlas.atlas, logger: fixture.logger }),
  );
  assert.equal(emptyResponse.status, 200);
  const empty = await readJson<MapApiHotspotsResponse>(emptyResponse);
  assert.deepEqual(empty.hotspots, []);
  assert.equal(empty.total, 0);
  assert.equal(empty.truncated, false);
  assert.deepEqual(emptyAtlas.calls, [SCOPE_EMPTY]);

  const invalidAtlas = createAtlas();
  const invalidHandler = createMapApiHandler(
    buildServices({ atlas: invalidAtlas.atlas, session: { currentScope: () => SCOPE_A } }),
  );
  const invalidQueries = [
    'type=planet',
    'status=dead',
    'lifecycleStatus=gone',
    'affiliation=alien',
    'minConfidence=1.5',
    'minConfidence=-0.1',
    'limit=-1',
    'limit=abc',
    'limit=1.5',
    'offset=-1',
    'bounds=1,2',
    'since=not-a-date',
    'text=',
    'subtype=',
    'layers=planet',
  ];
  for (const query of invalidQueries) {
    const response = await invalidHandler(mapRequest(scopedPath('/api/map/hotspots', SCOPE_A, query)));
    await expectError(response, 400, 'INVALID_ARGS');
  }
  assert.deepEqual(invalidAtlas.calls, []);
});

/* -------------------------------------------------------------------------- */
/* /hotspots/:id and /inspect                                                 */
/* -------------------------------------------------------------------------- */

void test('hotspot detail and inspect return MapService details and 404 for missing/other-scope ids', async () => {
  const fixture = createFixture();
  const handler = createMapApiHandler(fixture.services);

  const detailResponse = await handler(mapRequest('/api/map/hotspots/home'));
  assert.equal(detailResponse.status, 200);
  assert.equal(detailResponse.headers.get('cache-control'), 'no-store');
  const detailBody = await readJson<MapApiHotspotResponse>(detailResponse);
  assert.equal(detailBody.ok, true);
  assert.equal(detailBody.scopeKey, SCOPE_A);
  const detail = detailBody.hotspot;
  assert.equal(detail.id, 'home');
  assert.equal(detail.layerLabel, 'Places');
  assert.equal(detail.status, 'active');
  assert.equal(detail.confidence, 0.95);
  assert.equal(detail.layerId, 'places');
  assert.ok(Array.isArray(detail.evidence));
  const firstTimeline = detail.timeline[0];
  if (firstTimeline === undefined) assert.fail('missing timeline entry');
  assert.equal(firstTimeline.kind, 'observed');
  assert.equal(firstTimeline.at, OLD_OBSERVED_AT);
  assert.ok(detail.memoryRefs.includes('memory:home'));
  assert.ok(Array.isArray(detail.nearby));
  assert.ok(detail.nearby.length > 0);
  assert.equal(detail.metadata?.['firstSeen'], OLD_FIRST_SEEN);
  assert.ok(Array.isArray(detail.metadata['evidence']));
  assertJsonSafe(detailBody);

  const encodedResponse = await handler(
    mapRequest(`/api/map/hotspots/${encodeURIComponent('well:1')}`),
  );
  assert.equal(encodedResponse.status, 200);
  const encodedBody = await readJson<MapApiHotspotResponse>(encodedResponse);
  assert.equal(encodedBody.hotspot.id, 'well:1');

  const inspectResponse = await handler(mapRequest('/api/map/inspect?id=home'));
  assert.equal(inspectResponse.status, 200);
  const inspectBody = await readJson<MapApiHotspotResponse>(inspectResponse);
  assert.equal(inspectBody.hotspot.id, detail.id);
  assert.deepEqual(inspectBody.hotspot, detail);

  const noNearbyResponse = await handler(
    mapRequest('/api/map/hotspots/home?nearbyRadius=0&maxNearby=0'),
  );
  assert.equal(noNearbyResponse.status, 200);
  const noNearby = await readJson<MapApiHotspotResponse>(noNearbyResponse);
  assert.deepEqual(noNearby.hotspot.nearby, []);

  await expectError(await handler(mapRequest('/api/map/hotspots/missing')), 404, 'NOT_FOUND');
  await expectError(await handler(mapRequest('/api/map/inspect?id=missing')), 404, 'NOT_FOUND');
  await expectError(
    await handler(mapRequest(scopedPath('/api/map/hotspots/home', SCOPE_B))),
    404,
    'NOT_FOUND',
  );
  await expectError(
    await handler(mapRequest(scopedPath('/api/map/hotspots/other-home', SCOPE_A))),
    404,
    'NOT_FOUND',
  );

  await expectError(await handler(mapRequest('/api/map/inspect')), 400, 'INVALID_ARGS');
  await expectError(await handler(mapRequest('/api/map/inspect?id=')), 400, 'INVALID_ARGS');
  await expectError(
    await handler(mapRequest('/api/map/hotspots/home?nearbyRadius=-1')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await handler(mapRequest('/api/map/hotspots/home?maxNearby=abc')),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await handler(mapRequest('/api/map/hotspots/%E0%A4%A')),
    400,
    'INVALID_ARGS',
  );
});

/* -------------------------------------------------------------------------- */
/* /legend                                                                    */
/* -------------------------------------------------------------------------- */

void test('GET /api/map/legend derives legend entries from the scoped scene request', async () => {
  const fixture = createFixture();
  const handler = createMapApiHandler(fixture.services);

  const placesResponse = await handler(
    mapRequest(scopedPath('/api/map/legend', SCOPE_A, 'layers=places')),
  );
  assert.equal(placesResponse.status, 200);
  const places = await readJson<MapApiLegendResponse>(placesResponse);
  assert.equal(places.ok, true);
  assert.equal(places.scopeKey, SCOPE_A);
  assert.deepEqual(places.legend.map((entry) => entry.id), [
    'places:place:farm',
    'places:place:home',
  ]);
  const farmLegend = requireItem(
    places.legend,
    (entry) => entry.id === 'places:place:farm',
    'farm legend',
  );
  assert.equal(farmLegend.label, 'Farm');
  assert.equal(farmLegend.layerId, 'places');
  assert.equal(farmLegend.count, 1);
  assert.ok(farmLegend.color.startsWith('#'));
  assertJsonSafe(places);

  const realtimeResponse = await handler(
    mapRequest(scopedPath('/api/map/legend', SCOPE_A, 'layers=realtime')),
  );
  const realtime = await readJson<MapApiLegendResponse>(realtimeResponse);
  assert.deepEqual(realtime.legend.map((entry) => entry.id), ['live-entities:entity:hostile']);
  const liveLegend = requireItem(
    realtime.legend,
    (entry) => entry.id === 'live-entities:entity:hostile',
    'live legend',
  );
  assert.equal(liveLegend.layerId, 'live-entities');

  const emptyAtlas = createAtlas();
  const emptyResponse = await handleMapRequest(
    mapRequest(scopedPath('/api/map/legend', SCOPE_EMPTY)),
    buildServices({ atlas: emptyAtlas.atlas, logger: fixture.logger }),
  );
  assert.equal(emptyResponse.status, 200);
  const empty = await readJson<MapApiLegendResponse>(emptyResponse);
  assert.deepEqual(empty.legend, []);

  await expectError(
    await handler(mapRequest(scopedPath('/api/map/legend', SCOPE_A, 'layers=nope'))),
    400,
    'INVALID_ARGS',
  );
});

/* -------------------------------------------------------------------------- */
/* Failure modes                                                              */
/* -------------------------------------------------------------------------- */

void test('missing data source yields explicit 503/400 responses while /scopes stays available', async () => {
  const handler = createMapApiHandler(buildServices());

  await expectError(await handler(mapRequest('/api/map/scene')), 400, 'INVALID_ARGS');
  await expectError(
    await handler(mapRequest(scopedPath('/api/map/scene', SCOPE_A))),
    503,
    'MAP_UNAVAILABLE',
  );
  const imageResponse = await handler(mapRequest(scopedPath('/api/map/image', SCOPE_A)));
  await expectError(imageResponse, 503, 'MAP_UNAVAILABLE');
  assert.match(imageResponse.headers.get('content-type') ?? '', /^application\/json/);
  await expectError(
    await handler(mapRequest(scopedPath('/api/map/hotspots', SCOPE_A))),
    503,
    'MAP_UNAVAILABLE',
  );
  await expectError(
    await handler(mapRequest(scopedPath('/api/map/hotspots/home', SCOPE_A))),
    503,
    'MAP_UNAVAILABLE',
  );
  await expectError(
    await handler(mapRequest(scopedPath('/api/map/legend', SCOPE_A))),
    503,
    'MAP_UNAVAILABLE',
  );
  await expectError(await handler(mapRequest('/api/map/health')), 503, 'MAP_UNAVAILABLE');

  const scopesResponse = await handler(mapRequest('/api/map/scopes'));
  assert.equal(scopesResponse.status, 200);
  assert.deepEqual(await readJson<MapApiScopesResponse>(scopesResponse), { ok: true, scopes: [] });

  const refreshResponse = await handler(mapRequest('/api/map/refresh', { method: 'POST' }));
  await expectError(refreshResponse, 501, 'NOT_IMPLEMENTED');

  const healthWithService = createMapService({
    clock: createClock(),
    scope: { serverKey: 'live', dimension: 'overworld' },
    source: { hotspots: (): readonly MapHotspot[] => [] },
  });
  const serviceHandler = createMapApiHandler(buildServices({ mapService: healthWithService }));
  const healthResponse = await serviceHandler(mapRequest('/api/map/health'));
  assert.equal(healthResponse.status, 200);
  const health = await readJson<MapApiHealthResponse>(healthResponse);
  assert.deepEqual(health, { ok: true, status: 'ok', atlas: 'not_configured' });
});

void test('repository and factory failures are logged without leaking internals or stacks', async () => {
  const logger = createLogger();
  const failingAtlas: MapAtlasReader = {
    listHotspots: (): Promise<AtlasHotspotRecord[]> =>
      Promise.reject(new Error('ECONNREFUSED postgres://secret-dsn')),
  };
  const atlasHandler = createMapApiHandler(buildServices({ atlas: failingAtlas, logger }));
  const atlasError = await atlasHandler(mapRequest(scopedPath('/api/map/scene', SCOPE_A)));
  await expectError(atlasError, 503, 'MAP_UNAVAILABLE', [
    'ECONNREFUSED',
    'secret-dsn',
    'Error:',
    'stack',
  ]);
  assert.ok(logger.records.some((record) => record.level === 'error'));

  const factoryLogger = createLogger();
  const factoryHandler = createMapApiHandler(buildServices({
    logger: factoryLogger,
    mapService: (): never => {
      throw new Error('factory secret boom');
    },
  }));
  const factoryError = await factoryHandler(mapRequest(scopedPath('/api/map/scene', SCOPE_A)));
  await expectError(factoryError, 500, 'INTERNAL_ERROR', ['factory secret', 'boom', 'Error:']);
  assert.ok(factoryLogger.records.some((record) => record.level === 'error'));
});

void test('GET /api/map/health reports atlas ping state without leaking failures', async () => {
  const okAtlas: MapAtlasReader = {
    listHotspots: (): Promise<AtlasHotspotRecord[]> => Promise.resolve([]),
    ping: (): Promise<void> => Promise.resolve(),
  };
  const okResponse = await handleMapRequest(mapRequest('/api/map/health'), buildServices({ atlas: okAtlas }));
  assert.equal(okResponse.status, 200);
  assert.deepEqual(await readJson<MapApiHealthResponse>(okResponse), {
    ok: true,
    status: 'ok',
    atlas: 'ok',
  });

  const uncheckedAtlas: MapAtlasReader = {
    listHotspots: (): Promise<AtlasHotspotRecord[]> => Promise.resolve([]),
  };
  const uncheckedResponse = await handleMapRequest(
    mapRequest('/api/map/health'),
    buildServices({ atlas: uncheckedAtlas }),
  );
  assert.deepEqual(await readJson<MapApiHealthResponse>(uncheckedResponse), {
    ok: true,
    status: 'ok',
    atlas: 'unchecked',
  });

  const logger = createLogger();
  const failingPing: MapAtlasReader = {
    listHotspots: (): Promise<AtlasHotspotRecord[]> => Promise.resolve([]),
    ping: (): Promise<void> => Promise.reject(new Error('pg secret ping failure')),
  };
  const failingResponse = await handleMapRequest(
    mapRequest('/api/map/health'),
    buildServices({ atlas: failingPing, logger }),
  );
  await expectError(failingResponse, 503, 'MAP_UNAVAILABLE', ['pg secret', 'ping failure']);
  assert.ok(logger.records.some((record) => record.level === 'error'));
});

/* -------------------------------------------------------------------------- */
/* Routing, methods and refresh                                               */
/* -------------------------------------------------------------------------- */

void test('unknown routes return 404 and wrong methods return 405 with Allow', async () => {
  const fixture = createFixture();
  const handler = createMapApiHandler(fixture.services);

  for (const path of [
    '/api/map/unknown',
    '/api/map/hotspots/a/b',
    '/api/map/hotspots/',
    '/api/other',
  ]) {
    await expectError(await handler(mapRequest(path)), 404, 'NOT_FOUND');
  }
  await expectError(
    await handler(mapRequest('/api/map/unknown', { method: 'POST' })),
    404,
    'NOT_FOUND',
  );

  const postScene = await handler(mapRequest('/api/map/scene', { method: 'POST' }));
  await expectError(postScene, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(postScene.headers.get('allow'), 'GET');

  const deleteHotspot = await handler(
    mapRequest('/api/map/hotspots/home', { method: 'DELETE' }),
  );
  await expectError(deleteHotspot, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(deleteHotspot.headers.get('allow'), 'GET');

  const getRefresh = await handler(mapRequest('/api/map/refresh'));
  await expectError(getRefresh, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(getRefresh.headers.get('allow'), 'POST');

  await expectError(
    await handler(mapRequest('/api/map/refresh', { method: 'POST' })),
    501,
    'NOT_IMPLEMENTED',
  );
  assert.deepEqual(fixture.calls, []);
});

void test('POST /api/map/refresh delegates to an injected refresh port and reports its result', async () => {
  const received: MapRefreshRequest[] = [];
  let accepted = true;
  const logger = createLogger();
  const refresh: MapApiServices['refresh'] = {
    refresh: (request: MapRefreshRequest): { accepted: boolean; message?: string; reason?: string } => {
      received.push(request);
      return accepted ? { accepted: true, message: 'queued' } : { accepted: false, reason: 'busy' };
    },
  };
  const handler = createMapApiHandler(buildServices({ logger, refresh }));

  const queuedResponse = await handler(mapRequest(
    `/api/map/refresh?scopeKey=${encodeURIComponent(SCOPE_A)}&bounds=0,-5,5,5&layers=places`,
    { method: 'POST' },
  ));
  assert.equal(queuedResponse.status, 202);
  assert.equal(queuedResponse.headers.get('cache-control'), 'no-store');
  const queued = await readJson<MapApiRefreshResponse>(queuedResponse);
  assert.deepEqual(queued, {
    ok: true,
    scopeKey: SCOPE_A,
    accepted: true,
    message: 'queued',
  });
  assert.deepEqual(received, [{
    scopeKey: SCOPE_A,
    bounds: { min: { x: 0, y: 0, z: -5 }, max: { x: 5, y: 0, z: 5 } },
    layers: ['places'],
  }]);

  accepted = false;
  const busyResponse = await handler(mapRequest(
    scopedPath('/api/map/refresh', SCOPE_A),
    { method: 'POST' },
  ));
  assert.equal(busyResponse.status, 200);
  const busy = await readJson<MapApiRefreshResponse>(busyResponse);
  assert.deepEqual(busy, { ok: true, scopeKey: SCOPE_A, accepted: false, reason: 'busy' });
  assert.ok(!('bounds' in (received[1] ?? {})));
  assert.ok(!('layers' in (received[1] ?? {})));

  const noScopeHandler = createMapApiHandler(buildServices({ logger, refresh }));
  await expectError(
    await noScopeHandler(mapRequest('/api/map/refresh', { method: 'POST' })),
    400,
    'INVALID_ARGS',
  );
  await expectError(
    await noScopeHandler(mapRequest(
      `${scopedPath('/api/map/refresh', SCOPE_A)}&bounds=bad`,
      { method: 'POST' },
    )),
    400,
    'INVALID_ARGS',
  );
  assert.equal(received.length, 2);
});

/* -------------------------------------------------------------------------- */
/* Injected MapService                                                        */
/* -------------------------------------------------------------------------- */

void test('injected MapService or factory is used only for its matching scope', async () => {
  const liveScope = { serverKey: 'live', dimension: 'overworld' };
  const liveKey = perceptionScopeKey(liveScope);
  const liveHotspot: MapHotspot = {
    id: 'live-1',
    type: 'marker',
    label: 'Live Marker',
    layer: 'overlay',
    position: { x: 1, y: 64, z: 1 },
    confidence: 0.7,
  };
  const liveService = createMapService({
    clock: createClock(),
    scope: liveScope,
    source: { hotspots: (): readonly MapHotspot[] => [liveHotspot] },
  });
  const logger = createLogger();
  const handler = createMapApiHandler(buildServices({ logger, mapService: liveService }));

  const sceneResponse = await handler(mapRequest(scopedPath('/api/map/scene', liveKey)));
  assert.equal(sceneResponse.status, 200);
  const sceneBody = await readJson<MapApiSceneResponse>(sceneResponse);
  assert.equal(sceneBody.scopeKey, liveKey);
  assert.deepEqual(sceneBody.scene.hotspots.map((hotspot) => hotspot.id), ['live-1']);

  const listResponse = await handler(mapRequest(scopedPath('/api/map/hotspots', liveKey)));
  assert.equal(listResponse.status, 200);
  const listBody = await readJson<MapApiHotspotsResponse>(listResponse);
  assert.equal(listBody.total, 1);
  const liveItem = requireItem(listBody.hotspots, (item) => item.id === 'live-1', 'live item');
  assert.equal(liveItem.status, 'active');
  assert.equal(liveItem.lifecycleStatus, 'active');
  assert.deepEqual(liveItem.center, { x: 1, z: 1 });
  assert.ok(!('observedAt' in liveItem));

  await expectError(
    await handler(mapRequest(scopedPath('/api/map/scene', SCOPE_A))),
    400,
    'INVALID_ARGS',
  );

  const factoryScopes: string[] = [];
  const factoryHandler = createMapApiHandler(buildServices({
    logger,
    mapService: (context): MapService => {
      factoryScopes.push(context.scopeKey);
      assert.equal(context.atlas, undefined);
      return liveService;
    },
  }));
  const factoryResponse = await factoryHandler(mapRequest(scopedPath('/api/map/scene', liveKey)));
  assert.equal(factoryResponse.status, 200);
  assert.deepEqual(factoryScopes, [liveKey]);
  await expectError(
    await factoryHandler(mapRequest(scopedPath('/api/map/scene', SCOPE_A))),
    400,
    'INVALID_ARGS',
  );
});
