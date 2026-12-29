/**
 * `MapService`: pure, zero-I/O projection from perception data (`WorldModel`
 * or any `MapDataSource`) to structured, deterministic 2D map scenes.
 *
 * The service owns coordinates, layer filtering, hotspot numbering, legends,
 * hotspot index and inspection details. PNG/canvas rendering lives outside
 * the perception module (`src/runtime/render/map-png.ts`); this file never
 * imports Node built-ins.
 */
import { clamp01, compareText, copyVec3, isRecord, isUnknownArray, roundTo } from './geometry.ts';
import {
  COVERAGE_EXPLORED_COLOR,
  COVERAGE_UNEXPLORED_COLOR,
  DEFAULT_MAP_VIEW_RADIUS,
  MAP_LAYER_ORDER,
  cellOverlapsBounds,
  cloneBounds3D,
  createMapLayout,
  humanizeToken,
  isHexColor,
  isPixelInCanvas,
  layerBucketOfHotspot,
  layerRank,
  mapLayerKind,
  mapLayerLabel,
  normalizeBounds3D,
  normalizeHexColor,
  normalizeLayerSelector,
  resolveHotspotStyle,
  resolveTerrainColor,
  worldToPixel,
  type MapHotspotLayerBucket,
  type MapHotspotStyle,
  type MapLayerBucket,
  type MapLayerSelector,
  type MapPixelTransform,
  type PixelPoint,
} from './map-layout.ts';
import { placeHotspot } from './places.ts';
import type {
  ActorRole,
  Affiliation,
  Bounds3D,
  MapHotspot,
  MapHotspotType,
  MapLayer,
  MapLayerId,
  MapLegendEntry,
  MapScene,
  OwnershipEvidence,
  PerceivedFeature,
  PerceivedPlace,
  ThreatPriority,
  ThreatSignal,
  Vec2,
  Vec3,
  WorldSignalScope,
} from './types.ts';

/** Minimal injected clock; `ClockPort` from `ports/platform.ts` is assignable. */
export interface MapClock {
  nowMs(): number;
}

export const MAP_MAX_HOTSPOTS = 10_000;

export interface MapProjectionConfig {
  /** Radius used by `scene({ center, radius })` when radius is omitted/invalid. */
  readonly defaultViewRadius: number;
  /** Extra world blocks added around auto-derived bounds. */
  readonly defaultPadding: number;
  /** Default maximum numbered hotspots per scene. */
  readonly maxHotspots: number;
  /** Default radius (blocks) for `inspectHotspot` nearby search. */
  readonly nearbyRadius: number;
  /** Default number of nearby hotspots returned by `inspectHotspot`. */
  readonly maxNearby: number;
  /** Hard cap for terrain cells carried in one scene. */
  readonly maxTerrainCells: number;
  /** Hard cap for coverage cells carried in one scene. */
  readonly maxCoverageCells: number;
}

export const DEFAULT_MAP_PROJECTION_CONFIG: MapProjectionConfig = {
  defaultViewRadius: DEFAULT_MAP_VIEW_RADIUS,
  defaultPadding: 2,
  maxHotspots: 256,
  nearbyRadius: 16,
  maxNearby: 8,
  maxTerrainCells: 100_000,
  maxCoverageCells: 20_000,
};

