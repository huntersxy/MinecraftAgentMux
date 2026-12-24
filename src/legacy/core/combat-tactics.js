/**
 * Unified Tactical Enemy Encounter Engine (`combat-tactics.js`).
 *
 * Pure, backend-agnostic decision helpers shared across:
 *  - `IdleController` (autonomous self-defense & bodyguard protection)
 *  - `AgentSkills.combat_engage` (active combat with kiting, shield & auto-flee)
 *  - `MineflayerNavigator` (active hostile avoidance & multi-threat flee centroid)
 *  - `MineflayerBackend` (under-attack detection)
 *
 * Kept free of Mineflayer/backend imports for fast, deterministic unit testing.
 */
import { foodScore, isHostileEntityName, normalizeItemName, scoreEquipmentItem } from './smelting-data.js';

export const PASSIVE_UNTIL_PROVOKED = new Set([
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

export const EXTREME_THREATS = new Set([
  'warden',
  'wither',
  'ender_dragon',
  'elder_guardian',
  'ravager',
  'evoker',
  'piglin_brute',
]);

export const EXPLOSIVE_THREATS = new Set(['creeper']);

export const RANGED_THREATS = new Set([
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

export const AERIAL_THREATS = new Set([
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

export const HEAVY_MELEE_THREATS = new Set([
  'vindicator',
  'hoglin',
  'zoglin',
  'wither_skeleton',
]);

const NON_BLOCKING_BARRIER_RE = /(air|grass|fern|flower|poppy|dandelion|tulip|sapling|torch|lantern|sign|carpet|snow$|vine|water|lava|rail|button|lever|pressure_plate|wire|repeater|comparator|sugar_cane|bamboo|wheat|carrots|potatoes|beetroots|cobweb|fire|leaves|fence|bars|chain|glass_pane)/i;

/**
 * Classify an entity name into a tactical threat profile.
 */
export function classifyHostile(entityName) {
  const name = normalizeItemName(entityName);
  if (!name) {
    return { name: '', hostile: false, passiveUntilProvoked: false, archetype: 'neutral', baseThreat: 0 };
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
export function weaponCooldownMs(itemName) {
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
export function evaluateCombatReadiness(inv) {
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
  const items = inv.items || [];
  const armor = inv.armor || [];
  let bestWeapon = null;
  let weaponScore = 0;
  let hasFood = false;
  let hasShield = normalizeItemName(inv.offHand?.name) === 'shield';
  const shieldEquipped = hasShield;

  for (const it of items) {
    const sw = scoreEquipmentItem(it?.name, 'sword');
    const ax = scoreEquipmentItem(it?.name, 'axe') * 0.92;
    const sc = Math.max(sw, ax);
    if (sc > weaponScore) {
      weaponScore = sc;
      bestWeapon = it.name;
    }
    if (!hasShield && scoreEquipmentItem(it?.name, 'shield') > 0) hasShield = true;
    if (!hasFood && foodScore(it?.name) > 0) hasFood = true;
  }

  let armorScore = 0;
  for (const piece of armor) {
    const s = Math.max(
      scoreEquipmentItem(piece?.name, 'helmet'),
      scoreEquipmentItem(piece?.name, 'chestplate'),
      scoreEquipmentItem(piece?.name, 'leggings'),
      scoreEquipmentItem(piece?.name, 'boots'),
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
export function sampleBarrierPositions(botPos, targetPos) {
  if (!botPos || !targetPos) return [];
  const bx = Number(botPos.x), by = Number(botPos.y), bz = Number(botPos.z);
  const tx = Number(targetPos.x), ty = Number(targetPos.y), tz = Number(targetPos.z);
  if (![bx, by, bz, tx, ty, tz].every(Number.isFinite)) return [];

  const seen = new Set();
  const out = [];
  const botFootX = Math.floor(bx), botFootY = Math.floor(by), botFootZ = Math.floor(bz);
  const tgtX = Math.floor(tx), tgtY = Math.floor(ty), tgtZ = Math.floor(tz);

  const push = (x, y, z, allowEndpoints = false) => {
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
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
  const dy = ty - by;
  if (Math.abs(dy) > 2.2) {
    const midY = Math.floor((ty + by) / 2);
    push(tx, midY, tz, true);
    if (dy < 0) {
      push(bx, botFootY - 1, bz, true); // target below: check floor under bot's feet
    } else {
      push(bx, botFootY + 2, bz, true); // target above: check ceiling above bot's head
    }
  }

  // 3D ray interior samples (eye -> target chest) at <=1 block intervals so 1-block walls are never skipped
  const dist = Math.hypot(tx - bx, ty - by, tz - bz);
  if (dist > 1.5) {
    const steps = Math.min(40, Math.max(1, Math.ceil(dist)));
    for (let i = 1; i <= steps; i++) {
      const t = i / (steps + 1);
      const sx = bx + (tx - bx) * t;
      const sy = (by + 1.4) + ((ty + 1.0) - (by + 1.4)) * t;
      const sz = bz + (tz - bz) * t;
      push(sx, sy, sz, false);
    }
  }
  return out;
}

export function isSolidBarrierBlock(block) {
  if (!block || block.isAir) return false;
  const name = normalizeItemName(block.name);
  if (!name || NON_BLOCKING_BARRIER_RE.test(name)) return false;
  if (block.solid === false || block.boundingBox === 'empty') return false;
  return block.solid === true || block.boundingBox === 'block';
}

/**
 * Filter candidate hostiles, excluding those behind solid walls/floors/ceilings
 * using either a synchronous block reader (Mineflayer) or async `blocksAt`.
 */
export async function filterReachableHostiles(entities, botPos, { blocksAt = null, blockAt = null, maxDistance = 12, includeProvoked = false, provokedIds = null, knownHostile = null, includeBlocked = false } = {}) {
  const raw = (entities || [])
    .map((e) => {
      if (!e?.position) return null;
      const profile = classifyHostile(e.name);
      const remembered = typeof knownHostile === 'function' && Boolean(knownHostile(e.name, e));
      if (!profile.hostile && !remembered) return null;
      const effectiveProfile = remembered && !profile.hostile
        ? { ...profile, hostile: true, passiveUntilProvoked: false, archetype: 'remembered_hostile', baseThreat: 1.1 }
        : profile;
      const isProvoked = includeProvoked || (provokedIds && provokedIds.has(e.id));
      if (effectiveProfile.passiveUntilProvoked && !isProvoked) return null;
      const dist = typeof e.distance === 'number'
        ? e.distance
        : botPos
          ? Math.hypot(e.position.x - botPos.x, e.position.y - botPos.y, e.position.z - botPos.z)
          : Infinity;
      if (dist > maxDistance) return null;
      return { entity: e, profile: effectiveProfile, distance: dist, remembered };
    })
    .filter(Boolean)
    .sort((a, b) => a.distance - b.distance);

  if (!raw.length || !botPos || (!blocksAt && !blockAt)) return raw;

  const reachable = [];
  for (const item of raw) {
    const probes = sampleBarrierPositions(botPos, item.entity.position);
    if (!probes.length) {
      reachable.push(item);
      continue;
    }
    let blocked = false;
    if (typeof blockAt === 'function') {
      for (const p of probes) {
        const b = blockAt(p);
        if (isSolidBarrierBlock(b)) {
          blocked = true;
          break;
        }
      }
    } else if (typeof blocksAt === 'function') {
      const res = await Promise.resolve().then(() => blocksAt({ positions: probes })).catch(() => null);
      if ((res?.blocks || []).some((b) => isSolidBarrierBlock(b))) {
        blocked = true;
      }
    }
    const verticalGap = Math.abs(Number(item.entity?.position?.y) - Number(botPos?.y));
    const retainBlocked = includeBlocked && Number.isFinite(verticalGap) && verticalGap <= 2.2;
    if (!blocked || retainBlocked) reachable.push({ ...item, blocked });
  }
  return reachable;
}

/**
 * Compute inverse-distance-weighted threat centroid so fleeing moves away from
 * ALL nearby threats simultaneously rather than running into a second mob.
 */
export function computeFleeOrigin(botPos, threats = []) {
  if (!threats.length) {
    return botPos ? { x: botPos.x, y: botPos.y, z: botPos.z, threatCount: 0 } : null;
  }
  let wx = 0, wy = 0, wz = 0, totalW = 0;
  for (const t of threats) {
    const pos = t.entity?.position || t.position;
    if (!pos) continue;
    const dist = Math.max(0.8, t.distance ?? (botPos ? Math.hypot(pos.x - botPos.x, pos.y - botPos.y, pos.z - botPos.z) : 2));
    const mult = t.profile?.baseThreat ?? 1.0;
    const w = mult / (dist * dist);
    wx += pos.x * w;
    wy += pos.y * w;
    wz += pos.z * w;
    totalW += w;
  }
  if (totalW <= 0) {
    const first = threats[0].entity?.position || threats[0].position || botPos;
    return first ? { x: first.x, y: first.y, z: first.z, threatCount: threats.length } : null;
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
export function decideEncounterAction({
  state = {},
  threats = [],
  readiness = null,
  mode = 'free',
  preset = null,
  ownerPos = null,
  allowFight = true,
  fleeHealth = null,
  guardRadius = 8,
} = {}) {
  if (!threats.length) return { action: 'none' };

  const ready = readiness || evaluateCombatReadiness(null);
  const health = typeof state?.health === 'number' ? state.health : 20;
  const isBodyguard = mode === 'guard' || preset === 'bodyguard';
  const isStatue = preset === 'statue_safe';

  const baseFleeHp = fleeHealth !== null && fleeHealth !== undefined
    ? fleeHealth
    : 10;

  // Score each threat by urgency (proximity to bot + proximity to protected owner + archetype)
  const ranked = threats.map((t) => {
    const pos = t.entity?.position;
    const ownerDist = ownerPos && pos ? Math.hypot(pos.x - ownerPos.x, pos.y - ownerPos.y, pos.z - ownerPos.z) : Infinity;
    const effectiveDist = Math.min(t.distance, isBodyguard ? ownerDist * 0.9 : ownerDist + 1.5);
    const urgency = (t.profile.baseThreat * 10) / Math.max(1, effectiveDist);
    return { ...t, ownerDist, effectiveDist, urgency };
  }).sort((a, b) => b.urgency - a.urgency);

  const primary = ranked[0];
  const closeThreats = ranked.filter((t) => t.distance <= 6.5);
  const closeCreeper = ranked.find((t) => t.profile.archetype === 'explosive' && (t.distance <= 4.2 || (health <= 12 && t.distance <= 5.5)));
  const extremeThreat = ranked.find((t) => t.profile.archetype === 'extreme' && t.distance <= Math.max(10, guardRadius));
  const blockedCloseThreat = ranked.find((t) => t.blocked && t.distance <= Math.max(5.5, guardRadius * 0.75));
  const outnumbered = closeThreats.length >= 3 || (closeThreats.length >= 2 && !isBodyguard && (health <= 13 || ready.readinessScore < 25));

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
  if (primary.profile.archetype === 'ranged' && !ready.bestWeapon && !ready.hasShield && primary.distance <= rangedFleeDistance) {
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
  const targetPos = primary.entity?.position;
  const botPos = state?.position;
  const verticalGap = targetPos && botPos
    ? Math.abs(Number(targetPos.y) - Number(botPos.y))
    : 0;
  const aerialReachable = primary.distance <= AERIAL_MELEE_RANGE
    && (!Number.isFinite(verticalGap) || verticalGap <= AERIAL_MELEE_VERTICAL);
  if (primary.profile.aerial && !aerialReachable) {
    return { action: 'flee', reason: 'aerial_out_of_reach', primaryThreat: primary, fleeOrigin, threats: ranked };
  }

  // 3) Engage with tailored combat strategy
  let strategy = 'melee';
  if (primary.profile.archetype === 'explosive') strategy = 'kite_creeper';
  else if (primary.profile.archetype === 'ranged') strategy = 'shield_approach';

  const useShield = ready.hasShield && (strategy === 'shield_approach' || strategy === 'kite_creeper' || closeThreats.length >= 2);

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
