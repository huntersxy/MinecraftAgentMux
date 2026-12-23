/**
 * Internal helpers shared by the navigation planning layer.
 * Not re-exported from the module public entry point.
 */

export interface BlockCoord {
  x: number;
  y: number;
  z: number;
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

export function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function readField(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

/** Legacy `a || b || c` fallback order without tripping nullish-coalescing rules. */
export function firstTruthy(...values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value) return value;
  }
  return undefined;
}

export function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Mirrors the legacy `number(value, fallback)` helper: empty strings fall back. */
export function finiteNumberFrom(value: unknown, fallback: number | null = null): number | null {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function numberOr(value: unknown, fallback: number): number {
  return finiteNumberFrom(value, fallback) ?? fallback;
}

/** Mirrors the legacy `integer(value, fallback)` helper: truncates toward zero via floor. */
export function integerOr(value: unknown, fallback: number): number {
  return Math.floor(numberOr(value, fallback));
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeBlockPosition(value: unknown): BlockCoord | null {
  if (!value) return null;
  const x = toFiniteNumber(readField(value, 'x'));
  const y = toFiniteNumber(readField(value, 'y'));
  const z = toFiniteNumber(readField(value, 'z'));
  if (x === null || y === null || z === null) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

/** Convert a primitive to text without ever producing `[object Object]`. */
export function primitiveText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}
