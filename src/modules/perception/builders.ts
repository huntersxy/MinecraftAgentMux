/**
 * Small pure constructors for context packets and map scenes. They provide
 * sensible defaults for later ContextBroker/MapService implementations without
 * performing any rendering, I/O or time lookup.
 */
import { unionBounds } from './geometry.ts';
import type {
  Bounds3D,
  ContextAudience,
  ContextBudget,
  ContextItem,
  ContextPacket,
  MapHotspot,
  MapLayer,
  MapLayerId,
  MapLegendEntry,
  MapScene,
  MapTransform,
  Vec2,
  WorldSignalScope,
} from './types.ts';

export interface CreateContextPacketInput {
  readonly audience: ContextAudience;
  readonly generatedAt: number;
  readonly scope?: WorldSignalScope;
  readonly items?: readonly ContextItem[];
  readonly truncated?: boolean;
  readonly budget?: ContextBudget;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export function createContextPacket(input: CreateContextPacketInput): ContextPacket {
  const items = input.items === undefined ? [] : [...input.items];
  const truncated = input.truncated ?? input.budget?.truncated ?? false;
  return {
    audience: input.audience,
    generatedAt: input.generatedAt,
    items,
    truncated,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.budget !== undefined ? { budget: input.budget } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

export interface CreateMapSceneInput {
  readonly generatedAt: number;
  readonly hotspots?: readonly MapHotspot[];
  readonly layers?: readonly MapLayer[];
  readonly bounds?: Bounds3D | null;
  readonly center?: Vec2;
  readonly zoom?: number;
  readonly legend?: readonly MapLegendEntry[];
  readonly transform?: MapTransform;
  readonly truncated?: boolean;
  readonly scope?: WorldSignalScope;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

const LAYER_ORDER: readonly MapLayerId[] = [
  'terrain',
  'places',
  'threats',
  'routes',
  'realtime',
  'overlay',
  'grid',
];

const LAYER_LABELS: Readonly<Record<MapLayerId, string>> = {
  terrain: 'Terrain',
  places: 'Places',
  threats: 'Threats',
  routes: 'Routes',
  realtime: 'Realtime',
  grid: 'Grid',
  overlay: 'Overlay',
};

function layersFromHotspots(hotspots: readonly MapHotspot[]): readonly MapLayer[] {
  const grouped = new Map<MapLayerId, MapHotspot[]>();
  for (const hotspot of hotspots) {
    const list = grouped.get(hotspot.layer);
    if (list !== undefined) list.push(hotspot);
    else grouped.set(hotspot.layer, [hotspot]);
  }
  const layers: MapLayer[] = [];
  for (const id of LAYER_ORDER) {
    const items = grouped.get(id);
    if (items !== undefined && items.length > 0) {
      layers.push({ id, kind: id, label: LAYER_LABELS[id], visible: true, hotspots: items });
    }
  }
  return layers;
}

function boundsFromHotspots(hotspots: readonly MapHotspot[]): Bounds3D | null {
  let bounds: Bounds3D | null = null;
  for (const hotspot of hotspots) {
    let candidate = hotspot.bounds;
    if (candidate === undefined && hotspot.position !== undefined) {
      candidate = { min: hotspot.position, max: hotspot.position };
    }
    if (candidate === undefined) continue;
    bounds = bounds === null
      ? { min: { ...candidate.min }, max: { ...candidate.max } }
      : unionBounds(bounds, candidate);
  }
  return bounds;
}

/** Builds a `MapScene`; omitted layers/bounds/center are derived from hotspots. */
export function createMapScene(input: CreateMapSceneInput): MapScene {
  const hotspots = input.hotspots === undefined ? [] : [...input.hotspots];
  const bounds = input.bounds === undefined ? boundsFromHotspots(hotspots) : input.bounds;
  const defaultCenter: Vec2 = bounds === null
    ? { x: 0, z: 0 }
    : { x: (bounds.min.x + bounds.max.x) / 2, z: (bounds.min.z + bounds.max.z) / 2 };
  const center = input.center ?? defaultCenter;
  return {
    generatedAt: input.generatedAt,
    bounds,
    center: { x: center.x, z: center.z },
    zoom: input.zoom ?? 1,
    layers: input.layers === undefined ? layersFromHotspots(hotspots) : [...input.layers],
    hotspots,
    legend: input.legend === undefined ? [] : [...input.legend],
    ...(input.transform !== undefined ? { transform: input.transform } : {}),
    ...(input.truncated !== undefined ? { truncated: input.truncated } : {}),
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}
