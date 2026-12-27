/**
 * Waypoint repository/resolver contracts and pure scoping helpers.
 *
 * Migrated from the pure lookup/scoping rules of `core/waypoints.js`. File
 * persistence lives outside the module behind `WaypointRepository`; this file
 * never touches the filesystem or any global state.
 */
import type { SessionIdentity } from '../../ports/index.ts';
import { isRecord, isUnknownArray, primitiveText, readField, toFiniteNumber } from './internal.ts';
import type {
  NavigationPosition,
  NavigationResolution,
  NavigationVerification,
  WaypointResolveQuery,
  WaypointResolverPort,
  WaypointVerifyQuery,
} from './ports.ts';

export interface WaypointRecord {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly dimension: string;
  readonly worldId?: string;
  readonly tag?: string;
  readonly note?: string;
  readonly savedAt?: string;
}

export interface WaypointListQuery {
  readonly serverKey: string;
  readonly dimension?: string;
  readonly worldId?: string;
  readonly tag?: string;
}

/**
 * Scoped waypoint storage supplied by the composition root (memory module or
 * persistence adapter). `serverKey` + optional `worldId` isolate saves; the
 * resolver additionally filters by dimension.
 */
export interface WaypointRepository {
  list(
    query: WaypointListQuery,
  ): Promise<readonly unknown[] | null | undefined> | readonly unknown[] | null | undefined;
}

export type WaypointResolver = WaypointResolverPort;

/** Normalize a dimension identifier: case-insensitive, `minecraft:` stripped. */
export function normalizeDimensionName(value: unknown): string {
  const raw = primitiveText(value).trim().toLowerCase().replace(/^minecraft:/, '');
  return raw === '' ? 'overworld' : raw;
}

export function normalizeWaypointKey(value: unknown): string {
  return primitiveText(value).trim().toLowerCase();
}

export function normalizeWorldId(value: unknown): string | null {
  const text = primitiveText(value).trim();
  return text === '' ? null : text;
}

/** Validate and normalize one stored waypoint row. */
export function normalizeWaypointRecord(value: unknown): WaypointRecord | null {
  if (!isRecord(value)) return null;
  const name = primitiveText(readField(value, 'name')).trim();
  if (name === '') return null;
  const x = toFiniteNumber(readField(value, 'x'));
  const y = toFiniteNumber(readField(value, 'y'));
  const z = toFiniteNumber(readField(value, 'z'));
  if (x === null || y === null || z === null) return null;
  const dimension = normalizeDimensionName(readField(value, 'dimension'));
  const worldId = normalizeWorldId(readField(value, 'worldId'));
  const tag = primitiveText(readField(value, 'tag')).trim();
  const note = primitiveText(readField(value, 'note'));
  const savedAt = primitiveText(readField(value, 'savedAt')).trim();
  return {
    name,
    x: Math.floor(x),
    y: Math.floor(y),
    z: Math.floor(z),
    dimension,
    ...(worldId !== null ? { worldId } : {}),
    ...(tag !== '' ? { tag } : {}),
    ...(note !== '' ? { note } : {}),
    ...(savedAt !== '' ? { savedAt } : {}),
  };
}

export interface WaypointSelectionQuery {
  readonly name: string;
  readonly dimension?: string;
  readonly worldId?: string | null;
}

export interface WaypointSelection {
  readonly record: WaypointRecord;
  readonly position: NavigationPosition;
}

/**
 * Pure scoping rule ported from `WaypointStore.get`: a named waypoint only
 * matches the same worldId save. Legacy rows without a worldId are usable only
 * when the caller has no worldId (and then only if unambiguous), so a new save
 * on the same host never silently inherits old coordinates.
 */
