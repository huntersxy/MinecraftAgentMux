/**
 * Tactical combat decision engine shared by active combat, idle defense and
 * reflex policies. Pure domain logic: no I/O, no session/backend access.
 */
import {
  foodScore,
  isHostileEntityName,
  normalizeItemName,
  scoreEquipmentItem,
} from '../knowledge/index.ts';

export const PASSIVE_UNTIL_PROVOKED: ReadonlySet<string> = new Set([
  'enderman',
  'zombified_piglin',
  'piglin',
  'iron_golem',
  'wolf',
  'bee',
  'polar_bear',
  'llama',
  'trader_llama',
  'goat',
  'panda',
  'dolphin',
]);

export const EXTREME_THREATS: ReadonlySet<string> = new Set([
  'warden',
  'wither',
  'ender_dragon',
  'elder_guardian',
  'ravager',
  'evoker',
  'piglin_brute',
]);

export const EXPLOSIVE_THREATS: ReadonlySet<string> = new Set(['creeper']);

export const RANGED_THREATS: ReadonlySet<string> = new Set([
  'skeleton',
  'stray',
  'bogged',
  'pillager',
  'witch',
  'blaze',
  'ghast',
  'shulker',
  'breeze',
  'drowned',
  'phantom',
]);

export const AERIAL_THREATS: ReadonlySet<string> = new Set([
  'phantom',
  'ghast',
  'blaze',
  'vex',
  'ender_dragon',
  'wither',
]);

// A flying mob is only a melee target while it is low enough and close enough
// to actually hit. Otherwise chasing its hover position sends the bot into an
// unreachable A* goal while the mob keeps attacking from above.
export const AERIAL_MELEE_RANGE = 5;
export const AERIAL_MELEE_VERTICAL = 3;

export const HEAVY_MELEE_THREATS: ReadonlySet<string> = new Set([
  'vindicator',
  'hoglin',
  'zoglin',
  'wither_skeleton',
]);

export const MELEE_DIRECT_REACH = 3.5;
export const MELEE_LOS_MAX_VERTICAL = 2.6;

const NON_BLOCKING_BARRIER_RE = /(air|grass|fern|flower|poppy|dandelion|tulip|sapling|torch|lantern|sign|carpet|snow$|vine|water|lava|rail|button|lever|pressure_plate|wire|repeater|comparator|sugar_cane|bamboo|wheat|carrots|potatoes|beetroots|cobweb|fire|leaves|fence|bars|chain|glass_pane|(?:^|[:_])(?:shaft|cogwheel|large_cogwheel|water_wheel|large_water_wheel|chute|smart_chute|millstone|hand_crank|depot|belt|fluid_pipe|funnel|andesite_funnel|brass_funnel))/i;

export type HostileArchetype =
  | 'neutral'
  | 'provokable'
  | 'extreme'
  | 'explosive'
  | 'ranged'
  | 'melee'
  | 'heavy_melee'
  | 'remembered_hostile';

export interface HostileProfile {
  readonly name: string;
  readonly hostile: boolean;
  readonly passiveUntilProvoked: boolean;
  readonly archetype: HostileArchetype;
  readonly baseThreat: number;
  readonly aerial?: boolean;
  readonly fleeDistance?: number;
}

export interface CombatReadiness {
  readonly bestWeapon: string | null;
  readonly weaponScore: number;
  readonly hasShield: boolean;
  readonly shieldEquipped: boolean;
  readonly armorScore: number;
  readonly hasFood: boolean;
  readonly readinessScore: number;
}

export interface BarrierPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface CombatEntityLike {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly position?: unknown;
  readonly distance?: unknown;
}

