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
  projectZoneHotspotForActor,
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
import type { MapImageResult, RenderMapPngOptions } from '../render/map-png.ts';
import { renderRtsSurfaceImage } from '../render/rts-surface.ts';
import { droneScene, legacyDroneScale, droneHud, type DroneVoxelSnapshot } from '../render/drone-png.ts';
import type { CompatAssetCache, AssetSyncSummary } from '../render/asset-cache.ts';
import type {
  RenderRtsOptions,
  RtsBackground,
  RtsLighting,
  RtsPreset,
  RtsProjection,
  RtsPanelOptions,
  RtsSceneData,
  RtsSelfMarker,
  RtsZoneOverlay,
} from '../render/rts-renderer.ts';
import { diagnosticPanels, renderRtsPng } from '../render/rts-renderer.ts';
import type {
  ExploredChunkSummary,
  LiveChunkCaptureResult,
  StoredVoxelEntity,
  VoxelChunkStore,
} from '../adapters/voxel-chunk-store.ts';
import type { HostObserveArgs, SessionToolHost } from './session-tool-host.ts';
import { bindingUnavailable, toActionContext } from './session-tool-host.ts';

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export type ObserveAction =
  | 'state'
  | 'scene'
  | 'drops'
  | 'features'
  | 'blocks'
  | 'hotspots'
  | 'inspect'
  | 'map_image'
  | 'rts_image'
  | 'explored_areas'
  | 'legend'
  | 'views'
  | 'drone'
  | 'drone_image'
  | 'slices'
  | 'three_view'
  | 'entities';

export interface ObserveArgs {
  readonly action?: ObserveAction;
  readonly terrainMode?: 'surface' | 'volume';
  readonly sourceMode?: 'live' | 'atlas';
  readonly panels?: readonly RtsPanelOptions[];
  readonly pixelsPerBlock?: number;
  readonly showCompass?: boolean;
  readonly showScaleBar?: boolean;
  readonly showHud?: boolean;
  readonly radius?: number;
  readonly center?: Vec3;
  readonly bounds?: Bounds3D;
  readonly zone?: string;
  readonly yMin?: number;
  readonly yMax?: number;
  readonly yBelow?: number;
  readonly yAbove?: number;
  readonly preset?: RtsPreset;
  readonly yaw?: number;
  readonly pitch?: number;
  readonly zoom?: number;
  readonly projection?: RtsProjection;
  readonly fov?: number;
  readonly width?: number;
  readonly height?: number;
  readonly cutawayY?: number | null;
  readonly sliceAxis?: 'x' | 'y' | 'z';
  readonly sliceMin?: number;
  readonly sliceMax?: number;
  readonly hideLeaves?: boolean;
  readonly hideTrees?: boolean;
  readonly hideWater?: boolean;
  readonly waterOpacity?: number;
  readonly hideFoliage?: boolean;
  readonly hideRoof?: boolean;
  readonly structuresOnly?: boolean;
  readonly surfaceOnly?: boolean;
  readonly hideBlocks?: readonly string[];
  readonly onlyBlocks?: readonly string[];
  readonly highlightBlocks?: readonly string[];
  readonly xrayBlocks?: readonly string[];
  readonly useTextures?: boolean;
  readonly lighting?: RtsLighting;
  readonly ambientOcclusion?: boolean;
  readonly shadows?: boolean;
  readonly blockEdges?: boolean;
  readonly background?: RtsBackground;
  readonly showGrid?: boolean;
  readonly gridStep?: number;
  readonly showCoords?: boolean;
  readonly showZones?: boolean;
  readonly showEntities?: boolean;
  readonly entityLabels?: boolean;
  readonly showRelief?: boolean;
  readonly showTextures?: boolean;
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

export type ObserveRenderer = (scene: MapScene, options?: RenderMapPngOptions) => MapImageResult;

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
  readonly captureDrone?: (options?: {
    readonly radius?: number;
    readonly yBelow?: number;
    readonly yAbove?: number;
    readonly label?: string;
    readonly includeInterior?: boolean;
    readonly x?: number;
    readonly y?: number;
    readonly z?: number;
  }) => DroneVoxelSnapshot | null;
  /** Optional compat-mod texture & model cache for textured 2D map & RTS views. */
  readonly assetCache?: CompatAssetCache | null;
  /** Optional persistent 3D voxel chunk store for arbitrary-region RTS views. */
  readonly voxelChunkStore?: VoxelChunkStore | null;
  /** Optional live chunk column capturer feeding `VoxelChunkStore`. */
  readonly captureLiveChunk?: (cx: number, cz: number, minY: number, maxY: number) => LiveChunkCaptureResult | null;
  /** Optional live entity list reader for RTS views. */
  readonly listLiveEntities?: () => readonly StoredVoxelEntity[];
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
  const renderer: ObserveRenderer = deps.renderer ?? ((scene: MapScene, opts?: RenderMapPngOptions): MapImageResult => renderRtsSurfaceImage(scene, opts));
  const assetCache = deps.assetCache ?? null;
  const voxelChunkStore = deps.voxelChunkStore ?? null;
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
        persisted.push(atlasHotspotToMapHotspot(deps.zoneManager?.projectHotspot(record) ?? projectZoneHotspotForActor(record)));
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
          hotspot: atlasHotspotToMapHotspot(deps.zoneManager?.projectHotspot(record) ?? projectZoneHotspotForActor(record)),
          persisted: deps.zoneManager?.projectHotspot(record) ?? projectZoneHotspotForActor(record),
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

