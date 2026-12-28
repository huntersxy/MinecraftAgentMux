/**
 * `mc_observe` read-only handler: perception/world-model, map atlas and
 * rendered map-image queries.
 *
 * Actions:
 *  - `state` / `blocks` (with a host): delegated to `SessionToolHost.observe`
 *    (raw player/world state and nearby block scans). `blocks` without a host
 *    falls back to the WorldModel semantic block LOD when samples exist.
 *  - `scene` (default): composite snapshot of WorldModel places/threats/
 *    features/landmarks plus the projected map scene and (when a host is
 *    wired) the raw player state. A failing state probe degrades into
 *    `stateError` without hiding the rest of the snapshot.
 *  - `features`: semantic LOD summary (level 0..1 landmark, 2..3 feature,
 *    4 block), filtered places and projected feature/place hotspots.
 *  - `hotspots`: live MapService projection merged with persisted
 *    AtlasRepository hotspots (live wins on duplicate ids). Old/cached rows
 *    are never hidden by age; only `includeStale:false` filters persisted rows
 *    to status `active`.
 *  - `inspect`: MapService hotspot/place detail, falling back to the persisted
 *    atlas record; unknown ids return a structured `ok:false`.
 *  - `map_image`: renders a PNG via `renderMapImage` and returns a
 *    `ToolCallResult` with a JSON metadata text block (legend, hotspot index,
 *    coordinate transform, bounds) plus an image block `{type:'image',
 *    data: base64, mimeType:'image/png'}`; `structured` mirrors the metadata
 *    without duplicating the image payload.
 *  - `legend`: structured legend entries from the map service (already
 *    handled here; the frozen base tool schema does not list it yet).
 */
import type { ActionContext, ClockPort, LoggerPort, SessionIdentity } from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import {
  atlasHotspotToMapHotspot,
  boundsIntersect,
  createMapService,
  normalizeBounds3D,
  perceptionScopeKey,
  type AtlasHotspotFilter,
  type AtlasRepository,
  type Bounds3D,
  type LodLevel,
  type MapHotspot,
  type MapHotspotFilter,
  type MapHotspotType,
  type MapLayerSelector,
  type MapScene,
  type MapSceneRequest,
  type MapService,
  type PerceivedPlace,
  type SemanticSummary,
  type Vec3,
  type WorldModel,
  type ZoneManager,
} from '../../modules/perception/index.ts';
import type { ToolCallContext, ToolCallResult } from '../../tools/core/index.ts';
import type { MapImageResult } from '../render/map-png.ts';
import { renderMapImage } from '../render/map-png.ts';
import { renderDronePng, type DroneVoxelSnapshot } from '../render/drone-png.ts';
import type { HostObserveArgs, SessionToolHost } from './session-tool-host.ts';
import { bindingUnavailable, toActionContext } from './session-tool-host.ts';

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export type ObserveAction = 'state' | 'scene' | 'drops' | 'features' | 'blocks' | 'hotspots' | 'inspect' | 'map_image' | 'legend' | 'views' | 'drone' | 'drone_image' | 'entities';

export interface ObserveArgs {
  readonly action?: ObserveAction;
  readonly radius?: number;
  readonly center?: Vec3;
  readonly bounds?: Bounds3D;
  readonly level?: number;
  readonly placeId?: string;
  readonly layers?: readonly string[];
  readonly blockTypes?: readonly string[];
  readonly hotspotTypes?: readonly string[];
  readonly limit?: number;
  readonly includeStale?: boolean;
  readonly dimension?: string;
}

/** Narrow persistence view of `AtlasRepository` needed by `mc_observe`. */
export type ObserveAtlasPort = Pick<AtlasRepository, 'listHotspots' | 'getHotspot'>;

export type ObserveRenderer = (scene: MapScene) => MapImageResult;