export interface FilterReachableHostilesOptions<T extends CombatEntityLike = CombatEntityLike> {
  readonly blockAt?: ((position: BarrierPosition) => unknown) | null;
  readonly blocksAt?: ((query: { readonly positions: readonly BarrierPosition[] }) => unknown) | null;
  readonly maxDistance?: number;
  readonly includeProvoked?: boolean;
  readonly provokedIds?: ReadonlySet<unknown> | null;
  readonly knownHostile?: ((name: unknown, entity: T) => unknown) | null;
  readonly includeBlocked?: boolean;
}

export interface ReachableHostile<T extends CombatEntityLike = CombatEntityLike> {
  readonly entity: T;
  readonly profile: HostileProfile;
  readonly distance: number;
  readonly remembered: boolean;
  readonly blocked?: boolean;
}

export interface FleeOrigin {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly threatCount: number;
}

export interface FleeThreatInput {
  readonly entity?: CombatEntityLike | null;
  readonly position?: unknown;
  readonly distance?: number;
  readonly profile?: { readonly baseThreat?: number } | null;
}

export interface TacticalThreat<T extends CombatEntityLike = CombatEntityLike> {
  readonly entity: T;
  readonly position?: unknown;
  readonly profile: HostileProfile;
  readonly distance: number;
  readonly blocked?: boolean;
}

export interface RankedThreat<T extends CombatEntityLike = CombatEntityLike> extends TacticalThreat<T> {
  readonly ownerDist: number;
  readonly effectiveDist: number;
  readonly urgency: number;
}

export interface EncounterState {
  readonly health?: unknown;
  readonly position?: unknown;
}

export interface EncounterDecisionInput<T extends CombatEntityLike = CombatEntityLike> {
  readonly state?: EncounterState | null;
  readonly threats?: readonly TacticalThreat<T>[];
  readonly readiness?: CombatReadiness | null;
  readonly mode?: string;
  readonly preset?: string | null;
  readonly ownerPos?: unknown;
  readonly allowFight?: boolean;
  readonly fleeHealth?: number | null;
  readonly guardRadius?: number;
}

export type EngageStrategy = 'melee' | 'kite_creeper' | 'shield_approach';

export type FleeReason =
  | 'extreme_threat'
  | 'creeper_proximity'
  | 'blocked_hostile_nearby'
  | 'low_health'
  | 'outnumbered'
  | 'undergeared_ranged_threat'
  | 'avoid_combat'
  | 'aerial_out_of_reach';

export interface NoneDecision {
  readonly action: 'none';
}

export interface FleeDecision<T extends CombatEntityLike = CombatEntityLike> {
  readonly action: 'flee';
  readonly reason: FleeReason;
  readonly primaryThreat: RankedThreat<T>;
  readonly fleeOrigin: FleeOrigin | null;
  readonly threats: RankedThreat<T>[];
}

export interface EngageDecision<T extends CombatEntityLike = CombatEntityLike> {
  readonly action: 'engage';
  readonly target: T;
  readonly profile: HostileProfile;
  readonly strategy: EngageStrategy;
  readonly useShield: boolean;
  readonly cooldownMs: number;
  readonly readiness: CombatReadiness;
  readonly threats: RankedThreat<T>[];
}

export type EncounterDecision<T extends CombatEntityLike = CombatEntityLike> =
  | NoneDecision
  | FleeDecision<T>
  | EngageDecision<T>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function readField(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function readArrayField(value: unknown, key: string): readonly unknown[] {
  const field = readField(value, key);
  return isUnknownArray(field) ? field : [];
}

function readItemName(item: unknown): unknown {
  return readField(item, 'name');
}

function coordinate(value: unknown, axis: 'x' | 'y' | 'z'): number {
  return isRecord(value) ? Number(value[axis]) : Number.NaN;
}

function distanceBetweenPositions(a: unknown, b: unknown): number {
  return Math.hypot(
    coordinate(a, 'x') - coordinate(b, 'x'),
    coordinate(a, 'y') - coordinate(b, 'y'),
    coordinate(a, 'z') - coordinate(b, 'z'),
  );
}

function readVec3(value: unknown): { readonly x: number; readonly y: number; readonly z: number } | null {
  if (!isRecord(value)) return null;
  const x = Number(value['x']);
  const y = Number(value['y']);
  const z = Number(value['z']);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

function firstTruthy(...values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value) return value;
  }
  return null;
}

