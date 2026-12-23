/**
 * Small dependency-free helpers shared by the mod knowledge layer.
 */

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Stringify only scalar values; objects never become "[object Object]". */
export function scalarText(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value);
    default:
      return '';
  }
}

/** First truthy value, preserving legacy `a || b || c` fallbacks. */
export function firstTruthy(...values: unknown[]): unknown {
  for (const value of values) {
    if (value) return value;
  }
  return undefined;
}

/** Collapse control characters and surrounding whitespace, optionally truncating. */
export function clean(value: unknown, limit = 100): string {
  const raw = value ? scalarText(value) : '';
  return raw.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, limit);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** Property read that never throws for primitive or missing values. */
export function readField(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' && typeof value !== 'function') return undefined;
  const result: unknown = Reflect.get(value, key);
  return result;
}

export function errorMessage(error: unknown): string {
  const message = readField(error, 'message');
  return typeof message === 'string' ? message : String(error);
}
