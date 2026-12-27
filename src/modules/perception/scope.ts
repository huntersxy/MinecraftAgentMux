/**
 * Scope normalization and signal freshness helpers.
 *
 * Key layout mirrors the memory module (`serverKey|dimension[|worldId]`) so
 * world-model/atlas records and memory records line up without perception
 * importing memory.
 */
import type { MemoryScopeLike } from './scope-types.ts';
import type { WorldSignal, WorldSignalScope } from './types.ts';

export interface NormalizedPerceptionScope {
  readonly serverKey: string;
  readonly dimension: string;
  readonly worldId?: string;
}

/** Normalizes a SessionIdentity/MemoryScope-compatible scope. */
export function normalizePerceptionScope(
  scope: WorldSignalScope | MemoryScopeLike | null | undefined,
): NormalizedPerceptionScope {
  const rawServerKey = scope?.serverKey ?? '';
  const trimmedServerKey = rawServerKey.trim().toLowerCase();
  const serverKey = trimmedServerKey === '' ? 'local' : trimmedServerKey;
  const rawDimension = scope?.dimension ?? '';
  const normalizedDimension = rawDimension.trim().toLowerCase().replace(/^minecraft:/, '');
  const dimension = normalizedDimension === '' ? 'overworld' : normalizedDimension;
  const worldId = (scope?.worldId ?? '').trim();
  return worldId === '' ? { serverKey, dimension } : { serverKey, dimension, worldId };
}

export function perceptionScopeKey(
  scope: WorldSignalScope | MemoryScopeLike | null | undefined,
): string {
  const { serverKey, dimension, worldId } = normalizePerceptionScope(scope);
  return [serverKey, dimension, ...(worldId !== undefined && worldId !== '' ? [encodeURIComponent(worldId)] : [])].join('|');
}

export function samePerceptionScope(
  a: WorldSignalScope | MemoryScopeLike | null | undefined,
  b: WorldSignalScope | MemoryScopeLike | null | undefined,
): boolean {
  return perceptionScopeKey(a) === perceptionScopeKey(b);
}

/** True while a signal is inside its TTL (`expiresAt` wins over `freshnessMs`). */
export function isWorldSignalFresh(
  signal: Pick<WorldSignal, 'at' | 'freshnessMs' | 'expiresAt'>,
  nowMs: number,
): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(signal.at)) return false;
  if (signal.expiresAt !== undefined) return nowMs < signal.expiresAt;
  if (signal.freshnessMs !== undefined) return nowMs - signal.at < signal.freshnessMs;
  return true;
}
