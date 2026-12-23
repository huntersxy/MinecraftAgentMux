/**
 * Damage source classification and danger assessment.
 *
 * Pure policy shared by incident records, reflex handling and memory
 * classification; no session or transport state is read here.
 */
export const DANGER_HEALTH = 10;

export type DamageReason =
  | 'low_health'
  | 'heavy_damage'
  | 'repeated_damage'
  | 'entity_attack'
  | 'player_contact'
  | 'unconfirmed';

export interface DamageAssessment {
  readonly player: boolean;
  readonly danger: boolean;
  readonly reason: DamageReason;
  readonly repeated: boolean;
  readonly heavy: boolean;
  readonly [key: string]: unknown;
}

export interface CombatDamagePolicy {
  readonly dangerHealth: number;
  unsafeHealth(state: unknown, threshold?: number): boolean;
  isPlayerSource(entity: unknown): boolean;
  assessDamage(data: unknown, recent?: readonly unknown[]): DamageAssessment;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readField(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

export function unsafeHealth(state: unknown, threshold = DANGER_HEALTH): boolean {
  if (!isRecord(state)) return false;
  if (state['dead']) return true;
  const health = state['health'];
  return typeof health === 'number' && Number.isFinite(health) && health <= threshold;
}

// Keep observed health loss separate from immediate danger and from a
// persistent hazard at a location. A player is never an automatic PvP target.
export function isPlayerSource(entity: unknown): boolean {
  if (!entity || !isRecord(entity)) return false;
  if (entity['player'] || entity['username'] || entity['isPlayer']) return true;
  return [entity['type'], entity['name'], entity['kind']].some((value) => {
    const text = typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
        ? String(value)
        : '';
    return /^(?:minecraft:)?player$/i.test(text);
  });
}

export function assessDamage(data: unknown, recent: readonly unknown[] = []): DamageAssessment {
  const player = isPlayerSource(readField(data, 'attacker'));
  const damage = Math.max(0, Number(readField(data, 'damage')) || 0);
  const lowHealth = unsafeHealth(data);
  const heavy = damage >= 6;
  const recentDamage = recent.reduce((sum: number, hit) => sum + Number(readField(hit, 'damage')), 0);
  const repeated = recent.length >= 2 || (recent.length > 0 && damage + recentDamage >= 5);
  const hostile = Boolean(readField(data, 'attacker')) && !player;
  const danger = lowHealth || heavy || repeated || hostile;
  const reason: DamageReason = lowHealth
    ? 'low_health'
    : heavy
      ? 'heavy_damage'
      : repeated
        ? 'repeated_damage'
        : hostile
          ? 'entity_attack'
          : player
            ? 'player_contact'
            : 'unconfirmed';
  return { player, danger, reason, repeated, heavy };
}

export const defaultCombatDamage: CombatDamagePolicy = Object.freeze({
  dangerHealth: DANGER_HEALTH,
  unsafeHealth,
  isPlayerSource,
  assessDamage,
});
