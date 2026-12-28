/**
 * Pure 2D map layout, coordinate-transform and hotspot/terrain styling
 * helpers shared by `MapService` and render adapters.
 *
 * No I/O, no clock access and no Node built-ins live here: every function is
 * deterministic for the same input. Pixel space is a continuous 2D space with
 * the origin at the top-left corner of the canvas; `(0, 0)` is the center of
 * the first pixel and `(width - 1, height - 1)` the center of the last one.
 * World space uses block coordinates `(x, z)` with `+z` pointing "down" (south)
 * in pixel space when the rotation is zero / omitted.
 */
import type {
  Bounds3D,
  MapHotspot,
  MapHotspotType,
  MapLayerId,
  MapTransform,
  Vec2,
  Vec3,
} from './types.ts';

/** Hard pixel limits shared by the scene builder and the PNG renderer. */
export const MAP_MIN_PIXELS = 128;
export const MAP_MAX_PIXELS = 2048;
export const MAP_DEFAULT_PIXELS = 1024;

export const MAP_MIN_ZOOM = 0.01;
export const MAP_MAX_ZOOM = 64;

/** Fallback view used when there is no data and no explicit framing. */
export const DEFAULT_MAP_VIEW_RADIUS = 32;

/** Logical map layers, including buckets the base `MapLayerId` union lacks. */
export type MapLayerBucket =
  | 'terrain'
  | 'coverage'
  | 'places'
  | 'hotspots'
  | 'threats'
  | 'live-entities'
  | 'routes';

export type MapHotspotLayerBucket = Exclude<MapLayerBucket, 'terrain' | 'coverage'>;

/** Layer selectors accepted from callers (canonical names + legacy aliases). */
export type MapLayerSelector = MapLayerBucket | 'overlay' | 'realtime' | 'grid';

/** Continuous pixel-space point (`x` right, `y` down). */
export interface PixelPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Pixel-space origin stored in a `MapTransform` (`x` right, `y` down).
 * `z` is always `0` and only kept so this stays structurally assignable to
 * the base `MapTransform.pixelOrigin: Vec2` contract in `types.ts`.
 */
export interface PixelOrigin extends PixelPoint {
  readonly z: number;
}

/** `MapTransform` with an unambiguous pixel-space `pixelOrigin` (`x`, `y`). */
export interface MapPixelTransform extends MapTransform {
  readonly worldOrigin: Vec2;
  readonly pixelOrigin: PixelOrigin;
  readonly pixelsPerBlock: number;
  readonly rotationDeg?: number;
}

/** Draw order of scene layers (also the legend grouping order). */
export const MAP_LAYER_ORDER: readonly MapLayerBucket[] = [
  'terrain',
  'coverage',
  'places',
  'hotspots',
  'threats',
  'live-entities',
  'routes',
];

/** Draw / marker-numbering order of layers that can own hotspots. */
export const MAP_HOTSPOT_LAYER_ORDER: readonly MapHotspotLayerBucket[] = [
  'places',
  'hotspots',
  'threats',
  'live-entities',
  'routes',
];

const LAYER_RANK: Readonly<Record<MapLayerBucket, number>> = {
  terrain: 0,
  coverage: 1,
  places: 2,
  hotspots: 3,
  threats: 4,
  'live-entities': 5,
  routes: 6,
};

const LAYER_KIND: Readonly<Record<MapLayerBucket, MapLayerId>> = {
  terrain: 'terrain',
  coverage: 'terrain',
  places: 'places',
  hotspots: 'overlay',
  threats: 'threats',
  'live-entities': 'realtime',
  routes: 'routes',
};

const LAYER_LABEL: Readonly<Record<MapLayerBucket, string>> = {
  terrain: 'Terrain',
  coverage: 'Coverage',
  places: 'Places',
  hotspots: 'Hotspots',
  threats: 'Threats',
  'live-entities': 'Live entities',
  routes: 'Routes',
};

/** Colors for the optional coverage layer (opaque hex, also used in legends). */
export const COVERAGE_EXPLORED_COLOR = '#38bdf8';
export const COVERAGE_UNEXPLORED_COLOR = '#0f172a';

