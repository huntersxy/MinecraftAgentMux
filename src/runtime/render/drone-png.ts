/** Compatibility adapter for live / recorded drone frames into RTS volume views. */
import { renderRtsPng, type RenderRtsOptions, type RtsSceneData } from './rts-renderer.ts';

export interface DroneEntity {
  readonly id?: number | null;
  readonly name: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yawDeg?: number;
  readonly isHostile?: boolean;
  readonly isPlayer?: boolean;
}

export interface DroneSelf {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yawDeg: number;
  readonly pitchDeg: number;
  readonly health: number | null;
  readonly food: number | null;
  readonly inWater?: boolean;
  readonly heldItem?: string | null;
}

export interface DroneVoxelSnapshot {
  readonly capturedAt: number;
  readonly dimension: string;
  readonly origin: { readonly x: number; readonly y: number; readonly z: number };
  readonly radius: number;
  readonly yMin: number;
  readonly yMax: number;
  readonly timeOfDay: number | null;
  readonly isDay: boolean | null;
  readonly isRaining?: boolean;
  readonly self: DroneSelf;
  readonly entities: readonly DroneEntity[];
  readonly palette: readonly string[];
  /** Each entry is `[x, y, z, paletteIndex]`. */
  readonly voxels: readonly (readonly [number, number, number, number])[];
  readonly label?: string;
  readonly lastDamage?: unknown;
  readonly lastDeath?: unknown;
  readonly actionBar?: string | null;
}

export type DroneRenderMode = 'single' | 'quad';

export interface RenderDroneOptions {
  readonly mode?: DroneRenderMode;
  readonly sourceMode?: 'live' | 'cached';
  readonly width?: number;
  readonly height?: number;
  /** Orbit yaw in degrees (0 = camera south looking north, 45 = SE looking NW). */
  readonly yaw?: number;
  /** Pitch in degrees (0 = horizontal, 90 = top-down). */
  readonly pitch?: number;
  /** Scale in pixels per block (auto-fitted from snapshot radius when omitted). */
  readonly zoom?: number;
  /** Optional horizontal cutaway Y (voxels strictly above this Y are hidden). */
  readonly cutawayY?: number | null;
  /** Override camera focus point (defaults to snapshot.origin). */
  readonly center?: { readonly x: number; readonly y: number; readonly z: number };
  /** Optional HUD label override. */
  readonly label?: string;
}

export interface RenderDroneResult {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly mode: DroneRenderMode;
  readonly renderedVoxels: number;
}


export function droneScene(snapshot: DroneVoxelSnapshot, dataSource: 'live' | 'cached' = 'live'): RtsSceneData {
  const { origin, radius, yMin, yMax } = snapshot;
  return {
    dimension: snapshot.dimension,
    bounds: { min: { x: origin.x - radius, y: yMin, z: origin.z - radius },
      max: { x: origin.x + radius, y: yMax, z: origin.z + radius } },
    center: origin,
    palette: snapshot.palette.map((name) => ({ name })),
    voxels: snapshot.voxels,
    entities: snapshot.entities
      .filter((entity) => Math.abs(entity.x - origin.x) <= radius + 0.5
        && Math.abs(entity.z - origin.z) <= radius + 0.5 && entity.y >= yMin - 0.5)
      .map((entity) => ({ ...entity, observedAt: snapshot.capturedAt, live: dataSource === 'live' })),
    self: snapshot.self,
    dataSource, liveChunks: 0, cachedChunks: 0, missingChunks: 0,
    timeOfDay: snapshot.timeOfDay,
  };
}
/** Original drone zoom is absolute pixels/block, not RTS zoom multiplier. */
export function legacyDroneScale(radius: number, width: number, height: number, mode: DroneRenderMode): number {
  const w = Math.max(256, Math.min(1920, Math.round(width)));
  const h = Math.max(192, Math.min(1440, Math.round(height)));
  const span = Math.max(8, radius * 2 + 1);
  return mode === 'quad'
    ? Math.min(Math.floor(w / 2), Math.floor((h - 26) / 2)) / (span * 1.18)
    : Math.min(w, h - 26) / (span * 1.15);
}

export function droneHud(snapshot: DroneVoxelSnapshot): string {
  const damage = snapshot.lastDamage;
  const dmg = typeof damage === 'object' && damage !== null ? damage as Record<string, unknown> : null;
  const attacker = typeof dmg?.['attacker'] === 'object' && dmg['attacker'] !== null
    ? dmg['attacker'] as Record<string, unknown> : null;
  const hit = typeof attacker?.['name'] === 'string' ? attacker['name']
    : typeof dmg?.['damageType'] === 'string' ? dmg['damageType'] : '';
  return `HP ${String(snapshot.self.health ?? '?')} FD ${String(snapshot.self.food ?? '?')} T ${String(snapshot.timeOfDay ?? '?')} THREAT ${String(snapshot.entities.filter((e) => e.isHostile).length)}${hit ? ` HIT:${hit.slice(0, 14)}` : ''}`;
}

export function renderDronePng(
  snapshot: DroneVoxelSnapshot,
  options: RenderDroneOptions = {},
): RenderDroneResult {
  const mode = options.mode === 'quad' ? 'quad' : 'single';
  const width = options.width ?? (mode === 'quad' ? 1024 : 800);
  const height = options.height ?? (mode === 'quad' ? 768 : 600);
  const cut = options.cutawayY !== undefined ? options.cutawayY : Math.floor(snapshot.self.y) + 1;
  const render: RenderRtsOptions = {
    width, height,
    center: options.center ?? snapshot.origin,
    yaw: options.yaw ?? 45, pitch: options.pitch ?? 32,
    pixelsPerBlock: options.zoom !== undefined && Number.isFinite(options.zoom) && options.zoom > 0
      ? options.zoom : legacyDroneScale(snapshot.radius, width, height, mode),
    ...(mode === 'quad' ? { preset: 'diagnostic_quad', cutawayY: cut } : { cutawayY: options.cutawayY ?? null }),
    useTextures: false, background: 'dark',
    lighting: snapshot.isDay === false ? 'night' : 'day',
    title: options.label ?? snapshot.label ?? 'LIVE',
    hudDetail: droneHud(snapshot),
  };
  const result = renderRtsPng(droneScene(snapshot, options.sourceMode), render);
  return { png: result.png, width: result.width, height: result.height, mode, renderedVoxels: result.renderedVoxels };
}