export function selectWaypointRecord(
  rows: readonly unknown[],
  query: WaypointSelectionQuery,
): WaypointSelection | null {
  const key = normalizeWaypointKey(query.name);
  if (key === '') return null;
  const wantedDimension = query.dimension === undefined ? null : normalizeDimensionName(query.dimension);
  const wantedWorldId = normalizeWorldId(query.worldId);
  const entries: WaypointRecord[] = [];
  for (const row of rows) {
    const record = normalizeWaypointRecord(row);
    if (!record) continue;
    if (normalizeWaypointKey(record.name) !== key) continue;
    if (wantedDimension !== null && record.dimension !== wantedDimension) continue;
    entries.push(record);
  }
  if (entries.length === 0) return null;
  const recordWorld = (record: WaypointRecord): string | null => record.worldId ?? null;
  if (wantedWorldId !== null) {
    const match = entries.find((record) => recordWorld(record) === wantedWorldId);
    return match ? { record: match, position: { x: match.x, y: match.y, z: match.z } } : null;
  }
  const unscoped = entries.find((record) => recordWorld(record) === null);
  const chosen = unscoped ?? (entries.length === 1 ? entries[0] : undefined);
  if (!chosen) return null;
  return { record: chosen, position: { x: chosen.x, y: chosen.y, z: chosen.z } };
}

function buildResolution(selection: WaypointSelection): NavigationResolution {
  const { record, position } = selection;
  return {
    position,
    dimension: record.dimension,
    ...(record.worldId !== undefined ? { worldId: record.worldId } : {}),
    label: record.name,
    stale: false,
    info: record,
  };
}

/**
 * Build a resolver over an injected scoped repository. The returned resolver
 * performs no I/O of its own beyond `repository.list` and never caches.
 */
export function createWaypointResolver(repository: WaypointRepository): WaypointResolverPort {
  return {
    resolve(query: WaypointResolveQuery): Promise<NavigationResolution | null> {
      return resolveWaypoint(repository, query);
    },
  };
}

async function resolveWaypoint(
  repository: WaypointRepository,
  query: WaypointResolveQuery,
): Promise<NavigationResolution | null> {
  const dimension = normalizeDimensionName(query.dimension ?? query.identity.dimension);
  const worldId = normalizeWorldId(query.identity.worldId);
  const listQuery: WaypointListQuery = {
    serverKey: query.identity.serverKey,
    dimension,
    ...(worldId !== null ? { worldId } : {}),
  };
  const rows = await repository.list(listQuery);
  if (!isUnknownArray(rows)) return null;
  const selection = selectWaypointRecord(rows, {
    name: query.name,
    dimension,
    ...(worldId !== null ? { worldId } : {}),
  });
  return selection ? buildResolution(selection) : null;
}

/** Validate an optional on-site verification response against a resolution. */
export function evaluateWaypointVerification(
  result: NavigationVerification | null | undefined,
): { readonly ok: boolean; readonly reason?: string; readonly message?: string; readonly info?: unknown } {
  if (!result) {
    return { ok: false, reason: 'TARGET_STALE', message: 'Waypoint could not be verified at the target location' };
  }
  if (result.ok === true || result.valid === true) return { ok: true };
  const reason = typeof result.reason === 'string' && result.reason !== '' ? result.reason : 'TARGET_STALE';
  const message = typeof result.message === 'string' && result.message !== ''
    ? result.message
    : 'Waypoint no longer matches the target location';
  return {
    ok: false,
    reason,
    message,
    ...(result.info !== undefined ? { info: result.info } : {}),
  };
}

/** Build a resolver that validates pure waypoint scope from a fixed snapshot. */
export function createStaticWaypointResolver(rows: readonly unknown[]): WaypointResolverPort {
  return {
    resolve(query: WaypointResolveQuery): Promise<NavigationResolution | null> {
      const dimension = normalizeDimensionName(query.dimension ?? query.identity.dimension);
      const worldId = normalizeWorldId(query.identity.worldId);
      const selection = selectWaypointRecord(rows, {
        name: query.name,
        dimension,
        ...(worldId !== null ? { worldId } : {}),
      });
      return Promise.resolve(selection ? buildResolution(selection) : null);
    },
  };
}

/** Identity/dimension guard usable by repository adapters. */
export function waypointMatchesIdentity(
  record: WaypointRecord,
  identity: SessionIdentity,
  dimension?: string,
): boolean {
  const wantedDimension = normalizeDimensionName(dimension ?? identity.dimension);
  if (record.dimension !== wantedDimension) return false;
  const wantedWorldId = normalizeWorldId(identity.worldId);
  if (wantedWorldId !== null) return (record.worldId ?? null) === wantedWorldId;
  return (record.worldId ?? null) === null;
}

/** Re-exported verify query alias for adapters implementing custom resolvers. */
export type { WaypointVerifyQuery };