const PROJECTILE_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'arrow',
  'spectral_arrow',
  'trident',
  'fireball',
  'small_fireball',
  'dragon_fireball',
  'wither_skull',
  'llama_spit',
  'snowball',
  'egg',
  'ender_pearl',
  'experience_bottle',
  'potion',
  'wind_charge',
  'breeze_wind_charge',
  'shulker_bullet',
  'danmaku',
]);

/** Returns true for flying projectiles (arrows, fireballs, modded danmaku/bullets) that should never be melee-targeted. */
export function isProjectileEntityName(entityName: unknown): boolean {
  const name = normalizeItemName(entityName);
  if (!name) return false;
  if (PROJECTILE_ENTITY_NAMES.has(name)) return true;
  const bare = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
  if (PROJECTILE_ENTITY_NAMES.has(bare)) return true;
  return bare === 'danmaku'
    || bare.endsWith('_danmaku')
    || bare.endsWith('_bullet')
    || bare.endsWith('_projectile')
    || bare.endsWith('_arrow')
    || bare.endsWith('_fireball')
    || bare.endsWith('_bolt');
}

function isProjectileEntity(entity: CombatEntityLike): boolean {
  const rawType = (entity as unknown as Record<string, unknown>)['type'];
  const type = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  if (type === 'projectile') return true;
  return isProjectileEntityName(entity.name);
}

/**
 * Classify an entity name into a tactical threat profile.
 */
export function classifyHostile(entityName: unknown): HostileProfile {
  const name = normalizeItemName(entityName);
  if (!name) {
    return { name: '', hostile: false, passiveUntilProvoked: false, archetype: 'neutral', baseThreat: 0 };
  }
  if (isProjectileEntityName(name)) {
    return { name, hostile: false, passiveUntilProvoked: false, archetype: 'neutral', baseThreat: 0 };
  }
  const passiveUntilProvoked = PASSIVE_UNTIL_PROVOKED.has(name);
  const hostile = isHostileEntityName(name);
  if (!hostile) {
    return { name, hostile: false, passiveUntilProvoked, archetype: 'neutral', baseThreat: 0 };
  }
  if (passiveUntilProvoked) {
    return { name, hostile: true, passiveUntilProvoked: true, archetype: 'provokable', baseThreat: 0.6 };
  }
  if (EXTREME_THREATS.has(name)) {
    return { name, hostile: true, passiveUntilProvoked: false, archetype: 'extreme', baseThreat: 3.0 };
  }
  if (EXPLOSIVE_THREATS.has(name)) {
    return { name, hostile: true, passiveUntilProvoked: false, archetype: 'explosive', baseThreat: 2.5 };
  }
  if (RANGED_THREATS.has(name) || AERIAL_THREATS.has(name)) {
    const aerial = AERIAL_THREATS.has(name);
    const ranged = RANGED_THREATS.has(name);
    return {
      name,
      hostile: true,
      passiveUntilProvoked: false,
      archetype: ranged ? 'ranged' : 'melee',
      aerial,
      fleeDistance: aerial ? 32 : 16,
      baseThreat: ranged ? 1.45 : 1.5,
    };
  }
  if (HEAVY_MELEE_THREATS.has(name)) {
    return { name, hostile: true, passiveUntilProvoked: false, archetype: 'heavy_melee', baseThreat: 1.6 };
  }
  return { name, hostile: true, passiveUntilProvoked: false, archetype: 'melee', baseThreat: 1.0 };
}

/**
 * Minecraft 1.9+ weapon swing cooldown in milliseconds (with a small network margin).
 */