/** Services injected by `bindToolRuntime` (`observe` option). */
export interface ObserveToolOptions {
  readonly world?: WorldModel;
  readonly mapService?: MapService;
  readonly atlas?: ObserveAtlasPort;
  /** Optional injected clock for deterministic snapshots (falls back to `Date.now`). */
  readonly clock?: ClockPort;
  /** Optional renderer override (defaults to the real PNG renderer). */
  readonly renderer?: ObserveRenderer;
  /** Optional live 3D voxel source. */
  readonly captureDrone?: (options?: { readonly radius?: number; readonly yBelow?: number; readonly yAbove?: number; readonly label?: string }) => DroneVoxelSnapshot | null;
  /** Optional session zone manager exposing discovered signs and marked zones. */
  readonly zoneManager?: ZoneManager | null;
}

export interface ObserveHandlerDependencies extends ObserveToolOptions {
  readonly host?: Pick<SessionToolHost, 'observe'> | null;
  readonly logger?: LoggerPort;
  readonly fallbackIdentity?: SessionIdentity;
}

export type ObserveHandler = (args: ObserveArgs, ctx: ToolCallContext) => Promise<unknown>;

/* -------------------------------------------------------------------------- */
/* Static tables                                                              */
/* -------------------------------------------------------------------------- */

const HOTSPOT_TYPE_LOOKUP: Readonly<Record<string, MapHotspotType>> = Object.freeze({
  place: 'place',
  feature: 'feature',
  threat: 'threat',
  entity: 'entity',
  hazard: 'hazard',
  route: 'route',
  marker: 'marker',
  other: 'other',
});

const LAYER_LOOKUP: Readonly<Record<string, MapLayerSelector>> = Object.freeze({
  terrain: 'terrain',
  coverage: 'coverage',
  places: 'places',
  hotspots: 'hotspots',
  threats: 'threats',
  'live-entities': 'live-entities',
  overlay: 'overlay',
  realtime: 'realtime',
  grid: 'grid',
  // Convenience aliases matching the tool description ("players").
  players: 'live-entities',
  entities: 'live-entities',
});

const DEFAULT_BLOCK_LIMIT = 1000;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function normalizeDimensionText(raw: string): string {
  return raw.trim().toLowerCase().replace(/^minecraft:/, '');
}

function normalizeBlockTypeName(raw: string): string {
  return raw.trim().toLowerCase().replace(/^minecraft:/, '');
}

function assertObserveDimension(args: ObserveArgs, currentDimension: string): void {
  if (args.dimension === undefined) return;
  if (normalizeDimensionText(args.dimension) !== normalizeDimensionText(currentDimension)) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      `mc_observe dimension "${args.dimension}" does not match the current session dimension "${currentDimension}"`,
      { dimension: args.dimension, currentDimension },
    );
  }
}

function describeError(error: unknown): { readonly code: string; readonly message: string } {
  if (error instanceof AgentError) return { code: error.code, message: error.message };
  if (error instanceof Error) return { code: CODES.INTERNAL_ERROR, message: error.message };
  return { code: CODES.INTERNAL_ERROR, message: 'unknown observe error' };
}

function hotspotTypeSet(raw: readonly string[] | undefined): ReadonlySet<MapHotspotType> | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const set = new Set<MapHotspotType>();
  for (const item of raw) {
    const mapped = HOTSPOT_TYPE_LOOKUP[item.trim().toLowerCase()];
    if (mapped === undefined) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        `Unknown observe hotspot type "${item}". Supported: ${Object.keys(HOTSPOT_TYPE_LOOKUP).join(', ')}`,
        { hotspotType: item },
      );
    }
    set.add(mapped);
  }
  return set;
}

function normalizeLayerSelectors(raw: readonly string[] | undefined): readonly MapLayerSelector[] | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const selected: MapLayerSelector[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const mapped = LAYER_LOOKUP[item.trim().toLowerCase()];
    if (mapped === undefined) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        `Unknown observe layer "${item}". Supported: ${Object.keys(LAYER_LOOKUP).join(', ')}`,
        { layer: item },
      );
    }
    if (seen.has(mapped)) continue;
    seen.add(mapped);
    selected.push(mapped);
  }
  return selected;
}

function resolveRequestBounds(args: ObserveArgs): Bounds3D | undefined {
  const explicit = normalizeBounds3D(args.bounds);
  if (explicit !== null) return explicit;
  if (args.center !== undefined && args.radius !== undefined) {
    const { x, y, z } = args.center;
    const radius = args.radius;
    return {
      min: { x: x - radius, y: y - radius, z: z - radius },
      max: { x: x + radius, y: y + radius, z: z + radius },
    };
  }
  return undefined;
}