  async function handleSurfaceImage(args: ObserveArgs, ctx: ActionContextView, action: 'map_image' | 'rts_image'): Promise<ToolCallResult> {
    if (mapService === undefined) {
      throw bindingUnavailable('mc_observe.map_image', 'map service (or world model to build one)');
    }
    const defaultCenter = await resolveDefaultCenter(args, ctx);
    const reqBase = sceneRequestFromArgs(args, defaultCenter);
    const scene = mapService.scene({
      ...reqBase,
      ...(args.width !== undefined ? { width: args.width } : {}),
      ...(args.height !== undefined ? { height: args.height } : {}),
      ...(args.zoom !== undefined ? { zoom: args.zoom } : {}),
    });

    // Hydrate compat-mod textures for visible terrain blocks before rendering!
    const useTextures = args.showTextures !== false && args.useTextures !== false;
    if (useTextures && assetCache !== null && scene.terrain !== undefined && scene.terrain.cells.length > 0) {
      const uniqueBlocks = new Set<string>();
      for (const cell of scene.terrain.cells) {
        uniqueBlocks.add(cell.blockName ?? cell.kind);
        if (uniqueBlocks.size >= 220) break;
      }
      await assetCache.ensureAssets({ blocks: [...uniqueBlocks] });
    }

    const renderOpts: RenderMapPngOptions = {
      ...(args.width !== undefined ? { width: args.width } : {}),
      ...(args.height !== undefined ? { height: args.height } : {}),
      ...(args.showGrid !== undefined ? { grid: args.showGrid } : {}),
      ...(args.gridStep !== undefined ? { gridStep: args.gridStep } : {}),
      ...(args.showRelief !== undefined ? { showRelief: args.showRelief } : {}),
      showTextures: useTextures,
      ...(args.showCoords !== undefined ? { showCoordinates: args.showCoords } : {}),
      ...(args.showCompass !== undefined ? { showCompass: args.showCompass } : {}),
      ...(args.showScaleBar !== undefined ? { showScaleBar: args.showScaleBar } : {}),
      ...(args.showHud !== undefined ? { showHeader: args.showHud } : {}),
      ...(assetCache !== null ? { assetCache } : {}),
      title: `2D MAP (${normalizeDimensionText(ctx.identity.dimension).toUpperCase()})`,
    };
    const rendered = renderer(scene, renderOpts);
    const metadata: Record<string, unknown> = {
      ok: true,
      action,
      terrainMode: 'surface',
      sourceMode: 'atlas',
      camera: { preset: 'top_down', yaw: 0, pitch: 90, projection: 'isometric' },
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
      textured: useTextures && (assetCache?.getStats().textures ?? 0) > 0,
      layers: scene.layers.map((layer) => ({
        id: layer.id,
        kind: layer.kind,
        label: layer.label,
        hotspotCount: layer.hotspots.length,
      })),
      metadata: scene.metadata,
      howToUse: '稀疏北向地图保留世界坐标、热点、浮雕与贴图。切换 terrainMode:"volume" 获取3D视角；使用 panels 自定义多角度。',
    };
    return {
      content: [
        { type: 'text', text: JSON.stringify(metadata) },
        { type: 'image', data: rendered.imageBase64, mimeType: rendered.mimeType },
      ],
      structured: metadata,
    };
  }

  async function resolveSelfMarker(ctx: ActionContextView): Promise<RtsSelfMarker | null> {
    if (world !== undefined) {
      const signals = world.signals(nowMs());
      for (let i = signals.length - 1; i >= 0; i -= 1) {
        const s = signals[i];
        if (s?.kind !== 'player-state' || typeof s.payload !== 'object' || s.payload === null) continue;
        const rec = s.payload as Record<string, unknown>;
        const pos = rec['position'];
        if (typeof pos === 'object' && pos !== null) {
          const p = pos as Record<string, unknown>;
          const x = Number(p['x']);
          const y = Number(p['y']);
          const z = Number(p['z']);
          if ([x, y, z].every(Number.isFinite)) {
            const yaw = typeof rec['yawDeg'] === 'number' && Number.isFinite(rec['yawDeg']) ? rec['yawDeg'] : undefined;
            const raw = rec['raw'] as Record<string, unknown> | undefined;
            const name = typeof raw?.['playerName'] === 'string' ? raw['playerName'] : 'Self';
            return { name, x, y, z, ...(yaw !== undefined ? { yawDeg: yaw } : {}) };
          }
        }
      }
    }
    if (host !== null) {
      try {
        const raw = await host.observe({ action: 'state' }, ctx.action);
        if (typeof raw === 'object' && raw !== null) {
          const rec = raw as Record<string, unknown>;
          const st = (typeof rec['state'] === 'object' && rec['state'] !== null ? rec['state'] : rec) as Record<string, unknown>;
          const pos = st['position'] as Record<string, unknown> | undefined;
          const x = Number(pos?.['x']);
          const y = Number(pos?.['y']);
          const z = Number(pos?.['z']);
          if ([x, y, z].every(Number.isFinite)) {
            const yaw = typeof st['yawDeg'] === 'number' && Number.isFinite(st['yawDeg']) ? st['yawDeg'] : undefined;
            const name = typeof st['playerName'] === 'string' ? st['playerName'] : 'Self';
            return { name, x, y, z, ...(yaw !== undefined ? { yawDeg: yaw } : {}) };
          }
        }
      } catch {
        // best effort
      }
    }
    return null;
  }

  async function handleExploredAreas(args: ObserveArgs, ctx: ActionContextView): Promise<unknown> {
    if (voxelChunkStore === null) {
      return {
        ok: false,
        action: 'explored_areas',
        reason: 'VOXEL_STORE_UNAVAILABLE',
        message: '持久化 3D 体素区块缓存尚未启用。',
      };
    }
    const summary: ExploredChunkSummary = await voxelChunkStore.listExploredChunks(args.limit ?? 500);
    const zones = deps.zoneManager?.listZones().map((z) => ({
      id: z.id,
      label: z.label,
      kind: z.kind,
      centroid: z.centroid,
      bounds: z.bounds,
    })) ?? [];
    return {
      ok: true,
      action: 'explored_areas',
      dimension: normalizeDimensionText(ctx.identity.dimension),
      totalChunks: summary.totalChunks,
      chunkSpan: summary.totalChunks > 0
        ? { minChunkX: summary.minChunkX, maxChunkX: summary.maxChunkX, minChunkZ: summary.minChunkZ, maxChunkZ: summary.maxChunkZ }
        : null,
      worldBounds: summary.worldBounds,
      zones,
      tip: '以上 worldBounds 内已走过的任意坐标，或任意 zones 名称，都可直接传给 mc_observe({"action":"rts_image","zone":"区域名"}) 或 {"action":"rts_image","center":{x,y,z},"radius":24} 进行不受视距限制的 3D RTS 渲染！',
    };
  }

