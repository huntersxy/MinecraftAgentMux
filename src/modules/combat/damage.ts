/**
 * Damage source classification and danger assessment.
 *
 * Pure policy shared by incident records, reflex handling, companion routing
 * and memory classification; no session or transport state is read here.
 */
export const DANGER_HEALTH = 10;

export type DamageReason =
  | 'low_health'
  | 'heavy_damage'
  | 'repeated_damage'
  | 'entity_attack'
  | 'player_contact'
  | 'environmental'
  | 'unconfirmed';

export type DamageSourceCategory = 'entity' | 'environmental' | 'unknown';

export interface DamageSourceInfo {
  readonly category: DamageSourceCategory;
  /**
   * Canonical normalized damage cause:
   * - damage_type key (with `minecraft:` prefix stripped; mod namespaces preserved), or
   * - physiological fallback (`starve` / `drown` / `poison` / `wither`) when no entity
   *   and no resolved damage_type are present, or
   * - `null` when truly unknown.
   */
  readonly cause: string | null;
  /** True when `cause` came from an authoritative `damageType` rather than a state fallback. */
  readonly fromDamageType: boolean;
  /** Display name of the attacking/direct entity when present. */
  readonly attackerName: string | null;
  /** Concise label suitable for summaries/logs. */
  readonly label: string | null;
}

export interface DamageAssessment {
  readonly player: boolean;
  readonly danger: boolean;
  readonly reason: DamageReason;
  readonly repeated: boolean;
  readonly heavy: boolean;
  readonly damageCategory?: DamageSourceCategory;
  readonly damageCause?: string | null;
  readonly [key: string]: unknown;
}

export interface CombatDamagePolicy {
  readonly dangerHealth: number;
  unsafeHealth(state: unknown, threshold?: number): boolean;
  isPlayerSource(entity: unknown): boolean;
  classifyDamageSource(data: unknown): DamageSourceInfo;
  assessDamage(data: unknown, recent?: readonly unknown[]): DamageAssessment;
}

/**
 * Standard non-entity Minecraft damage_type keys (without `minecraft:` prefix).
 * Entity/projectile hits always take precedence when `attacker` or `directEntity`
 * is present, so e.g. a witch's potion or wither skull still classifies as `entity`.
 */
const NON_ENTITY_DAMAGE_TYPES: ReadonlySet<string> = new Set([
  'starve',
  'drown',
  'dry_out',
  'freeze',
  'fall',
  'fly_into_wall',
  'stalagmite',
  'falling_anvil',
  'falling_block',
  'falling_stalactite',
  'in_fire',
  'on_fire',
  'campfire',
  'lava',
  'hot_floor',
  'in_wall',
  'cramming',
  'cactus',
  'sweet_berry_bush',
  'poison',
  'wither',
  'magic',
  'outside_border',
  'out_of_world',
  'generic_kill',
  'dehydrate',
  'dehydration',
  'thirst',
  'hypothermia',
  'hyperthermia',
  'lightning_bolt',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readField(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function normalizeEntityLabel(entity: unknown): string | null {
  if (typeof entity === 'string') {
    const trimmed = entity.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (!isRecord(entity)) return null;
  for (const key of ['username', 'name', 'type']) {
    const raw = entity[key];
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  }
  return null;
}

/** Normalizes a protocol damage_type key, discarding unresolved `type_<id>` placeholders. */
export function normalizeDamageTypeKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || /^type_\d+$/.test(trimmed)) return null;
  return trimmed.startsWith('minecraft:') ? trimmed.slice('minecraft:'.length) : trimmed;
}

function hasActiveEffect(rawEffects: unknown, targetNames: readonly string[]): string | null {
  if (!Array.isArray(rawEffects)) return null;
  const targetSet = new Set(targetNames);
  for (const entry of rawEffects) {
    const nameRaw = typeof entry === 'string'
      ? entry
      : (isRecord(entry) ? entry['name'] : undefined);
    if (typeof nameRaw !== 'string') continue;
    const norm = nameRaw.trim().toLowerCase().replace(/^minecraft:/, '');
    if (targetSet.has(norm)) return norm;
  }
  return null;
}

/**
 * Classifies a damage event from authoritative entity/damageType fields first,
 * falling back to objective physiological state (starvation / drowning / DoT
 * effects) only when no entity and no resolved damageType exist. Never invents
 * a hostile attacker when none is observed.
 */
export function classifyDamageSource(data: unknown): DamageSourceInfo {
  const attackerLabel = normalizeEntityLabel(readField(data, 'attacker'));
  const directLabel = normalizeEntityLabel(readField(data, 'directEntity'));
  const entityLabel = attackerLabel ?? directLabel;
  const damageType = normalizeDamageTypeKey(readField(data, 'damageType'));

  if (entityLabel !== null) {
    return {
      category: 'entity',
      cause: damageType,
      fromDamageType: damageType !== null,
      attackerName: entityLabel,
      label: entityLabel,
    };
  }

  if (damageType !== null) {
    const damagePath = damageType.includes(':') ? damageType.slice(damageType.indexOf(':') + 1) : damageType;
    const category: DamageSourceCategory = (NON_ENTITY_DAMAGE_TYPES.has(damageType) || NON_ENTITY_DAMAGE_TYPES.has(damagePath))
      ? 'environmental'
      : 'unknown';
    return {
      category,
      cause: damageType,
      fromDamageType: true,
      attackerName: null,
      label: damageType,
    };
  }

  // Objective physiological fallbacks when the protocol did not supply a damage type.
  const food = readField(data, 'food');
  if (typeof food === 'number' && Number.isFinite(food) && food <= 0) {
    return {
      category: 'environmental',
      cause: 'starve',
      fromDamageType: false,
      attackerName: null,
      label: 'starve',
    };
  }

  const inWater = readField(data, 'inWater') === true;
  const oxygen = readField(data, 'oxygen');
  if (inWater && typeof oxygen === 'number' && Number.isFinite(oxygen) && oxygen <= 0) {
    return {
      category: 'environmental',
      cause: 'drown',
      fromDamageType: false,
      attackerName: null,
      label: 'drown',
    };
  }

  const dotEffect = hasActiveEffect(readField(data, 'activeEffects'), ['wither', 'poison']);
  if (dotEffect !== null) {
    return {
      category: 'environmental',
      cause: dotEffect,
      fromDamageType: false,
      attackerName: null,
      label: dotEffect,
    };
  }

  return {
    category: 'unknown',
    cause: null,
    fromDamageType: false,
    attackerName: null,
    label: null,
  };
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
  const source = classifyDamageSource(data);
  const player = isPlayerSource(readField(data, 'attacker'));
  const damage = Math.max(0, Number(readField(data, 'damage')) || 0);
  const lowHealth = unsafeHealth(data);
  const heavy = damage >= 6;
  const recentDamage = recent.reduce((sum: number, hit) => sum + Number(readField(hit, 'damage')), 0);
  const repeated = recent.length >= 2 || (recent.length > 0 && damage + recentDamage >= 5);
  const hostile = source.category === 'entity' && !player;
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
            : source.category === 'environmental'
              ? 'environmental'
              : 'unconfirmed';
  return {
    player,
    danger,
    reason,
    repeated,
    heavy,
    damageCategory: source.category,
    damageCause: source.cause,
  };
}

export const defaultCombatDamage: CombatDamagePolicy = Object.freeze({
  dangerHealth: DANGER_HEALTH,
  unsafeHealth,
  isPlayerSource,
  classifyDamageSource,
  assessDamage,
});
