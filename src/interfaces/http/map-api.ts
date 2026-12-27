/**
 * HTTP interface layer for `/api/map/*`.
 *
 * Transport-agnostic and dependency-injected: `handleMapRequest` accepts a
 * WHATWG `Request` and returns a WHATWG `Response` (JSON or PNG). It never
 * touches `McAgent`, legacy servers, global singletons, or the filesystem.
 *
 * Routes (GET unless noted):
 *   /api/map/scopes
 *   /api/map/scene       (alias: /api/map/snapshot)
 *   /api/map/image       (alias: /api/map/image.png; ?format=json | ?meta=1)
 *   /api/map/hotspots    (filtered, paginated list)
 *   /api/map/hotspots/:id
 *   /api/map/inspect?id=
 *   /api/map/legend
 *   /api/map/health
 *   POST /api/map/refresh   (501 unless a refresh port is injected)
 *
 * Scope isolation: every atlas read is issued with the resolved scope key and
 * records carrying another scope are ignored defensively. Persistent hotspots
 * never expire by time; only explicit persisted lifecycle status is reported.
 */
import {
  atlasHotspotToMapHotspot,
  copyBounds,
  copyVec3,
  createMapService,
  perceptionScopeKey,
} from '../../modules/perception/index.ts';
import type {
  AtlasHotspot,
  AtlasHotspotRecord,
  AtlasHotspotStatus,
  InspectHotspotOptions,
  MapCoverageInput,
  MapHotspot,
  MapService,
  MapTerrainInput,
} from '../../modules/perception/index.ts';
import { renderMapImage } from '../../runtime/render/map-png.ts';
import { loadAtlasMapLayers } from '../../runtime/adapters/atlas-map-source.ts';
import {
  MapApiArgumentError,
  canonicalScopeFromKey,
  decodePathHotspotId,
  isAtlasHotspotStatus,
  parseHotspotQuery,
  parseImageMode,
  parseInspectOptions,
  parseQueryHotspotId,
  parseRefreshOptions,
  parseSceneRequest,
  readExplicitScopeKey,
  scopeKeyFromCandidate,
  scopeSummaryFromCandidate,
} from './map-queries.ts';
import type {
  MapApiErrorResponse,
  MapApiHealthResponse,
  MapApiHotspotResponse,
  MapApiHotspotsResponse,
  MapApiImageMetaResponse,
  MapApiLegendResponse,
  MapApiRefreshResponse,
  MapApiSceneResponse,
  MapApiScopesResponse,
  MapApiServices,
  MapAtlasReader,
  MapHotspotSummary,
  MapRefreshRequest,
  MapScopeSummary,
} from './map-types.ts';

const EMPTY_LIFECYCLE_STATUS: ReadonlyMap<string, AtlasHotspotStatus> = new Map<
  string,
  AtlasHotspotStatus
>();

class MapApiNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MapApiNotFoundError';
  }
}

class MapApiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MapApiUnavailableError';
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (typeof error === 'string') return error;
  return 'non-error thrown';
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (extraHeaders !== undefined) Object.assign(headers, extraHeaders);
  return Response.json(body, { status, headers });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const body: MapApiErrorResponse = { ok: false, error: { code, message } };
  return jsonResponse(status, body, extraHeaders);
}

/* -------------------------------------------------------------------------- */
/* Scope resolution                                                           */
/* -------------------------------------------------------------------------- */

async function readCurrentScope(
  request: Request,
  services: MapApiServices,
): Promise<string | undefined> {
  if (services.resolveScope !== undefined) {
    const resolved = scopeKeyFromCandidate(await services.resolveScope(request));
    if (resolved !== undefined) return resolved;
  }
  const session = services.session;
  if (session !== undefined) {
    if (session.currentScope !== undefined) {
      const resolved = scopeKeyFromCandidate(await session.currentScope());
      if (resolved !== undefined) return resolved;
    }
    if (session.identity !== undefined) {
      return scopeKeyFromCandidate(await session.identity());
    }
  }
  return undefined;
}

async function resolveRequestScopeKey(
  request: Request,
  url: URL,
  services: MapApiServices,
): Promise<string> {
  const explicit = readExplicitScopeKey(url, request.headers);
  if (explicit !== undefined) return explicit;
  const resolved = await readCurrentScope(request, services);
  if (resolved !== undefined) return resolved;
  throw new MapApiArgumentError(
    'A map scope is required: pass scopeKey (query or header) or configure a session scope',
  );
}

