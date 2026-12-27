import type { SessionIdentity } from '../../ports/session.ts';
import type { MemoryScope } from './types.ts';

/**
 * A server can host several saves over time. An unidentified legacy scope
 * stays separate from identified saves, even when the network address matches.
 */
export function normalizeScope(scope: Partial<MemoryScope> | null | undefined): MemoryScope {
  const rawServerKey = scope?.serverKey;
  const serverKey = (rawServerKey !== undefined && rawServerKey !== '' ? rawServerKey : 'local').trim().toLowerCase();
  const rawDimension = scope?.dimension;
  const dimension = (rawDimension !== undefined && rawDimension !== '' ? rawDimension : 'overworld')
    .trim().toLowerCase().replace(/^minecraft:/, '');
  const worldId = (scope?.worldId ?? '').trim();
  return worldId ? { serverKey, dimension, worldId } : { serverKey, dimension };
}

export function scopeKey(scope: Partial<MemoryScope> | null | undefined): string {
  const { serverKey, dimension, worldId } = normalizeScope(scope);
  return [serverKey, dimension, ...(worldId ? [encodeURIComponent(worldId)] : [])].join('|');
}

export function sameScope(a: Partial<MemoryScope> | null | undefined, b: Partial<MemoryScope> | null | undefined): boolean {
  return scopeKey(a) === scopeKey(b);
}

export function scopeFromIdentity(identity: SessionIdentity): MemoryScope {
  const serverKey = identity.serverKey || `${identity.host}:${identity.port}`;
  return identity.worldId
    ? normalizeScope({ serverKey, dimension: identity.dimension, worldId: identity.worldId })
    : normalizeScope({ serverKey, dimension: identity.dimension });
}
