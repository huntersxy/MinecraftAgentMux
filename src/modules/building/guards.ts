/** Small dependency-free guards and scalar converters used at module boundaries. */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

export function readField(value: unknown, key: string): unknown {
  if (!isRecord(value)) return undefined;
  return value[key];
}

/** First truthy value in legacy `a || b || fallback` order. */
export function firstTruthy(...values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value) return value;
  }
  return undefined;
}

export function firstTruthyString(...values: readonly (string | null | undefined)[]): string {
  for (const value of values) {
    if (value) return value;
  }
  return '';
}

/** Same rounding and clamping semantics as the legacy building helpers. */
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/** Stringify scalar values without ever using object stringification helpers. */
export function scalarText(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value);
    case 'symbol':
      return value.toString();
    default:
      return '';
  }
}
