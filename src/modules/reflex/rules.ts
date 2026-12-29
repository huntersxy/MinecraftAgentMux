/**
 * Pure survival-reflex policy (zero I/O, zero wall-clock access).
 *
 * Migrated from the legacy `SurvivalReflexEngine` plus the reflex-adjacent
 * policies in the idle controller / night-safety behavior. Combat tactics and
 * damage classification are reused from the `combat` module (never copied).
 * All times are supplied by the caller (epoch milliseconds) and all world
 * data crosses the boundary as `unknown` narrowed by guards.
 */
import {
  DANGER_HEALTH,
  assessDamage,
  classifyDamageSource,
  classifyHostile,
  computeFleeOrigin,
  decideEncounterAction,
  evaluateCombatReadiness,
  isPlayerSource,
  unsafeHealth,
} from '../combat/index.ts';
import type {
  CombatEntityLike,
  DamageAssessment,
  DamageReason,
  EncounterDecision,
  EngageDecision,
  FleeOrigin,
  HostileProfile,
  RankedThreat,
  TacticalThreat,
} from '../combat/index.ts';
import { assessStructuralMaterial } from '../building/index.ts';
import { foodCandidateNames, inventoryItems } from '../inventory/index.ts';
import {
  blockNameOf,
  foodScore,
  isHazardBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSolidSupportBlock,
  normalizeItemName,
} from '../knowledge/index.ts';
import type { ThreatPriority, ThreatSignal, ThreatTarget, WorldSignalSource } from '../perception/index.ts';
import type {
  AutoEatNeed,
  AutoEatPlan,
  DeathSafetyDeadline,
  NormalizedReflexState,
  ReflexBlockInspection,
  ReflexColumnCandidate,
  ReflexConfig,
  ReflexConfigKey,
  ReflexCooldownKey,
  ReflexDecision,
  ReflexDecisionTarget,
  ReflexDefenseAction,
  ReflexDefenseState,
  ReflexDefenseSummary,
  ReflexEmergencyStepPlan,
  ReflexEntityRecord,
  ReflexFleePlan,
  ReflexHazardFieldRef,
  ReflexHazardFieldRouteOutcome,
  ReflexHazardRef,
  ReflexInterruptRequest,
  ReflexSafetyProbe,
  ReflexSafetySelection,
  ReflexVec3,
} from './types.ts';

export const DEFAULT_REFLEX_CONFIG: ReflexConfig = Object.freeze({
  enabled: true,
  autoRespawn: true,
  respawnSafety: true,
  drowningEscape: true,
  autoEat: true,
  hazardEscape: true,
  underAttackDefense: true,
});

export const REFLEX_CONFIG_KEYS: readonly ReflexConfigKey[] = Object.freeze([
  'enabled',
  'autoRespawn',
  'respawnSafety',
  'drowningEscape',
  'autoEat',
  'hazardEscape',
  'underAttackDefense',
]);

export const AUTO_RESPAWN_COOLDOWN_MS = 5000;
export const DEATH_SAFETY_LOCK_MS = 120000;
export const DEATH_SAFETY_RECORD_INTERVAL_MS = 5000;
export const DROWNING_OXYGEN_THRESHOLD = 8;
export const DROWNING_COOLDOWN_MS = 8000;
export const DROWNING_TRAPPED_RETRY_MS = 2000;
export const DROWNING_BUOYANCY_TICKS = 20;
export const DROWNING_FALLBACK_JUMP_TICKS = 12;
export const DROWNING_SURFACE_RADIUS = 12;
export const DROWNING_SURFACE_TIMEOUT_MS = 12000;
export const HUNGER_EAT_THRESHOLD = 14;
export const INJURED_HEALTH_THRESHOLD = 12;
export const INJURED_FOOD_ROOM = 20;
export const AUTO_EAT_COOLDOWN_MS = 4000;
export const AUTO_EAT_NO_FOOD_PENALTY_MS = 15000;
export const AUTO_EAT_RETRY_MS = 1200;
export const AUTO_EAT_UNKNOWN_INVENTORY_RETRY_MS = 1500;
export const IMMEDIATE_THREAT_RADIUS = 6;
export const HAZARD_ESCAPE_COOLDOWN_MS = 2500;
export const HAZARD_FLEE_DISTANCE = 7;
export const HAZARD_FLEE_TIMEOUT_MS = 12000;
export const HAZARD_FIELD_ESCAPE_COOLDOWN_MS = 10000;
export const HAZARD_FIELD_BLOCKED_COOLDOWN_MS = 15000;
export const HAZARD_FIELD_SEARCH_RADIUS = 8;
export const HAZARD_FIELD_ESCAPE_DISTANCE = 14;
export const HAZARD_FIELD_NAV_FLEE_DISTANCE = 12;
export const HAZARD_FIELD_ROUTE_CHECK_DELAY_MS = 17000;
export const HAZARD_FIELD_ROUTE_MIN_TRAVELED = 1;
export const HAZARD_FIELD_MAX_ENTRIES = 64;
export const DEFENSE_MAX_DURATION_MS = 45000;
export const DEFENSE_SAFE_CONFIRM_MS = 1400;
export const UNREACHABLE_TARGET_TTL_MS = 12000;
export const UNREACHABLE_TARGET_MIN_TTL_MS = 1000;
export const FLEE_COOLDOWN_MS = 3500;
export const FLEE_MIN_DISTANCE = 14;
export const FLEE_MAX_DISTANCE = 32;
export const FLEE_DEFAULT_DISTANCE = 16;
export const FLEE_DIRECT_STEP_DURATION_MS = 900;
export const UNATTRIBUTED_ATTACK_WINDOW_MS = 5000;
export const UNATTRIBUTED_NEAREST_RADIUS = 8;
export const REFLEX_MAX_HITS = 5;
export const BODYGUARD_MAX_HITS = 6;
export const COMBAT_ENGAGE_TIMEOUT_MS = 5000;
export const RESPAWN_SAFETY_MAX_RADIUS = 6;
export const RESPAWN_SAFETY_MAX_CANDIDATES = 360;
export const NIGHT_SAFETY_MAX_RADIUS = 8;
export const NIGHT_SAFETY_MAX_CANDIDATES = 600;
export const NIGHT_SAFETY_TIMEOUT_MS = 12000;
export const NIGHT_COVER_COOLDOWN_MS = 20000;
export const RESPAWN_SAFETY_TIMEOUT_MS = 10000;
export const AUTO_SLEEP_COOLDOWN_MS = 45000;
export const OWNER_ONLINE_SCAN_RADIUS = 48;
export const DEFAULT_POLICY_RADIUS = 16;
export const THREAT_PRIORITY_ORDER: Readonly<Record<ThreatPriority, number>> = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});
export const THREAT_DEFAULT_DEBOUNCE_MS = 3000;
export const THREAT_DEFAULT_MAX_AGE_MS = 10000;
export const THREAT_DEFAULT_MIN_CONFIDENCE = 0.5;
export const THREAT_FUTURE_SKEW_MS = 5000;
export const THREAT_DEFAULT_MIN_PRIORITY: ThreatPriority = 'high';
export const THREAT_MAX_ENTRIES = 256;

export const REFLEX_DECISION_PRIORITY = Object.freeze({
  respawn: 100,
  drowning: 95,
  lowHealthRetreat: 90,
  defense: 85,
  hazard: 85,
  fight: 70,
  defensePending: 65,
  eat: 50,
  safetyLock: 40,
  sleep: 35,
  cover: 30,
  none: 0,
});

export const LOW_HEALTH_ALLOWED_ACTIONS: readonly string[] = Object.freeze([
  'respawn',
  'switch_hotbar',
  'equip',
  'drop_item',
]);

// Low health never locks self-defense, digging out, pillaring up, or eating/travel:
// locking those actions at low HP traps the bot and prevents healing/escape.
export const LOW_HEALTH_BLOCKED_ACTIONS: readonly string[] = Object.freeze([]);