export function weaponCooldownMs(itemName: unknown): number {
  const n = normalizeItemName(itemName);
  if (!n) return 380;
  if (n === 'mace') return 1650;
  if (n.endsWith('_axe')) return 1050;
  if (n === 'trident') return 910;
  if (n.endsWith('_pickaxe') || n.endsWith('_shovel')) return 850;
  if (n.endsWith('_sword')) return 640;
  if (n.endsWith('_hoe')) return 480;
  return 380;
}

/**
 * Evaluate combat gear readiness from a unified inventory snapshot.
 */
export function evaluateCombatReadiness(inv: unknown): CombatReadiness {
  if (!inv) {
    return {
      bestWeapon: null,
      weaponScore: 0,
      hasShield: false,
      shieldEquipped: false,
      armorScore: 0,
      hasFood: false,
      readinessScore: 30,
    };
  }
  const items = readArrayField(inv, 'items');
  const armor = readArrayField(inv, 'armor');
  let bestWeapon: string | null = null;
  let weaponScore = 0;
  let hasFood = false;
  let hasShield = normalizeItemName(readField(readField(inv, 'offHand'), 'name')) === 'shield';
  const shieldEquipped = hasShield;

  for (const item of items) {
    const name = readItemName(item);
    const sw = scoreEquipmentItem(name, 'sword');
    const ax = scoreEquipmentItem(name, 'axe') * 0.92;
    const sc = Math.max(sw, ax);
    if (sc > weaponScore) {
      weaponScore = sc;
      bestWeapon = typeof name === 'string' ? name : String(name);
    }
    if (!hasShield && scoreEquipmentItem(name, 'shield') > 0) hasShield = true;
    if (!hasFood && foodScore(name) > 0) hasFood = true;
  }

  let armorScore = 0;
  for (const piece of armor) {
    const name = readItemName(piece);
    const s = Math.max(
      scoreEquipmentItem(name, 'helmet'),
      scoreEquipmentItem(name, 'chestplate'),
      scoreEquipmentItem(name, 'leggings'),
      scoreEquipmentItem(name, 'boots'),
    );
    armorScore += s;
  }

  // Normalized 0..100 readiness (weapon up to 45, armor up to 45, shield +10)
  const wNorm = Math.min(45, (weaponScore / 60) * 45);
  const aNorm = Math.min(45, (armorScore / 200) * 45);
  const sNorm = hasShield ? 10 : 0;
  return {
    bestWeapon,
    weaponScore: Math.round(weaponScore),
    hasShield,
    shieldEquipped,
    armorScore: Math.round(armorScore),
    hasFood,
    readinessScore: Math.round(wNorm + aNorm + sNorm),
  };
}

/**
 * Sample block coordinates along the 3D line between bot eye and target chest
 * to detect solid walls, floors, or ceilings separating them.
 */