/** Generic terrain palette; callers may override per scene via `palette`. */
export const DEFAULT_TERRAIN_PALETTE: Readonly<Record<string, string>> = {
  water: '#1e3a5f',
  ocean: '#1e3a5f',
  river: '#2563eb',
  grass: '#3f7d3a',
  plains: '#4d8f45',
  leaves: '#2f6b34',
  forest: '#2d5a31',
  sand: '#c2b280',
  beach: '#d6c58c',
  stone: '#6b7280',
  rock: '#57606a',
  gravel: '#7b7f87',
  snow: '#dbe7ef',
  ice: '#9cc7dd',
  lava: '#d9480f',
  farmland: '#8a6a3b',
  crop: '#a3b84a',
  wheat: '#c9b458',
  path: '#9c8a6b',
  road: '#8f8a80',
  planks: '#b08555',
  wood: '#8b6b4a',
  building: '#b08968',
  roof: '#8c4a3c',
  default: '#5b6b5a',
};

const TERRAIN_COLOR_HINTS: readonly (readonly [string, string])[] = [
  ['water', '#1e3a5f'],
  ['ocean', '#1e3a5f'],
  ['river', '#2563eb'],
  ['ice', '#9cc7dd'],
  ['snow', '#dbe7ef'],
  ['sand', '#c2b280'],
  ['beach', '#d6c58c'],
  ['lava', '#d9480f'],
  ['grass', '#3f7d3a'],
  ['leaves', '#2f6b34'],
  ['forest', '#2d5a31'],
  ['crop', '#a3b84a'],
  ['wheat', '#c9b458'],
  ['farm', '#8a6a3b'],
  ['path', '#9c8a6b'],
  ['road', '#8f8a80'],
  ['stone', '#6b7280'],
  ['rock', '#57606a'],
  ['plank', '#b08555'],
  ['wood', '#8b6b4a'],
  ['roof', '#8c4a3c'],
];

const TERRAIN_FALLBACK_COLORS: readonly string[] = [
  '#6b7f6a',
  '#7a6f5f',
  '#5f6f7f',
  '#7f6a6f',
  '#6f7f5f',
];

const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_PATTERN.test(value);
}