/** A live-tracked entity (self/owner/player/hostile/passive/...) observed by perception. */
export interface MapLiveEntity {
  readonly id: string;
  /** Free-form kind used as hotspot subtype, e.g. `self`, `owner`, `hostile`. */
  readonly kind?: string;
  readonly label: string;
  readonly position: Vec3;
  readonly yawDeg?: number;
  readonly confidence?: number;
  readonly observedAt?: number;
  readonly expiresAt?: number;
  readonly source?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MapTerrainCell {
  /** World x of the cell's minimum corner. */
  readonly x: number;
  /** World z of the cell's minimum corner. */
  readonly z: number;
  /** Generic terrain kind (water/grass/sand/...) resolved to a color. */
  readonly kind: string;
  readonly height?: number;
  readonly blockName?: string;
  /** Explicit `#rgb`/`#rrggbb`/`#rrggbbaa` override. */
  readonly color?: string;
  readonly observedAt?: number;
}

export interface MapTerrainInput {
  readonly cells: readonly MapTerrainCell[];
  /** Cell edge length in blocks (default 1). */
  readonly cellSize?: number;
  readonly palette?: Readonly<Record<string, string>>;
  readonly label?: string;
}

export interface MapResolvedTerrainCell {
  readonly x: number;
  readonly z: number;
  readonly kind: string;
  readonly color: string;
  readonly height?: number;
  readonly blockName?: string;
  readonly observedAt?: number;
}

export interface MapTerrainLayerData {
  readonly cells: readonly MapResolvedTerrainCell[];
  readonly cellSize: number;
  readonly label: string;
  readonly truncated: boolean;
}

export interface MapCoverageCell {
  readonly x: number;
  readonly z: number;
  /** Defaults to `true`; set `false` for known gaps / unexplored fog cells. */
  readonly explored?: boolean;
  readonly observedAt?: number;
}

export interface MapCoverageInput {
  readonly cells: readonly MapCoverageCell[];
  /** Cell edge length in blocks (default 1). */
  readonly cellSize?: number;
}

export interface MapResolvedCoverageCell {
  readonly x: number;
  readonly z: number;
  readonly explored: boolean;
  readonly observedAt?: number;
}

export interface MapCoverageLayerData {
  readonly cells: readonly MapResolvedCoverageCell[];
  readonly cellSize: number;
  readonly exploredCount: number;
  readonly unexploredCount: number;
  readonly truncated: boolean;
}

/**
 * Data source consumed by `MapService`. `WorldModel` is structurally
 * assignable: when `hotspots(nowMs)` exists it is treated as the complete
 * hotspot snapshot (WorldModel already merges places + active threats);
 * otherwise places/threats are projected here. All other members are optional.
 */
export interface MapDataSource {
  places?(): readonly PerceivedPlace[];
  hotspots?(nowMs: number): readonly MapHotspot[];
  threats?(nowMs: number): readonly ThreatSignal[];
  features?(): readonly PerceivedFeature[];
  entities?(): readonly MapLiveEntity[];
  terrain?(): MapTerrainInput | undefined;
  coverage?(): MapCoverageInput | undefined;
  getPlace?(id: string): PerceivedPlace | undefined;
}

/**
 * Projection status: persistent map-cache hotspots are always `active`
 * regardless of observation age; only realtime live entities are `live`.
 */
export type MapHotspotStatus = 'active' | 'live';

/** Hotspot enriched with canonical layer bucket, world center and lifecycle status. */
export interface AtlasHotspot extends MapHotspot {
  readonly layerId: MapHotspotLayerBucket;
  readonly center: Vec2;
  readonly status: MapHotspotStatus;
}

/** Hotspot as placed in a scene: `marker` is the number drawn on the PNG (1-based). */
export interface AtlasSceneHotspot extends AtlasHotspot {
  readonly marker: number;
}

export interface AtlasLegendEntry extends MapLegendEntry {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly icon: string;
  readonly layerId: MapLayerBucket;
  readonly count: number;
  readonly hotspotType?: MapHotspotType;
  readonly subtype?: string;
}

export interface AtlasMapLayer extends MapLayer {
  readonly id: MapLayerBucket;
  readonly kind: MapLayerId;
  readonly hotspots: readonly AtlasSceneHotspot[];
}

export interface AtlasHotspotIndexEntry {
  readonly marker: number;
  readonly id: string;
  readonly type: MapHotspotType;
  readonly label: string;
  readonly layerId: MapHotspotLayerBucket;
  readonly color: string;
  /** World (x, z) anchor used for the marker badge. */
  readonly center: Vec2;
  /** Continuous pixel coordinate of `center` under `scene.transform`. */
  readonly pixel: PixelPoint;
  readonly inCanvas: boolean;
  readonly confidence: number;
  readonly status: MapHotspotStatus;
  readonly subtype?: string;
  readonly affiliation?: Affiliation;
}

/** Structured scene returned by `MapService.scene`; extends base `MapScene`. */
export interface AtlasMapScene extends MapScene {
  readonly generatedAt: number;
  readonly bounds: Bounds3D;
  readonly center: Vec2;
  readonly zoom: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly pixelsPerBlock: number;
  readonly transform: MapPixelTransform;
  readonly layers: readonly AtlasMapLayer[];
  readonly hotspots: readonly AtlasSceneHotspot[];
  readonly legend: readonly AtlasLegendEntry[];
  readonly hotspotIndex: readonly AtlasHotspotIndexEntry[];
  readonly truncated: boolean;
  readonly terrain?: MapTerrainLayerData;
  readonly coverage?: MapCoverageLayerData;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface MapSceneRequest {
  /** Explicit world view bounds (x/z used for framing and culling). */
  readonly bounds?: Bounds3D;
  /** View center when no explicit `bounds` is given. */
  readonly center?: Vec2;
  /** Half-extent in blocks around `center`; requires/implies center/radius framing. */
  readonly radius?: number;
  readonly width?: number;
  readonly height?: number;
  readonly zoom?: number;
  /** World-block padding for auto-derived bounds (default 2). */
  readonly padding?: number;
  /** Allowlist of layer buckets/aliases; omitted means all layers with content. */
  readonly layers?: readonly MapLayerSelector[];
  /** Per-scene hotspot cap after culling/sorting (default 256, max 10000). */
  readonly maxHotspots?: number;
  /** Keep hotspots outside the view (they stay numbered but are not drawn). */
  readonly includeOutsideBounds?: boolean;
  /** Additional hotspots merged into the projection (first occurrence of an id wins). */
  readonly hotspots?: readonly MapHotspot[];
  /** Additional live entities merged into the `live-entities` layer. */
  readonly entities?: readonly MapLiveEntity[];
  /** Additional perceived features projected into the `hotspots` layer. */
  readonly features?: readonly PerceivedFeature[];
  /** Terrain grid for this call; overrides `source.terrain()`. */
  readonly terrain?: MapTerrainInput;
  /** Coverage grid for this call; overrides `source.coverage()`. */
  readonly coverage?: MapCoverageInput;
}

export interface MapHotspotFilter {
  readonly ids?: readonly string[];
  readonly layers?: readonly MapLayerSelector[];
  readonly types?: readonly MapHotspotType[];
  readonly subtypes?: readonly string[];
  readonly affiliations?: readonly Affiliation[];
  readonly statuses?: readonly MapHotspotStatus[];
  readonly minConfidence?: number;
  /** View bounds to intersect in x/z. */
  readonly bounds?: Bounds3D;
  readonly placeId?: string;
  readonly memoryRef?: string;
  /** Lower bound (inclusive) for `observedAt`. */
  readonly since?: number;
  /** Case-insensitive substring match over id/label/subtype/type. */
  readonly text?: string;
}

export interface MapTimelineEntry {
  /** `first-seen` | `last-seen` | `evidence` | `threat` | `observed`. */
  readonly kind: string;
  readonly at: number;
  readonly summary: string;
  readonly source?: string;
  readonly confidence?: number;
  readonly action?: string;
  readonly actorRef?: string;
  readonly actorName?: string;
  readonly actorRole?: ActorRole;
  readonly memoryRef?: string;
  readonly position?: Vec3;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface MapNearbyHotspot {
  readonly id: string;
  readonly label: string;
  readonly type: MapHotspotType;
  readonly layerId: MapHotspotLayerBucket;
  readonly center: Vec2;
  /** 2D x/z distance in blocks, rounded to 3 decimals. */
  readonly distance: number;
  readonly confidence: number;
  readonly status: MapHotspotStatus;
}

export interface MapHotspotDetail extends AtlasHotspot {
  readonly layerLabel: string;
  /** Ownership evidence trail (place evidence, ascending by time). */
  readonly evidence: readonly OwnershipEvidence[];
  /** Change timeline, newest first. */
  readonly timeline: readonly MapTimelineEntry[];
  /** All memory references reachable from the hotspot/place/evidence, sorted. */
  readonly memoryRefs: readonly string[];
  readonly nearby: readonly MapNearbyHotspot[];
  readonly place?: PerceivedPlace;
  readonly threat?: ThreatSignal;
  readonly feature?: PerceivedFeature;
}

export interface InspectHotspotOptions {
  readonly nearbyRadius?: number;
  readonly maxNearby?: number;
}

export interface MapServiceOptions {
  readonly clock: MapClock;
  readonly source?: MapDataSource;
  readonly scope?: WorldSignalScope;
  readonly config?: Partial<MapProjectionConfig>;
}

interface GeometryBounds2D {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}

const THREAT_PRIORITY_SCORE: Readonly<Record<ThreatPriority, number>> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

function finiteKey(value: number): number {
  return value === 0 ? 0 : value;
}

function finiteNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function finiteOrUndefined(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

function nonNegativeFinite(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function positiveFinite(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function sanitizeConfig(input: Partial<MapProjectionConfig> | undefined): MapProjectionConfig {
  const defaults = DEFAULT_MAP_PROJECTION_CONFIG;
  if (input === undefined) return defaults;
  return {
    defaultViewRadius: positiveFinite(input.defaultViewRadius, defaults.defaultViewRadius),
    defaultPadding: nonNegativeFinite(input.defaultPadding, defaults.defaultPadding),
    maxHotspots: clampInteger(input.maxHotspots, defaults.maxHotspots, 0, MAP_MAX_HOTSPOTS),
    nearbyRadius: nonNegativeFinite(input.nearbyRadius, defaults.nearbyRadius),
    maxNearby: clampInteger(input.maxNearby, defaults.maxNearby, 0, 100),
    maxTerrainCells: clampInteger(input.maxTerrainCells, defaults.maxTerrainCells, 1, 200_000),
    maxCoverageCells: clampInteger(input.maxCoverageCells, defaults.maxCoverageCells, 1, 200_000),
  };
}

function sanitizeVec2(value: Vec2 | undefined): Vec2 | undefined {
  if (value === undefined || !Number.isFinite(value.x) || !Number.isFinite(value.z)) return undefined;
  return { x: finiteKey(value.x), z: finiteKey(value.z) };
}

function isFinitePosition(value: Vec3 | undefined): value is Vec3 {
  return value !== undefined
    && Number.isFinite(value.x)
    && Number.isFinite(value.y)
    && Number.isFinite(value.z);
}

function sanitizePolygon(polygon: readonly Vec2[] | undefined): readonly Vec2[] | undefined {
  if (polygon === undefined) return undefined;
  const points: Vec2[] = [];
  for (const point of polygon) {
    if (Number.isFinite(point.x) && Number.isFinite(point.z)) {
      points.push({ x: finiteKey(point.x), z: finiteKey(point.z) });
    }
  }
  return points.length > 0 ? points : undefined;
}

/** 2D footprint used for view culling and filters. */
function footprintBounds(
  hotspot: Pick<MapHotspot, 'bounds' | 'polygon' | 'position'>,
): GeometryBounds2D | null {
  if (hotspot.bounds !== undefined) {
    const bounds = normalizeBounds3D(hotspot.bounds);
    if (bounds !== null) {
      return { minX: bounds.min.x, minZ: bounds.min.z, maxX: bounds.max.x, maxZ: bounds.max.z };
    }
  }
  if (hotspot.polygon !== undefined && hotspot.polygon.length > 0) {
    let minX = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;
    let found = false;
    for (const point of hotspot.polygon) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.z)) continue;
      found = true;
      if (point.x < minX) minX = point.x;
      if (point.x > maxX) maxX = point.x;
      if (point.z < minZ) minZ = point.z;
      if (point.z > maxZ) maxZ = point.z;
    }
    if (found) return { minX, minZ, maxX, maxZ };
  }
  if (isFinitePosition(hotspot.position)) {
    return {
      minX: hotspot.position.x,
      minZ: hotspot.position.z,
      maxX: hotspot.position.x,
      maxZ: hotspot.position.z,
    };
  }
  return null;
}

function footprintOverlapsView(
  hotspot: Pick<MapHotspot, 'bounds' | 'polygon' | 'position'>,
  view: Bounds3D,
): boolean {
  const box = footprintBounds(hotspot);
  if (box === null) return false;
  return box.minX <= view.max.x && box.maxX >= view.min.x
    && box.minZ <= view.max.z && box.maxZ >= view.min.z;
}

function threatHotspot(threat: ThreatSignal, index: number): MapHotspot {
  const metadata: Record<string, unknown> = { target: threat.target };
  if (threat.relativeTo !== undefined) metadata['relativeTo'] = threat.relativeTo;
  if (threat.detail !== undefined) metadata['detail'] = threat.detail;
  const metadataCopy: Record<string, unknown> = { ...metadata };
  const position = isFinitePosition(threat.position) ? threat.position : undefined;
  return {
    id: threat.id ?? `threat:${threat.kind}:${index}`,
    type: 'threat',
    subtype: threat.kind,
    label: `${threat.priority} ${threat.target.name}`,
    layer: 'threats',
    priority: THREAT_PRIORITY_SCORE[threat.priority],
    confidence: clamp01(threat.confidence),
    source: threat.source,
    observedAt: threat.observedAt,
    ...(position !== undefined ? { position: copyVec3(position) } : {}),
    ...(threat.expiresAt !== undefined ? { expiresAt: threat.expiresAt } : {}),
    ...(Object.keys(metadataCopy).length > 0 ? { metadata: metadataCopy } : {}),
  };
}

function featureToHotspot(feature: PerceivedFeature): MapHotspot | null {
  if (feature.id.trim() === '') return null;
  const bounds = normalizeBounds3D(feature.bounds);
  if (bounds === null) return null;
  const metadata: Record<string, unknown> = {
    sampleCount: feature.sampleCount,
    blockCounts: { ...feature.blockCounts },
    attributes: { ...feature.attributes },
  };
  if (feature.regionId !== undefined) metadata['regionId'] = feature.regionId;
  if (feature.evidence !== undefined) metadata['evidence'] = [...feature.evidence];
  const anchor = isFinitePosition(feature.anchor) ? copyVec3(feature.anchor) : undefined;
  return {
    id: feature.id,
    type: 'feature',
    subtype: feature.kind,
    label: feature.label,
    layer: 'overlay',
    bounds,
    ...(anchor !== undefined ? { position: anchor } : {}),
    confidence: clamp01(feature.confidence),
    metadata,
  };
}

function entityToHotspot(entity: MapLiveEntity): MapHotspot | null {
  if (entity.id.trim() === '' || !isFinitePosition(entity.position)) return null;
  const kind = entity.kind !== undefined && entity.kind.trim() !== '' ? entity.kind.trim() : 'other';
  const label = entity.label.trim() !== '' ? entity.label : entity.id;
  const metadata: Record<string, unknown> = {
    entityId: entity.id,
    ...(entity.yawDeg !== undefined && Number.isFinite(entity.yawDeg) ? { yawDeg: entity.yawDeg } : {}),
    ...(entity.metadata ?? {}),
  };
  const observedAt = finiteOrUndefined(entity.observedAt);
  const expiresAt = finiteOrUndefined(entity.expiresAt);
  return {
    id: `live:${entity.id}`,
    type: 'entity',
    subtype: kind,
    label,
    layer: 'realtime',
    position: copyVec3(entity.position),
    confidence: clamp01(entity.confidence ?? 0.9),
    ...(entity.source !== undefined ? { source: entity.source } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    metadata,
  };
}

interface ProjectedHotspotInput {
  readonly raw: MapHotspot;
  readonly nowMs: number;
}

/** Threats and live entities are realtime layers; every other bucket is persistent map cache. */
function isRealtimeHotspotLayer(layerId: MapHotspotLayerBucket): boolean {
  return layerId === 'threats' || layerId === 'live-entities';
}

function projectHotspot(input: ProjectedHotspotInput): AtlasHotspot | null {
  const { raw, nowMs } = input;
  if (raw.id.trim() === '') return null;
  const layerId = layerBucketOfHotspot(raw);
  // Persistent map-cache hotspots never expire by time: ignore any legacy
  // expiry field and never derive status from `observedAt` age. Realtime
  // threat/live-entity layers keep their own expiry semantics.
  const expiresAt = isRealtimeHotspotLayer(layerId)
    ? finiteOrUndefined(raw.expiresAt)
    : undefined;
  if (expiresAt !== undefined && nowMs >= expiresAt) return null;

  const bounds = raw.bounds === undefined ? null : normalizeBounds3D(raw.bounds);
  const polygon = sanitizePolygon(raw.polygon);
  const position = isFinitePosition(raw.position) ? copyVec3(raw.position) : undefined;

  let center: Vec2;
  if (bounds !== null) {
    center = {
      x: finiteKey((bounds.min.x + bounds.max.x) / 2),
      z: finiteKey((bounds.min.z + bounds.max.z) / 2),
    };
  } else {
    const box = footprintBounds({
      ...(polygon !== undefined ? { polygon } : {}),
      ...(position !== undefined ? { position } : {}),
    });
    if (box === null) return null;
    center = {
      x: finiteKey((box.minX + box.maxX) / 2),
      z: finiteKey((box.minZ + box.maxZ) / 2),
    };
  }

  const observedAt = finiteOrUndefined(raw.observedAt);
  const status: MapHotspotStatus = layerId === 'live-entities' ? 'live' : 'active';
  const priority = finiteOrUndefined(raw.priority);
  const confidence = clamp01(raw.confidence);
  const metadata = raw.metadata === undefined ? undefined : { ...raw.metadata };
  return {
    id: raw.id,
    type: raw.type,
    label: raw.label,
    layer: raw.layer,
    layerId,
    center,
    status,
    confidence,
    ...(raw.subtype !== undefined ? { subtype: raw.subtype } : {}),
    ...(raw.affiliation !== undefined ? { affiliation: raw.affiliation } : {}),
    ...(bounds !== null ? { bounds } : {}),
    ...(position !== undefined ? { position } : {}),
    ...(polygon !== undefined ? { polygon } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(raw.source !== undefined ? { source: raw.source } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(raw.placeId !== undefined ? { placeId: raw.placeId } : {}),
    ...(raw.memoryRef !== undefined ? { memoryRef: raw.memoryRef } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function compareAtlasHotspots(a: AtlasHotspot, b: AtlasHotspot): number {
  const rankDiff = layerRank(a.layerId) - layerRank(b.layerId);
  if (rankDiff !== 0) return rankDiff;
  const priorityDiff = (b.priority ?? 0) - (a.priority ?? 0);
  if (priorityDiff !== 0) return priorityDiff;
  return compareText(a.id, b.id);
}

interface ResolvedTerrain {
  readonly cells: readonly MapResolvedTerrainCell[];
  readonly cellSize: number;
  readonly label: string;
  readonly truncated: boolean;
}

/** Validates untrusted terrain payloads (e.g. restored from storage) into resolved cells. */
function normalizeTerrainInput(raw: unknown, maxCells: number): ResolvedTerrain | null {
  if (!isRecord(raw)) return null;
  const rawCells = raw['cells'];
  if (!isUnknownArray(rawCells)) return null;
  const cellSize = positiveFinite(
    typeof raw['cellSize'] === 'number' ? raw['cellSize'] : undefined,
    1,
  );
  const rawLabel = raw['label'];
  const label = typeof rawLabel === 'string' && rawLabel.trim() !== '' ? rawLabel : 'Terrain';
  const palette: Record<string, string> = {};
  const rawPalette = raw['palette'];
  if (isRecord(rawPalette)) {
    for (const [key, value] of Object.entries(rawPalette)) {
      if (isHexColor(value)) palette[key] = normalizeHexColor(value);
    }
  }
  const cells: MapResolvedTerrainCell[] = [];
  let truncated = false;
  for (const item of rawCells) {
    if (!isRecord(item)) continue;
    const rawX = item['x'];
    const rawZ = item['z'];
    const rawKind = item['kind'];
    if (typeof rawX !== 'number' || !Number.isFinite(rawX)) continue;
    if (typeof rawZ !== 'number' || !Number.isFinite(rawZ)) continue;
    if (typeof rawKind !== 'string' || rawKind.trim() === '') continue;
    if (cells.length >= maxCells) {
      truncated = true;
      break;
    }
    const kind = rawKind.trim();
    const explicitColor = typeof item['color'] === 'string' ? item['color'] : undefined;
    const color = resolveTerrainColor(kind, explicitColor, palette);
    const height = typeof item['height'] === 'number' && Number.isFinite(item['height'])
      ? item['height']
      : undefined;
    const blockName = typeof item['blockName'] === 'string' ? item['blockName'] : undefined;
    const observedAt = typeof item['observedAt'] === 'number' && Number.isFinite(item['observedAt'])
      ? item['observedAt']
      : undefined;
    cells.push({
      x: finiteKey(rawX),
      z: finiteKey(rawZ),
      kind,
      color,
      ...(height !== undefined ? { height } : {}),
      ...(blockName !== undefined ? { blockName } : {}),
      ...(observedAt !== undefined ? { observedAt } : {}),
    });
  }
  return { cells, cellSize, label, truncated };
}

interface ResolvedCoverage {
  readonly cells: readonly MapResolvedCoverageCell[];
  readonly cellSize: number;
  readonly truncated: boolean;
}

/** Validates untrusted coverage payloads into resolved coverage cells. */
function normalizeCoverageInput(raw: unknown, maxCells: number): ResolvedCoverage | null {
  if (!isRecord(raw)) return null;
  const rawCells = raw['cells'];
  if (!isUnknownArray(rawCells)) return null;
  const cellSize = positiveFinite(
    typeof raw['cellSize'] === 'number' ? raw['cellSize'] : undefined,
    1,
  );
  const cells: MapResolvedCoverageCell[] = [];
  let truncated = false;
  for (const item of rawCells) {
    if (!isRecord(item)) continue;
    const rawX = item['x'];
    const rawZ = item['z'];
    if (typeof rawX !== 'number' || !Number.isFinite(rawX)) continue;
    if (typeof rawZ !== 'number' || !Number.isFinite(rawZ)) continue;
    if (cells.length >= maxCells) {
      truncated = true;
      break;
    }
    const explored = typeof item['explored'] === 'boolean' ? item['explored'] : true;
    const observedAt = typeof item['observedAt'] === 'number' && Number.isFinite(item['observedAt'])
      ? item['observedAt']
      : undefined;
    cells.push({
      x: finiteKey(rawX),
      z: finiteKey(rawZ),
      explored,
      ...(observedAt !== undefined ? { observedAt } : {}),
    });
  }
  return { cells, cellSize, truncated };
}

function resolveLayerSelection(
  selectors: readonly MapLayerSelector[] | undefined,
): ReadonlySet<MapLayerBucket> | null {
  if (selectors === undefined) return null;
  const allowed = new Set<MapLayerBucket>();
  for (const selector of selectors) {
    const bucket = normalizeLayerSelector(selector);
    if (bucket !== null) allowed.add(bucket);
  }
  return allowed;
}

function layerAllowed(allowed: ReadonlySet<MapLayerBucket> | null, bucket: MapLayerBucket): boolean {
  return allowed === null || allowed.has(bucket);
}

function computeDataExtent(
  hotspots: readonly AtlasHotspot[],
  terrain?: MapTerrainLayerData,
  coverage?: MapCoverageLayerData,
): Bounds3D | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  const expand = (x1: number, y1: number, z1: number, x2: number, y2: number, z2: number): void => {
    if (x1 < minX) minX = x1;
    if (y1 < minY) minY = y1;
    if (z1 < minZ) minZ = z1;
    if (x2 > maxX) maxX = x2;
    if (y2 > maxY) maxY = y2;
    if (z2 > maxZ) maxZ = z2;
  };
  for (const hotspot of hotspots) {
    if (hotspot.bounds !== undefined) {
      expand(
        hotspot.bounds.min.x, hotspot.bounds.min.y, hotspot.bounds.min.z,
        hotspot.bounds.max.x, hotspot.bounds.max.y, hotspot.bounds.max.z,
      );
    } else {
      const y = hotspot.position?.y ?? 0;
      expand(hotspot.center.x, y, hotspot.center.z, hotspot.center.x, y, hotspot.center.z);
    }
  }
  if (terrain !== undefined) {
    const size = terrain.cellSize;
    for (const cell of terrain.cells) {
      const y = cell.height ?? 0;
      expand(cell.x, y, cell.z, cell.x + size, y, cell.z + size);
    }
  }
  if (coverage !== undefined) {
    const size = coverage.cellSize;
    for (const cell of coverage.cells) {
      expand(cell.x, 0, cell.z, cell.x + size, 0, cell.z + size);
    }
  }
  if (!Number.isFinite(minX)) return null;
  return {
    min: { x: finiteKey(minX), y: finiteKey(minY), z: finiteKey(minZ) },
    max: { x: finiteKey(maxX), y: finiteKey(maxY), z: finiteKey(maxZ) },
  };
}

function cloneTransform(transform: MapPixelTransform): MapPixelTransform {
  return {
    worldOrigin: { ...transform.worldOrigin },
    pixelOrigin: { ...transform.pixelOrigin },
    pixelsPerBlock: transform.pixelsPerBlock,
    ...(transform.rotationDeg !== undefined ? { rotationDeg: transform.rotationDeg } : {}),
  };
}

interface LegendAccumulator {
  readonly layerId: MapHotspotLayerBucket;
  readonly style: MapHotspotStyle;
  readonly hotspotType: MapHotspotType;
  readonly subtype?: string;
  count: number;
}

function buildLegend(
  hotspots: readonly AtlasSceneHotspot[],
  terrain: MapTerrainLayerData | undefined,
  coverage: MapCoverageLayerData | undefined,
): readonly AtlasLegendEntry[] {
  const grouped = new Map<string, LegendAccumulator>();
  for (const hotspot of hotspots) {
    const style = resolveHotspotStyle(hotspot);
    const key = `${hotspot.layerId}|${style.categoryId}`;
    const existing = grouped.get(key);
    if (existing !== undefined) {
      existing.count += 1;
      continue;
    }
    grouped.set(key, {
      layerId: hotspot.layerId,
      style,
      hotspotType: hotspot.type,
      ...(hotspot.subtype !== undefined ? { subtype: hotspot.subtype } : {}),
      count: 1,
    });
  }
  const entries: AtlasLegendEntry[] = [];
  for (const accumulator of grouped.values()) {
    entries.push({
      id: `${accumulator.layerId}:${accumulator.style.categoryId}`,
      label: accumulator.style.label,
      color: accumulator.style.color,
      icon: accumulator.style.icon,
      layerId: accumulator.layerId,
      count: accumulator.count,
      hotspotType: accumulator.hotspotType,
      ...(accumulator.subtype !== undefined ? { subtype: accumulator.subtype } : {}),
    });
  }
  if (terrain !== undefined) {
    const terrainGroups = new Map<string, { color: string; count: number }>();
    for (const cell of terrain.cells) {
      const existing = terrainGroups.get(cell.kind);
      if (existing !== undefined) existing.count += 1;
      else terrainGroups.set(cell.kind, { color: cell.color, count: 1 });
    }
    for (const [kind, info] of terrainGroups) {
      entries.push({
        id: `terrain:${kind}`,
        label: kind,
        color: info.color,
        icon: 'square',
        layerId: 'terrain',
        count: info.count,
      });
    }
  }
  if (coverage !== undefined) {
    if (coverage.exploredCount > 0) {
      entries.push({
        id: 'coverage:explored',
        label: 'Explored',
        color: COVERAGE_EXPLORED_COLOR,
        icon: 'square',
        layerId: 'coverage',
        count: coverage.exploredCount,
      });
    }
    if (coverage.unexploredCount > 0) {
      entries.push({
        id: 'coverage:unexplored',
        label: 'Unexplored',
        color: COVERAGE_UNEXPLORED_COLOR,
        icon: 'square',
        layerId: 'coverage',
        count: coverage.unexploredCount,
      });
    }
  }
  entries.sort((a, b) => {
    const rankDiff = layerRank(a.layerId) - layerRank(b.layerId);
    if (rankDiff !== 0) return rankDiff;
    return compareText(a.id, b.id);
  });
  return entries;
}

interface SnapshotExtras {
  readonly hotspots?: readonly MapHotspot[];
  readonly entities?: readonly MapLiveEntity[];
  readonly features?: readonly PerceivedFeature[];
}

interface DatasetSnapshot {
  readonly nowMs: number;
  readonly hotspots: readonly AtlasHotspot[];
  readonly skipped: number;
  readonly placesById: ReadonlyMap<string, PerceivedPlace>;
  readonly threatsById: ReadonlyMap<string, ThreatSignal>;
  readonly featuresById: ReadonlyMap<string, PerceivedFeature>;
}

function evidenceMemoryRef(item: OwnershipEvidence): string | undefined {
  const detail = item.detail;
  if (detail === undefined) return undefined;
  const ref = detail['memoryRef'];
  return typeof ref === 'string' && ref !== '' ? ref : undefined;
}

function compareTimeline(a: MapTimelineEntry, b: MapTimelineEntry): number {
  if (a.at !== b.at) return b.at - a.at;
  const byKind = compareText(a.kind, b.kind);
  if (byKind !== 0) return byKind;
  return compareText(a.summary, b.summary);
}

function buildTimeline(
  hotspot: AtlasHotspot,
  place: PerceivedPlace | undefined,
  threat: ThreatSignal | undefined,
  evidence: readonly OwnershipEvidence[],
): readonly MapTimelineEntry[] {
  const entries: MapTimelineEntry[] = [];
  if (place !== undefined) {
    if (Number.isFinite(place.firstSeenAt)) {
      entries.push({
        kind: 'first-seen',
        at: place.firstSeenAt,
        summary: `first seen: ${place.label}`,
        ...(place.memoryRef !== undefined ? { memoryRef: place.memoryRef } : {}),
      });
    }
    if (Number.isFinite(place.lastSeenAt)) {
      entries.push({
        kind: 'last-seen',
        at: place.lastSeenAt,
        summary: `last seen: ${place.label}`,
        ...(place.memoryRef !== undefined ? { memoryRef: place.memoryRef } : {}),
      });
    }
  }
  for (const item of evidence) {
    if (!Number.isFinite(item.at)) continue;
    const actionLabel = humanizeToken(item.action);
    const itemMemoryRef = evidenceMemoryRef(item);
    const actorName = item.actorName ?? item.actorRef;
    const summary = [
      actionLabel,
      actorName !== undefined && actorName !== '' ? `by ${actorName}` : undefined,
    ].filter((part): part is string => part !== undefined).join(' ')
      + (item.blockName !== undefined ? ` (${item.blockName})` : '');
    entries.push({
      kind: 'evidence',
      at: item.at,
      summary: summary.trim() === '' ? 'evidence' : summary,
      source: item.source,
      confidence: clamp01(item.confidence),
      ...(item.action !== '' ? { action: item.action } : {}),
      ...(item.actorRef !== undefined ? { actorRef: item.actorRef } : {}),
      ...(item.actorName !== undefined ? { actorName: item.actorName } : {}),
      ...(item.actorRole !== undefined ? { actorRole: item.actorRole } : {}),
      ...(itemMemoryRef !== undefined ? { memoryRef: itemMemoryRef } : {}),
      ...(item.position !== undefined && isFinitePosition(item.position)
        ? { position: copyVec3(item.position) }
        : {}),
      ...(item.detail !== undefined ? { detail: { ...item.detail } } : {}),
    });
  }
  if (threat !== undefined && Number.isFinite(threat.observedAt)) {
    const threatPosition = isFinitePosition(threat.position) ? threat.position : undefined;
    entries.push({
      kind: 'threat',
      at: threat.observedAt,
      summary: `${threat.priority} ${threat.kind}: ${threat.target.name}`,
      source: threat.source,
      confidence: clamp01(threat.confidence),
      action: threat.kind,
      ...(threatPosition !== undefined ? { position: copyVec3(threatPosition) } : {}),
      ...(threat.detail !== undefined ? { detail: { ...threat.detail } } : {}),
    });
  }
  if (place === undefined && threat === undefined && hotspot.observedAt !== undefined) {
    entries.push({
      kind: 'observed',
      at: hotspot.observedAt,
      summary: `observed: ${hotspot.label}`,
      confidence: hotspot.confidence,
      ...(hotspot.source !== undefined ? { source: hotspot.source } : {}),
    });
  }
  entries.sort(compareTimeline);
  return entries;
}

function collectMemoryRefs(
  hotspot: AtlasHotspot,
  place: PerceivedPlace | undefined,
  evidence: readonly OwnershipEvidence[],
): readonly string[] {
  const refs = new Set<string>();
  if (hotspot.memoryRef !== undefined && hotspot.memoryRef !== '') refs.add(hotspot.memoryRef);
  if (place?.memoryRef !== undefined && place.memoryRef !== '') refs.add(place.memoryRef);
  for (const item of evidence) {
    const ref = evidenceMemoryRef(item);
    if (ref !== undefined) refs.add(ref);
  }
  return [...refs].sort(compareText);
}

function nearbyHotspots(
  hotspots: readonly AtlasHotspot[],
  target: AtlasHotspot,
  radius: number,
  limit: number,
): readonly MapNearbyHotspot[] {
  if (limit <= 0) return [];
  const candidates: { hotspot: AtlasHotspot; distance: number }[] = [];
  for (const hotspot of hotspots) {
    if (hotspot.id === target.id) continue;
    const distance = Math.hypot(
      hotspot.center.x - target.center.x,
      hotspot.center.z - target.center.z,
    );
    if (distance > radius) continue;
    candidates.push({ hotspot, distance });
  }
  candidates.sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    return compareText(a.hotspot.id, b.hotspot.id);
  });
  return candidates.slice(0, limit).map(({ hotspot, distance }) => ({
    id: hotspot.id,
    label: hotspot.label,
    type: hotspot.type,
    layerId: hotspot.layerId,
    center: { ...hotspot.center },
    distance: roundTo(distance, 3),
    confidence: hotspot.confidence,
    status: hotspot.status,
  }));
}

function matchesFilter(
  hotspot: AtlasHotspot,
  filter: MapHotspotFilter,
  snapshot: DatasetSnapshot,
): boolean {
  if (filter.ids !== undefined && !filter.ids.includes(hotspot.id)) return false;
  if (filter.layers !== undefined) {
    let matchesLayer = false;
    for (const selector of filter.layers) {
      if (normalizeLayerSelector(selector) === hotspot.layerId) {
        matchesLayer = true;
        break;
      }
    }
    if (!matchesLayer) return false;
  }
  if (filter.types !== undefined && !filter.types.includes(hotspot.type)) return false;
  if (filter.subtypes !== undefined) {
    if (hotspot.subtype === undefined || !filter.subtypes.includes(hotspot.subtype)) return false;
  }
  if (filter.affiliations !== undefined) {
    if (hotspot.affiliation === undefined || !filter.affiliations.includes(hotspot.affiliation)) return false;
  }
  if (filter.statuses !== undefined && !filter.statuses.includes(hotspot.status)) return false;
  if (filter.minConfidence !== undefined && Number.isFinite(filter.minConfidence)
    && hotspot.confidence < filter.minConfidence) return false;
  if (filter.bounds !== undefined) {
    const view = normalizeBounds3D(filter.bounds);
    if (view !== null && !footprintOverlapsView(hotspot, view)) return false;
  }
  const placeId = hotspot.placeId ?? (hotspot.type === 'place' ? hotspot.id : undefined);
  if (filter.placeId !== undefined && placeId !== filter.placeId) return false;
  if (filter.memoryRef !== undefined) {
    const place = placeId === undefined ? undefined : snapshot.placesById.get(placeId);
    if (hotspot.memoryRef !== filter.memoryRef && place?.memoryRef !== filter.memoryRef) return false;
  }
  if (filter.since !== undefined && Number.isFinite(filter.since)) {
    if (hotspot.observedAt === undefined || hotspot.observedAt < filter.since) return false;
  }
  if (filter.text !== undefined && filter.text.trim() !== '') {
    const needle = filter.text.trim().toLowerCase();
    const haystack = [hotspot.id, hotspot.label, hotspot.type, hotspot.subtype ?? '']
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

/**
 * Stateless, deterministic map projection service.
 *
 * All reads happen at call time (so a live `WorldModel` reference yields fresh
 * data); no results are cached and no wall-clock access occurs beyond the
 * injected `clock`.
 */
export class MapService {
  readonly #clock: MapClock;
  readonly #source: MapDataSource;
  readonly #scope: WorldSignalScope | undefined;
  readonly #config: MapProjectionConfig;

  constructor(options: MapServiceOptions) {
    this.#clock = options.clock;
    this.#source = options.source ?? {};
    this.#scope = options.scope;
    this.#config = sanitizeConfig(options.config);
  }

  get scope(): WorldSignalScope | undefined {
    return this.#scope;
  }

  get config(): MapProjectionConfig {
    return this.#config;
  }

  /** Queries hotspots from the current data source, filtered and in canonical order. */
  hotspots(filter: MapHotspotFilter = {}): readonly AtlasHotspot[] {
    const snapshot = this.#snapshot({});
    return snapshot.hotspots.filter((hotspot) => matchesFilter(hotspot, filter, snapshot));
  }

  /** Scene legend (convenience wrapper around `scene(request).legend`). */
  legend(request: MapSceneRequest = {}): readonly AtlasLegendEntry[] {
    return this.scene(request).legend;
  }

  /** Detailed inspection for one hotspot id, or `null` when it is not projected. */
  inspectHotspot(id: string, options: InspectHotspotOptions = {}): MapHotspotDetail | null {
    const snapshot = this.#snapshot({});
    const hotspot = snapshot.hotspots.find((item) => item.id === id);
    if (hotspot === undefined) return null;
    const placeId = hotspot.placeId ?? (hotspot.type === 'place' ? hotspot.id : undefined);
    const place = placeId === undefined
      ? undefined
      : snapshot.placesById.get(placeId) ?? this.#source.getPlace?.(placeId);
    const threat = snapshot.threatsById.get(hotspot.id);
    const feature = snapshot.featuresById.get(hotspot.id);
    const evidence = place?.evidence ?? [];
    const timeline = buildTimeline(hotspot, place, threat, evidence);
    const memoryRefs = collectMemoryRefs(hotspot, place, evidence);
    const nearbyRadius = nonNegativeFinite(options.nearbyRadius, this.#config.nearbyRadius);
    const maxNearby = clampInteger(options.maxNearby, this.#config.maxNearby, 0, 100);
    const nearby = nearbyHotspots(snapshot.hotspots, hotspot, nearbyRadius, maxNearby);
    return {
      ...hotspot,
      layerLabel: mapLayerLabel(hotspot.layerId),
      evidence: [...evidence],
      timeline,
      memoryRefs,
      nearby,
      ...(place !== undefined ? { place } : {}),
      ...(threat !== undefined ? { threat } : {}),
      ...(feature !== undefined ? { feature } : {}),
    };
  }

  /** Builds a complete, render-ready map scene for the requested view and layers. */
  scene(request: MapSceneRequest = {}): AtlasMapScene {
    const extras: SnapshotExtras = {
      ...(request.hotspots !== undefined ? { hotspots: request.hotspots } : {}),
      ...(request.entities !== undefined ? { entities: request.entities } : {}),
      ...(request.features !== undefined ? { features: request.features } : {}),
    };
    const snapshot = this.#snapshot(extras);
    const { nowMs } = snapshot;
    const config = this.#config;
    const allowed = resolveLayerSelection(request.layers);

    const selected = snapshot.hotspots.filter((hotspot) => layerAllowed(allowed, hotspot.layerId));
    const hasExplicitFraming = normalizeBounds3D(request.bounds) !== null
      || request.center !== undefined
      || request.radius !== undefined;
    const rawTerrainForExtent = !hasExplicitFraming && layerAllowed(allowed, 'terrain')
      ? this.#resolveTerrain(request, true, { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } })
      : undefined;
    const rawCoverageForExtent = !hasExplicitFraming && layerAllowed(allowed, 'coverage')
      ? this.#resolveCoverage(request, true, { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } })
      : undefined;
    const dataExtent = computeDataExtent(selected, rawTerrainForExtent, rawCoverageForExtent);
    const padding = nonNegativeFinite(request.padding, config.defaultPadding);
    const bounds = this.#resolveViewBounds(request, dataExtent, padding);

    const layout = createMapLayout({
      bounds,
      ...(request.width !== undefined ? { width: request.width } : {}),
      ...(request.height !== undefined ? { height: request.height } : {}),
      ...(request.zoom !== undefined ? { zoom: request.zoom } : {}),
    });
    const viewBounds = layout.bounds;
    const includeOutside = request.includeOutsideBounds === true;
    const inView = includeOutside
      ? selected
      : selected.filter((hotspot) => footprintOverlapsView(hotspot, viewBounds));
    const maxHotspots = clampInteger(request.maxHotspots, config.maxHotspots, 0, MAP_MAX_HOTSPOTS);
    const hotspotsTruncated = inView.length > maxHotspots;
    const capped = hotspotsTruncated ? inView.slice(0, maxHotspots) : inView;
    const sceneHotspots: AtlasSceneHotspot[] = capped.map((hotspot, index) => ({
      ...hotspot,
      marker: index + 1,
    }));

    const terrain = layerAllowed(allowed, 'terrain')
      ? this.#resolveTerrain(request, includeOutside, viewBounds)
      : undefined;
    const coverage = layerAllowed(allowed, 'coverage')
      ? this.#resolveCoverage(request, includeOutside, viewBounds)
      : undefined;
    const layers = this.#buildLayers(allowed, sceneHotspots, terrain, coverage);

    const pixelWidth = layout.width;
    const pixelHeight = layout.height;
    const hotspotIndex: AtlasHotspotIndexEntry[] = sceneHotspots.map((hotspot) => {
      const style = resolveHotspotStyle(hotspot);
      const pixel = worldToPixel(layout.transform, hotspot.center);
      return {
        marker: hotspot.marker,
        id: hotspot.id,
        type: hotspot.type,
        label: hotspot.label,
        layerId: hotspot.layerId,
        color: style.color,
        center: { ...hotspot.center },
        pixel: { x: pixel.x, y: pixel.y },
        inCanvas: isPixelInCanvas(pixel, pixelWidth, pixelHeight),
        confidence: hotspot.confidence,
        status: hotspot.status,
        ...(hotspot.subtype !== undefined ? { subtype: hotspot.subtype } : {}),
        ...(hotspot.affiliation !== undefined ? { affiliation: hotspot.affiliation } : {}),
      };
    });

    const legend = buildLegend(sceneHotspots, terrain, coverage);
    const truncated = hotspotsTruncated
      || terrain?.truncated === true
      || coverage?.truncated === true;
    const metadata: Record<string, unknown> = {
      source: 'map-service',
      totalHotspots: snapshot.hotspots.length,
      selectedHotspots: selected.length,
      markerCount: sceneHotspots.length,
      skippedHotspots: snapshot.skipped,
      truncated,
      layerIds: layers.map((layer) => layer.id),
      ...(request.layers !== undefined ? { requestedLayers: [...request.layers] } : {}),
    };
    const scene: AtlasMapScene = {
      generatedAt: nowMs,
      bounds: cloneBounds3D(layout.bounds),
      center: { x: layout.transform.worldOrigin.x, z: layout.transform.worldOrigin.z },
      zoom: layout.zoom,
      pixelWidth,
      pixelHeight,
      pixelsPerBlock: layout.pixelsPerBlock,
      transform: cloneTransform(layout.transform),
      layers,
      hotspots: sceneHotspots,
      legend,
      hotspotIndex,
      truncated,
      metadata,
      ...(this.#scope !== undefined ? { scope: this.#scope } : {}),
      ...(terrain !== undefined ? { terrain } : {}),
      ...(coverage !== undefined ? { coverage } : {}),
    };
    return scene;
  }

  #resolveViewBounds(
    request: MapSceneRequest,
    dataExtent: Bounds3D | null,
    padding: number,
  ): Bounds3D {
    const explicit = normalizeBounds3D(request.bounds);
    if (explicit !== null) return explicit;
    const dataCenter: Vec2 | undefined = dataExtent === null
      ? undefined
      : {
        x: finiteKey((dataExtent.min.x + dataExtent.max.x) / 2),
        z: finiteKey((dataExtent.min.z + dataExtent.max.z) / 2),
      };
    if (request.center !== undefined || request.radius !== undefined) {
      const requestedCenter = sanitizeVec2(request.center);
      const center = requestedCenter ?? dataCenter ?? { x: 0, z: 0 };
      const radius = positiveFinite(request.radius, this.#config.defaultViewRadius);
      return {
        min: {
          x: finiteKey(center.x - radius),
          y: dataExtent?.min.y ?? 0,
          z: finiteKey(center.z - radius),
        },
        max: {
          x: finiteKey(center.x + radius),
          y: dataExtent?.max.y ?? 0,
          z: finiteKey(center.z + radius),
        },
      };
    }
    if (dataExtent !== null) {
      return {
        min: {
          x: finiteKey(dataExtent.min.x - padding),
          y: dataExtent.min.y,
          z: finiteKey(dataExtent.min.z - padding),
        },
        max: {
          x: finiteKey(dataExtent.max.x + padding),
          y: dataExtent.max.y,
          z: finiteKey(dataExtent.max.z + padding),
        },
      };
    }
    const radius = this.#config.defaultViewRadius;
    return {
      min: { x: -radius, y: 0, z: -radius },
      max: { x: radius, y: 0, z: radius },
    };
  }

  #resolveTerrain(
    request: MapSceneRequest,
    includeOutside: boolean,
    viewBounds: Bounds3D,
  ): MapTerrainLayerData | undefined {
    const raw = request.terrain ?? this.#source.terrain?.();
    const normalized = normalizeTerrainInput(raw, this.#config.maxTerrainCells);
    if (normalized === null) return undefined;
    const cells = includeOutside || normalized.cells.length === 0
      ? normalized.cells
      : normalized.cells.filter((cell) => cellOverlapsBounds(cell.x, cell.z, normalized.cellSize, viewBounds));
    if (cells.length === 0) return undefined;
    return {
      cells,
      cellSize: normalized.cellSize,
      label: normalized.label,
      truncated: normalized.truncated,
    };
  }

  #resolveCoverage(
    request: MapSceneRequest,
    includeOutside: boolean,
    viewBounds: Bounds3D,
  ): MapCoverageLayerData | undefined {
    const raw = request.coverage ?? this.#source.coverage?.();
    const normalized = normalizeCoverageInput(raw, this.#config.maxCoverageCells);
    if (normalized === null) return undefined;
    const cells = includeOutside || normalized.cells.length === 0
      ? normalized.cells
      : normalized.cells.filter((cell) => cellOverlapsBounds(cell.x, cell.z, normalized.cellSize, viewBounds));
    if (cells.length === 0) return undefined;
    let exploredCount = 0;
    for (const cell of cells) {
      if (cell.explored) exploredCount += 1;
    }
    return {
      cells,
      cellSize: normalized.cellSize,
      exploredCount,
      unexploredCount: cells.length - exploredCount,
      truncated: normalized.truncated,
    };
  }

  #buildLayers(
    allowed: ReadonlySet<MapLayerBucket> | null,
    sceneHotspots: readonly AtlasSceneHotspot[],
    terrain: MapTerrainLayerData | undefined,
    coverage: MapCoverageLayerData | undefined,
  ): readonly AtlasMapLayer[] {
    const layers: AtlasMapLayer[] = [];
    for (const bucket of MAP_LAYER_ORDER) {
      if (!layerAllowed(allowed, bucket)) continue;
      if (bucket === 'terrain') {
        if (terrain !== undefined) {
          layers.push({
            id: 'terrain',
            kind: mapLayerKind('terrain'),
            label: mapLayerLabel('terrain'),
            visible: true,
            hotspots: [],
            style: {
              cellSize: terrain.cellSize,
              cellCount: terrain.cells.length,
              truncated: terrain.truncated,
            },
          });
        }
        continue;
      }
      if (bucket === 'coverage') {
        if (coverage !== undefined) {
          layers.push({
            id: 'coverage',
            kind: mapLayerKind('coverage'),
            label: mapLayerLabel('coverage'),
            visible: true,
            hotspots: [],
            style: {
              cellSize: coverage.cellSize,
              cellCount: coverage.cells.length,
              explored: coverage.exploredCount,
              unexplored: coverage.unexploredCount,
              truncated: coverage.truncated,
            },
          });
        }
        continue;
      }
      const layerHotspots = sceneHotspots.filter((hotspot) => hotspot.layerId === bucket);
      if (layerHotspots.length === 0) continue;
      layers.push({
        id: bucket,
        kind: mapLayerKind(bucket),
        label: mapLayerLabel(bucket),
        visible: true,
        hotspots: layerHotspots,
      });
    }
    return layers;
  }

  #snapshot(extras: SnapshotExtras): DatasetSnapshot {
    const nowMs = finiteNumber(this.#clock.nowMs(), 0);
    const placeList = this.#source.places?.() ?? [];
    const placesById = new Map<string, PerceivedPlace>();
    for (const place of placeList) {
      if (place.id !== '') placesById.set(place.id, place);
    }
    const rawThreats = this.#source.threats?.(nowMs) ?? [];
    const threatList: ThreatSignal[] = [];
    for (const threat of rawThreats) {
      if (threat.expiresAt !== undefined && Number.isFinite(threat.expiresAt) && nowMs >= threat.expiresAt) continue;
      threatList.push(threat);
    }
    const threatsById = new Map<string, ThreatSignal>();
    for (let index = 0; index < threatList.length; index += 1) {
      const threat = threatList[index];
      if (threat === undefined) continue;
      const id = threat.id ?? `threat:${threat.kind}:${index}`;
      if (!threatsById.has(id)) threatsById.set(id, threat);
    }
    const featureList: PerceivedFeature[] = [
      ...(this.#source.features?.() ?? []),
      ...(extras.features ?? []),
    ];
    const featuresById = new Map<string, PerceivedFeature>();
    for (const feature of featureList) {
      if (feature.id !== '' && !featuresById.has(feature.id)) featuresById.set(feature.id, feature);
    }
    const entities: MapLiveEntity[] = [
      ...(this.#source.entities?.() ?? []),
      ...(extras.entities ?? []),
    ];

    let skipped = 0;
    const rawHotspots: MapHotspot[] = [];
    if (this.#source.hotspots !== undefined) {
      rawHotspots.push(...this.#source.hotspots(nowMs));
    } else {
      for (const place of placeList) rawHotspots.push(placeHotspot(place));
      for (let index = 0; index < threatList.length; index += 1) {
        const threat = threatList[index];
        if (threat !== undefined) rawHotspots.push(threatHotspot(threat, index));
      }
    }
    if (extras.hotspots !== undefined) rawHotspots.push(...extras.hotspots);
    for (const feature of featureList) {
      const hotspot = featureToHotspot(feature);
      if (hotspot !== null) rawHotspots.push(hotspot);
      else skipped += 1;
    }
    for (const entity of entities) {
      const hotspot = entityToHotspot(entity);
      if (hotspot !== null) rawHotspots.push(hotspot);
      else skipped += 1;
    }

    const seenIds = new Set<string>();
    const projected: AtlasHotspot[] = [];
    for (const raw of rawHotspots) {
      if (raw.id.trim() === '' || seenIds.has(raw.id)) {
        skipped += 1;
        continue;
      }
      const hotspot = projectHotspot({
        raw,
        nowMs,
      });
      if (hotspot === null) {
        skipped += 1;
        continue;
      }
      seenIds.add(raw.id);
      projected.push(hotspot);
    }
    projected.sort(compareAtlasHotspots);
    return {
      nowMs,
      hotspots: projected,
      skipped,
      placesById,
      threatsById,
      featuresById,
    };
  }
}

/** Factory mirroring other perception module helpers. */
export function createMapService(options: MapServiceOptions): MapService {
  return new MapService(options);
}