export function sampleBarrierPositions(botPos: unknown, targetPos: unknown): BarrierPosition[] {
  const bot = readVec3(botPos);
  const target = readVec3(targetPos);
  if (!bot || !target) return [];

  const seen = new Set<string>();
  const out: BarrierPosition[] = [];
  const botFootX = Math.floor(bot.x);
  const botFootY = Math.floor(bot.y);
  const botFootZ = Math.floor(bot.z);
  const tgtX = Math.floor(target.x);
  const tgtY = Math.floor(target.y);
  const tgtZ = Math.floor(target.z);

  const push = (x: number, y: number, z: number, allowEndpoints = false): void => {
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const fz = Math.floor(z);
    if (!allowEndpoints) {
      if (fx === botFootX && fz === botFootZ && (fy === botFootY || fy === botFootY + 1)) return;
      if (fx === tgtX && fz === tgtZ && (fy === tgtY || fy === tgtY + 1)) return;
    }
    const key = `${fx},${fy},${fz}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ x: fx, y: fy, z: fz });
  };

  // Vertical floor / ceiling check when height differs significantly
  const dy = target.y - bot.y;
  if (Math.abs(dy) > 2.2) {
    const midY = Math.floor((target.y + bot.y) / 2);
    push(target.x, midY, target.z, true);
    if (dy < 0) {
      push(bot.x, botFootY - 1, bot.z, true); // target below: check floor under bot's feet
    } else {
      push(bot.x, botFootY + 2, bot.z, true); // target above: check ceiling above bot's head
    }
  }

  // 3D ray interior samples (eye -> target chest) at <=1 block intervals so 1-block walls are never skipped
  const dist = Math.hypot(target.x - bot.x, target.y - bot.y, target.z - bot.z);
  if (dist > 1.5) {
    const steps = Math.min(40, Math.max(1, Math.ceil(dist)));
    for (let i = 1; i <= steps; i++) {
      const t = i / (steps + 1);
      const sx = bot.x + (target.x - bot.x) * t;
      const sy = (bot.y + 1.4) + ((target.y + 1.0) - (bot.y + 1.4)) * t;
      const sz = bot.z + (target.z - bot.z) * t;
      push(sx, sy, sz, false);
    }
  }
  return out;
}

export function isSolidBarrierBlock(block: unknown): boolean {
  if (!isRecord(block) || block['isAir']) return false;
  const name = normalizeItemName(block['name']);
  if (!name || NON_BLOCKING_BARRIER_RE.test(name)) return false;
  if (block['solid'] === false || block['boundingBox'] === 'empty') return false;
  return block['solid'] === true || block['boundingBox'] === 'block';
}

/**
 * Verify there is no solid full-block wall separating bot eye and target chest.
 * Non-blocking foliage, water, fences, panes, crops and known partial Create
 * mechanical parts do not count as sight-blocking walls.
 */
export async function hasAttackLineOfSight(
  botPos: unknown,
  targetPos: unknown,
  blocksAt?: ((query: { readonly positions: readonly BarrierPosition[] }) => unknown) | null,
): Promise<boolean> {
  if (!blocksAt) return true;
  const bot = readVec3(botPos);
  const target = readVec3(targetPos);
  if (!bot || !target) return true;
  if (Math.abs(target.y - bot.y) > MELEE_LOS_MAX_VERTICAL) return false;
  const probes = sampleBarrierPositions(bot, target);
  if (!probes.length) return true;
  const res: unknown = await Promise.resolve()
    .then(() => blocksAt({ positions: probes }))
    .catch(() => null);
  if (!isRecord(res) || !isUnknownArray(res['blocks'])) return true;
  return !res['blocks'].some((block) => isSolidBarrierBlock(block));
}

const APPROACH_ANGLE_OFFSETS_DEG: readonly number[] = [0, 35, -35, 70, -70, 110, -110, 150, -150, 180];
const DEFAULT_APPROACH_RADII: readonly number[] = [2.6, 2.9, 2.3];

/**
 * Generate relaxed engagement landing cells within melee reach around a target,
 * ordered from the bot's approach side outward so pathfinding never forces the
 * bot to step into the target's exact block (water wheel / cogwheel / water / mob).
 */
export function buildCombatApproachCandidates(
  botPos: BarrierPosition,
  targetPos: BarrierPosition,
  radii: readonly number[] = DEFAULT_APPROACH_RADII,
): BarrierPosition[] {
  const dx = botPos.x - targetPos.x;
  const dz = botPos.z - targetPos.z;
  const baseAngle = Math.hypot(dx, dz) >= 0.05 ? Math.atan2(dz, dx) : 0;
  const targetY = Math.floor(targetPos.y);
  const botY = Math.floor(botPos.y);
  const yCandidates = Math.abs(botY - targetY) <= 1 ? [targetY, botY] : [targetY];
  const seen = new Set<string>();
  const out: BarrierPosition[] = [];

  for (const radius of radii) {
    if (!Number.isFinite(radius) || radius < 1.2) continue;
    for (const offsetDeg of APPROACH_ANGLE_OFFSETS_DEG) {
      const angle = baseAngle + (offsetDeg * Math.PI) / 180;
      const cx = Math.floor(targetPos.x + Math.cos(angle) * radius);
      const cz = Math.floor(targetPos.z + Math.sin(angle) * radius);
      for (const cy of yCandidates) {
        const key = `${cx},${cy},${cz}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ x: cx, y: cy, z: cz });
      }
    }
  }

  return out.slice(0, 16);
}