function isFinitePosRecord(value: unknown): value is { readonly x: number; readonly z: number } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record['x'] === 'number'
    && Number.isFinite(record['x'])
    && typeof record['z'] === 'number'
    && Number.isFinite(record['z']);
}

function extractCenterXZ(payload: unknown): { readonly x: number; readonly z: number } | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  if (isFinitePosRecord(record['position'])) {
    return { x: record['position'].x, z: record['position'].z };
  }
  const nested = record['state'];
  if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
    const nestedPos = (nested as Record<string, unknown>)['position'];
    if (isFinitePosRecord(nestedPos)) return { x: nestedPos.x, z: nestedPos.z };
  }
  return undefined;
}

function sceneRequestFromArgs(
  args: ObserveArgs,
  fallbackCenter?: { readonly x: number; readonly z: number },
): MapSceneRequest {
  const bounds = normalizeBounds3D(args.bounds);
  const layers = normalizeLayerSelectors(args.layers);
  const center = args.center !== undefined
    ? { x: args.center.x, z: args.center.z }
    : bounds === null
      ? fallbackCenter
      : undefined;
  return {
    ...(bounds !== null ? { bounds } : {}),
    ...(center !== undefined ? { center } : {}),
    ...(args.radius !== undefined ? { radius: args.radius } : {}),
    ...(layers !== undefined ? { layers } : {}),
  };
}

function buildHotspotFilter(args: ObserveArgs): MapHotspotFilter {
  const bounds = normalizeBounds3D(args.bounds);
  const layers = normalizeLayerSelectors(args.layers);
  const types = hotspotTypeSet(args.hotspotTypes);
  return {
    ...(bounds !== null ? { bounds } : {}),
    ...(layers !== undefined ? { layers } : {}),
    ...(types !== undefined ? { types: [...types] } : {}),
  };
}

function semanticLevelFor(level: number): LodLevel {
  if (level <= 1) return 'landmark';
  if (level <= 3) return 'feature';
  return 'block';
}

function normalizeLevel(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 2;
  return Math.min(4, Math.max(0, Math.floor(raw)));
}

function filterPlacesByBounds(places: readonly PerceivedPlace[], bounds: Bounds3D | undefined): readonly PerceivedPlace[] {
  if (bounds === undefined) return places;
  return places.filter((place) => boundsIntersect(place.bounds, bounds));
}

function querySemantic(world: WorldModel, level: LodLevel, bbox: Bounds3D | undefined): SemanticSummary {
  const options = bbox !== undefined ? { bbox } : {};
  switch (level) {
    case 'landmark':
      return world.query('landmark', options);
    case 'feature':
      return world.query('feature', options);
    case 'block':
      return world.query('block', options);
  }
}

