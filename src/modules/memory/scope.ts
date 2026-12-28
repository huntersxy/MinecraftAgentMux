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

export type MemoryScopeMatchMode = 'exact' | 'server';

export function serverScopeOf(scope: Partial<MemoryScope> | null | undefined): MemoryScope {
  const { serverKey, dimension } = normalizeScope(scope);
  return { serverKey, dimension };
}

export function globalScopeFor(scope: Partial<MemoryScope> | null | undefined): MemoryScope {
  return { serverKey: 'global', dimension: normalizeScope(scope).dimension };
}

/**
 * worldId derives from packet fields and can vary between reconnects of the same
 * world; server-mode treats serverKey+dimension (and cross-server global notes)
 * as one memory pool while keeping exact worldId matching in strict mode.
 */
export function matchesScopeFamily(
  docScope: Partial<MemoryScope> | null | undefined,
  queryScope: Partial<MemoryScope> | null | undefined,
  mode: MemoryScopeMatchMode = 'exact',
): boolean {
  if (queryScope === null || queryScope === undefined) return true;
  if (sameScope(docScope, queryScope)) return true;
  if (mode === 'exact') return false;
  const doc = normalizeScope(docScope);
  const query = normalizeScope(queryScope);
  if (query.serverKey === 'local' || doc.serverKey === 'local') return false;
  if (doc.serverKey === 'global') return doc.dimension === query.dimension;
  return doc.serverKey === query.serverKey && doc.dimension === query.dimension;
}
