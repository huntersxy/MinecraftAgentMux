/**
 * Pure 3D geometry helpers for block bounds, anchors and spatial queries.
 */
import type { Bounds3D, Vec3 } from './types.ts';

export function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function comparePositions(a: Vec3, b: Vec3): number {
  if (a.x !== b.x) return a.x - b.x;
  if (a.y !== b.y) return a.y - b.y;
  return a.z - b.z;
}

export function positionKey(position: Vec3): string {
  return `${position.x},${position.y},${position.z}`;
}

export function copyVec3(position: Vec3): Vec3 {
  return { x: position.x, y: position.y, z: position.z };
}

export function copyBounds(bounds: Bounds3D): Bounds3D {
  return { min: copyVec3(bounds.min), max: copyVec3(bounds.max) };
}

/** Rounded integer centroid; returns `null` for an empty set. */
export function centroidOfPositions(positions: readonly Vec3[]): Vec3 | null {
  if (positions.length === 0) return null;
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  for (const position of positions) {
    sumX += position.x;
    sumY += position.y;
    sumZ += position.z;
  }
  return {
    x: roundAnchor(sumX / positions.length),
    y: roundAnchor(sumY / positions.length),
    z: roundAnchor(sumZ / positions.length),
  };
}

function roundAnchor(value: number): number {
  const rounded = Math.round(value);
  return rounded === 0 ? 0 : rounded;
}

export function boundsOfPositions(positions: readonly Vec3[]): Bounds3D | null {
  const first = positions[0];
  if (first === undefined) return null;
  let minX = first.x;
  let minY = first.y;
  let minZ = first.z;
  let maxX = first.x;
  let maxY = first.y;
  let maxZ = first.z;
  for (let index = 1; index < positions.length; index += 1) {
    const position = positions[index];
    if (position === undefined) continue;
    if (position.x < minX) minX = position.x;
    if (position.y < minY) minY = position.y;
    if (position.z < minZ) minZ = position.z;
    if (position.x > maxX) maxX = position.x;
    if (position.y > maxY) maxY = position.y;
    if (position.z > maxZ) maxZ = position.z;
  }
  return { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } };
}

export function unionBounds(a: Bounds3D, b: Bounds3D): Bounds3D {
  return {
    min: {
      x: Math.min(a.min.x, b.min.x),
      y: Math.min(a.min.y, b.min.y),
      z: Math.min(a.min.z, b.min.z),
    },
    max: {
      x: Math.max(a.max.x, b.max.x),
      y: Math.max(a.max.y, b.max.y),
      z: Math.max(a.max.z, b.max.z),
    },
  };
}

export function boundsIntersect(a: Bounds3D, b: Bounds3D): boolean {
  return a.min.x <= b.max.x && a.max.x >= b.min.x
    && a.min.y <= b.max.y && a.max.y >= b.min.y
    && a.min.z <= b.max.z && a.max.z >= b.min.z;
}

/** Chebyshev gap between two bounds; 0 when they touch or overlap. */
export function boundsGap(a: Bounds3D, b: Bounds3D): number {
  const gapX = Math.max(0, a.min.x - b.max.x, b.min.x - a.max.x);
  const gapY = Math.max(0, a.min.y - b.max.y, b.min.y - a.max.y);
  const gapZ = Math.max(0, a.min.z - b.max.z, b.min.z - a.max.z);
  return Math.max(gapX, gapY, gapZ);
}

export function positionInBounds(position: Vec3, bounds: Bounds3D): boolean {
  return position.x >= bounds.min.x && position.x <= bounds.max.x
    && position.y >= bounds.min.y && position.y <= bounds.max.y
    && position.z >= bounds.min.z && position.z <= bounds.max.z;
}

export function distance3D(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/** Parses a finite number from numbers or numeric strings. */
export function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function readStringArray(value: unknown): readonly string[] {
  if (!isUnknownArray(value)) return [];
  const strings: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') strings.push(item);
  }
  return strings;
}

/** Builds a deterministic, key-sorted count record. */
export function countValues(values: readonly string[]): Readonly<Record<string, number>> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  const sortedKeys = [...counts.keys()].sort(compareText);
  const result: Record<string, number> = {};
  for (const key of sortedKeys) result[key] = counts.get(key) ?? 0;
  return result;
}