  async function hydrateVolumeAssets(scene: Pick<RtsSceneData, 'palette' | 'entities'>, useTextures: boolean): Promise<AssetSyncSummary | null> {
    let assetSummary = null;
    if (useTextures && assetCache !== null) {
      const blocksToEnsure = new Set<string>();
      const stateIdsToEnsure = new Set<number>();
      let hasCreate = false;
      for (const pe of scene.palette) {
        if (!pe.name || pe.name === 'air') continue;
        blocksToEnsure.add(pe.name);
        if (pe.name.startsWith('create:')) hasCreate = true;
        if (pe.stateId !== undefined && Number.isInteger(pe.stateId)) {
          stateIdsToEnsure.add(pe.stateId);
        }
      }
      const extraTex: string[] = hasCreate
        ? [
            'create:block/andesite_casing',
            'create:block/brass_casing',
            'create:block/copper_casing',
            'create:block/belt',
            'create:block/millstone',
            'minecraft:block/polished_andesite',
            'minecraft:block/spruce_planks',
            'minecraft:block/dark_oak_planks',
          ]
        : [];
      const entityTypes = [...new Set(scene.entities.map((e) => e.name).filter((n) => n !== ''))];
      assetSummary = await assetCache.ensureAssets({
        blocks: [...blocksToEnsure],
        stateIds: [...stateIdsToEnsure],
        entities: entityTypes,
        textures: extraTex,
      });
    }

    return assetSummary;
  }

  function volumeOptions(args: ObserveArgs, center: Vec3, useTextures: boolean, title: string): RenderRtsOptions {
    return {
      ...(args.preset !== undefined ? { preset: args.preset } : {}),
      ...(args.yaw !== undefined ? { yaw: args.yaw } : {}),
      ...(args.pitch !== undefined ? { pitch: args.pitch } : {}),
      ...(args.zoom !== undefined ? { zoom: args.zoom } : {}),
      ...(args.projection !== undefined ? { projection: args.projection } : {}),
      ...(args.fov !== undefined ? { fov: args.fov } : {}),
      ...(args.width !== undefined ? { width: args.width } : {}),
      ...(args.height !== undefined ? { height: args.height } : {}),
      center,
      ...(args.cutawayY !== undefined ? { cutawayY: args.cutawayY } : {}),
      ...(args.sliceAxis !== undefined ? { sliceAxis: args.sliceAxis } : {}),
      ...(args.sliceMin !== undefined ? { sliceMin: args.sliceMin } : {}),
      ...(args.sliceMax !== undefined ? { sliceMax: args.sliceMax } : {}),
      ...(args.hideLeaves !== undefined ? { hideLeaves: args.hideLeaves } : {}),
      ...(args.hideTrees !== undefined ? { hideTrees: args.hideTrees } : {}),
      ...(args.hideWater !== undefined ? { hideWater: args.hideWater } : {}),
      ...(args.waterOpacity !== undefined ? { waterOpacity: args.waterOpacity } : {}),
      ...(args.hideFoliage !== undefined ? { hideFoliage: args.hideFoliage } : {}),
      ...(args.hideRoof !== undefined ? { hideRoof: args.hideRoof } : {}),
      ...(args.structuresOnly !== undefined ? { structuresOnly: args.structuresOnly } : {}),
      ...(args.surfaceOnly !== undefined ? { surfaceOnly: args.surfaceOnly } : {}),
      ...(args.hideBlocks !== undefined ? { hideBlocks: args.hideBlocks } : {}),
      ...(args.onlyBlocks !== undefined ? { onlyBlocks: args.onlyBlocks } : {}),
      ...(args.highlightBlocks !== undefined ? { highlightBlocks: args.highlightBlocks } : {}),
      ...(args.xrayBlocks !== undefined ? { xrayBlocks: args.xrayBlocks } : {}),
      useTextures,
      assetCache,
      ...(args.lighting !== undefined ? { lighting: args.lighting } : {}),
      ...(args.ambientOcclusion !== undefined ? { ambientOcclusion: args.ambientOcclusion } : {}),
      ...(args.shadows !== undefined ? { shadows: args.shadows } : {}),
      ...(args.blockEdges !== undefined ? { blockEdges: args.blockEdges } : {}),
      ...(args.background !== undefined ? { background: args.background } : {}),
      ...(args.showGrid !== undefined ? { showGrid: args.showGrid } : {}),
      ...(args.gridStep !== undefined ? { gridStep: args.gridStep } : {}),
      ...(args.showCoords !== undefined ? { showCoords: args.showCoords } : {}),
      ...(args.showZones !== undefined ? { showZones: args.showZones } : {}),
      ...(args.showEntities !== undefined ? { showEntities: args.showEntities } : {}),
      ...(args.entityLabels !== undefined ? { entityLabels: args.entityLabels } : {}),
      ...(args.panels !== undefined ? { panels: args.panels } : {}),
      ...(args.pixelsPerBlock !== undefined ? { pixelsPerBlock: args.pixelsPerBlock } : {}),
      ...(args.showHud !== undefined ? { showHud: args.showHud } : {}),
      ...(args.showCompass !== undefined ? { showCompass: args.showCompass } : {}),
      ...(args.showScaleBar !== undefined ? { showScaleBar: args.showScaleBar } : {}),
      title,
    };

  }

