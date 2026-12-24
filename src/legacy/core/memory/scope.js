// A server can host several saves over time. An unidentified legacy scope
// stays separate from identified saves, even when the network address matches.
export function normalizeScope(scope) {
  const serverKey = String(scope?.serverKey || 'local').trim().toLowerCase();
  const dimension = String(scope?.dimension || 'overworld').trim().toLowerCase().replace(/^minecraft:/, '');
  const worldId = String(scope?.worldId || '').trim();
  return { serverKey, dimension, ...(worldId && { worldId }) };
}

export function scopeKey(scope) {
  const { serverKey, dimension, worldId } = normalizeScope(scope);
  return [serverKey, dimension, ...(worldId ? [encodeURIComponent(worldId)] : [])].join('|');
}

export function sameScope(a, b) {
  return scopeKey(a) === scopeKey(b);
}

export function scopeFromAgent(agent, state = null) {
  const { session, backend } = agent || {};
  const live = state || backend?.lastState;
  const identity = backend?.worldIdentity || live?.worldIdentity;
  const verified = identity?.hashedSeed === null ? null : identity?.id;
  return normalizeScope({
    serverKey: session?.host ? session.host + ':' + (session.port || 25565) : 'local',
    dimension: live?.game?.dimension || live?.dimension || backend?.bot?.game?.dimension || backend?.lastState?.game?.dimension,
    worldId: session?.memoryWorldId || verified
      || session?.worldId || session?.unverifiedWorldId,
  });
}