async function tryReadCurrentScope(
  request: Request,
  services: MapApiServices,
): Promise<string | undefined> {
  try {
    return await readCurrentScope(request, services);
  } catch (error) {
    services.logger?.warn('http map api scope resolution failed', {
      error: describeError(error),
    });
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* Scoped MapService composition                                              */
/* -------------------------------------------------------------------------- */

interface ResolvedScopedService {
  readonly service: MapService;
  readonly lifecycleStatusById: ReadonlyMap<string, AtlasHotspotStatus>;
}

async function buildAtlasBackedService(
  scopeKey: string,
  atlas: MapAtlasReader,
  services: MapApiServices,
): Promise<ResolvedScopedService> {
  let records: AtlasHotspotRecord[];
  try {
    records = await atlas.listHotspots(scopeKey);
  } catch (error) {
    services.logger?.error('http map api atlas query failed', {
      scopeKey,
      error: describeError(error),
    });
    throw new MapApiUnavailableError('Map data is temporarily unavailable');
  }
  const lifecycleStatusById = new Map<string, AtlasHotspotStatus>();
  const hotspots: MapHotspot[] = [];
  for (const record of records) {
    // Defensive scope isolation: never project a record that claims another scope.
    if (record.scopeKey !== scopeKey) continue;
    // MapService keeps the first hotspot with a given id; mirror that here.
    if (lifecycleStatusById.has(record.id)) continue;
    try {
      const hotspot = atlasHotspotToMapHotspot(record);
      hotspots.push(hotspot);
      lifecycleStatusById.set(record.id, record.status);
    } catch (error) {
      services.logger?.warn('http map api skipped invalid hotspot record', {
        scopeKey,
        id: record.id,
        error: describeError(error),
      });
    }
  }
  let terrain: MapTerrainInput | undefined;
  let coverage: MapCoverageInput | undefined;
  try {
    const layers = await loadAtlasMapLayers(atlas, scopeKey);
    terrain = layers.terrain;
    coverage = layers.coverage;
  } catch (error) {
    services.logger?.error('http map api atlas cell query failed', {
      scopeKey,
      error: describeError(error),
    });
    throw new MapApiUnavailableError('Map data is temporarily unavailable');
  }
  const scope = canonicalScopeFromKey(scopeKey);
  const service = createMapService({
    clock: services.clock,
    source: {
      hotspots: (): readonly MapHotspot[] => hotspots,
      ...(terrain !== undefined ? { terrain: (): MapTerrainInput => terrain } : {}),
      ...(coverage !== undefined ? { coverage: (): MapCoverageInput => coverage } : {}),
    },
    ...(scope !== undefined ? { scope } : {}),
    ...(services.mapConfig !== undefined ? { config: services.mapConfig } : {}),
  });
  return { service, lifecycleStatusById };
}

async function resolveScopedMapService(
  scopeKey: string,
  services: MapApiServices,
): Promise<ResolvedScopedService> {
  const configured = services.getMapService?.() ?? services.mapService;
  if (typeof configured === 'function') {
    const built = await configured({
      scopeKey,
      clock: services.clock,
      ...(services.atlas !== undefined ? { atlas: services.atlas } : {}),
    });
    const builtKey = built.scope === undefined ? undefined : perceptionScopeKey(built.scope);
    if (builtKey !== undefined && builtKey !== scopeKey) {
      throw new MapApiArgumentError(
        'Configured map service factory returned a service for a different scope',
      );
    }
    return { service: built, lifecycleStatusById: EMPTY_LIFECYCLE_STATUS };
  }
  if (configured !== undefined) {
    const boundKey = configured.scope === undefined ? undefined : perceptionScopeKey(configured.scope);
    if (boundKey === scopeKey) {
      return { service: configured, lifecycleStatusById: EMPTY_LIFECYCLE_STATUS };
    }
    if (services.atlas === undefined) {
      throw new MapApiArgumentError('Requested scope is not served by the configured map service');
    }
  }
  const atlas = services.atlas;
  if (atlas === undefined) {
    throw new MapApiUnavailableError('Map data source is not configured');
  }
  return buildAtlasBackedService(scopeKey, atlas, services);
}

/* -------------------------------------------------------------------------- */
/* Projection DTO helpers                                                     */
/* -------------------------------------------------------------------------- */

function lifecycleStatusOf(
  hotspot: AtlasHotspot,
  lifecycleStatusById: ReadonlyMap<string, AtlasHotspotStatus>,
): AtlasHotspotStatus | undefined {
  const fromRecord = lifecycleStatusById.get(hotspot.id);
  if (fromRecord !== undefined) return fromRecord;
  const metadataStatus = hotspot.metadata?.['status'];
  if (isAtlasHotspotStatus(metadataStatus)) return metadataStatus;
  if (hotspot.status === 'active') return 'active';
  return undefined;
}

function toHotspotSummary(
  hotspot: AtlasHotspot,
  marker: number,
  lifecycleStatus: AtlasHotspotStatus | undefined,
): MapHotspotSummary {
  return {
    id: hotspot.id,
    marker,
    type: hotspot.type,
    ...(hotspot.subtype !== undefined ? { subtype: hotspot.subtype } : {}),
    label: hotspot.label,
    layer: hotspot.layer,
    layerId: hotspot.layerId,
    ...(hotspot.affiliation !== undefined ? { affiliation: hotspot.affiliation } : {}),
    center: { x: hotspot.center.x, z: hotspot.center.z },
    ...(hotspot.bounds !== undefined ? { bounds: copyBounds(hotspot.bounds) } : {}),
    ...(hotspot.position !== undefined ? { position: copyVec3(hotspot.position) } : {}),
    ...(hotspot.polygon !== undefined
      ? { polygon: hotspot.polygon.map((point) => ({ x: point.x, z: point.z })) }
      : {}),
    ...(hotspot.priority !== undefined ? { priority: hotspot.priority } : {}),
    status: hotspot.status,
    ...(lifecycleStatus !== undefined ? { lifecycleStatus } : {}),
    confidence: hotspot.confidence,
    ...(hotspot.observedAt !== undefined ? { observedAt: hotspot.observedAt } : {}),
    ...(hotspot.source !== undefined ? { source: hotspot.source } : {}),
    ...(hotspot.placeId !== undefined ? { placeId: hotspot.placeId } : {}),
    ...(hotspot.memoryRef !== undefined ? { memoryRef: hotspot.memoryRef } : {}),
  };
}

function decodeBase64Image(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/* -------------------------------------------------------------------------- */
/* Route handlers                                                             */
/* -------------------------------------------------------------------------- */

async function handleScopes(request: Request, services: MapApiServices): Promise<Response> {
  const currentScopeKey = await tryReadCurrentScope(request, services);
  const candidates: unknown[] = [];
  if (services.listScopes !== undefined) {
    const listed = await services.listScopes();
    for (const candidate of listed) candidates.push(candidate);
  }
  if (currentScopeKey !== undefined) candidates.push(currentScopeKey);
  const scopes: MapScopeSummary[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = scopeKeyFromCandidate(candidate);
    if (key === undefined || seen.has(key)) continue;
    const summary = scopeSummaryFromCandidate(candidate, currentScopeKey === key);
    if (summary === undefined) continue;
    seen.add(key);
    scopes.push(summary);
  }
  scopes.sort((left, right) => compareStrings(left.scopeKey, right.scopeKey));
  const body: MapApiScopesResponse = { ok: true, scopes };
  return jsonResponse(200, body);
}

async function handleScene(
  url: URL,
  request: Request,
  services: MapApiServices,
): Promise<Response> {
  const scopeKey = await resolveRequestScopeKey(request, url, services);
  const sceneRequest = parseSceneRequest(url.searchParams);
  const resolved = await resolveScopedMapService(scopeKey, services);
  const scene = resolved.service.scene(sceneRequest);
  const body: MapApiSceneResponse = { ok: true, scopeKey, scene };
  return jsonResponse(200, body);
}

async function handleImage(
  url: URL,
  request: Request,
  services: MapApiServices,
): Promise<Response> {
  const scopeKey = await resolveRequestScopeKey(request, url, services);
  const sceneRequest = parseSceneRequest(url.searchParams);
  const jsonMode = parseImageMode(url.searchParams);
  const resolved = await resolveScopedMapService(scopeKey, services);
  const scene = resolved.service.scene(sceneRequest);
  const image = renderMapImage(scene);
  if (jsonMode) {
    const body: MapApiImageMetaResponse = { ok: true, scopeKey, image };
    return jsonResponse(200, body);
  }
  const bytes = decodeBase64Image(image.imageBase64);
  let drawnMarkers = 0;
  for (const entry of image.markerIndex) {
    if (entry.drawn) drawnMarkers += 1;
  }
  const headers = new Headers();
  headers.set('content-type', 'image/png');
  headers.set('cache-control', 'no-store');
  headers.set('x-map-hotspot-count', String(scene.hotspots.length));
  headers.set('x-map-drawn-markers', String(drawnMarkers));
  headers.set('x-map-width', String(image.width));
  headers.set('x-map-height', String(image.height));
  headers.set('x-map-generated-at', String(scene.generatedAt));
  return new Response(bytes, { status: 200, headers });
}

async function handleLegend(
  url: URL,
  request: Request,
  services: MapApiServices,
): Promise<Response> {
  const scopeKey = await resolveRequestScopeKey(request, url, services);
  const sceneRequest = parseSceneRequest(url.searchParams);
  const resolved = await resolveScopedMapService(scopeKey, services);
  const legend = resolved.service.legend(sceneRequest);
  const body: MapApiLegendResponse = { ok: true, scopeKey, legend };
  return jsonResponse(200, body);
}

async function handleHotspots(
  url: URL,
  request: Request,
  services: MapApiServices,
): Promise<Response> {
  const scopeKey = await resolveRequestScopeKey(request, url, services);
  const query = parseHotspotQuery(url.searchParams);
  const resolved = await resolveScopedMapService(scopeKey, services);
  const all = resolved.service.hotspots(query.filter);
  let filtered: readonly AtlasHotspot[] = all;
  if (query.lifecycleStatuses !== undefined) {
    const allowed = new Set<AtlasHotspotStatus>(query.lifecycleStatuses);
    filtered = all.filter((hotspot) => {
      const lifecycle = lifecycleStatusOf(hotspot, resolved.lifecycleStatusById);
      return lifecycle !== undefined && allowed.has(lifecycle);
    });
  }
  const total = filtered.length;
  const page = filtered.slice(query.offset, query.offset + query.limit);
  const hotspots = page.map((hotspot, index) =>
    toHotspotSummary(
      hotspot,
      query.offset + index + 1,
      lifecycleStatusOf(hotspot, resolved.lifecycleStatusById),
    ),
  );
  const body: MapApiHotspotsResponse = {
    ok: true,
    scopeKey,
    hotspots,
    total,
    limit: query.limit,
    offset: query.offset,
    truncated: query.offset + page.length < total,
  };
  return jsonResponse(200, body);
}

async function respondHotspotDetail(
  scopeKey: string,
  id: string,
  options: InspectHotspotOptions,
  services: MapApiServices,
): Promise<Response> {
  const resolved = await resolveScopedMapService(scopeKey, services);
  const hotspot = resolved.service.inspectHotspot(id, options);
  if (hotspot === null) throw new MapApiNotFoundError('Hotspot not found');
  const body: MapApiHotspotResponse = { ok: true, scopeKey, hotspot };
  return jsonResponse(200, body);
}

async function handleHotspotByPath(
  segment: string,
  url: URL,
  request: Request,
  services: MapApiServices,
): Promise<Response> {
  const scopeKey = await resolveRequestScopeKey(request, url, services);
  const id = decodePathHotspotId(segment);
  const options = parseInspectOptions(url.searchParams);
  return respondHotspotDetail(scopeKey, id, options, services);
}

async function handleInspect(
  url: URL,
  request: Request,
  services: MapApiServices,
): Promise<Response> {
  const scopeKey = await resolveRequestScopeKey(request, url, services);
  const id = parseQueryHotspotId(url.searchParams);
  const options = parseInspectOptions(url.searchParams);
  return respondHotspotDetail(scopeKey, id, options, services);
}

async function handleHealth(services: MapApiServices): Promise<Response> {
  const atlas = services.atlas;
  if (atlas === undefined) {
    if ((services.getMapService?.() ?? services.mapService) === undefined) {
      throw new MapApiUnavailableError('Map data source is not configured');
    }
    const body: MapApiHealthResponse = { ok: true, status: 'ok', atlas: 'not_configured' };
    return jsonResponse(200, body);
  }
  const ping = atlas.ping;
  if (ping === undefined) {
    const body: MapApiHealthResponse = { ok: true, status: 'ok', atlas: 'unchecked' };
    return jsonResponse(200, body);
  }
  try {
    await ping();
  } catch (error) {
    services.logger?.error('http map api atlas ping failed', { error: describeError(error) });
    throw new MapApiUnavailableError('Map storage is unavailable');
  }
  const body: MapApiHealthResponse = { ok: true, status: 'ok', atlas: 'ok' };
  return jsonResponse(200, body);
}

async function handleRefresh(
  request: Request,
  url: URL,
  services: MapApiServices,
): Promise<Response> {
  const refresh = services.refresh;
  if (refresh === undefined) {
    return errorResponse(501, 'NOT_IMPLEMENTED', 'Map refresh is not implemented');
  }
  const scopeKey = await resolveRequestScopeKey(request, url, services);
  const options = parseRefreshOptions(url.searchParams);
  const refreshRequest: MapRefreshRequest = {
    scopeKey,
    ...(options.bounds !== undefined ? { bounds: options.bounds } : {}),
    ...(options.layers !== undefined ? { layers: options.layers } : {}),
  };
  const result = await refresh.refresh(refreshRequest);
  const body: MapApiRefreshResponse = {
    ok: true,
    scopeKey,
    accepted: result.accepted,
    ...(result.message !== undefined ? { message: result.message } : {}),
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
  };
  return jsonResponse(result.accepted ? 202 : 200, body);
}

/* -------------------------------------------------------------------------- */
/* Routing                                                                    */
/* -------------------------------------------------------------------------- */

type MapRouteKind =
  | 'scopes'
  | 'scene'
  | 'image'
  | 'hotspots'
  | 'hotspot'
  | 'inspect'
  | 'legend'
  | 'health'
  | 'refresh';

type MapRoute =
  | { readonly kind: Exclude<MapRouteKind, 'hotspot'>; readonly allowedMethod: 'GET' | 'POST' }
  | { readonly kind: 'hotspot'; readonly allowedMethod: 'GET'; readonly idSegment: string };

function matchMapRoute(pathname: string): MapRoute | undefined {
  switch (pathname) {
    case '/api/map/scopes':
      return { kind: 'scopes', allowedMethod: 'GET' };
    case '/api/map/scene':
    case '/api/map/snapshot':
      return { kind: 'scene', allowedMethod: 'GET' };
    case '/api/map/image':
    case '/api/map/image.png':
      return { kind: 'image', allowedMethod: 'GET' };
    case '/api/map/hotspots':
      return { kind: 'hotspots', allowedMethod: 'GET' };
    case '/api/map/inspect':
      return { kind: 'inspect', allowedMethod: 'GET' };
    case '/api/map/legend':
      return { kind: 'legend', allowedMethod: 'GET' };
    case '/api/map/health':
      return { kind: 'health', allowedMethod: 'GET' };
    case '/api/map/refresh':
      return { kind: 'refresh', allowedMethod: 'POST' };
    default:
      break;
  }
  const prefix = '/api/map/hotspots/';
  if (pathname.startsWith(prefix)) {
    const rest = pathname.slice(prefix.length);
    if (rest !== '' && !rest.includes('/')) {
      return { kind: 'hotspot', allowedMethod: 'GET', idSegment: rest };
    }
  }
  return undefined;
}

async function routeMapRequest(
  request: Request,
  url: URL,
  services: MapApiServices,
): Promise<Response> {
  const route = matchMapRoute(url.pathname);
  if (route === undefined) throw new MapApiNotFoundError('Route not found');
  const method = request.method.toUpperCase();
  if (method !== route.allowedMethod) {
    return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', {
      allow: route.allowedMethod,
    });
  }
  switch (route.kind) {
    case 'scopes':
      return handleScopes(request, services);
    case 'scene':
      return handleScene(url, request, services);
    case 'image':
      return handleImage(url, request, services);
    case 'hotspots':
      return handleHotspots(url, request, services);
    case 'hotspot':
      return handleHotspotByPath(route.idSegment, url, request, services);
    case 'inspect':
      return handleInspect(url, request, services);
    case 'legend':
      return handleLegend(url, request, services);
    case 'health':
      return handleHealth(services);
    case 'refresh':
      return handleRefresh(request, url, services);
  }
}

/* -------------------------------------------------------------------------- */
/* Public entry points                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Handles one `/api/map/*` request. Never throws for bad input or backend
 * failures: known errors map to `{ ok: false, error: { code, message } }`
 * responses without stack traces or internal details; unexpected failures are
 * logged through the injected logger and reported as a generic 500.
 */
export async function handleMapRequest(
  request: Request,
  services: MapApiServices,
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(request.url, 'http://local');
  } catch {
    return errorResponse(400, 'INVALID_ARGS', 'Invalid request URL');
  }
  try {
    return await routeMapRequest(request, url, services);
  } catch (error) {
    if (error instanceof MapApiArgumentError) {
      return errorResponse(400, 'INVALID_ARGS', error.message);
    }
    if (error instanceof MapApiNotFoundError) {
      return errorResponse(404, 'NOT_FOUND', error.message);
    }
    if (error instanceof MapApiUnavailableError) {
      return errorResponse(503, 'MAP_UNAVAILABLE', error.message);
    }
    services.logger?.error('http map api request failed', {
      method: request.method,
      path: url.pathname,
      error: describeError(error),
    });
    return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

/** Binds injected services into a reusable `(request) => Promise<Response>` handler. */
export function createMapApiHandler(
  services: MapApiServices,
): (request: Request) => Promise<Response> {
  return (request: Request): Promise<Response> => handleMapRequest(request, services);
}