  async function handleUnifiedImage(args: ObserveArgs, ctx: ActionContextView, action: 'rts_image' | 'map_image' | 'drone_image'): Promise<ToolCallResult> {
    // Legacy aliases remain thin presets; old ignored fields stay ignored.
    if (action === 'map_image') return await handleSurfaceImage(args, ctx, 'map_image');
    if (action === 'drone_image') return await handleLiveRtsImage({
      ...(args.radius !== undefined ? { radius: args.radius } : {}),
      ...(args.center !== undefined ? { center: args.center } : {}),
    }, 'drone_image');
    const terrainMode = args.terrainMode ?? 'volume';
    const sourceMode = args.sourceMode ?? 'atlas';
    if (terrainMode === 'surface') {
      if (sourceMode === 'live' || args.panels !== undefined || args.preset !== undefined && args.preset !== 'top_down'
        || args.yaw !== undefined && args.yaw !== 0 || args.pitch !== undefined && args.pitch !== 90
        || args.projection === 'perspective' || args.cutawayY !== undefined && args.cutawayY !== null
        || args.sliceAxis !== undefined || args.sliceMin !== undefined || args.sliceMax !== undefined || args.yMin !== undefined || args.yMax !== undefined
        || args.yAbove !== undefined || args.yBelow !== undefined || args.pixelsPerBlock !== undefined
        || args.hideLeaves !== undefined || args.hideTrees !== undefined || args.hideWater !== undefined
        || args.onlyBlocks !== undefined || args.hideBlocks !== undefined || args.xrayBlocks !== undefined
        || args.highlightBlocks !== undefined || args.structuresOnly !== undefined || args.hideRoof !== undefined
        || args.surfaceOnly !== undefined || args.hideFoliage !== undefined || args.waterOpacity !== undefined
        || args.fov !== undefined || args.lighting !== undefined || args.ambientOcclusion !== undefined
        || args.shadows !== undefined || args.blockEdges !== undefined || args.background !== undefined
        || args.showZones !== undefined || args.showEntities !== undefined || args.entityLabels !== undefined
        || args.zone !== undefined || args.placeId !== undefined) {
        throw new AgentError(CODES.INVALID_ARGS, 'Surface RTS uses the north-up cartographic projection; use terrainMode="volume" for arbitrary cameras, voxel filters and cutaways.');
      }
      return await handleSurfaceImage(args, ctx, 'rts_image');
    }
    if (args.layers !== undefined || args.showRelief !== undefined) {
      throw new AgentError(CODES.INVALID_ARGS, 'Cartographic layers and relief are surface RTS parameters; use terrainMode="surface".');
    }
    const defaultProjection = args.projection ?? (args.preset === 'low_hero' || args.preset === 'cinematic' ? 'perspective' : 'isometric');
    if (args.pixelsPerBlock !== undefined && (args.panels?.length
      ? args.panels.every((panel) => (panel.projection ?? defaultProjection) === 'perspective')
      : defaultProjection === 'perspective')) {
      throw new AgentError(CODES.INVALID_ARGS, 'pixelsPerBlock applies only to orthographic panels.');
    }
    if (sourceMode === 'live') return await handleLiveRtsImage(args, 'rts_image');
    return await handleRtsImage(args, ctx);
  }