function toHostObserveArgs(args: ObserveArgs, action: 'state' | 'blocks' | 'drops'): HostObserveArgs {
  return {
    action,
    ...(args.radius !== undefined ? { radius: args.radius } : {}),
    ...(args.center !== undefined
      ? { center: { x: args.center.x, y: args.center.y, z: args.center.z } }
      : {}),
    ...(args.bounds !== undefined ? { bounds: args.bounds } : {}),
    ...(args.level !== undefined ? { level: args.level } : {}),
    ...(args.placeId !== undefined ? { placeId: args.placeId } : {}),
    ...(args.layers !== undefined ? { layers: [...args.layers] } : {}),
    ...(args.blockTypes !== undefined ? { blockTypes: [...args.blockTypes] } : {}),
    ...(args.hotspotTypes !== undefined ? { hotspotTypes: [...args.hotspotTypes] } : {}),
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
    ...(args.includeStale !== undefined ? { includeStale: args.includeStale } : {}),
    ...(args.dimension !== undefined ? { dimension: args.dimension } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Handler factory                                                            */
/* -------------------------------------------------------------------------- */

export function createObserveHandler(deps: ObserveHandlerDependencies = {}): ObserveHandler {
  const world = deps.world;
  const atlas = deps.atlas;
  const host = deps.host ?? null;
  const clock = deps.clock;
  const logger = deps.logger;
  const nowMs = (): number => clock?.nowMs() ?? Date.now();
  const mapService = deps.mapService
    ?? (world !== undefined
      ? createMapService({ clock: { nowMs }, source: world })
      : undefined);
  const renderer: ObserveRenderer = deps.renderer ?? ((scene: MapScene): MapImageResult => renderMapImage(scene));
  const fallbackIdentity = deps.fallbackIdentity;

  async function handleState(args: ObserveArgs, ctx: ActionContextView): Promise<unknown> {
    if (host === null) throw bindingUnavailable('mc_observe', 'session tool host (observe)');
    return await host.observe(toHostObserveArgs(args, 'state'), ctx.action);
  }

  async function handleDrops(args: ObserveArgs, ctx: ActionContextView): Promise<unknown> {
    if (host === null) throw bindingUnavailable('mc_observe', 'session tool host (observe)');
    return await host.observe(toHostObserveArgs(args, 'drops'), ctx.action);
  }

  function handleBlocksFallback(args: ObserveArgs, ctx: ActionContextView): unknown {
    if (world === undefined) {
      throw bindingUnavailable('mc_observe', 'world model or session tool host (observe)');
    }
    const bbox = resolveRequestBounds(args);
    const limit = args.limit ?? DEFAULT_BLOCK_LIMIT;
    const summary = world.query('block', {
      ...(bbox !== undefined ? { bbox } : {}),
      maxBlocks: limit,
    });
    const wanted = args.blockTypes !== undefined && args.blockTypes.length > 0
      ? new Set(args.blockTypes.map(normalizeBlockTypeName))
      : undefined;
    const blocks = wanted === undefined
      ? summary.blocks
      : summary.blocks.filter((block) => wanted.has(normalizeBlockTypeName(block.name)));
    return {
      ok: true,
      action: 'blocks',
      source: 'world_model',
      dimension: normalizeDimensionText(ctx.identity.dimension),
      blocks,
      total: wanted === undefined ? summary.total : blocks.length,
      truncated: summary.truncated || blocks.length < summary.blocks.length,
      semanticLevel: 'block',
      sampleCount: summary.sampleCount,
      samplingTruncated: summary.samplingTruncated,
    };
  }

  async function resolveDefaultCenter(
    args: ObserveArgs,
    ctx: ActionContextView,
    rawState?: unknown,
  ): Promise<{ readonly x: number; readonly z: number } | undefined> {
    if (args.center !== undefined || normalizeBounds3D(args.bounds) !== null) return undefined;
    const fromState = extractCenterXZ(rawState);
    if (fromState !== undefined) return fromState;
    if (world !== undefined) {
      const signals = world.signals(nowMs());
      for (let i = signals.length - 1; i >= 0; i -= 1) {
        const signal = signals[i];
        if (signal?.kind !== 'player-state') continue;
        const fromSignal = extractCenterXZ(signal.payload);
        if (fromSignal !== undefined) return fromSignal;
      }
    }
    if (host !== null) {
      try {
        return extractCenterXZ(await host.observe({ action: 'state' }, ctx.action));
      } catch (error) {
        logger?.debug('mc_observe: fallback player center lookup failed', describeError(error));
      }
    }
    return undefined;
  }

  async function handleScene(args: ObserveArgs, ctx: ActionContextView): Promise<unknown> {
    if (world === undefined && mapService === undefined) {
      throw bindingUnavailable('mc_observe', 'world model or map service');
    }
    const generatedAt = nowMs();
    const bbox = resolveRequestBounds(args);
    const snapshot: Record<string, unknown> = {
      ok: true,
      action: 'scene',
      dimension: normalizeDimensionText(ctx.identity.dimension),
      generatedAt,
    };
    if (world !== undefined) {
      snapshot['world'] = {
        places: world.places(),
        threats: world.threats(generatedAt),
        signals: world.signals(generatedAt),
        features: world.query('feature', { ...(bbox !== undefined ? { bbox } : {}) }),
        landmarks: world.query('landmark', { ...(bbox !== undefined ? { bbox } : {}) }),
      };
    } else {
      snapshot['world'] = null;
    }
    let rawState: unknown;
    if (host !== null) {
      try {
        rawState = await host.observe(toHostObserveArgs(args, 'state'), ctx.action);
        snapshot['state'] = rawState;
      } catch (error) {
        const payload = describeError(error);
        snapshot['state'] = null;
        snapshot['stateError'] = payload;
        logger?.debug('mc_observe.scene: raw state query failed', payload);
      }
      try {
        const dropsRes = await host.observe(
          toHostObserveArgs({ ...args, radius: Math.min(32, args.radius ?? 16) }, 'drops'),
          ctx.action,
        );
        if (typeof dropsRes === 'object' && dropsRes !== null && !Array.isArray(dropsRes)) {
          snapshot['nearbyDrops'] = dropsRes;
        }
      } catch {
        // Drops observation is best-effort for backends without drop entity inspection.
      }
    } else {
      snapshot['state'] = null;
    }
    const defaultCenter = await resolveDefaultCenter(args, ctx, rawState);
    snapshot['map'] = mapService !== undefined ? mapService.scene(sceneRequestFromArgs(args, defaultCenter)) : null;
    if (deps.zoneManager !== undefined && deps.zoneManager !== null) {
      const originPos = args.center ?? (defaultCenter !== undefined ? { x: defaultCenter.x, y: 64, z: defaultCenter.z } : undefined);
      snapshot['awareness'] = deps.zoneManager.buildAwarenessSummary(originPos);
    }
    snapshot['views'] = availableViews();
    return snapshot;
  }

  function handleFeatures(args: ObserveArgs, ctx: ActionContextView): unknown {
    if (world === undefined && mapService === undefined) {
      throw bindingUnavailable('mc_observe', 'world model or map service');
    }
    const level = normalizeLevel(args.level);
    const semanticLevel = semanticLevelFor(level);
    const bbox = resolveRequestBounds(args);
    const result: Record<string, unknown> = {
      ok: true,
      action: 'features',
      dimension: normalizeDimensionText(ctx.identity.dimension),
      level,
      semanticLevel,
    };
    if (world !== undefined) {
      result['summary'] = querySemantic(world, semanticLevel, bbox);
      result['places'] = filterPlacesByBounds(world.places(), bbox);
    } else {
      result['summary'] = null;
      result['places'] = [];
    }
    if (mapService !== undefined) {
      const hotspots = mapService.hotspots({
        types: ['feature', 'place'],
        ...(bbox !== undefined ? { bounds: bbox } : {}),
      });
      result['hotspots'] = args.limit !== undefined ? hotspots.slice(0, args.limit) : hotspots;
    } else {
      result['hotspots'] = [];
    }
    return result;
  }

  async function handleHotspots(args: ObserveArgs, ctx: ActionContextView): Promise<unknown> {
    if (mapService === undefined && atlas === undefined) {
      throw bindingUnavailable('mc_observe', 'map service or atlas repository');
    }
    const scopeKey = perceptionScopeKey(ctx.identity);
    const live = mapService !== undefined ? mapService.hotspots(buildHotspotFilter(args)) : [];
    const persisted: MapHotspot[] = [];
    if (atlas !== undefined) {
      const bounds = normalizeBounds3D(args.bounds);
      const atlasFilter: AtlasHotspotFilter = {
        ...(bounds !== null ? { bbox: bounds } : {}),
        ...(args.includeStale === false ? { status: 'active' } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      };
      const records = await atlas.listHotspots(scopeKey, atlasFilter);
      const wantedTypes = hotspotTypeSet(args.hotspotTypes);
      for (const record of records) {
        if (wantedTypes !== undefined && !wantedTypes.has(record.type)) continue;
        if (args.includeStale === false && record.status !== 'active') continue;
        persisted.push(atlasHotspotToMapHotspot(record));
      }
    }
    const seen = new Set<string>();
    const merged: MapHotspot[] = [];
    for (const hotspot of [...live, ...persisted]) {
      if (seen.has(hotspot.id)) continue;
      seen.add(hotspot.id);
      merged.push(hotspot);
    }
    const limited = args.limit !== undefined ? merged.slice(0, args.limit) : merged;
    return {
      ok: true,
      action: 'hotspots',
      dimension: normalizeDimensionText(ctx.identity.dimension),
      scopeKey,
      hotspots: limited,
      total: merged.length,
      truncated: limited.length < merged.length,
      counts: { live: live.length, persisted: persisted.length },
    };
  }

  async function handleInspect(args: ObserveArgs, ctx: ActionContextView): Promise<unknown> {
    const placeId = args.placeId;
    if (placeId === undefined || placeId.trim() === '') {
      throw new AgentError(CODES.INVALID_ARGS, 'mc_observe action="inspect" requires placeId', { action: 'inspect' });
    }
    if (mapService === undefined && atlas === undefined) {
      throw bindingUnavailable('mc_observe', 'map service or atlas repository');
    }
    if (mapService !== undefined) {
      const detail = mapService.inspectHotspot(placeId);
      if (detail !== null) {
        return { ok: true, action: 'inspect', placeId, hotspot: detail };
      }
    }
    if (atlas !== undefined) {
      const record = await atlas.getHotspot(perceptionScopeKey(ctx.identity), placeId);
      if (record !== null) {
        return {
          ok: true,
          action: 'inspect',
          placeId,
          hotspot: atlasHotspotToMapHotspot(record),
          persisted: record,
        };
      }
    }
    return {
      ok: false,
      action: 'inspect',
      placeId,
      reason: 'HOTSPOT_NOT_FOUND',
      message: `No hotspot or place with id "${placeId}" is projected or persisted for the current scope.`,
    };
  }

  async function handleMapImage(args: ObserveArgs, ctx: ActionContextView): Promise<ToolCallResult> {
    if (mapService === undefined) {
      throw bindingUnavailable('mc_observe.map_image', 'map service (or world model to build one)');
    }
    const defaultCenter = await resolveDefaultCenter(args, ctx);
    const scene = mapService.scene(sceneRequestFromArgs(args, defaultCenter));
    const rendered = renderer(scene);
    const metadata: Record<string, unknown> = {
      ok: true,
      action: 'map_image',
      dimension: normalizeDimensionText(ctx.identity.dimension),
      mimeType: rendered.mimeType,
      width: rendered.width,
      height: rendered.height,
      center: scene.center,
      zoom: scene.zoom,
      pixelsPerBlock: scene.pixelsPerBlock,
      pixelWidth: scene.pixelWidth,
      pixelHeight: scene.pixelHeight,
      worldBounds: rendered.worldBounds,
      transform: rendered.transform,
      legend: rendered.legend,
      hotspotIndex: rendered.hotspotIndex,
      markerIndex: rendered.markerIndex,
      generatedAt: rendered.generatedAt,
      truncated: scene.truncated,
      layers: scene.layers.map((layer) => ({
        id: layer.id,
        kind: layer.kind,
        label: layer.label,
        hotspotCount: layer.hotspots.length,
      })),
      metadata: scene.metadata,
    };
    return {
      content: [
        { type: 'text', text: JSON.stringify(metadata) },
        { type: 'image', data: rendered.imageBase64, mimeType: rendered.mimeType },
      ],
      structured: metadata,
    };
  }

  function handleLegend(args: ObserveArgs, ctx: ActionContextView): unknown {
    if (mapService === undefined) {
      throw bindingUnavailable('mc_observe.legend', 'map service (or world model to build one)');
    }
    const request = sceneRequestFromArgs(args);
    return {
      ok: true,
      action: 'legend',
      dimension: normalizeDimensionText(ctx.identity.dimension),
      legend: mapService.legend(request),
    };
  }

  function availableViews(): readonly Record<string, unknown>[] {
    const hasVoxels = deps.captureDrone !== undefined;
    return [
      { id: 'map_2d', available: mapService !== undefined, action: 'map_image', endpoint: '/api/map/scene' },
      { id: 'world_3d', available: hasVoxels, action: 'drone', endpoint: '/api/drone/voxels' },
      { id: 'drone_quad', available: hasVoxels, action: 'drone_image', endpoint: '/api/drone/image?mode=quad' },
    ];
  }

  function captureDrone(action: 'drone' | 'drone_image' | 'entities', args: ObserveArgs): DroneVoxelSnapshot {
    if (deps.captureDrone === undefined) throw bindingUnavailable(
      `mc_observe action="${action}"`, 'backend voxel capture',
    );
    const snapshot = deps.captureDrone(args.radius === undefined ? undefined : { radius: args.radius });
    if (snapshot === null) throw bindingUnavailable(`mc_observe action="${action}"`, 'live in-world voxel data');
    return snapshot;
  }

  function handleDroneImage(args: ObserveArgs): ToolCallResult {
    const snapshot = captureDrone('drone_image', args);
    const rendered = renderDronePng(snapshot, { mode: 'quad' });
    const metadata = {
      ok: true, action: 'drone_image', dimension: snapshot.dimension, capturedAt: snapshot.capturedAt,
      self: snapshot.self, origin: snapshot.origin, radius: snapshot.radius, yMin: snapshot.yMin, yMax: snapshot.yMax,
      width: rendered.width, height: rendered.height, voxelCount: snapshot.voxels.length,
    };
    return {
      content: [
        { type: 'text', text: JSON.stringify(metadata) },
        { type: 'image', data: rendered.png.toString('base64'), mimeType: 'image/png' },
      ],
      structured: metadata,
    };
  }

  function assertNeverAction(action: never): never {
    throw new AgentError(CODES.INVALID_ARGS, `Unsupported observe action "${String(action)}"`, {
      action: String(action),
    });
  }

  return async (args: ObserveArgs, ctx: ToolCallContext): Promise<unknown> => {
    const action: ObserveAction = args.action ?? 'scene';
    const actionCtx = toActionContext(ctx, {
      tool: 'mc_observe',
      ...(fallbackIdentity !== undefined ? { fallbackIdentity } : {}),
    });
    assertObserveDimension(args, actionCtx.identity.dimension);
    const view: ActionContextView = { action: actionCtx, identity: actionCtx.identity };
    switch (action) {
      case 'state':
        return await handleState(args, view);
      case 'drops':
        return await handleDrops(args, view);
      case 'blocks':
        if (host !== null) return await host.observe(toHostObserveArgs(args, 'blocks'), actionCtx);
        return handleBlocksFallback(args, view);
      case 'scene':
        return await handleScene(args, view);
      case 'features':
        return handleFeatures(args, view);
      case 'hotspots':
        return await handleHotspots(args, view);
      case 'inspect':
        return await handleInspect(args, view);
      case 'map_image':
        return await handleMapImage(args, view);
      case 'legend':
        return handleLegend(args, view);
      case 'views':
        return { ok: true, action, dimension: normalizeDimensionText(view.identity.dimension), views: availableViews() };
      case 'drone': {
        const snapshot = captureDrone(action, args);
        return { ok: true, action, dimension: snapshot.dimension, snapshot };
      }
      case 'drone_image':
        return handleDroneImage(args);
      case 'entities': {
        const snapshot = captureDrone('entities', args);
        const radius = Math.max(1, Math.min(128, Math.floor(args.radius ?? 16)));
        const sx = snapshot.self.x;
        const sy = snapshot.self.y;
        const sz = snapshot.self.z;
        const entities = snapshot.entities
          .map((e) => ({ ...e, distance: Math.round(Math.hypot(e.x - sx, e.y - sy, e.z - sz) * 10) / 10 }))
          .filter((e) => e.distance <= radius + 0.5)
          .sort((a, b) => a.distance - b.distance);
        return {
          ok: true,
          action: 'entities',
          dimension: snapshot.dimension,
          capturedAt: snapshot.capturedAt,
          radius,
          self: snapshot.self,
          count: entities.length,
          hostileCount: entities.filter((e) => e.isHostile).length,
          entities,
        };
      }
      default:
        return assertNeverAction(action);
    }
  };
}

interface ActionContextView {
  readonly action: ActionContext;
  readonly identity: SessionIdentity;
}