/** Normalizes `#rgb`, `#rrggbb` or `#rrggbbaa` to lowercase; invalid values pass through trimmed. */
export function normalizeHexColor(value: string): string {
  const trimmed = value.trim();
  if (!HEX_COLOR_PATTERN.test(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  if (lower.length === 4) {
    const r = lower.charAt(1);
    const g = lower.charAt(2);
    const b = lower.charAt(3);
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return lower;
}

function finiteOrUndefined(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

function finiteKey(value: number): number {
  return value === 0 ? 0 : value;
}

export function clampPixelSize(value: number, fallback: number): number {
  const safeFallback = Math.round(Math.min(MAP_MAX_PIXELS, Math.max(MAP_MIN_PIXELS, fallback)));
  if (!Number.isFinite(value)) return safeFallback;
  const rounded = Math.round(value);
  if (rounded < MAP_MIN_PIXELS) return MAP_MIN_PIXELS;
  if (rounded > MAP_MAX_PIXELS) return MAP_MAX_PIXELS;
  return rounded;
}

export function resolveZoom(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 1;
  if (value < MAP_MIN_ZOOM) return MAP_MIN_ZOOM;
  if (value > MAP_MAX_ZOOM) return MAP_MAX_ZOOM;
  return value;
}

/** Copies and orders bounds; returns `null` when any coordinate is not finite. */
export function normalizeBounds3D(bounds: Bounds3D | null | undefined): Bounds3D | null {
  if (bounds === null || bounds === undefined) return null;
  const { min, max } = bounds;
  const values = [min.x, min.y, min.z, max.x, max.y, max.z];
  if (!values.every((value) => Number.isFinite(value))) return null;
  return {
    min: {
      x: Math.min(min.x, max.x),
      y: Math.min(min.y, max.y),
      z: Math.min(min.z, max.z),
    },
    max: {
      x: Math.max(min.x, max.x),
      y: Math.max(min.y, max.y),
      z: Math.max(min.z, max.z),
    },
  };
}

export function cloneBounds3D(bounds: Bounds3D): Bounds3D {
  return { min: { ...bounds.min }, max: { ...bounds.max } };
}

export function cloneVec2(vector: Vec2): Vec2 {
  return { x: finiteKey(vector.x), z: finiteKey(vector.z) };
}

/** Inclusive x/z overlap test used for view culling. */
export function boundsOverlap2D(a: Bounds3D, b: Bounds3D): boolean {
  return a.min.x <= b.max.x && a.max.x >= b.min.x
    && a.min.z <= b.max.z && a.max.z >= b.min.z;
}

/** True when a world-space cell `[x, x+size) × [z, z+size)` overlaps the view. */
export function cellOverlapsBounds(
  cellX: number,
  cellZ: number,
  cellSize: number,
  bounds: Bounds3D,
): boolean {
  return cellX <= bounds.max.x && cellX + cellSize >= bounds.min.x
    && cellZ <= bounds.max.z && cellZ + cellSize >= bounds.min.z;
}

export function layerRank(bucket: MapLayerBucket): number {
  return LAYER_RANK[bucket];
}

export function mapLayerKind(bucket: MapLayerBucket): MapLayerId {
  return LAYER_KIND[bucket];
}

export function mapLayerLabel(bucket: MapLayerBucket): string {
  return LAYER_LABEL[bucket];
}

/** Resolves aliases (`overlay` → hotspots, `realtime` → live-entities); `grid` has no content bucket. */
export function normalizeLayerSelector(selector: MapLayerSelector): MapLayerBucket | null {
  switch (selector) {
    case 'overlay':
      return 'hotspots';
    case 'realtime':
      return 'live-entities';
    case 'grid':
      return null;
    default:
      return selector;
  }
}

/** Assigns a hotspot to the layer bucket that owns it in scenes and rendering. */
export function layerBucketOfHotspot(hotspot: Pick<MapHotspot, 'layer' | 'type'>): MapHotspotLayerBucket {
  switch (hotspot.layer) {
    case 'places':
      return 'places';
    case 'threats':
      return 'threats';
    case 'realtime':
      return 'live-entities';
    case 'routes':
      return 'routes';
    case 'terrain':
    case 'grid':
    case 'overlay':
      return 'hotspots';
    default:
      return hotspot.type === 'place' ? 'places' : hotspot.type === 'threat' ? 'threats' : 'hotspots';
  }
}

/** Icon / marker shape family; also persisted in legend entries. */
export type MapMarkerIcon = 'square' | 'diamond' | 'circle' | 'triangle' | 'cross' | 'flag';

export interface MapHotspotStyle {
  /** Stable category key `${type}:${subtype ?? '_'}`. */
  readonly categoryId: string;
  readonly label: string;
  readonly color: string;
  readonly icon: MapMarkerIcon;
}

const TYPE_DEFAULT_COLORS: Readonly<Record<MapHotspotType, string>> = {
  place: '#f59e0b',
  feature: '#22c55e',
  threat: '#ef4444',
  entity: '#38bdf8',
  hazard: '#f97316',
  route: '#0ea5e9',
  marker: '#eab308',
  other: '#94a3b8',
};

const SUBTYPE_COLORS: Readonly<Record<string, string>> = {
  'place:home': '#f59e0b',
  'place:farm': '#84cc16',
  'place:building': '#d97706',
  'place:storage': '#a78bfa',
  'place:mine': '#f59e0b',
  'place:village': '#2dd4bf',
  'place:workstation_cluster': '#3b82f6',
  'place:owner_dwell': '#f472b6',
  'place:landmark': '#a3e635',
  'place:other': '#94a3b8',
  'place:zone:public_building': '#10b981',
  'place:zone:player_build': '#f43f5e',
  'place:zone:mine': '#f59e0b',
  'place:zone:base': '#0ea5e9',
  'place:zone:farm': '#84cc16',
  'place:zone:protected': '#a855f7',
  'feature:tree': '#22c55e',
  'feature:forest': '#16a34a',
  'feature:crop_field': '#a3e635',
  'feature:workstation_cluster': '#3b82f6',
  'feature:building': '#d97706',
  'feature:village': '#2dd4bf',
  'feature:other': '#94a3b8',
  'entity:self': '#22d3ee',
  'entity:owner': '#f472b6',
  'entity:player': '#60a5fa',
  'entity:hostile': '#dc2626',
  'entity:passive': '#4ade80',
  'entity:other': '#e5e7eb',
  'threat:hostile-entity': '#ef4444',
  'threat:hazard-block': '#f97316',
  'threat:owner-attacked': '#e11d48',
  'threat:hazard': '#f97316',
  'hazard:hazard-block': '#f97316',
  'route:path': '#0ea5e9',
  'route:default': '#0ea5e9',
  'marker:default': '#eab308',
};

/** `hostile-entity` → `Hostile entity`; empty input yields an empty string. */
export function humanizeToken(value: string): string {
  const spaced = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-\s]+/g, ' ')
    .trim();
  if (spaced === '') return '';
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function markerIconForType(type: MapHotspotType): MapMarkerIcon {
  switch (type) {
    case 'threat':
      return 'diamond';
    case 'entity':
      return 'circle';
    case 'hazard':
      return 'triangle';
    case 'route':
    case 'marker':
      return 'flag';
    case 'place':
    case 'feature':
    case 'other':
      return 'square';
    default:
      return 'square';
  }
}

/** Deterministic color/label/shape for a hotspot; legends and renderers share it. */
export function resolveHotspotStyle(hotspot: Pick<MapHotspot, 'type' | 'subtype'>): MapHotspotStyle {
  const subtype = hotspot.subtype !== undefined && hotspot.subtype.trim() !== ''
    ? hotspot.subtype.trim()
    : undefined;
  const categoryId = `${hotspot.type}:${subtype ?? '_'}`;
  const subtypeColor = subtype === undefined ? undefined : SUBTYPE_COLORS[`${hotspot.type}:${subtype}`];
  const color = subtypeColor ?? TYPE_DEFAULT_COLORS[hotspot.type];
  const label = humanizeToken(subtype ?? hotspot.type) || humanizeToken(hotspot.type) || 'Other';
  return { categoryId, label, color, icon: markerIconForType(hotspot.type) };
}

function hashText(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Resolves a terrain cell color: explicit hex cell color, then palette /
 * default palette lookup, then generic keyword hints, then a deterministic
 * fallback color derived from the kind text.
 */
export function resolveTerrainColor(
  kind: string,
  explicitColor?: string,
  palette?: Readonly<Record<string, string>>,
): string {
  if (isHexColor(explicitColor)) return normalizeHexColor(explicitColor);
  const rawKey = kind.trim();
  const key = rawKey.toLowerCase();
  const paletteCandidates = [
    rawKey,
    key,
  ];
  if (palette !== undefined) {
    for (const candidate of paletteCandidates) {
      const value = palette[candidate];
      if (isHexColor(value)) return normalizeHexColor(value);
    }
  }
  for (const candidate of paletteCandidates) {
    const value = DEFAULT_TERRAIN_PALETTE[candidate];
    if (value !== undefined) return value;
  }
  for (const [hint, color] of TERRAIN_COLOR_HINTS) {
    if (key.includes(hint)) return color;
  }
  const fallbackIndex = hashText(key) % TERRAIN_FALLBACK_COLORS.length;
  return TERRAIN_FALLBACK_COLORS[fallbackIndex] ?? DEFAULT_TERRAIN_PALETTE['default'] ?? '#5b6b5a';
}

export interface MapLayoutInput {
  readonly bounds: Bounds3D;
  readonly width?: number;
  readonly height?: number;
  readonly zoom?: number;
}

export interface MapLayout {
  readonly bounds: Bounds3D;
  readonly width: number;
  readonly height: number;
  readonly zoom: number;
  readonly pixelsPerBlock: number;
  readonly transform: MapPixelTransform;
}

/**
 * Fits `bounds` into a pixel canvas and derives the world↔pixel transform.
 *
 * - Both `width` and `height`: used as-is (clamped to 128..2048); bounds are
 *   contained with letterboxing via `min(width / worldWidth, height / worldDepth)`.
 * - Only one dimension: clamped, the other is derived from the world aspect.
 * - Neither: the longer world axis maps to 1024 px (other axis clamped).
 * - `zoom` multiplies `pixelsPerBlock` around the canvas/world center and is
 *   clamped to 0.01..64 (non-finite / non-positive values become 1).
 */
export function createMapLayout(input: MapLayoutInput): MapLayout {
  const bounds = normalizeBounds3D(input.bounds) ?? {
    min: { x: -DEFAULT_MAP_VIEW_RADIUS, y: 0, z: -DEFAULT_MAP_VIEW_RADIUS },
    max: { x: DEFAULT_MAP_VIEW_RADIUS, y: 0, z: DEFAULT_MAP_VIEW_RADIUS },
  };
  const worldWidth = Math.max(bounds.max.x - bounds.min.x, 1);
  const worldDepth = Math.max(bounds.max.z - bounds.min.z, 1);
  const zoom = resolveZoom(input.zoom);
  const rawWidth = finiteOrUndefined(input.width);
  const rawHeight = finiteOrUndefined(input.height);

  let width: number;
  let height: number;
  if (rawWidth !== undefined && rawHeight !== undefined) {
    width = clampPixelSize(rawWidth, MAP_DEFAULT_PIXELS);
    height = clampPixelSize(rawHeight, MAP_DEFAULT_PIXELS);
  } else if (rawWidth !== undefined) {
    width = clampPixelSize(rawWidth, MAP_DEFAULT_PIXELS);
    height = clampPixelSize(Math.round((width * worldDepth) / worldWidth), MAP_DEFAULT_PIXELS);
  } else if (rawHeight !== undefined) {
    height = clampPixelSize(rawHeight, MAP_DEFAULT_PIXELS);
    width = clampPixelSize(Math.round((height * worldWidth) / worldDepth), MAP_DEFAULT_PIXELS);
  } else if (worldWidth >= worldDepth) {
    width = MAP_DEFAULT_PIXELS;
    height = clampPixelSize(Math.round((width * worldDepth) / worldWidth), MAP_DEFAULT_PIXELS);
  } else {
    height = MAP_DEFAULT_PIXELS;
    width = clampPixelSize(Math.round((height * worldWidth) / worldDepth), MAP_DEFAULT_PIXELS);
  }

  const fitScale = Math.min(width / worldWidth, height / worldDepth);
  const pixelsPerBlock = fitScale * zoom;
  const worldOrigin: Vec2 = {
    x: finiteKey((bounds.min.x + bounds.max.x) / 2),
    z: finiteKey((bounds.min.z + bounds.max.z) / 2),
  };
  const pixelOrigin: PixelOrigin = { x: width / 2, y: height / 2, z: 0 };
  return {
    bounds,
    width,
    height,
    zoom,
    pixelsPerBlock,
    transform: { worldOrigin, pixelOrigin, pixelsPerBlock },
  };
}

/**
 * Reads pixel-space `(x, y)` from a transform origin. Accepts both the
 * `PixelOrigin` emitted by `createMapLayout` (`x`/`y`, with `z: 0`) and a
 * hand-authored `MapTransform` whose `Vec2` origin encodes pixel `y` in `z`.
 */
export function pixelOriginPoint(origin: Vec2): PixelPoint {
  if ('y' in origin && typeof origin.y === 'number' && Number.isFinite(origin.y)) {
    return { x: origin.x, y: origin.y };
  }
  return { x: origin.x, y: origin.z };
}

/** Copies any base `MapTransform` into the canonical pixel-origin shape. */
export function toMapPixelTransform(transform: MapTransform): MapPixelTransform {
  const origin = pixelOriginPoint(transform.pixelOrigin);
  return {
    worldOrigin: { x: transform.worldOrigin.x, z: transform.worldOrigin.z },
    pixelOrigin: { x: origin.x, y: origin.y, z: 0 },
    pixelsPerBlock: transform.pixelsPerBlock,
    ...(transform.rotationDeg !== undefined ? { rotationDeg: transform.rotationDeg } : {}),
  };
}

/**
 * World (x, z) → pixel (x, y). `rotationDeg` rotates the world axes around
 * `worldOrigin` before scaling; omitted / zero means north (`-z`) is up.
 */
export function worldToPixel(transform: MapTransform, world: Vec2): PixelPoint {
  const origin = pixelOriginPoint(transform.pixelOrigin);
  const radians = ((transform.rotationDeg ?? 0) * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const dx = world.x - transform.worldOrigin.x;
  const dz = world.z - transform.worldOrigin.z;
  const rotatedX = dx * cos - dz * sin;
  const rotatedZ = dx * sin + dz * cos;
  const scale = transform.pixelsPerBlock;
  return {
    x: finiteKey(origin.x + rotatedX * scale),
    y: finiteKey(origin.y + rotatedZ * scale),
  };
}

/** Inverse of `worldToPixel`. */
export function pixelToWorld(transform: MapTransform, pixel: PixelPoint): Vec2 {
  const origin = pixelOriginPoint(transform.pixelOrigin);
  const radians = ((transform.rotationDeg ?? 0) * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const scale = transform.pixelsPerBlock;
  const rx = (pixel.x - origin.x) / scale;
  const rz = (pixel.y - origin.y) / scale;
  return {
    x: finiteKey(transform.worldOrigin.x + rx * cos + rz * sin),
    z: finiteKey(transform.worldOrigin.z - rx * sin + rz * cos),
  };
}

/** Convenience wrapper accepting a 3D world position (only x/z are mapped). */
export function worldPositionToPixel(transform: MapTransform, position: Vec3): PixelPoint {
  return worldToPixel(transform, { x: position.x, z: position.z });
}

/** True when the continuous pixel position falls inside the canvas. */
export function isPixelInCanvas(pixel: PixelPoint, width: number, height: number): boolean {
  return Number.isFinite(pixel.x) && Number.isFinite(pixel.y)
    && pixel.x >= 0 && pixel.x < width
    && pixel.y >= 0 && pixel.y < height;
}

/** Clamps a continuous pixel coordinate into the integer pixel index range. */
export function clampPixelIndex(value: number, size: number): number {
  if (!Number.isFinite(value)) return 0;
  const maxIndex = Math.max(0, size - 1);
  const floored = Math.floor(value);
  if (floored < 0) return 0;
  if (floored > maxIndex) return maxIndex;
  return floored;
}