/**
 * Filter candidate hostiles, excluding those behind solid walls/floors/ceilings
 * using either a synchronous block reader or async `blocksAt`.
 */
export async function filterReachableHostiles<T extends CombatEntityLike>(
  entities: readonly (T | null | undefined)[] | null | undefined,
  botPos: unknown,
  options: FilterReachableHostilesOptions<T> = {},
): Promise<ReachableHostile<T>[]> {
  const {
    blockAt = null,
    blocksAt = null,
    maxDistance = 12,
    includeProvoked = false,
    provokedIds = null,
    knownHostile = null,
    includeBlocked = false,
  } = options;

  interface RawCandidate {
    readonly entity: T;
    readonly profile: HostileProfile;
    readonly distance: number;
    readonly remembered: boolean;
  }

  const raw: RawCandidate[] = [];
  for (const entity of entities ?? []) {
    if (!entity || !entity.position) continue;
    if (isProjectileEntity(entity)) continue;
    const profile = classifyHostile(entity.name);
    const remembered = knownHostile !== null && Boolean(knownHostile(entity.name, entity));
    if (!profile.hostile && !remembered) continue;
    const effectiveProfile: HostileProfile = remembered && !profile.hostile
      ? { ...profile, hostile: true, passiveUntilProvoked: false, archetype: 'remembered_hostile', baseThreat: 1.1 }
      : profile;
    const isProvoked = includeProvoked || provokedIds?.has(entity.id) === true;
    if (effectiveProfile.passiveUntilProvoked && !isProvoked) continue;
    let distance: number;
    if (typeof entity.distance === 'number') {
      distance = entity.distance;
    } else if (botPos) {
      distance = distanceBetweenPositions(entity.position, botPos);
    } else {
      distance = Infinity;
    }
    if (distance > maxDistance) continue;
    raw.push({ entity, profile: effectiveProfile, distance, remembered });
  }
  raw.sort((a, b) => a.distance - b.distance);

  if (!raw.length || !botPos || (!blocksAt && !blockAt)) return raw;

  const reachable: ReachableHostile<T>[] = [];
  for (const item of raw) {
    const probes = sampleBarrierPositions(botPos, item.entity.position);
    if (!probes.length) {
      reachable.push(item);
      continue;
    }
    let blocked = false;
    if (blockAt !== null) {
      for (const probe of probes) {
        const block = blockAt(probe);
        if (isSolidBarrierBlock(block)) {
          blocked = true;
          break;
        }
      }
    } else if (blocksAt !== null) {
      const res: unknown = await Promise.resolve()
        .then(() => blocksAt({ positions: probes }))
        .catch(() => null);
      const blocks = isRecord(res) && isUnknownArray(res['blocks']) ? res['blocks'] : [];
      if (blocks.some((block) => isSolidBarrierBlock(block))) {
        blocked = true;
      }
    }
    const verticalGap = Math.abs(coordinate(item.entity.position, 'y') - coordinate(botPos, 'y'));
    const retainBlocked = includeBlocked && Number.isFinite(verticalGap) && verticalGap <= 2.2;
    if (!blocked || retainBlocked) {
      reachable.push({ ...item, blocked });
    }
  }
  return reachable;
}

/**
 * Compute inverse-distance-weighted threat centroid so fleeing moves away from
 * ALL nearby threats simultaneously rather than running into a second mob.
 */
