/**
 * Explicit dependency contracts for the memory module.
 *
 * Everything effectful (persistence, time, ids, hashing, HTTP, env, logger,
 * damage classification, server-mod hints) is injected through these narrow
 * interfaces; the module never imports runtime adapters, Node built-ins or
 * `src/legacy/core/**`.
 */
import type {
  AsyncContextPort,
  ClockPort,
  EnvPort,
  HashPort,
  HttpClientPort,
  IdPort,
  LoggerPort,
  PlatformPorts,
} from '../../ports/platform.ts';
import type { MemoryRepository } from './repository.ts';
import type { JsonRecord, Vec3 } from './types.ts';

export type MemoryPlatformPorts = Pick<
  PlatformPorts,
  'clock' | 'ids' | 'hashes' | 'env' | 'http' | 'createAsyncContext'
>;

export interface MemoryDeps {
  readonly repository: MemoryRepository;
  readonly platform: MemoryPlatformPorts;
  readonly logger?: LoggerPort;
}

export function createMemoryDeps(
  repository: MemoryRepository,
  platform: PlatformPorts,
  logger?: LoggerPort,
): MemoryDeps {
  const narrowed: MemoryPlatformPorts = {
    clock: platform.clock,
    ids: platform.ids,
    hashes: platform.hashes,
    env: platform.env,
    http: platform.http,
    createAsyncContext: <TStore>(): AsyncContextPort<TStore> => platform.createAsyncContext<TStore>(),
  };
  return logger === undefined
    ? { repository, platform: narrowed }
    : { repository, platform: narrowed, logger };
}

/* --------------------------- damage classification --------------------------- */

export interface DamageHit {
  at: number;
  actor: string;
  damage: number;
}

export interface DamageAssessment extends JsonRecord {
  player: boolean;
  danger: boolean;
  reason: string;
  repeated: boolean;
  heavy: boolean;
}

export interface DamageClassifierPort {
  assessDamage(data: JsonRecord, recent: readonly DamageHit[]): DamageAssessment;
  isPlayerSource(source: unknown): boolean;
}

function isPlayerSourceDefault(source: unknown): boolean {
  if (!isRecord(source)) return false;
  if (source['player'] || source['username'] || source['isPlayer']) return true;
  return [source['type'], source['name'], source['kind']].some(
    (value) => typeof value === 'string' && /^(?:minecraft:)?player$/i.test(value),
  );
}

/**
 * Pure fallback classifier matching the documented combat damage rules. The
 * composition root should inject the `combat` module's implementation; this
 * default keeps the memory module independently usable.
 */
export const defaultDamageClassifier: DamageClassifierPort = Object.freeze({
  isPlayerSource: isPlayerSourceDefault,
  assessDamage(data: JsonRecord, recent: readonly DamageHit[]): DamageAssessment {
    const player = isPlayerSourceDefault(data['attacker']);
    const damage = Math.max(0, Number(data['damage']) || 0);
    const healthRaw = data['health'];
    const health = typeof healthRaw === 'number' ? healthRaw : Number(healthRaw);
    const lowHealth = Boolean(data['dead'])
      || (healthRaw !== undefined && healthRaw !== null && Number.isFinite(health) && health <= 10);
    const heavy = damage >= 6;
    const recentDamage = recent.reduce((sum, hit) => sum + hit.damage, 0);
    const repeated = recent.length >= 2 || (recent.length > 0 && damage + recentDamage >= 5);
    const hostile = Boolean(data['attacker']) && !player;
    const danger = lowHealth || heavy || repeated || hostile;
    const reason = lowHealth ? 'low_health' : heavy ? 'heavy_damage' : repeated ? 'repeated_damage'
      : hostile ? 'entity_attack' : player ? 'player_contact' : 'unconfirmed';
    return { player, danger, reason, repeated, heavy };
  },
});

/* ------------------------------- server mods ------------------------------- */

export interface ModHintsPort {
  hints(query: string): string;
  handle(args: JsonRecord): unknown;
}

/* ------------------------------- runtime guards ------------------------------ */

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as readonly unknown[]) : [];
}

export function cloneValue<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

/** String conversion that never relies on `Object.prototype.toString`. */
export function toText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

/** Legacy `value ? String(value) : fallback` semantics for dynamic data. */
export function truthyText(value: unknown, fallback = ''): string {
  if (value === null || value === undefined || value === false || value === 0 || value === 0n || value === '') {
    return fallback;
  }
  const text = toText(value);
  return text === '' ? fallback : text;
}

/** First legacy-truthy value, or null. Avoids lint-flagged `unknown || x` chains. */
export function pickValue(...values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value) return value;
  }
  return null;
}

/** First legacy-truthy text among values, with optional final fallback. */
export function pickText(...values: readonly unknown[]): string {
  for (const value of values) {
    const text = truthyText(value);
    if (text) return text;
  }
  return '';
}

/** First legacy-truthy text, or null when every candidate is empty/falsy. */
export function pickNullableText(...values: readonly unknown[]): string | null {
  const text = pickText(...values);
  return text ? text : null;
}

export function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Validated numeric coordinates (accepts numeric strings like the legacy JS). */
export function toVec3(value: unknown): Vec3 | null {
  if (!isRecord(value)) return null;
  const rawX = value['x'];
  const rawY = value['y'];
  const rawZ = value['z'];
  if (rawX === undefined || rawY === undefined || rawZ === undefined) return null;
  const x = Number(rawX);
  const y = Number(rawY);
  const z = Number(rawZ);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

export function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (isRecord(error) && typeof error['message'] === 'string') return error['message'];
  return toText(error) || 'unknown error';
}

export function errorStack(error: unknown): string | undefined {
  if (isRecord(error) && typeof error['stack'] === 'string') return error['stack'];
  return undefined;
}

export function hasSingleScope(scope: Partial<MemoryScopeLike> | null | undefined): boolean {
  return Boolean(scope?.serverKey && scope.dimension);
}

export interface MemoryScopeLike {
  serverKey: string;
  dimension: string;
  worldId?: string;
}

/* Optional dependencies re-exported for convenience in factories. */
export type {
  ClockPort,
  EnvPort,
  HashPort,
  HttpClientPort,
  IdPort,
  LoggerPort,
  PlatformPorts,
};
