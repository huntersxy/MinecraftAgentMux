/**
 * Runtime guards and small pure converters used at the module boundary.
 */
import type { Vec3 } from './types.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

export function asUnknownArray(value: unknown): readonly unknown[] {
  return isUnknownArray(value) ? value : [];
}

/** Same rounding/clamping semantics as the legacy skill helper. */
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

export function toVec3(value: unknown): Vec3 | null {
  if (!isRecord(value)) return null;
  const x = Number(value['x']);
  const y = Number(value['y']);
  const z = Number(value['z']);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

export function floorVec3(pos: Vec3): Vec3 {
  return { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error['message'] === 'string') return error['message'];
  if (typeof error === 'string') return error;
  return 'Unknown inventory operation error';
}

/** First truthy value in legacy `a || b || fallback` order. */
export function firstTruthy(...values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value) return value;
  }
  return undefined;
}

/** Coerce action-like primitive values to text without object stringification. */
export function textOf(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return fallback;
}

export function firstTruthyString(...values: readonly (string | null | undefined)[]): string {
  for (const value of values) {
    if (value) return value;
  }
  return '';
}

export function nonEmptyStringOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  return value;
}

export function truthyNumberOrNull(value: number | null | undefined): number | null {
  if (!value) return null;
  return value;
}
