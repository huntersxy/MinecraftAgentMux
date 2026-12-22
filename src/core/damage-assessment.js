export const DANGER_HEALTH = 10;

export function unsafeHealth(state, threshold = DANGER_HEALTH) {
  return !!state?.dead || (Number.isFinite(state?.health) && state.health <= threshold);
}

// Keep observed health loss separate from immediate danger and from a
// persistent hazard at a location. A player is never an automatic PvP target.
export function isPlayerSource(entity) {
  return Boolean(entity && (entity.player || entity.username || entity.isPlayer ||
    [entity.type, entity.name, entity.kind].some((v) => /^(?:minecraft:)?player$/i.test(v || ''))));
}

export function assessDamage(data, recent = []) {
  const player = isPlayerSource(data.attacker);
  const damage = Math.max(0, Number(data.damage) || 0);
  const lowHealth = unsafeHealth(data);
  const heavy = damage >= 6;
  const repeated = recent.length >= 2 || (recent.length > 0 && damage + recent.reduce((n, hit) => n + hit.damage, 0) >= 5);
  const hostile = !!data.attacker && !player;
  const danger = lowHealth || heavy || repeated || hostile;
  const reason = lowHealth ? 'low_health' : heavy ? 'heavy_damage' : repeated ? 'repeated_damage'
    : hostile ? 'entity_attack' : player ? 'player_contact' : 'unconfirmed';
  return { player, danger, reason, repeated, heavy };
}