export function computeFleeOrigin(
  botPos: unknown,
  threats: readonly FleeThreatInput[] = [],
): FleeOrigin | null {
  if (!threats.length) {
    if (!botPos) return null;
    return {
      x: coordinate(botPos, 'x'),
      y: coordinate(botPos, 'y'),
      z: coordinate(botPos, 'z'),
      threatCount: 0,
    };
  }
  let wx = 0;
  let wy = 0;
  let wz = 0;
  let totalW = 0;
  for (const threat of threats) {
    const pos = firstTruthy(threat.entity?.position, threat.position);
    if (!pos) continue;
    const distance = Math.max(0.8, threat.distance ?? (botPos ? distanceBetweenPositions(pos, botPos) : 2));
    const mult = threat.profile?.baseThreat ?? 1.0;
    const w = mult / (distance * distance);
    wx += coordinate(pos, 'x') * w;
    wy += coordinate(pos, 'y') * w;
    wz += coordinate(pos, 'z') * w;
    totalW += w;
  }
  if (totalW <= 0) {
    const firstThreat = threats[0];
    const first = firstTruthy(firstThreat?.entity?.position, firstThreat?.position, botPos);
    if (!first) return null;
    return {
      x: coordinate(first, 'x'),
      y: coordinate(first, 'y'),
      z: coordinate(first, 'z'),
      threatCount: threats.length,
    };
  }
  return {
    x: Math.round((wx / totalW) * 100) / 100,
    y: Math.round((wy / totalW) * 100) / 100,
    z: Math.round((wz / totalW) * 100) / 100,
    threatCount: threats.length,
  };
}

/**
 * High-level tactical decision for an enemy encounter.
 */