  async function handleRtsImage(args: ObserveArgs, ctx: ActionContextView): Promise<ToolCallResult> {
    if (voxelChunkStore === null) {
      throw bindingUnavailable(
        'mc_observe.rts_image',
        'persistent voxel chunk store',
        '当前会话未挂载 3D 持久化区块缓存，暂不可用 rts_image；可改用 drone_image 或 map_image。',
      );
    }

    const selfMarker = await resolveSelfMarker(ctx);
    const allZones = deps.zoneManager?.listZones() ?? [];
    const zoneOverlays: RtsZoneOverlay[] = allZones.map((z) => ({
      id: z.id,
      label: z.label,
      kind: z.kind,
      bounds: z.bounds,
    }));

    // Resolve target bounds / center: zone/placeId lookup -> explicit bounds -> explicit center -> self position.
    let targetCenter: Vec3 | null = args.center ? { ...args.center } : null;
    let targetBounds: Bounds3D | null = normalizeBounds3D(args.bounds);
    let matchedZoneLabel: string | undefined;

    const zoneNeedle = (args.zone ?? args.placeId)?.trim().toLowerCase();
    if (zoneNeedle && targetBounds === null && targetCenter === null) {
      const matched = allZones.find((z) => z.id.toLowerCase() === zoneNeedle)
        ?? allZones.find((z) => z.label.toLowerCase().includes(zoneNeedle))
        ?? allZones.find((z) => z.id.toLowerCase().includes(zoneNeedle));
      if (matched) {
        matchedZoneLabel = matched.label;
        targetCenter = { ...matched.centroid };
        if (args.radius === undefined) {
          const pad = 4;
          targetBounds = {
            min: { x: matched.bounds.min.x - pad, y: matched.bounds.min.y - 3, z: matched.bounds.min.z - pad },
            max: { x: matched.bounds.max.x + pad, y: matched.bounds.max.y + 8, z: matched.bounds.max.z + pad },
          };
        }
      }
    }

    if (targetCenter === null && targetBounds !== null) {
      targetCenter = {
        x: Math.round((targetBounds.min.x + targetBounds.max.x) / 2),
        y: Math.round((targetBounds.min.y + targetBounds.max.y) / 2),
        z: Math.round((targetBounds.min.z + targetBounds.max.z) / 2),
      };
    }
    if (targetCenter === null && selfMarker !== null) {
      targetCenter = { x: Math.floor(selfMarker.x), y: Math.floor(selfMarker.y), z: Math.floor(selfMarker.z) };
    }
    if (targetCenter === null) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'mc_observe action="rts_image" 需要 center、bounds、zone 或在线玩家位置',
        { action: 'rts_image' },
      );
    }

    const radius = Math.max(4, Math.min(96, Math.round(args.radius ?? 22)));
    const yBelow = Math.max(1, Math.min(128, Math.round(args.yBelow ?? 10)));
    const yAbove = Math.max(1, Math.min(128, Math.round(args.yAbove ?? 22)));
    const minX = targetBounds ? Math.floor(targetBounds.min.x) : Math.floor(targetCenter.x) - radius;
    const maxX = targetBounds ? Math.floor(targetBounds.max.x) : Math.floor(targetCenter.x) + radius;
    const minZ = targetBounds ? Math.floor(targetBounds.min.z) : Math.floor(targetCenter.z) - radius;
    const maxZ = targetBounds ? Math.floor(targetBounds.max.z) : Math.floor(targetCenter.z) + radius;
    const minY = args.yMin ?? (targetBounds ? Math.floor(targetBounds.min.y) : Math.floor(targetCenter.y) - yBelow);
    const maxY = args.yMax ?? (targetBounds ? Math.floor(targetBounds.max.y) : Math.floor(targetCenter.y) + yAbove);

    // Clamp overly large volumes to keep render responsive.
    const clampedMinX = Math.max(Math.floor(targetCenter.x) - 96, minX);
    const clampedMaxX = Math.min(Math.floor(targetCenter.x) + 96, maxX);
    const clampedMinZ = Math.max(Math.floor(targetCenter.z) - 96, minZ);
    const clampedMaxZ = Math.min(Math.floor(targetCenter.z) + 96, maxZ);

    let liveEntities: readonly StoredVoxelEntity[] = [];
    try {
      liveEntities = deps.listLiveEntities?.() ?? [];
    } catch {
      liveEntities = [];
    }

    const volume = await voxelChunkStore.readVolume(
      {
        minX: clampedMinX,
        maxX: clampedMaxX,
        minY: Math.max(-64, minY),
        maxY: Math.min(319, maxY),
        minZ: clampedMinZ,
        maxZ: clampedMaxZ,
      },
      {
        ...(deps.captureLiveChunk !== undefined ? { captureLiveChunk: deps.captureLiveChunk } : {}),
        liveEntities,
      },
    );

    const useTextures = args.useTextures !== false && args.showTextures !== false;
    const assetSummary = await hydrateVolumeAssets(volume, useTextures);

    const rtsScene: RtsSceneData = {
      dimension: normalizeDimensionText(ctx.identity.dimension),
      bounds: volume.bounds,
      center: targetCenter,
      palette: volume.palette,
      voxels: volume.voxels,
      entities: volume.entities,
      self: selfMarker,
      zones: zoneOverlays,
      dataSource: volume.dataSource,
      liveChunks: volume.liveChunks,
      cachedChunks: volume.cachedChunks,
      missingChunks: volume.missingChunks,
    };

    const renderOpts = volumeOptions(args, targetCenter, useTextures,
      matchedZoneLabel ? `RTS: ${matchedZoneLabel.slice(0, 18)}` : 'RTS VIEW');

    const rendered = renderRtsPng(rtsScene, renderOpts);
    const metadata: Record<string, unknown> = {
      ok: true,
      action: 'rts_image',
      terrainMode: 'volume',
      sourceMode: 'atlas',
      panelViews: rendered.panelViews,
      title: 'RTS 全域带贴图 3D 视角渲染（支持任意已走过区域、机械动力与实体）',
      dimension: rtsScene.dimension,
      center: targetCenter,
      bounds: volume.bounds,
      ...(matchedZoneLabel !== undefined ? { zone: matchedZoneLabel } : {}),
      camera: {
        preset: rendered.preset,
        projection: rendered.projection,
        yaw: rendered.yaw,
        pitch: rendered.pitch,
        zoom: rendered.zoom,
        ...(rendered.panelViews[0]?.pixelsPerBlock !== undefined ? { pixelsPerBlock: rendered.panelViews[0].pixelsPerBlock } : {}),
        width: rendered.width,
        height: rendered.height,
      },
      dataSource: volume.dataSource,
      chunks: {
        live: volume.liveChunks,
        cached: volume.cachedChunks,
        missing: volume.missingChunks,
      },
      stats: {
        renderedVoxels: rendered.renderedVoxels,
        culledVoxels: rendered.culledVoxels,
        renderedEntities: rendered.renderedEntities,
        texturedBlocks: rendered.texturedBlocks,
        paletteCount: volume.palette.length,
        renderMs: rendered.durationMs,
      },
      ...(assetSummary !== null ? { assets: assetSummary } : {}),
      howToUse: '调整参数多角度审视：旋转 yaw(0/45/135/225/315)、俯仰 pitch(15~88)、放大特写 zoom(1.5~4)、四向全景 preset:"orbit_quad"、剔除树冠 hideLeaves:true、仅看建筑与机械 structuresOnly:true、专看Create产线 onlyBlocks:["create:*","water","chest"]、剖切室内 cutawayY 或 hideRoof:true、叠加网格 showGrid:true。可传已走过的任意远处 center/zone！',
    };
    return {
      content: [
        { type: 'text', text: JSON.stringify(metadata, null, 2) },
        { type: 'image', data: rendered.png.toString('base64'), mimeType: 'image/png' },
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
    const hasRts = voxelChunkStore !== null;
    return [
      {
        id: 'rts_3d', available: hasRts, action: 'rts_image',
        name: 'RTS 全域带贴图 3D 视角（建造/机械动力/大范围勘察首选！）',
        purpose: '不受视距限制渲染已走过的任意区域，支持适配器 mod 真实贴图、机械动力水车/齿轮/传送带/石磨等不规则结构与 3D 实体，支持任意旋转/俯仰/缩放/四向全景(orbit_quad)/去树叶/去屋顶/只看建筑(structuresOnly)/自定义方块剔除与高亮',
        call: 'mc_observe({"action":"rts_image","radius":22,"preset":"rts_se","hideLeaves":true,"showGrid":true})',
      },
      {
        id: 'map_2d', available: mapService !== undefined, action: 'rts_image',
        name: '2D 精致浮雕+贴图区域地图 PNG',
        purpose: '宏观选址、地形高低差、水系与区域保护边界一览（带浮雕阴影、坐标刻度、指南针、比例尺与真实方块贴图）',
        call: 'mc_observe({"action":"rts_image","terrainMode":"surface","radius":64})',
      },
      {
        id: 'drone_quad', available: hasVoxels, action: 'rts_image',
        name: '无人机近身四格三视图（PNG）',
        purpose: '卡地形、找不到路、看不清近身洞穴/矿道走向时快速排查',
        call: 'mc_observe({"action":"rts_image","sourceMode":"live","preset":"diagnostic_quad","radius":10,"useTextures":false})',
      },
      {
        id: 'ascii_slices', available: hasVoxels, action: 'slices',
        name: '纯文字三视图（ASCII 正交剖面）',
        purpose: '模型不支持看图或图片显示 [image unavailable] 时使用',
        call: 'mc_observe({"action":"slices","radius":10})',
      },
      {
        id: 'explored_areas', available: hasRts, action: 'explored_areas',
        name: '已探索持久化区域索引',
        purpose: '查询已走过且可随时用 rts_image 渲染的所有区块范围与已标记区域',
        call: 'mc_observe({"action":"explored_areas"})',
      },
      { id: 'world_3d', available: hasVoxels, action: 'drone', name: '原始体素 JSON（数据量大，非必要不调）', call: 'mc_observe({"action":"drone","radius":8})' },
    ];
  }

  function captureDrone(
    action: 'drone' | 'drone_image' | 'slices' | 'entities',
    args: ObserveArgs,
    extra?: { readonly yBelow?: number; readonly yAbove?: number; readonly includeInterior?: boolean; readonly defaultRadius?: number },
  ): DroneVoxelSnapshot {
    if (deps.captureDrone === undefined) throw bindingUnavailable(
      `mc_observe action="${action}"`, 'backend voxel capture',
      `当前后端不支持 3D 体素捕获（非临时故障）。可改用 mc_observe({"action":"map_image"}) 查看 2D 区域地图。`,
    );
    const radius = args.radius ?? extra?.defaultRadius;
    const droneArgs = {
      ...(radius !== undefined ? { radius } : {}),
      ...(args.center !== undefined ? { x: args.center.x, y: args.center.y, z: args.center.z } : {}),
      ...(extra?.yBelow !== undefined ? { yBelow: extra.yBelow } : {}),
      ...(extra?.yAbove !== undefined ? { yAbove: extra.yAbove } : {}),
      ...(extra?.includeInterior !== undefined ? { includeInterior: extra.includeInterior } : {}),
    };
    let snapshot: DroneVoxelSnapshot | null = null;
    try {
      snapshot = deps.captureDrone(droneArgs);
    } catch (error: unknown) {
      const errCode = error instanceof AgentError ? error.code : 'VOXEL_CAPTURE_FAILED';
      const rawMsg = error instanceof Error ? error.message : String(error);
      throw new AgentError(
        errCode === 'CAPABILITY_UNAVAILABLE' ? CODES.NOT_IN_WORLD : errCode,
        `mc_observe action="${action}" 暂时无法采集体素数据：${rawMsg}（drone_image/map_image/slices 渲染能力本身已支持，不是未配置）`,
        {
          tool: `mc_observe.${action}`,
          retryable: true,
          cause: rawMsg,
          suggestion: '这通常发生在服务器重启或 bot 断线重连尚未进入世界的窗口期。先调 mc_status 确认 connected=true，再直接重试本调用即可；若急需看平面地形，可先调 mc_observe({"action":"map_image","radius":32}) 或 {"action":"slices"}。',
          alternatives: ['map_image', 'slices'],
        },
      );
    }
    if (snapshot === null) {
      throw new AgentError(
        CODES.NOT_IN_WORLD,
        `mc_observe action="${action}" 暂时无法采集体素数据：bot 当前未在世界中或正在重连（渲染能力本身已支持，非未配置）`,
        {
          tool: `mc_observe.${action}`,
          retryable: true,
          suggestion: '先调 mc_status 确认 connected=true；若刚经历服务器重启，等待 bot 重连进入世界后直接重试本调用即可。急需看平面地形可先试 mc_observe({"action":"map_image","radius":32})。',
          alternatives: ['map_image', 'slices'],
        },
      );
    }
    return snapshot;
  }

  async function handleLiveRtsImage(args: ObserveArgs, action: 'drone_image' | 'rts_image'): Promise<ToolCallResult> {
    if (args.center !== undefined && (!Number.isFinite(args.center.y) || Math.floor(args.center.y) < -64 || Math.floor(args.center.y) > 319)) {
      throw new AgentError(CODES.INVALID_ARGS, 'Live RTS center.y must be within the supported world height -64..319.');
    }
    if (args.bounds !== undefined || args.zone !== undefined || args.placeId !== undefined || args.yMin !== undefined || args.yMax !== undefined) {
      throw new AgentError(CODES.INVALID_ARGS, 'Live RTS captures a bounded radius; use sourceMode="atlas" for explicit bounds, zones and absolute Y limits.');
    }
    const needsInterior = (args.cutawayY !== undefined && args.cutawayY !== null) || args.panels?.some((p) => p.cutawayY !== undefined && p.cutawayY !== null) === true
      || args.sliceAxis !== undefined || args.hideRoof === true || args.hideLeaves === true || args.hideTrees === true
      || args.hideWater === true || args.hideFoliage === true || args.structuresOnly === true
      || args.hideBlocks !== undefined || args.onlyBlocks !== undefined || args.xrayBlocks !== undefined;
    const snapshot = captureDrone('drone_image', args, {
      ...(needsInterior ? { includeInterior: true } : {}),
      ...(args.yBelow !== undefined ? { yBelow: args.yBelow } : {}),
      ...(args.yAbove !== undefined ? { yAbove: args.yAbove } : {}),
    });
    const cutY = args.cutawayY !== undefined ? args.cutawayY : Math.floor(snapshot.self.y) + 1;
    const scene: RtsSceneData = {
      ...droneScene(snapshot),
      zones: (deps.zoneManager?.listZones() ?? []).map((z) => ({
        id: z.id, label: z.label, kind: z.kind, bounds: z.bounds,
      })),
    };
    const defaultDiagnostic = (action === 'drone_image' && args.preset === undefined && args.panels === undefined)
      || (args.preset === 'diagnostic_quad' && args.panels === undefined);
    const useTextures = args.useTextures ?? args.showTextures ?? !defaultDiagnostic;
    const assets = await hydrateVolumeAssets(scene, useTextures);
    const legacyPanels = defaultDiagnostic ? diagnosticPanels(cutY) : undefined;
    const opts: RenderRtsOptions = {
      background: 'dark', lighting: snapshot.isDay === false ? 'night' : 'day',
      ...volumeOptions(args, snapshot.origin, useTextures, 'RTS LIVE'),
      ...(legacyPanels !== undefined ? { preset: 'diagnostic_quad', panels: legacyPanels,
        ...(args.zoom === undefined && args.pixelsPerBlock === undefined
          ? { pixelsPerBlock: legacyDroneScale(snapshot.radius, args.width ?? 1024, args.height ?? 768, 'quad') } : {}),
      } : {}),
      hudDetail: droneHud(snapshot),
    };
    const rendered = renderRtsPng(scene, opts);
    const metadata = {
      ok: true, action, terrainMode: 'volume', sourceMode: 'live',
      title: 'RTS 实时体素视图', dimension: snapshot.dimension,
      capturedAt: snapshot.capturedAt, self: snapshot.self, origin: snapshot.origin, radius: snapshot.radius,
      captureInteriorRequested: needsInterior,
      captureCoverage: needsInterior ? 'interior_requested' : 'exposed_only',
      livePalette: 'block_names_only',
      bounds: scene.bounds,
      yMin: snapshot.yMin, yMax: snapshot.yMax,
      requestedCapture: { radius: args.radius ?? null, yBelow: args.yBelow ?? null, yAbove: args.yAbove ?? null },
      captureClamped: (args.radius !== undefined && Math.round(args.radius) !== snapshot.radius)
        || (args.yBelow !== undefined && Math.round(args.yBelow) !== snapshot.origin.y - snapshot.yMin)
        || (args.yAbove !== undefined && Math.round(args.yAbove) !== snapshot.yMax - snapshot.origin.y),
      width: rendered.width, height: rendered.height,
      camera: { preset: rendered.preset, projection: rendered.projection, yaw: rendered.yaw, pitch: rendered.pitch, zoom: rendered.zoom,
        ...(rendered.panelViews[0]?.pixelsPerBlock !== undefined ? { pixelsPerBlock: rendered.panelViews[0].pixelsPerBlock } : {}),
      },
      panels: action === 'drone_image' && defaultDiagnostic ? {
        topLeft: 'SE 3/4 斜俯视', topRight: 'NW 3/4 斜俯视',
        bottomLeft: 'TOP DOWN 北向正俯视', bottomRight: `CUT Y=${String(cutY ?? 'OFF')} 水平剖切`,
      } : opts.panels ?? null,
      panelViews: rendered.panelViews,
      stats: { renderedVoxels: rendered.renderedVoxels, culledVoxels: rendered.culledVoxels,
        texturedBlocks: rendered.texturedBlocks, renderMs: rendered.durationMs },
      ...(assets !== null ? { assets } : {}),
      legend: ['玩家/敌对实体以信标及标签显示；中心十字表示相机焦点，并非玩家精确位置。水与岩浆着色区分。',
        needsInterior ? '已请求完整有界体素；未知地形不是已确认的空气。'
          : '仅采集暴露体素；默认切面或旧录像可能缺内部方块，空白不证明通行。'],
      howToUse: '使用 panels 自定义多角度与独立 cutawayY；不能看图时使用 slices。',
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(metadata, null, 2) },
        { type: 'image', data: rendered.png.toString('base64'), mimeType: 'image/png' }],
      structured: metadata,
    };
  }

  function handleDroneSlices(args: ObserveArgs): ToolCallResult {
    const radius = Math.max(4, Math.min(14, Math.round(args.radius ?? 10)));
    const snapshot = captureDrone('slices', args, {
      defaultRadius: radius,
      yBelow: 6,
      yAbove: 7,
      includeInterior: true,
    });
    const r = snapshot.radius;
    const px = Math.floor(snapshot.self.x);
    const py = Math.floor(snapshot.self.y);
    const pz = Math.floor(snapshot.self.z);
    const ox = snapshot.origin.x;
    const oz = snapshot.origin.z;
    const yMin = snapshot.yMin;
    const yMax = snapshot.yMax;

    const cellMap = new Map<string, string>();
    for (const [vx, vy, vz, pIdx] of snapshot.voxels) {
      const rawName = snapshot.palette[pIdx] ?? '';
      const name = rawName.replace(/^minecraft:/, '');
      let ch = '#';
      if (/^(air|cave_air|void_air)$/.test(name)) ch = ' ';
      else if (name.includes('water')) ch = '~';
      else if (name.includes('lava')) ch = '^';
      else if (name.includes('_ore') || /coal_block|diamond_block/.test(name)) ch = 'o';
      else if (/log|wood|plank|leaves|stem|hyphae/.test(name)) ch = 'W';
      else if (/torch|flower|tall_grass|short_grass|grass$|fern|sapling|carpet|snow|vine|ladder|rail|sign|banner|button|lever|chain|lantern|candle|fungus|roots|kelp|seagrass|berry|wheat|carrots|potatoes|cocoa|bed|cobweb/.test(name)) ch = '.';
      cellMap.set(`${String(vx)},${String(vy)},${String(vz)}`, ch);
    }

    const symAt = (x: number, y: number, z: number): string => cellMap.get(`${String(x)},${String(y)},${String(z)}`) ?? ' ';
    const entitySym = (x: number, y: number, z: number, planeAxis: 'xz' | 'xy' | 'zy', planeCoord: number): string | null => {
      for (const e of snapshot.entities) {
        const nearPlane = planeAxis === 'xz'
          ? Math.abs(e.y - (y + 0.5)) <= 1.6
          : planeAxis === 'xy'
            ? Math.abs(e.z - (planeCoord + 0.5)) <= 0.85
            : Math.abs(e.x - (planeCoord + 0.5)) <= 0.85;
        if (!nearPlane) continue;
        const ex = Math.floor(e.x);
        const ey = Math.floor(e.y);
        const ez = Math.floor(e.z);
        if (planeAxis === 'xz' && ex === x && ez === z && Math.abs(ey - y) <= 1) return e.isHostile ? '!' : 'P';
        if (planeAxis === 'xy' && ex === x && (ey === y || ey - 1 === y)) return e.isHostile ? '!' : 'P';
        if (planeAxis === 'zy' && ez === z && (ey === y || ey - 1 === y)) return e.isHostile ? '!' : 'P';
      }
      return null;
    };

    const cutY = py + 1;
    const topRows: string[] = [];
    for (let z = oz - r; z <= oz + r; z += 1) {
      let row = '';
      for (let x = ox - r; x <= ox + r; x += 1) {
        if (x === px && z === pz) { row += '@'; continue; }
        row += entitySym(x, cutY, z, 'xz', cutY) ?? symAt(x, cutY, z);
      }
      topRows.push(row);
    }

    const xyRows: string[] = [];
    for (let y = yMax; y >= yMin; y -= 1) {
      let row = `${String(y).padStart(4, ' ')} |`;
      for (let x = ox - r; x <= ox + r; x += 1) {
        if (x === px && y === py) { row += '@'; continue; }
        row += entitySym(x, y, pz, 'xy', pz) ?? symAt(x, y, pz);
      }
      xyRows.push(row);
    }

    const zyRows: string[] = [];
    for (let y = yMax; y >= yMin; y -= 1) {
      let row = `${String(y).padStart(4, ' ')} |`;
      for (let z = oz - r; z <= oz + r; z += 1) {
        if (z === pz && y === py) { row += '@'; continue; }
        row += entitySym(px, y, z, 'zy', px) ?? symAt(px, y, z);
      }
      zyRows.push(row);
    }

    const legend = '图例：@ =你 | 空格 =空气/可走的洞腔 | # =石头/泥土等实心墙 | ~ =水 | ^ =岩浆 | o =矿石 | W =木头/原木/树叶 | . =火把/花草/梯子装饰 | ! =敌对怪 | P =玩家';
    const text = [
      `三视图（纯文字正交剖面，以你为中心，半径=${String(r)}格，你的位置 self=(${snapshot.self.x.toFixed(1)},${py},${snapshot.self.z.toFixed(1)})）`,
      legend,
      '怎么用：优先找与 @ 相邻或连通的空格(洞道)方向；# 是挡路实体墙（挖 1~2 格可穿墙，或用 allowBreak:true 绕开），竖剖图看哪边有向下/向上的通道。',
      '',
      `【1. 俯视图 XZ · 水平切在身体层 Y=${String(cutY)}】上=北(-Z) 下=南(+Z) 左=西(-X) 右=东(+X)（@ 为你的平面位置）`,
      '```',
      ...topRows,
      '```',
      '',
      `【2. 东西向竖剖面 XY · 在 Z=${String(pz)} 切一刀（从南往北看）】上=高Y天空 下=低Y地下 左=西(-X) 右=东(+X)`,
      '```',
      ...xyRows,
      '```',
      '',
      `【3. 南北向竖剖面 ZY · 在 X=${String(px)} 切一刀（从东往西看）】上=高Y 下=低Y 左=北(-Z) 右=南(+Z)`,
      '```',
      ...zyRows,
      '```',
      `提示：想看更大/更小范围调 mc_observe({"action":"slices","radius":8})（4~14）；能看图的模型也可用 {"action":"drone_image"} 拿彩色 PNG 四格图。`,
    ].join('\n');

    const structured = {
      ok: true, action: 'slices', dimension: snapshot.dimension, self: snapshot.self, cutY, radius: r,
      planes: { topY: cutY, xyZ: pz, zyX: px },
    };
    return { content: [{ type: 'text', text }], structured };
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
        return await handleUnifiedImage(args, view, 'map_image');
      case 'rts_image':
        return await handleUnifiedImage(args, view, 'rts_image');
      case 'explored_areas':
        return await handleExploredAreas(args, view);
      case 'legend':
        return handleLegend(args, view);
      case 'views':
        return { ok: true, action, dimension: normalizeDimensionText(view.identity.dimension), views: availableViews() };
      case 'drone': {
        const snapshot = captureDrone(action, args);
        return { ok: true, action, dimension: snapshot.dimension, snapshot };
      }
      case 'drone_image':
        return await handleUnifiedImage(args, view, 'drone_image');
      case 'slices':
      case 'three_view':
        return handleDroneSlices(args);
      case 'entities': {
        const snapshot = captureDrone('entities', args);
        const radius = Math.max(1, Math.min(512, Math.floor(args.radius ?? 16)));
        const sx = snapshot.self.x;
        const sy = snapshot.self.y;
        const sz = snapshot.self.z;
        const entities = snapshot.entities
          .map((e) => ({ ...e, distance: Math.round(Math.hypot(e.x - sx, e.y - sy, e.z - sz) * 10) / 10 }))
          .filter((e) => e.distance <= radius + 0.5)
          .sort((a, b) => a.distance - b.distance);
        const hint = entities.length === 0
          ? '本结果只含客户端数据包视野内的实体，且实体只存在于服务端已加载区块。单点半径内没找到不等于世界没有：先用 Lua mc.entity.find({query:"<生物名>", radius:0}) 查服务端所有已加载实体；仍没有就朝目标生物群系（如草原找羊）方向用 mc_goto 分段走出去（每段 60~80 格），每停一段重新查一次，走出去加载新区块后才能看到远处的生物。'
          : '实体按距离升序；超出客户端视距的目标需朝目标坐标分段 mc_goto 靠近后才能用本工具看到。';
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
          hint,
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