export const UNREACHABLE_ABORT_REASONS: ReadonlySet<string> = new Set<string>([
  'TARGET_UNREACHABLE',
  'TARGET_OUT_OF_REACH',
  'TARGET_NOT_FOUND',
  'NO_PATH',
  'NAVIGATION_TIMEOUT',
  'NAVIGATION_FAILED',
]);

export type ReflexConfigPatch = { -readonly [K in keyof ReflexConfig]?: boolean };

const THREAT_PRIORITIES: ReadonlySet<string> = new Set<string>(['low', 'medium', 'high', 'critical']);
const THREAT_SOURCES: ReadonlySet<string> = new Set<string>(['protocol-self', 'protocol-observed', 'adapter-mod', 'memory-prior', 'runtime']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function toEpochMs(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function readVec3(value: unknown): ReflexVec3 | null {
  if (!isRecord(value)) return null;
  const x = toFiniteNumber(value['x']);
  const y = toFiniteNumber(value['y']);
  const z = toFiniteNumber(value['z']);
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

export function floorVec3(position: ReflexVec3): ReflexVec3 {
  return { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
}

export interface ReflexOriginXZ {
  readonly x: number;
  readonly y: number | null;
  readonly z: number;
}

export function readOriginXZ(value: unknown): ReflexOriginXZ | null {
  if (!isRecord(value)) return null;
  const x = toFiniteNumber(value['x']);
  const z = toFiniteNumber(value['z']);
  if (x === null || z === null) return null;
  return { x, y: toFiniteNumber(value['y']), z };
}

export function normalizeReflexConfigPatch(patch: unknown): ReflexConfigPatch {
  if (!isRecord(patch)) return {};
  const next: ReflexConfigPatch = {};
  if (patch['enabled'] !== undefined) next.enabled = Boolean(patch['enabled']);
  if (patch['autoRespawn'] !== undefined) next.autoRespawn = Boolean(patch['autoRespawn']);
  if (patch['respawnSafety'] !== undefined) next.respawnSafety = Boolean(patch['respawnSafety']);
  if (patch['drowningEscape'] !== undefined) next.drowningEscape = Boolean(patch['drowningEscape']);
  if (patch['autoEat'] !== undefined) next.autoEat = Boolean(patch['autoEat']);
  if (patch['hazardEscape'] !== undefined) next.hazardEscape = Boolean(patch['hazardEscape']);
  if (patch['underAttackDefense'] !== undefined) next.underAttackDefense = Boolean(patch['underAttackDefense']);
  return next;
}

export function mergeReflexConfig(base: ReflexConfig = DEFAULT_REFLEX_CONFIG, patch?: unknown): ReflexConfig {
  return { ...base, ...normalizeReflexConfigPatch(patch) };
}

export function normalizeReflexState(state: unknown): NormalizedReflexState {
  const record = isRecord(state) ? state : {};
  const game = isRecord(record['game']) ? record['game'] : {};
  const rawGameMode = typeof game['gameMode'] === 'string' ? game['gameMode'] : record['gameMode'];
  const gameMode = typeof rawGameMode === 'string' ? rawGameMode.trim().toLowerCase() : '';
  const position = readVec3(record['position']);
  const blockPosition = readVec3(record['blockPosition']) ?? (position ? floorVec3(position) : null);
  const health = toFiniteNumber(record['health']) ?? 20;
  const food = toFiniteNumber(record['food']) ?? 20;
  const oxygen = toFiniteNumber(record['oxygen']);
  const time = isRecord(record['time']) ? record['time'] : null;
  const rawIsDay = time ? time['isDay'] : undefined;
  const isDay = typeof rawIsDay === 'boolean' ? rawIsDay : null;
  const weather = isRecord(record['weather']) ? record['weather'] : null;
  const thunderState = weather ? toFiniteNumber(weather['thunderState']) : null;
  const thunder = thunderState !== null && thunderState > 0;
  const username = typeof record['username'] === 'string' ? record['username'] : '';
  const dimension = typeof game['dimension'] === 'string'
    ? game['dimension']
    : (typeof record['dimension'] === 'string' ? record['dimension'] : '');
  return {
    inWorld: record['inWorld'] === true,
    dead: record['dead'] === true,
    health,
    food,
    oxygen,
    inWater: record['inWater'] === true,
    isSleeping: record['isSleeping'] === true,
    position,
    blockPosition,
    username,
    dimension,
    gameMode,
    nonSurvival: gameMode === 'creative' || gameMode === 'spectator',
    isDay,
    thunder,
    nightOrStorm: isDay === false || thunder,
  };
}

export function isNonSurvivalMode(state: unknown): boolean {
  return normalizeReflexState(state).nonSurvival;
}

export function isNightOrStorm(state: unknown): boolean {
  return normalizeReflexState(state).nightOrStorm;
}

export function isOverworldDimension(dimension: unknown): boolean {
  if (typeof dimension !== 'string' || dimension.trim() === '') return true;
  const key = dimension.trim().toLowerCase();
  if (key === 'end' || key.endsWith(':end')) return false;
  return !key.includes('nether') && !key.includes('the_end');
}

export function evaluateLowHealthGate(state: unknown, action?: unknown): {
  readonly blocked: boolean;
  readonly dangerous: boolean;
  readonly health: number | null;
  readonly reason: 'DANGER_LOW_HEALTH' | null;
  readonly dangerHealth: number;
} {
  const record = isRecord(state) ? state : null;
  const health = record ? toFiniteNumber(record['health']) : null;
  const actionKey = typeof action === 'string' ? action.trim().toLowerCase() : null;
  const dangerous = actionKey === null
    ? true
    : LOW_HEALTH_BLOCKED_ACTIONS.includes(actionKey) && !LOW_HEALTH_ALLOWED_ACTIONS.includes(actionKey);
  const blocked = dangerous && unsafeHealth(state);
  return {
    blocked,
    dangerous,
    health,
    reason: blocked ? 'DANGER_LOW_HEALTH' : null,
    dangerHealth: DANGER_HEALTH,
  };
}

export function isDangerousActionBlockedByLowHealth(state: unknown, action?: unknown): boolean {
  return evaluateLowHealthGate(state, action).blocked;
}

export interface DamageTriggerEvaluation {
  readonly trigger: boolean;
  readonly assessment: DamageAssessment;
  readonly reason: DamageReason;
}

/** Mirrors `notifyUnderAttack`: explicit `danger:false` suppresses, else combat classification decides. */
export function evaluateDamageTrigger(data: unknown, recent: readonly unknown[] = []): DamageTriggerEvaluation {
  const assessment = assessDamage(data, recent);
  const explicitDanger = isRecord(data) && typeof data['danger'] === 'boolean' ? data['danger'] : null;
  return {
    trigger: explicitDanger ?? assessment.danger,
    assessment,
    reason: assessment.reason,
  };
}

export function autoEatNeed(state: unknown): AutoEatNeed {
  const normalized = normalizeReflexState(state);
  if (normalized.food <= HUNGER_EAT_THRESHOLD) return 'hungry';
  if (normalized.health <= INJURED_HEALTH_THRESHOLD && normalized.food < INJURED_FOOD_ROOM) return 'injured_with_room';
  return 'none';
}

export function hasEdibleFood(inventory: unknown): boolean {
  return inventoryItems(inventory).some((item) => item.count > 0 && foodScore(item.name) > 0);
}

/** Highest-preference edible item; normal food wins unless health is at/below danger. */
export function selectFoodItem(inventory: unknown, health: number): string | null {
  const edible = inventoryItems(inventory).filter((item) => item.count > 0);
  const names = foodCandidateNames(edible, health);
  return names[0] ?? null;
}

export function planAutoEat(
  state: unknown,
  inventory: unknown,
  options: { readonly hasInventory?: boolean } = {},
): AutoEatPlan {
  const normalized = normalizeReflexState(state);
  const need = autoEatNeed(state);
  const hasInventory = options.hasInventory ?? (inventory !== null && inventory !== undefined);
  const item = need === 'none' || !hasInventory ? null : selectFoodItem(inventory, normalized.health);
  return {
    needed: need !== 'none',
    need,
    item,
    health: normalized.health,
    food: normalized.food,
  };
}

export function normalizeHazardRef(value: unknown): ReflexHazardRef | null {
  if (!isRecord(value)) return null;
  const name = typeof value['name'] === 'string' && value['name'] !== '' ? value['name'] : null;
  return {
    name,
    pos: readVec3(value['pos']) ?? readVec3(value['position']),
    remembered: value['remembered'] === true,
  };
}

export function hazardFieldKey(field: unknown): string {
  const center = isRecord(field) ? readVec3(field['center']) : null;
  const x = center ? center.x : 0;
  const y = center ? center.y : 0;
  const z = center ? center.z : 0;
  return `${Math.round(x)},${Math.round(y)},${Math.round(z)}`;
}

export function normalizeHazardFieldRef(value: unknown): ReflexHazardFieldRef | null {
  if (!isRecord(value)) return null;
  return {
    key: hazardFieldKey(value),
    center: readVec3(value['center']),
    count: toFiniteNumber(value['count']) ?? 0,
    nearest: readVec3(value['nearest']),
  };
}

/** Rotating 90-degree escape heading (0.5-block grid) from a dense hazard field. */
export function buildHazardFieldEscapePlan(
  position: ReflexVec3,
  field: ReflexHazardFieldRef,
  attempt: number,
): ReflexFleePlan {
  const centerX = field.center ? field.center.x : position.x;
  const centerZ = field.center ? field.center.z : position.z;
  const dx = position.x - centerX;
  const dz = position.z - centerZ;
  const rawLength = Math.hypot(dx, dz);
  const length = rawLength > 0 && Number.isFinite(rawLength) ? rawLength : 1;
  const baseAngle = Math.atan2(dz / length, dx / length);
  const normalizedAttempt = ((Math.trunc(attempt) % 4) + 4) % 4;
  const angle = baseAngle + normalizedAttempt * (Math.PI / 2);
  const targetX = Math.round((position.x + Math.cos(angle) * HAZARD_FIELD_ESCAPE_DISTANCE) * 2) / 2;
  const targetZ = Math.round((position.z + Math.sin(angle) * HAZARD_FIELD_ESCAPE_DISTANCE) * 2) / 2;
  return {
    angle,
    target: { x: targetX, z: targetZ },
    nextAttempt: (normalizedAttempt + 1) % 4,
  };
}

export function evaluateHazardFieldRouteOutcome(snapshot: unknown): ReflexHazardFieldRouteOutcome {
  if (!isRecord(snapshot)) {
    return { blocked: false, state: null, traveledDistance: null, reason: null };
  }
  const rawTask = isRecord(snapshot['task']) ? snapshot['task'] : snapshot;
  const state = typeof rawTask['state'] === 'string' ? rawTask['state'] : null;
  const error = isRecord(rawTask['error']) ? rawTask['error'] : null;
  const errorDetails = error && isRecord(error['details']) ? error['details'] : null;
  const rawReason = error ? (error['reason'] ?? errorDetails?.['reason']) : undefined;
  const reason = typeof rawReason === 'string' && rawReason !== '' ? rawReason : null;
  const result = isRecord(rawTask['result']) ? rawTask['result'] : null;
  const traveledDistance = result ? toFiniteNumber(result['traveledDistance']) : null;
  const failed = state === 'failed'
    || (state === 'completed' && traveledDistance !== null && traveledDistance < HAZARD_FIELD_ROUTE_MIN_TRAVELED);
  return {
    blocked: failed,
    state,
    traveledDistance,
    reason: failed ? (reason ?? 'NO_PROGRESS') : reason,
  };
}

export function isBodyguardMode(mode: unknown, preset: unknown): boolean {
  return mode === 'guard' || preset === 'bodyguard';
}

export interface DefenseRanges {
  readonly guardRange: number;
  readonly scanRange: number;
  readonly baseRadius: number;
}

export function finiteRadius(value: number, fallback: number = DEFAULT_POLICY_RADIUS): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, value);
}

export function computeDefenseRanges(input: {
  readonly reflexOnly: boolean;
  readonly isBodyguard: boolean;
  readonly night: boolean;
  readonly baseRadius: number;
}): DefenseRanges {
  const baseRadius = finiteRadius(input.baseRadius);
  const guardRange = input.isBodyguard
    ? Math.min(input.night ? 24 : 12, Math.max(12, baseRadius))
    : (input.reflexOnly ? 12 : Math.min(8, baseRadius));
  const scanRange = input.isBodyguard && input.night
    ? Math.max(32, guardRange)
    : Math.max(input.reflexOnly ? 16 : 14, Math.min(20, baseRadius));
  return { guardRange, scanRange, baseRadius };
}

export function fleeDistanceOf(profile: HostileProfile | null | undefined): number {
  if (!profile) return FLEE_DEFAULT_DISTANCE;
  if (typeof profile.fleeDistance === 'number' && Number.isFinite(profile.fleeDistance) && profile.fleeDistance > 0) {
    return profile.fleeDistance;
  }
  return profile.aerial ? 32 : FLEE_DEFAULT_DISTANCE;
}

export function isDefenseDecisionThreat(
  threat: { readonly distance: number; readonly profile: HostileProfile },
  ranges: { readonly isBodyguard: boolean; readonly guardRange: number; readonly scanRange: number },
): boolean {
  if (ranges.isBodyguard) return threat.distance <= ranges.guardRange;
  if (threat.distance <= ranges.guardRange) return true;
  const profile = threat.profile;
  const reaching = profile.archetype === 'extreme' || profile.archetype === 'ranged' || profile.aerial === true;
  if (!reaching) return false;
  return threat.distance <= Math.min(ranges.scanRange, Math.max(ranges.guardRange, fleeDistanceOf(profile)));
}

export function filterDefenseDecisionThreats<T extends CombatEntityLike>(
  threats: readonly TacticalThreat<T>[],
  ranges: { readonly isBodyguard: boolean; readonly guardRange: number; readonly scanRange: number },
): TacticalThreat<T>[] {
  return threats.filter((threat) => isDefenseDecisionThreat(threat, ranges));
}

export function createDefenseState(): ReflexDefenseState {
  return {
    active: false,
    startedAt: 0,
    lastHitAt: 0,
    safeSince: 0,
    lastThreatAt: 0,
    lastAction: null,
    lastReason: null,
    evadeFrom: null,
    unattributed: false,
  };
}

function normalizeEvadeVec(value: unknown): ReflexVec3 | null {
  const origin = readOriginXZ(value);
  if (!origin) return null;
  return { x: origin.x, y: origin.y ?? 0, z: origin.z };
}

export function noteDefenseHit(
  state: ReflexDefenseState,
  nowMs: number,
  input: { readonly attacker?: unknown; readonly evadeFrom?: unknown; readonly unattributed?: boolean } = {},
): ReflexDefenseState {
  const startedAt = !state.active || nowMs - state.startedAt > DEFENSE_MAX_DURATION_MS ? nowMs : state.startedAt;
  const unattributed = input.unattributed === true;
  let evadeFrom = state.evadeFrom;
  if (unattributed) {
    const vector = normalizeEvadeVec(input.evadeFrom);
    if (vector) evadeFrom = vector;
  } else if (input.attacker) {
    evadeFrom = null;
  }
  return {
    ...state,
    active: true,
    startedAt,
    lastHitAt: nowMs,
    safeSince: 0,
    lastThreatAt: nowMs,
    unattributed,
    evadeFrom,
  };
}

export function clearDefenseState(state: ReflexDefenseState): ReflexDefenseState {
  return {
    ...state,
    active: false,
    safeSince: 0,
    lastAction: null,
    lastReason: null,
  };
}

export function expireDefenseState(
  state: ReflexDefenseState,
  nowMs: number,
): { readonly state: ReflexDefenseState; readonly endedReason: string | null } {
  if (!state.active) return { state, endedReason: null };
  if (nowMs - state.startedAt > DEFENSE_MAX_DURATION_MS) {
    return { state: clearDefenseState(state), endedReason: 'max_duration' };
  }
  return { state, endedReason: null };
}

export function markDefenseAction(
  state: ReflexDefenseState,
  action: ReflexDefenseAction,
  reason: string,
): ReflexDefenseState {
  if (!state.active) return state;
  return { ...state, lastAction: action, lastReason: reason };
}

export function summarizeDefense(state: ReflexDefenseState, safetyLocked: boolean): ReflexDefenseSummary {
  return {
    active: state.active,
    startedAt: state.startedAt,
    lastHitAt: state.lastHitAt,
    lastThreatAt: state.lastThreatAt,
    lastAction: state.lastAction,
    lastReason: state.lastReason,
    unattributed: state.unattributed,
    evadeFrom: state.evadeFrom,
    safetyLocked,
  };
}

export interface UnderAttackContext {
  readonly attacker: Record<string, unknown> | null;
  readonly attackerName: string;
  readonly evadeFrom: ReflexVec3 | null;
  readonly unattributed: boolean;
}

/** Mirrors controller `_noteAttackers`: string/record attacker, nearby fallback, attribution. */
export function deriveUnderAttackContext(
  data: unknown,
  options: { readonly attacker?: unknown; readonly evadeFrom?: unknown; readonly unattributed?: boolean } = {},
): UnderAttackContext {
  const record = isRecord(data) ? data : {};
  const source = classifyDamageSource(record);
  const rawAttacker = options.attacker !== undefined ? options.attacker : record['attacker'];
  const attacker = typeof rawAttacker === 'string' && rawAttacker !== ''
    ? { name: rawAttacker }
    : (isRecord(rawAttacker) ? rawAttacker : null);
  const rawName = attacker ? (attacker['name'] ?? attacker['username'] ?? '') : '';
  const attackerName = normalizeItemName(rawName);
  let evadeFrom: ReflexVec3 | null = null;
  if (options.evadeFrom !== undefined) {
    evadeFrom = normalizeEvadeVec(options.evadeFrom);
  } else if (attacker) {
    evadeFrom = normalizeEvadeVec(attacker['position']);
  }
  const nearby = record['nearbyEntities'];
  // Never attribute clear non-entity damage (starve, drown, fall, fire, lava, poison, etc.)
  // to an innocent nearby entity.
  if (!evadeFrom && source.category !== 'environmental' && isUnknownArray(nearby)) {
    let preferred: ReflexVec3 | null = null;
    let fallback: ReflexVec3 | null = null;
    for (const raw of nearby) {
      if (!isRecord(raw) || isPlayerSource(raw) || raw['lineOfSight'] === false) continue;
      const vector = normalizeEvadeVec(raw['position']);
      if (!vector) continue;
      const distanceValue = toFiniteNumber(raw['distance']);
      const distance = distanceValue ?? Number.POSITIVE_INFINITY;
      if (distance > IMMEDIATE_THREAT_RADIUS) continue;
      fallback ??= vector;
      const profile = classifyHostile(raw['name']);
      if (profile.hostile) {
        preferred = vector;
        break;
      }
    }
    evadeFrom = preferred ?? fallback;
  }
  const attributed = attacker !== null && (attackerName !== '' || (attacker['id'] !== undefined && attacker['id'] !== null));
  return {
    attacker,
    attackerName,
    evadeFrom,
    unattributed: options.unattributed ?? !attributed,
  };
}

export function normalizeFleeDistance(distance: unknown, fallback: number = FLEE_DEFAULT_DISTANCE): number {
  const value = toFiniteNumber(distance);
  const base = value !== null && value > 0 ? value : fallback;
  return Math.max(FLEE_MIN_DISTANCE, Math.min(FLEE_MAX_DISTANCE, base));
}

export function planEmergencyStep(position: ReflexVec3, origin: unknown): ReflexEmergencyStepPlan {
  const record = isRecord(origin) ? origin : {};
  const originX = toFiniteNumber(record['x']);
  const originZ = toFiniteNumber(record['z']);
  let dx = position.x - (originX ?? position.x - 1);
  let dz = position.z - (originZ ?? position.z);
  let length = Math.hypot(dx, dz);
  if (!Number.isFinite(length) || length < 0.05) {
    dx = 1;
    dz = 0;
    length = 1;
  }
  const yaw = Math.atan2(-(dx / length), dz / length) * 180 / Math.PI;
  return {
    yaw,
    pitch: 0,
    forward: 1,
    sprint: true,
    jump: true,
    durationMs: FLEE_DIRECT_STEP_DURATION_MS,
    emergencyEscape: true,
  };
}

export function isEscapeTask(task: unknown): boolean {
  if (!isRecord(task)) return false;
  const args = isRecord(task['args']) ? task['args'] : null;
  const rawGoal = args ? args['goal'] : undefined;
  const goal = isRecord(task['goal']) ? task['goal']['kind'] : undefined;
  const nestedGoalKind = isRecord(rawGoal) ? rawGoal['kind'] : rawGoal;
  const goalKinds = [goal, nestedGoalKind].map((value) => (typeof value === 'string' ? value.toLowerCase() : ''));
  const rawAction = args ? (args['action'] ?? args['mode'] ?? '') : '';
  const action = typeof rawAction === 'string' ? rawAction.toLowerCase() : '';
  return goalKinds.includes('flee')
    || goalKinds.includes('invert')
    || action === 'flee'
    || action === 'invert';
}

export function isRunningEscapeTask(task: unknown): boolean {
  return isRecord(task) && task['state'] === 'running' && isEscapeTask(task);
}

export function isUnreachableAbortReason(reason: unknown): boolean {
  return typeof reason === 'string' && UNREACHABLE_ABORT_REASONS.has(reason);
}

export function isNavigationResultAccepted(result: unknown): boolean {
  return isRecord(result) && result['ok'] !== false;
}

export function toReflexEntityRecord(value: unknown): ReflexEntityRecord | null {
  if (!isRecord(value)) return null;
  return {
    ...(value['id'] !== undefined ? { id: value['id'] } : {}),
    ...(value['name'] !== undefined ? { name: value['name'] } : {}),
    ...(value['username'] !== undefined ? { username: value['username'] } : {}),
    ...(value['type'] !== undefined ? { type: value['type'] } : {}),
    ...(value['player'] !== undefined ? { player: value['player'] } : {}),
    ...(value['position'] !== undefined ? { position: value['position'] } : {}),
    ...(value['distance'] !== undefined ? { distance: value['distance'] } : {}),
  };
}

export function entityNameOf(entity: unknown): string {
  if (!isRecord(entity)) return '';
  const name = entity['name'] ?? entity['username'] ?? '';
  return typeof name === 'string' ? name : '';
}

function entityDistance(entity: ReflexEntityRecord, botPos: ReflexVec3 | null): number {
  if (typeof entity.distance === 'number' && Number.isFinite(entity.distance)) return entity.distance;
  const position = readVec3(entity.position);
  if (!position || !botPos) return Number.POSITIVE_INFINITY;
  return Math.hypot(position.x - botPos.x, position.y - botPos.y, position.z - botPos.z);
}

export interface CollectTacticalThreatsOptions {
  readonly maxDistance: number;
  readonly isEntityBlacklisted?: (id: unknown) => boolean;
  readonly knownHostile?: (name: unknown) => boolean;
  readonly provokedIds?: ReadonlySet<unknown>;
}

/** Synchronous hostile selection used by pure evaluation (async barrier filtering stays in the engine). */
export function collectTacticalThreats(
  entities: readonly unknown[],
  botPos: ReflexVec3 | null,
  options: CollectTacticalThreatsOptions,
): TacticalThreat<ReflexEntityRecord>[] {
  const result: TacticalThreat<ReflexEntityRecord>[] = [];
  for (const raw of entities) {
    const entity = toReflexEntityRecord(raw);
    if (!entity) continue;
    const position = readVec3(entity.position);
    if (!position) continue;
    if (isPlayerSource(entity)) continue;
    if (entity.id !== undefined && entity.id !== null && options.isEntityBlacklisted?.(entity.id) === true) continue;
    const baseProfile = classifyHostile(entity.name);
    const remembered = options.knownHostile?.(entity.name) === true;
    if (!baseProfile.hostile && !remembered) continue;
    const profile: HostileProfile = remembered && !baseProfile.hostile
      ? { ...baseProfile, hostile: true, passiveUntilProvoked: false, archetype: 'remembered_hostile', baseThreat: 1.1 }
      : baseProfile;
    const provoked = entity.id !== undefined && options.provokedIds?.has(entity.id) === true;
    if (profile.passiveUntilProvoked && !provoked) continue;
    const distance = entityDistance(entity, botPos);
    if (distance > options.maxDistance) continue;
    result.push({ entity, position, profile, distance });
  }
  result.sort((a, b) => a.distance - b.distance);
  return result;
}

export function findImmediateThreat(
  entities: readonly unknown[],
  botPos: ReflexVec3 | null,
  radius: number,
  options: {
    readonly knownHostile?: (name: unknown) => boolean;
    readonly provokedIds?: ReadonlySet<unknown>;
  } = {},
): ReflexEntityRecord | null {
  for (const raw of entities) {
    const record = isRecord(raw) ? raw : null;
    if (!record || isPlayerSource(record)) continue;
    const position = readVec3(record['position']);
    if (!position) continue;
    const distance = toFiniteNumber(record['distance'])
      ?? (botPos ? Math.hypot(position.x - botPos.x, position.y - botPos.y, position.z - botPos.z) : Number.POSITIVE_INFINITY);
    if (distance > radius) continue;
    const entity = toReflexEntityRecord(record);
    if (!entity) continue;
    const profile = classifyHostile(entity.name);
    const known = options.knownHostile?.(entity.name) === true;
    const provoked = entity.id !== undefined && options.provokedIds?.has(entity.id) === true;
    if ((profile.hostile && !profile.passiveUntilProvoked) || known || provoked) return entity;
  }
  return null;
}

export function selectNearestNonPlayerPosition(
  entities: readonly unknown[],
  botPos: ReflexVec3 | null,
  radius: number = UNATTRIBUTED_NEAREST_RADIUS,
): ReflexVec3 | null {
  let best: ReflexVec3 | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const raw of entities) {
    if (!isRecord(raw) || isPlayerSource(raw)) continue;
    const position = readVec3(raw['position']);
    if (!position) continue;
    const distance = toFiniteNumber(raw['distance'])
      ?? (botPos ? Math.hypot(position.x - botPos.x, position.y - botPos.y, position.z - botPos.z) : Number.POSITIVE_INFINITY);
    if (distance > radius) continue;
    if (distance < bestDistance) {
      best = position;
      bestDistance = distance;
    }
  }
  return best;
}

export function isPlayerLikeEntity(entity: unknown): boolean {
  if (!isRecord(entity)) return false;
  return entity['player'] === true || entity['type'] === 'player' || (typeof entity['username'] === 'string' && entity['username'] !== '');
}

export function entityDisplayName(entity: unknown): string {
  if (!isRecord(entity)) return '';
  if (typeof entity['username'] === 'string' && entity['username'] !== '') return entity['username'];
  return typeof entity['name'] === 'string' ? entity['name'] : '';
}

export function isOwnerOnline(
  entities: readonly unknown[],
  options: { readonly selfName: string; readonly ownerName?: string | null },
): boolean {
  const self = options.selfName.toLowerCase();
  const owner = (options.ownerName ?? '').toLowerCase();
  return entities.some((entity) => {
    if (!isPlayerLikeEntity(entity)) return false;
    const name = entityDisplayName(entity).toLowerCase();
    if (name === '' || name === self) return false;
    return owner === '' ? true : name === owner;
  });
}

export function findOwnerEntity(
  entities: readonly ReflexEntityRecord[],
  ownerName: string | null | undefined,
  selfName: string,
): ReflexEntityRecord | null {
  const self = selfName.toLowerCase();
  const owner = (ownerName ?? '').toLowerCase();
  const matchesName = (entity: unknown): boolean => {
    if (!isRecord(entity)) return false;
    const raw = entity['username'] ?? entity['name'] ?? '';
    return typeof raw === 'string' && raw.toLowerCase() === owner;
  };
  if (owner !== '') {
    return entities.find((entity) => matchesName(entity)) ?? null;
  }
  return entities.find((entity) => {
    if (!isRecord(entity)) return false;
    const playerLike = entity['player'] === true || entity['type'] === 'player';
    if (!playerLike) return false;
    const raw = entity['username'] ?? entity['name'] ?? '';
    return typeof raw === 'string' && raw.toLowerCase() !== self;
  }) ?? null;
}

export type DrowningEscapeMode = 'none' | 'buoyancy' | 'surface' | 'jump';

export interface DrowningEscapePlan {
  readonly mode: DrowningEscapeMode;
  readonly oxygen: number | null;
}

export function planDrowningEscape(
  state: unknown,
  options: { readonly enabled: boolean; readonly cooldownReady: boolean; readonly canMove: boolean; readonly canSurface: boolean },
): DrowningEscapePlan {
  const normalized = normalizeReflexState(state);
  if (!options.enabled || !options.cooldownReady) return { mode: 'none', oxygen: normalized.oxygen };
  if (normalized.oxygen === null || normalized.oxygen > DROWNING_OXYGEN_THRESHOLD) {
    return { mode: 'none', oxygen: normalized.oxygen };
  }
  if (normalized.inWater && options.canMove) return { mode: 'buoyancy', oxygen: normalized.oxygen };
  if (options.canSurface) return { mode: 'surface', oxygen: normalized.oxygen };
  if (options.canMove) return { mode: 'jump', oxygen: normalized.oxygen };
  return { mode: 'none', oxygen: normalized.oxygen };
}

export function planDrowningAfterBuoyancy(
  state: unknown,
  options: { readonly canMove: boolean; readonly canSurface: boolean },
): DrowningEscapePlan {
  const normalized = normalizeReflexState(state);
  if (normalized.oxygen === null || normalized.oxygen > DROWNING_OXYGEN_THRESHOLD) {
    return { mode: 'none', oxygen: normalized.oxygen };
  }
  if (options.canMove) return { mode: 'jump', oxygen: normalized.oxygen };
  if (options.canSurface) return { mode: 'surface', oxygen: normalized.oxygen };
  return { mode: 'none', oxygen: normalized.oxygen };
}

export function isStillDrowning(result: unknown): boolean {
  if (!isRecord(result)) return false;
  if (result['ok'] === false) return true;
  const after = result['state'];
  if (!isRecord(after)) return false;
  const oxygen = toFiniteNumber(after['oxygen']);
  return after['inWater'] === true && oxygen !== null && oxygen <= DROWNING_OXYGEN_THRESHOLD;
}

export function inspectReflexBlock(block: unknown): ReflexBlockInspection {
  const rawName = blockNameOf(block);
  const name = normalizeItemName(rawName);
  const record = isRecord(block) ? block : null;
  const rawIsAir = record?.['isAir'] === true;
  const rawSolidFalse = record?.['solid'] === false;
  const rawEmptyBox = record?.['boundingBox'] === 'empty';
  const hazard = isHazardBlockName(block, { includeWater: true });
  const replaceable = isReplaceableBlock(block);
  const airLike = !block || rawIsAir || replaceable || rawSolidFalse || rawEmptyBox;
  const solidSupport = isSolidSupportBlock(block);
  const durable = solidSupport && assessStructuralMaterial(name).suitable;
  const openable = isOpenableBlock(block);
  return {
    name,
    airLike,
    hazard,
    solidSupport,
    durable,
    openable,
    passable: airLike && !openable && !hazard,
  };
}

export function extractBlocks(result: unknown): readonly unknown[] {
  if (isUnknownArray(result)) return result;
  if (!isRecord(result)) return [];
  const blocks = result['blocks'];
  return isUnknownArray(blocks) ? blocks : [];
}

export interface SafetyCandidateOptions {
  readonly maxRadius?: number;
  readonly maxCandidates?: number;
}

export function buildRespawnSafetyCandidates(
  base: ReflexVec3,
  options: SafetyCandidateOptions = {},
): ReflexColumnCandidate[] {
  const maxRadius = Math.max(0, Math.floor(options.maxRadius ?? RESPAWN_SAFETY_MAX_RADIUS));
  const maxCandidates = Math.max(1, Math.floor(options.maxCandidates ?? RESPAWN_SAFETY_MAX_CANDIDATES));
  const candidates: ReflexColumnCandidate[] = [{ x: base.x, y: base.y, z: base.z, distance: 0 }];
  for (let radius = 1; radius <= maxRadius; radius++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
        for (const dy of [-1, 0, 1]) {
          candidates.push({
            x: base.x + dx,
            y: base.y + dy,
            z: base.z + dz,
            distance: Math.hypot(dx, dz) + Math.abs(dy) * 0.5,
          });
        }
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance || a.y - b.y || a.x - b.x || a.z - b.z);
  return candidates.slice(0, maxCandidates);
}

export function buildNightSafetyCandidates(
  base: ReflexVec3,
  options: SafetyCandidateOptions = {},
): ReflexColumnCandidate[] {
  const maxRadius = Math.max(0, Math.floor(options.maxRadius ?? NIGHT_SAFETY_MAX_RADIUS));
  const maxCandidates = Math.max(1, Math.floor(options.maxCandidates ?? NIGHT_SAFETY_MAX_CANDIDATES));
  const candidates: ReflexColumnCandidate[] = [];
  for (let radius = 0; radius <= maxRadius; radius++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
        for (const dy of [-2, -1, 0, 1, 2]) {
          candidates.push({
            x: base.x + dx,
            y: base.y + dy,
            z: base.z + dz,
            distance: Math.hypot(dx, dz) + Math.abs(dy) * 0.25,
          });
        }
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance || a.y - b.y || a.x - b.x || a.z - b.z);
  return candidates.slice(0, maxCandidates);
}

export function safetyProbePositions(candidates: readonly ReflexColumnCandidate[]): ReflexVec3[] {
  const positions: ReflexVec3[] = [];
  for (const candidate of candidates) {
    positions.push(
      { x: candidate.x, y: candidate.y - 1, z: candidate.z },
      { x: candidate.x, y: candidate.y, z: candidate.z },
      { x: candidate.x, y: candidate.y + 1, z: candidate.z },
      { x: candidate.x, y: candidate.y + 2, z: candidate.z },
    );
  }
  return positions;
}

export function pairSafetyProbes(
  candidates: readonly ReflexColumnCandidate[],
  blocks: readonly unknown[],
): ReflexSafetyProbe[] {
  const probes: ReflexSafetyProbe[] = [];
  const count = Math.min(candidates.length, Math.floor(blocks.length / 4));
  for (let index = 0; index < count; index++) {
    const candidate = candidates[index];
    const floor = blocks[index * 4];
    const feet = blocks[index * 4 + 1];
    const head = blocks[index * 4 + 2];
    const roof = blocks[index * 4 + 3];
    if (!candidate) continue;
    probes.push({
      candidate,
      floor: inspectReflexBlock(floor),
      feet: inspectReflexBlock(feet),
      head: inspectReflexBlock(head),
      roof: inspectReflexBlock(roof),
    });
  }
  return probes;
}

export interface RespawnSafetyContext {
  readonly night: boolean;
  readonly isHazardAt?: (candidate: ReflexColumnCandidate) => boolean;
  readonly hostileWithin?: (candidate: ReflexColumnCandidate) => boolean;
}

function isSafeRespawnSpace(block: ReflexBlockInspection): boolean {
  return block.airLike && !block.hazard;
}

/**
 * Respawn-safety column selection: durable covered columns are required at
 * night/thunder; during daytime any open hazard-free column is a fallback.
 */
export function selectRespawnSafetyColumn(
  probes: readonly ReflexSafetyProbe[],
  context: RespawnSafetyContext,
): ReflexSafetySelection {
  let openFallback: ReflexColumnCandidate | null = null;
  for (const probe of probes) {
    const { candidate, floor, feet, head, roof } = probe;
    if (!floor.solidSupport || !isSafeRespawnSpace(feet) || !isSafeRespawnSpace(head)) continue;
    if (context.isHazardAt?.(candidate) === true) continue;
    if (context.hostileWithin?.(candidate) === true) continue;
    const covered = roof.durable;
    if (context.night) {
      if (covered) return { chosen: candidate, covered: true };
      continue;
    }
    openFallback ??= candidate;
  }
  if (!context.night && openFallback) return { chosen: openFallback, covered: false };
  return { chosen: null, covered: false };
}

/** Night-safety cover search: only genuinely covered durable-roof columns count. */
export function selectNightCoverColumn(
  probes: readonly ReflexSafetyProbe[],
  context: { readonly isHazardAt?: (candidate: ReflexColumnCandidate) => boolean },
): ReflexColumnCandidate | null {
  for (const probe of probes) {
    const { candidate, floor, feet, head, roof } = probe;
    if (!floor.solidSupport || !feet.passable || !head.passable || !roof.durable) continue;
    if (context.isHazardAt?.(candidate) === true) continue;
    return candidate;
  }
  return null;
}

export type ReflexEncounterPlan<T extends CombatEntityLike = CombatEntityLike> =
  | { readonly action: 'none' }
  | {
    readonly action: 'flee';
    readonly reason: string;
    readonly primaryThreat: RankedThreat<T> | null;
    readonly fleeOrigin: FleeOrigin | null;
    readonly threats: readonly RankedThreat<T>[];
  }
  | EngageDecision<T>;

/** Adds the unreachable-target TTL override to a combat encounter decision. */
export function planEncounterDefense<T extends CombatEntityLike>(
  decision: EncounterDecision<T>,
  input: {
    readonly isUnreachable: (entityId: unknown) => boolean;
    readonly botPos: unknown;
    readonly threats: readonly TacticalThreat<T>[];
  },
): ReflexEncounterPlan<T> {
  if (decision.action === 'none') return { action: 'none' };
  if (decision.action === 'flee') {
    return {
      action: 'flee',
      reason: decision.reason,
      primaryThreat: decision.primaryThreat,
      fleeOrigin: decision.fleeOrigin,
      threats: decision.threats,
    };
  }
  if (input.isUnreachable(decision.target.id)) {
    return {
      action: 'flee',
      reason: 'target_unreachable',
      primaryThreat: null,
      fleeOrigin: computeFleeOrigin(input.botPos, input.threats),
      threats: decision.threats,
    };
  }
  return decision;
}

export function computeDeathSafetyDeadline(deaths: readonly unknown[], nowMs: number): DeathSafetyDeadline | null {
  if (deaths.length === 0) return null;
  let latestDeathAtMs = 0;
  for (const raw of deaths) {
    if (!isRecord(raw)) continue;
    const parsed = toEpochMs(raw['at']);
    if (parsed !== null) latestDeathAtMs = Math.max(latestDeathAtMs, parsed);
  }
  const first = deaths[0];
  const firstSource = isRecord(first) && typeof first['sourceName'] === 'string' && first['sourceName'] !== ''
    ? first['sourceName']
    : 'unknown';
  const deadlineMs = latestDeathAtMs > 0 ? latestDeathAtMs + DEATH_SAFETY_LOCK_MS : nowMs + DEATH_SAFETY_LOCK_MS;
  return { deadlineMs, latestDeathAtMs, count: deaths.length, latestSource: firstSource };
}

export function threatPriorityScore(priority: ThreatPriority): number {
  return THREAT_PRIORITY_ORDER[priority];
}

export function isThreatPriority(value: unknown): value is ThreatPriority {
  return typeof value === 'string' && THREAT_PRIORITIES.has(value);
}

export function isWorldSignalSource(value: unknown): value is WorldSignalSource {
  return typeof value === 'string' && THREAT_SOURCES.has(value);
}

export function isThreatPriorityAtLeast(priority: ThreatPriority, minimum: ThreatPriority): boolean {
  return threatPriorityScore(priority) >= threatPriorityScore(minimum);
}

/** Runtime guard/normalizer for untrusted threat signals (e.g. plugin/feed input). */
export function sanitizeThreatSignal(value: unknown): ThreatSignal | null {
  if (!isRecord(value)) return null;
  const kind = value['kind'];
  if (typeof kind !== 'string' || kind.trim() === '') return null;
  const priority = value['priority'];
  if (!isThreatPriority(priority)) return null;
  const observedAt = toFiniteNumber(value['observedAt']);
  if (observedAt === null) return null;
  const confidence = toFiniteNumber(value['confidence']);
  if (confidence === null) return null;
  const source = value['source'];
  if (!isWorldSignalSource(source)) return null;
  const rawTarget = value['target'];
  if (!isRecord(rawTarget)) return null;
  const targetName = rawTarget['name'];
  if (typeof targetName !== 'string' || targetName.trim() === '') return null;
  const target: ThreatTarget = {
    name: targetName,
    ...(typeof rawTarget['id'] === 'string' ? { id: rawTarget['id'] } : {}),
    ...(typeof rawTarget['category'] === 'string' ? { category: rawTarget['category'] } : {}),
  };
  const id = typeof value['id'] === 'string' ? value['id'] : undefined;
  const position = readVec3(value['position']);
  const distance = toFiniteNumber(value['distance']);
  const relativeTo = typeof value['relativeTo'] === 'string' ? value['relativeTo'] : undefined;
  const expiresAt = toFiniteNumber(value['expiresAt']);
  const detail = isRecord(value['detail']) ? { ...value['detail'] } : undefined;
  return {
    kind,
    priority,
    target,
    observedAt,
    confidence,
    source,
    ...(id !== undefined ? { id } : {}),
    ...(position ? { position } : {}),
    ...(distance !== null ? { distance } : {}),
    ...(relativeTo !== undefined ? { relativeTo } : {}),
    ...(expiresAt !== null ? { expiresAt } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function isThreatSignalFresh(
  signal: Pick<ThreatSignal, 'observedAt' | 'expiresAt'>,
  nowMs: number,
  maxAgeMs: number = THREAT_DEFAULT_MAX_AGE_MS,
): boolean {
  if (!Number.isFinite(signal.observedAt) || !Number.isFinite(nowMs)) return false;
  if (signal.observedAt > nowMs + THREAT_FUTURE_SKEW_MS) return false;
  if (signal.expiresAt !== undefined) return nowMs < signal.expiresAt;
  return nowMs - signal.observedAt < Math.max(0, maxAgeMs);
}

export function threatSignalKey(signal: ThreatSignal): string {
  if (signal.id !== undefined && signal.id !== '') return `id:${signal.id}`;
  const name = signal.target.name.trim().toLowerCase();
  const targetId = signal.target.id ?? '';
  const position = signal.position
    ? `${Math.round(signal.position.x)},${Math.round(signal.position.y)},${Math.round(signal.position.z)}`
    : '';
  return `${signal.kind}|${signal.target.category ?? ''}|${name}|${targetId}|${position}`;
}

export function filterActionableThreats(
  signals: readonly unknown[],
  nowMs: number,
  options: {
    readonly maxAgeMs?: number;
    readonly minPriority?: ThreatPriority;
    readonly minConfidence?: number;
  } = {},
): ThreatSignal[] {
  const maxAgeMs = options.maxAgeMs ?? THREAT_DEFAULT_MAX_AGE_MS;
  const minPriority = options.minPriority ?? THREAT_DEFAULT_MIN_PRIORITY;
  const minConfidence = options.minConfidence ?? THREAT_DEFAULT_MIN_CONFIDENCE;
  const accepted: ThreatSignal[] = [];
  for (const raw of signals) {
    const signal = sanitizeThreatSignal(raw);
    if (!signal) continue;
    if (!isThreatSignalFresh(signal, nowMs, maxAgeMs)) continue;
    if (signal.confidence < minConfidence) continue;
    if (!isThreatPriorityAtLeast(signal.priority, minPriority)) continue;
    accepted.push(signal);
  }
  accepted.sort((a, b) => {
    const priorityDelta = threatPriorityScore(b.priority) - threatPriorityScore(a.priority);
    if (priorityDelta !== 0) return priorityDelta;
    const aDistance = a.distance ?? Number.POSITIVE_INFINITY;
    const bDistance = b.distance ?? Number.POSITIVE_INFINITY;
    if (aDistance !== bDistance) return aDistance - bDistance;
    return b.observedAt - a.observedAt;
  });
  return accepted;
}

export function isHazardThreatKind(kind: string): boolean {
  return /hazard/i.test(kind);
}

function threatDecisionTarget(signal: ThreatSignal): ReflexDecisionTarget {
  return {
    ...(signal.target.id !== undefined ? { id: signal.target.id } : {}),
    name: signal.target.name,
    position: signal.position ?? null,
  };
}

/** Deterministic strategy when only a threat signal is available (no observed entity list). */
export function threatSignalDecision(signal: ThreatSignal): ReflexDecision {
  const hazard = isHazardThreatKind(signal.kind);
  const interrupt: ReflexInterruptRequest = {
    reason: `Threat signal: ${signal.kind} (${signal.target.name})`,
    priority: signal.priority,
    preserveEscape: true,
    preemptTasks: true,
  };
  return {
    action: hazard ? 'escape_hazard' : 'retreat',
    reason: `threat_signal:${signal.kind}`,
    priority: hazard ? REFLEX_DECISION_PRIORITY.hazard : REFLEX_DECISION_PRIORITY.defense,
    urgency: signal.priority,
    interrupt,
    target: threatDecisionTarget(signal),
    detail: {
      priority: signal.priority,
      confidence: signal.confidence,
      ...(signal.distance !== undefined ? { distance: signal.distance } : {}),
    },
  };
}

export function noneDecision(reason = 'no_action', detail?: Readonly<Record<string, unknown>>): ReflexDecision {
  return {
    action: 'none',
    reason,
    priority: REFLEX_DECISION_PRIORITY.none,
    urgency: 'low',
    ...(detail ? { detail } : {}),
  };
}

export interface ReflexEvaluationInput {
  readonly state: unknown;
  readonly nowMs: number;
  readonly threats?: readonly ThreatSignal[];
  readonly entities?: readonly unknown[];
  readonly inventory?: unknown;
  readonly hazard?: unknown;
  readonly hazardField?: unknown;
  readonly config?: Partial<ReflexConfig>;
  readonly safetyLocked?: boolean;
  readonly defense?: ReflexDefenseState;
  readonly reflexOnly?: boolean;
  readonly includeNightSafety?: boolean;
  readonly followPlayer?: boolean;
  readonly ownerName?: string | null;
  readonly mode?: string;
  readonly preset?: string | null;
  readonly radius?: number;
  readonly isEntityBlacklisted?: (id: unknown) => boolean;
  readonly knownHostile?: (name: unknown) => boolean;
  readonly provokedIds?: ReadonlySet<unknown>;
  readonly cooldownsReady?: Partial<Record<ReflexCooldownKey, boolean>>;
}

function cooldownReady(input: ReflexEvaluationInput, key: ReflexCooldownKey): boolean {
  return input.cooldownsReady?.[key] !== false;
}

function defenseUrgency(health: number): ThreatPriority {
  return health <= DANGER_HEALTH ? 'critical' : 'high';
}

/**
 * Deterministic input/output reflex evaluation mirroring the standalone
 * Layer A tick order: vitals -> hazard -> self-defense -> eat -> night cover.
 */
export function evaluateReflex(input: ReflexEvaluationInput): ReflexDecision {
  const config = mergeReflexConfig(DEFAULT_REFLEX_CONFIG, input.config);
  if (!config.enabled) return noneDecision('disabled');
  const state = normalizeReflexState(input.state);
  const nowMs = input.nowMs;
  if (state.dead) {
    if (!config.autoRespawn) return noneDecision('respawn_disabled');
    if (!cooldownReady(input, 'auto_respawn')) {
      return { action: 'wait', reason: 'respawn_cooldown', priority: REFLEX_DECISION_PRIORITY.respawn, urgency: 'critical' };
    }
    return {
      action: 'respawn',
      reason: 'dead',
      priority: REFLEX_DECISION_PRIORITY.respawn,
      urgency: 'critical',
      interrupt: { reason: 'Auto respawn', priority: 'critical', preserveEscape: false, preemptTasks: false },
    };
  }
  if (!state.inWorld) return noneDecision('not_in_world');
  if (state.nonSurvival) return noneDecision('non_survival_mode');
  const safetyLocked = input.safetyLocked === true;
  if (!safetyLocked) {
    const drowning = planDrowningEscape(input.state, {
      enabled: config.drowningEscape,
      cooldownReady: cooldownReady(input, 'auto_oxygen'),
      canMove: true,
      canSurface: true,
    });
    if (drowning.mode !== 'none') {
      return {
        action: 'escape_water',
        reason: `drowning_${drowning.mode}`,
        priority: REFLEX_DECISION_PRIORITY.drowning,
        urgency: 'critical',
        interrupt: { reason: 'Drowning escape', priority: 'critical', preserveEscape: true, preemptTasks: true },
        ...(drowning.oxygen !== null ? { detail: { oxygen: drowning.oxygen } } : {}),
      };
    }
  }
  if (!safetyLocked && config.hazardEscape) {
    const hazard = normalizeHazardRef(input.hazard);
    if (hazard?.pos) {
      return {
        action: 'escape_hazard',
        reason: 'hazard_nearby',
        priority: REFLEX_DECISION_PRIORITY.hazard,
        urgency: 'high',
        interrupt: { reason: 'Hazard nearby', priority: 'high', preserveEscape: true, preemptTasks: true },
        target: {
          ...(hazard.name !== null ? { name: hazard.name } : {}),
          position: hazard.pos,
        },
        detail: { remembered: hazard.remembered },
      };
    }
    const field = normalizeHazardFieldRef(input.hazardField);
    if (field) {
      return {
        action: 'escape_hazard_field',
        reason: 'hazard_field_nearby',
        priority: REFLEX_DECISION_PRIORITY.hazard - 5,
        urgency: 'high',
        interrupt: { reason: 'Dense hazard field nearby', priority: 'high', preserveEscape: true, preemptTasks: true },
        detail: { fieldKey: field.key, count: field.count, center: field.center },
      };
    }
  }
  const defenseState = input.defense ?? createDefenseState();
  if (config.underAttackDefense) {
    const reflexOnly = input.reflexOnly ?? true;
    const baseRadius = reflexOnly ? 12 : finiteRadius(input.radius ?? DEFAULT_POLICY_RADIUS);
    const isBodyguard = !reflexOnly && isBodyguardMode(input.mode ?? 'free', input.preset ?? null);
    const ranges = computeDefenseRanges({ reflexOnly, isBodyguard, night: state.nightOrStorm, baseRadius });
    const knownHostile = input.knownHostile;
    if (input.entities && input.entities.length > 0) {
      const tactical = collectTacticalThreats(input.entities, state.position, {
        maxDistance: ranges.scanRange,
        ...(input.isEntityBlacklisted ? { isEntityBlacklisted: input.isEntityBlacklisted } : {}),
        ...(knownHostile ? { knownHostile } : {}),
        ...(input.provokedIds ? { provokedIds: input.provokedIds } : {}),
      });
      const decisionThreats = filterDefenseDecisionThreats(tactical, {
        isBodyguard,
        guardRange: ranges.guardRange,
        scanRange: ranges.scanRange,
      });
      if (decisionThreats.length > 0) {
        const ownerEntity = !reflexOnly && input.followPlayer === true
          ? findOwnerEntity(
            input.entities.map((raw) => toReflexEntityRecord(raw)).filter((item): item is ReflexEntityRecord => item !== null),
            input.ownerName ?? null,
            state.username,
          )
          : null;
        const ownerPos = ownerEntity ? readVec3(ownerEntity.position) : null;
        const encounter = decideEncounterAction<ReflexEntityRecord>({
          state: { health: state.health, position: state.position },
          threats: decisionThreats,
          readiness: evaluateCombatReadiness(input.inventory),
          mode: reflexOnly ? 'free' : (input.mode ?? 'free'),
          preset: reflexOnly ? null : (input.preset ?? null),
          ownerPos,
          allowFight: true,
          guardRadius: ranges.guardRange,
        });
        const plan = planEncounterDefense(encounter, {
          isUnreachable: () => false,
          botPos: state.position,
          threats: decisionThreats,
        });
        if (plan.action === 'flee') {
          const primary = plan.primaryThreat ?? decisionThreats[0] ?? null;
          return {
            action: 'retreat',
            reason: plan.reason,
            priority: state.health <= DANGER_HEALTH
              ? REFLEX_DECISION_PRIORITY.lowHealthRetreat
              : REFLEX_DECISION_PRIORITY.defense,
            urgency: defenseUrgency(state.health),
            target: {
              ...(primary?.entity.id !== undefined ? { id: primary.entity.id } : {}),
              ...(entityNameOf(primary?.entity) !== '' ? { name: entityNameOf(primary?.entity) } : {}),
              position: primary ? readVec3(primary.entity.position) : null,
            },
            detail: { threatCount: decisionThreats.length, distance: fleeDistanceOf(primary?.profile) },
          };
        }
        if (plan.action === 'engage') {
          return {
            action: 'fight',
            reason: `engage_${plan.strategy}`,
            priority: REFLEX_DECISION_PRIORITY.fight,
            urgency: 'high',
            target: {
              ...(plan.target.id !== undefined ? { id: plan.target.id } : {}),
              name: entityNameOf(plan.target),
              position: readVec3(plan.target.position),
            },
            detail: { strategy: plan.strategy, useShield: plan.useShield, threatCount: decisionThreats.length },
          };
        }
      }
    }
    const actionable = filterActionableThreats(input.threats ?? [], nowMs);
    const primarySignal = actionable[0];
    if (primarySignal) {
      const signalDecision = threatSignalDecision(primarySignal);
      const escalation = state.health <= DANGER_HEALTH || defenseState.active;
      return {
        ...signalDecision,
        priority: escalation ? REFLEX_DECISION_PRIORITY.lowHealthRetreat : signalDecision.priority,
        urgency: escalation ? 'critical' : signalDecision.urgency,
      };
    }
  }
  if (config.autoEat) {
    const plan = planAutoEat(input.state, input.inventory, {
      hasInventory: input.inventory !== undefined && input.inventory !== null,
    });
    if (plan.needed && cooldownReady(input, 'auto_eat')) {
      const knownInventory = input.inventory !== undefined && input.inventory !== null;
      if (!knownInventory) {
        return {
          action: 'eat',
          reason: plan.need,
          priority: REFLEX_DECISION_PRIORITY.eat,
          urgency: 'medium',
          detail: { item: null, inventoryUnknown: true },
        };
      }
      if (plan.item !== null) {
        return {
          action: 'eat',
          reason: plan.need,
          priority: REFLEX_DECISION_PRIORITY.eat,
          urgency: 'medium',
          detail: { item: plan.item },
        };
      }
      return noneDecision('no_food', { need: plan.need });
    }
  }
  if (input.includeNightSafety === true && state.nightOrStorm && !state.isSleeping && isOverworldDimension(state.dimension)) {
    const online = isOwnerOnline(input.entities ?? [], { selfName: state.username, ownerName: input.ownerName ?? null });
    if (!online) {
      return {
        action: 'seek_cover',
        reason: 'night_or_storm',
        priority: REFLEX_DECISION_PRIORITY.cover,
        urgency: 'medium',
      };
    }
  }
  return noneDecision('no_reflex_needed');
}
