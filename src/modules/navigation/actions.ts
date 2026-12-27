/**
 * Pure navigation action specifications and crop metadata.
 * TypeScript migration of the pure parts of `core/navigation-actions.js`.
 *
 * The farm loop (`runFarm`) is intentionally not part of this planning layer:
 * it orchestrates navigation controls, world reads and timing through an
 * executor port and will be wired in with the navigation executor.
 */
import { blockNameOf, stripMinecraftNamespace } from '../knowledge/index.ts';
import { clampInt, readField } from './internal.ts';

export interface TunnelCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface TunnelState {
  readonly position: TunnelCell;
  readonly yawDeg?: number | null;
}

export interface TunnelArgs {
  readonly direction?: string | null;
  readonly height?: unknown;
  readonly width?: unknown;
  readonly depth?: unknown;
  readonly timeoutMs?: number | null;
  readonly waitMs?: number | null;
  readonly allowPlace?: boolean | null;
  readonly allowBreak?: boolean | null;
  readonly collect?: boolean | null;
}

export interface TunnelSpec {
  readonly from: TunnelCell;
  readonly to: TunnelCell;
  readonly all: true;
  readonly max: number;
  readonly timeoutMs: number | null | undefined;
  readonly waitMs: number | null | undefined;
  readonly allowPlace: boolean | null | undefined;
  readonly allowBreak: boolean | null | undefined;
  readonly collect: boolean | null | undefined;
}

/** Direction order matches the legacy `Object.values(directions)` fallback order. */
export const TUNNEL_DIRECTIONS: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  south: [0, 1] as const,
  west: [-1, 0] as const,
  north: [0, -1] as const,
  east: [1, 0] as const,
});

const TUNNEL_FACING_ORDER: readonly (readonly [number, number])[] = Object.freeze(
  Object.values(TUNNEL_DIRECTIONS),
);

const DEFAULT_DIRECTION: readonly [number, number] = [0, 1];

/**
 * Convert a player position + view yaw and tunnel dimensions into the
 * coordinate box consumed by the mining task (`from`/`to`/`all`/`max`).
 */
export function tunnelSpec(state: TunnelState, args: TunnelArgs): TunnelSpec {
  const { x, y, z } = state.position;
  const rawYaw = state.yawDeg ?? 0;
  const yaw = Number.isFinite(rawYaw) ? rawYaw : 0;
  const facing = ((Math.round(yaw / 90) % 4) + 4) % 4;
  const requested = typeof args.direction === 'string' && Object.hasOwn(TUNNEL_DIRECTIONS, args.direction)
    ? TUNNEL_DIRECTIONS[args.direction]
    : undefined;
  const vector = requested ?? TUNNEL_FACING_ORDER[facing] ?? DEFAULT_DIRECTION;
  const dx = vector[0];
  const dz = vector[1];
  const height = clampInt(args.height, 2, 5, 2);
  const width = clampInt(args.width, 1, 5, 1);
  const depth = clampInt(args.depth, 1, 64, 12);
  const baseX = Math.floor(x);
  const baseY = Math.floor(y);
  const baseZ = Math.floor(z);
  const corner = (forward: number, side: number, up: number): TunnelCell => ({
    x: baseX + dx * forward - dz * side,
    y: baseY + up,
    z: baseZ + dz * forward + dx * side,
  });
  const left = -Math.floor(width / 2);
  return {
    from: corner(1, left, 0),
    to: corner(depth, left + width - 1, height - 1),
    all: true,
    max: Math.min(512, height * width * depth),
    timeoutMs: args.timeoutMs,
    waitMs: args.waitMs,
    allowPlace: args.allowPlace,
    allowBreak: args.allowBreak,
    collect: args.collect,
  };
}

export interface CropMetadata {
  readonly seedItem: string;
  readonly matureAge: number;
}

/** Shared crop metadata: seed item and mature block-state age. */
export const CROP_METADATA: ReadonlyMap<string, CropMetadata> = new Map<string, CropMetadata>([
  ['wheat', { seedItem: 'wheat_seeds', matureAge: 7 }],
  ['carrots', { seedItem: 'carrot', matureAge: 7 }],
  ['potatoes', { seedItem: 'potato', matureAge: 7 }],
  ['beetroots', { seedItem: 'beetroot_seeds', matureAge: 3 }],
  ['nether_wart', { seedItem: 'nether_wart', matureAge: 3 }],
]);

export function cropMetadataFor(blockName: unknown): CropMetadata | null {
  const name = typeof blockName === 'string'
    ? stripMinecraftNamespace(blockName)
    : blockNameOf(blockName);
  return CROP_METADATA.get(name) ?? null;
}

/**
 * Whether a block record is a mature crop from `CROP_METADATA`, reading
 * `properties.age` first and falling back to legacy `metadata`.
 */
export function isMatureCrop(block: unknown): boolean {
  const meta = cropMetadataFor(block);
  if (!meta) return false;
  const properties = readField(block, 'properties');
  const rawAge = readField(properties, 'age') ?? readField(block, 'metadata');
  const age = Number(rawAge);
  return Number.isFinite(age) && age >= meta.matureAge;
}