export function decideEncounterAction<T extends CombatEntityLike = CombatEntityLike>(
  input: EncounterDecisionInput<T> = {},
): EncounterDecision<T> {
  const {
    state = {},
    threats = [],
    readiness = null,
    mode = 'free',
    preset = null,
    ownerPos = null,
    allowFight = true,
    fleeHealth = null,
    guardRadius = 8,
  } = input;

  if (!threats.length) return { action: 'none' };

  const ready = readiness ?? evaluateCombatReadiness(null);
  const rawHealth = state?.health;
  const health = typeof rawHealth === 'number' ? rawHealth : 20;
  const isBodyguard = mode === 'guard' || preset === 'bodyguard';
  const isStatue = preset === 'statue_safe';
  // Armed/shielded bots fight down to 2.5 hearts instead of fleeing at half health.
  const baseFleeHp = fleeHealth ?? (ready.bestWeapon !== null || ready.shieldEquipped ? 5 : 8);

  // Score each threat by urgency (proximity to bot + proximity to protected owner + archetype)
  const ranked: RankedThreat<T>[] = threats
    .map((threat): RankedThreat<T> => {
      const pos = threat.entity.position;
      const ownerDist = ownerPos && pos ? distanceBetweenPositions(pos, ownerPos) : Infinity;
      const effectiveDist = Math.min(threat.distance, isBodyguard ? ownerDist * 0.9 : ownerDist + 1.5);
      const urgency = (threat.profile.baseThreat * 10) / Math.max(1, effectiveDist);
      return { ...threat, ownerDist, effectiveDist, urgency };
    })
    .sort((a, b) => b.urgency - a.urgency);

  const primary = ranked[0];
  if (!primary) return { action: 'none' };
  const closeThreats = ranked.filter((threat) => threat.distance <= 6.5);
  const closeCreeper = ranked.find((threat) => (
    threat.profile.archetype === 'explosive'
    && (threat.distance <= 4.2 || (health <= 12 && threat.distance <= 5.5))
  ));
  const extremeThreat = ranked.find((threat) => (
    threat.profile.archetype === 'extreme' && threat.distance <= Math.max(10, guardRadius)
  ));
  const blockedCloseThreat = ranked.find((threat) => (
    threat.blocked === true && threat.distance <= Math.max(5.5, guardRadius * 0.75)
  ));
  // Two mobs do NOT scare an armed/shielded bot away; only genuine swarms or weak HP trigger retreat.
  const outnumbered = closeThreats.length >= 4
    || (closeThreats.length >= 3 && (health <= 10 || (!ready.shieldEquipped && ready.readinessScore < 30)));

  const fleeOrigin = computeFleeOrigin(state?.position, closeThreats.length ? closeThreats : ranked);

  // 1) Mandatory retreat conditions
  if (extremeThreat) {
    return { action: 'flee', reason: 'extreme_threat', primaryThreat: extremeThreat, fleeOrigin, threats: ranked };
  }
  if (closeCreeper) {
    return { action: 'flee', reason: 'creeper_proximity', primaryThreat: closeCreeper, fleeOrigin, threats: ranked };
  }
  if (blockedCloseThreat) {
    return { action: 'flee', reason: 'blocked_hostile_nearby', primaryThreat: blockedCloseThreat, fleeOrigin, threats: ranked };
  }
  if (health <= baseFleeHp) {
    return { action: 'flee', reason: 'low_health', primaryThreat: primary, fleeOrigin, threats: ranked };
  }
  if (outnumbered) {
    return { action: 'flee', reason: 'outnumbered', primaryThreat: primary, fleeOrigin, threats: ranked };
  }
  // A ranged attacker can repeatedly damage an unarmed bot before it reaches
  // melee range. Preserve survival when the bot has neither a weapon nor a
  // shield, even at full health.
  const rangedFleeDistance = Number(primary.profile.fleeDistance) || (primary.profile.aerial ? 32 : 16);
  if (
    primary.profile.archetype === 'ranged'
    && !ready.bestWeapon
    && !ready.hasShield
    && primary.distance <= rangedFleeDistance
  ) {
    return { action: 'flee', reason: 'undergeared_ranged_threat', primaryThreat: primary, fleeOrigin, threats: ranked };
  }
  if (!allowFight) {
    if (primary.distance <= 5.5) {
      return { action: 'flee', reason: 'avoid_combat', primaryThreat: primary, fleeOrigin, threats: ranked };
    }
    return { action: 'none' };
  }

  // 2) Statue-safe discipline: only engage targets within immediate melee reach
  if (isStatue && primary.distance > 4.0) {
    return { action: 'none' };
  }

  // 2b) Flying targets are only worth attacking during a low swoop. Do not
  // pathfind to a hover position in the air; evade until it enters reach.
  const targetPos = primary.entity.position;
  const botPos = state?.position;
  const verticalGap = targetPos && botPos
    ? Math.abs(coordinate(targetPos, 'y') - coordinate(botPos, 'y'))
    : 0;
  const aerialReachable = primary.distance <= AERIAL_MELEE_RANGE
    && (!Number.isFinite(verticalGap) || verticalGap <= AERIAL_MELEE_VERTICAL);
  if (primary.profile.aerial && !aerialReachable) {
    return { action: 'flee', reason: 'aerial_out_of_reach', primaryThreat: primary, fleeOrigin, threats: ranked };
  }

  // 3) Engage with tailored combat strategy
  let strategy: EngageStrategy = 'melee';
  if (primary.profile.archetype === 'explosive') strategy = 'kite_creeper';
  else if (primary.profile.archetype === 'ranged') strategy = 'shield_approach';

  // Use the shield whenever we own one, including single melee opponents.
  const useShield = ready.hasShield;

  return {
    action: 'engage',
    target: primary.entity,
    profile: primary.profile,
    strategy,
    useShield,
    cooldownMs: weaponCooldownMs(ready.bestWeapon),
    readiness: ready,
    threats: ranked,
  };
}
