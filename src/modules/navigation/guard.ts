/**
 * Pure decision helpers for high-level navigation safety:
 * danger detection (health / lava / drowning / death) and stuck detection
 * with recovery escalation. TypeScript migration of `core/nav-guard.js`.
 *
 * Kept free of backend/session imports so it can be unit tested
 * deterministically. Time is always supplied explicitly via `now` options;
 * the legacy `Date.now()` defaults become `0` so behavior is reproducible.
 */
import { DANGER_HEALTH } from '../combat/index.ts';
import { isLavaBlockName, isWaterBlockName } from '../knowledge/index.ts';
import { firstTruthy, isRecord, readField } from './internal.ts';

export { isLavaBlockName, isWaterBlockName };

export const NAV_REASONS = Object.freeze({
  ARRIVED: 'ARRIVED',
  INVALID_ARGS: 'INVALID_ARGS',
  TARGET_NOT_FOUND: 'TARGET_NOT_FOUND',
  NO_PATH: 'NO_PATH',
  UNSAFE_ARRIVAL: 'UNSAFE_ARRIVAL',
  NO_LOCATIONS: 'NO_LOCATIONS',
  STUCK: 'STUCK',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  DEATH: 'DEATH',
  DANGER_LOW_HEALTH: 'DANGER_LOW_HEALTH',
  DANGER_LAVA: 'DANGER_LAVA',
  DANGER_DROWNING: 'DANGER_DROWNING',
  DANGER_HOSTILE: 'DANGER_HOSTILE',
  HAZARD_PATH: 'HAZARD_PATH',
  TARGET_LOST: 'TARGET_LOST',
  DISCONNECTED: 'DISCONNECTED',
  PARTIAL: 'PARTIAL',
  BARITONE_UNAVAILABLE: 'BARITONE_UNAVAILABLE',
  WARMUP_REQUIRED: 'WARMUP_REQUIRED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

export type NavReason = (typeof NAV_REASONS)[keyof typeof NAV_REASONS];

export interface NavigationGuardConfig {
  readonly dangerHealth: number;
  readonly drowningOxygen: number;
  readonly avoidWater: boolean;
  readonly stuckMs: number;
  readonly maxStuckRecoveries: number;
  readonly progressEpsilon: number;
  readonly damageWindowMs: number;
  readonly damageWindowMax: number;
  readonly lavaEscapeMs: number;
  readonly drowningEscapeMs: number;
  /** Optional vertical-progress threshold (legacy default 1.5 blocks). */
  readonly verticalProgressEpsilon?: number;
}

export type NavigationGuardInput = Partial<NavigationGuardConfig>;

export const DEFAULT_GUARD: Readonly<NavigationGuardConfig> = Object.freeze({
  // Stop with half a health bar left. Ranged mobs and modded damage sources
  // can remove the last few hearts between two observations.
  dangerHealth: DANGER_HEALTH,
  drowningOxygen: 8, // abort/surface when underwater air <= this (4 bubbles)
  // Navigation may opt into swimming with allowWater. The normal route guard
  // uses this flag to reject water before oxygen telemetry becomes available.
  avoidWater: false,
  stuckMs: 6000, // no 0.4+ block movement for this long => stuck
  maxStuckRecoveries: 3,
  progressEpsilon: 0.4,
  damageWindowMs: 5000,
  damageWindowMax: 9, // >= 9 HP lost within the window => danger abort
  lavaEscapeMs: 4000,
  drowningEscapeMs: 5000,
});

export interface DangerSnapshot {
  readonly dead?: boolean | null;
  readonly health?: number | null;
  readonly oxygen?: number | null;
  readonly inLava?: boolean | null;
  readonly inWater?: boolean | null;
  readonly feetBlock?: unknown;
  readonly headBlock?: unknown;
  readonly damageWindow?: { readonly lost?: number | null } | null;
  readonly vehicle?: { readonly name?: unknown; readonly type?: unknown } | null;
}

export interface DangerResult {
  readonly kind: 'death' | 'lava' | 'drowning' | 'low_health' | 'damage_spike';
  readonly reason: NavReason;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface StuckTracker {
  lastPos: { x: number; y: number; z: number } | null;
  lastProgressAt: number;
  attempts: number;
}

export type StuckStatus = 'unknown' | 'moving' | 'at_goal' | 'busy' | 'waiting' | 'stuck_recover' | 'stuck_limit';

export interface StuckTrackerUpdate {
  readonly status: StuckStatus;
  readonly moved?: number;
  readonly horiz?: number;
  readonly dy?: number;
  readonly attempts?: number;
  readonly idleMs?: number;
}

export interface StuckUpdateOptions {
  readonly pos?: unknown;
  readonly now?: number | undefined;
  readonly busy?: boolean | undefined;
  readonly atGoal?: boolean | undefined;
  readonly guard?: NavigationGuardInput | null | undefined;
}

export interface DamageSample {
  at: number;
  lost: number;
}

export interface DamageWindowState {
  lastHealth: number | null;
  samples: DamageSample[];
  lost: number;
}

export interface DamageWindowUpdateOptions {
  readonly health?: unknown;
  readonly now?: number | undefined;
  readonly guard?: NavigationGuardInput | null | undefined;
}

function mergeGuard(guard?: NavigationGuardInput | null): NavigationGuardConfig {
  return { ...DEFAULT_GUARD, ...(guard ?? {}) };
}

function vehicleNameText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}

export function isWaterVehicleName(name: unknown): boolean {
  const s = vehicleNameText(name).toLowerCase().replace(/^[^:]+:/, '');
  return s === 'boat' || s.endsWith('_boat') || s === 'raft' || s.endsWith('_raft');
}

/**
 * Evaluate immediate dangers from a snapshot of the bot's surroundings.
 * Returns null when safe, otherwise { kind, reason, message, details }.
 */
export function evaluateDanger(
  snapshot: DangerSnapshot = {},
  guard: NavigationGuardInput | null = DEFAULT_GUARD,
): DangerResult | null {
  const g = mergeGuard(guard);
  const { dead, health, oxygen, inLava, inWater, feetBlock, headBlock, damageWindow, vehicle } = snapshot;
  if (dead || (typeof health === 'number' && health <= 0)) {
    return { kind: 'death', reason: NAV_REASONS.DEATH, message: 'Bot died during execution' };
  }
  if (inLava || isLavaBlockName(feetBlock) || isLavaBlockName(headBlock)) {
    return {
      kind: 'lava',
      reason: NAV_REASONS.DANGER_LAVA,
      message: 'Bot is in lava',
      details: { health, feetBlock, headBlock },
    };
  }
  const inBoat = Boolean(vehicle) && isWaterVehicleName(firstTruthy(vehicle?.name, vehicle?.type));
  const waterContact = Boolean(inWater) || isWaterBlockName(feetBlock) || isWaterBlockName(headBlock);
  const lowOxygen = typeof oxygen === 'number' && oxygen <= g.drowningOxygen && isWaterBlockName(headBlock);
  if (waterContact && ((!inBoat && g.avoidWater) || lowOxygen)) {
    const message = (!inBoat && g.avoidWater)
      ? 'Bot entered water while water avoidance is active'
      : `Bot is drowning (oxygen=${String(oxygen)})`;
    return {
      kind: 'drowning',
      reason: NAV_REASONS.DANGER_DROWNING,
      message,
      details: { oxygen, health, avoidWater: g.avoidWater, inBoat },
    };
  }
  if (typeof health === 'number' && health <= g.dangerHealth) {
    return {
      kind: 'low_health',
      reason: NAV_REASONS.DANGER_LOW_HEALTH,
      message: `Bot health is critically low (${health} <= ${g.dangerHealth})`,
      details: { health },
    };
  }
  if (damageWindow && typeof damageWindow.lost === 'number' && damageWindow.lost >= g.damageWindowMax) {
    return {
      kind: 'damage_spike',
      reason: NAV_REASONS.DANGER_LOW_HEALTH,
      message: `Bot took ${damageWindow.lost} damage within ${g.damageWindowMs}ms`,
      details: { damageWindow, health },
    };
  }
  return null;
}

/**
 * Explicit flee goals are the navigation layer's emergency-retreat intent.
 * Ordinary travel, mining, exploration and combat approaches never match.
 */
export function isEmergencyEscapeGoal(goal: unknown): boolean {
  return isRecord(goal) && goal['kind'] === 'flee';
}

/**
 * While retreating, critical health or a fresh damage spike is the reason to
 * keep moving rather than a reason to freeze in place. Only the low-health and
 * damage-spike abort rules are lifted: death/0 HP, lava, drowning and terrain
 * limits still apply, and the task deadline/stuck detector bound the escape.
 */
export function guardForGoal(
  goal: unknown,
  guard: NavigationGuardInput | null = DEFAULT_GUARD,
): NavigationGuardConfig {
  const g = mergeGuard(guard);
  if (!isEmergencyEscapeGoal(goal)) return g;
  return { ...g, dangerHealth: 0, damageWindowMax: Number.POSITIVE_INFINITY };
}

export function createStuckTracker(): StuckTracker {
  return { lastPos: null, lastProgressAt: 0, attempts: 0 };
}

/** Reset stuck state (call when starting a new goal / target). */
export function resetStuckTracker(tracker: StuckTracker, now = 0): StuckTracker {
  tracker.lastPos = null;
  tracker.lastProgressAt = now;
  tracker.attempts = 0;
  return tracker;
}

/**
 * Track movement progress and classify stuck states.
 */
export function updateStuckTracker(
  tracker: StuckTracker,
  options: StuckUpdateOptions = {},
): StuckTrackerUpdate {
  const { pos, now = 0, busy = false, atGoal = false, guard = DEFAULT_GUARD } = options;
  const g = mergeGuard(guard);
  if (!pos || !isRecord(pos)) return { status: 'unknown' };
  const px = Number(readField(pos, 'x'));
  const py = Number(readField(pos, 'y'));
  const pz = Number(readField(pos, 'z'));
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return { status: 'unknown' };
  const p = { x: px, y: py, z: pz };
  if (!tracker.lastPos) {
    tracker.lastPos = p;
    tracker.lastProgressAt = now;
    return { status: 'moving', moved: 0 };
  }
  if (atGoal) {
    tracker.attempts = 0;
    tracker.lastPos = p;
    tracker.lastProgressAt = now;
    return { status: 'at_goal' };
  }
  if (busy) {
    tracker.lastPos = p;
    tracker.lastProgressAt = now;
    return { status: 'busy' };
  }
  const dx = p.x - tracker.lastPos.x;
  const dy = p.y - tracker.lastPos.y;
  const dz = p.z - tracker.lastPos.z;
  const horiz = Math.hypot(dx, dz);
  const moved = Math.hypot(dx, dy, dz);
  // A normal Minecraft jump reaches ~1.25 blocks vertically; jumping in place without
  // horizontal movement must not reset the stuck tracker (require >= 1.5 blocks vertical climb).
  const verticalThreshold = g.verticalProgressEpsilon ?? 1.5;
  const verticalProgress = Math.abs(dy) >= verticalThreshold;
  if (horiz >= g.progressEpsilon || verticalProgress) {
    tracker.lastPos = p;
    tracker.lastProgressAt = now;
    tracker.attempts = 0;
    return { status: 'moving', moved, horiz, dy };
  }
  const idleMs = now - tracker.lastProgressAt;
  if (idleMs < g.stuckMs) return { status: 'waiting', idleMs };
  tracker.attempts += 1;
  tracker.lastProgressAt = now;
  if (tracker.attempts <= g.maxStuckRecoveries) {
    return { status: 'stuck_recover', attempts: tracker.attempts, idleMs };
  }
  return { status: 'stuck_limit', attempts: tracker.attempts, idleMs };
}

/**
 * Feed the rolling damage window. Returns the updated window plus lost HP.
 */
export function updateDamageWindow(
  window: DamageWindowState | null | undefined,
  options: DamageWindowUpdateOptions = {},
): DamageWindowState {
  const { health, now = 0, guard = DEFAULT_GUARD } = options;
  const g = mergeGuard(guard);
  const w: DamageWindowState = window ?? { lastHealth: null, samples: [], lost: 0 };
  if (typeof health !== 'number') return w;
  if (w.lastHealth === null) {
    w.lastHealth = health;
    return w;
  }
  if (health < w.lastHealth) {
    w.samples.push({ at: now, lost: w.lastHealth - health });
  }
  w.lastHealth = health;
  const cutoff = now - g.damageWindowMs;
  w.samples = w.samples.filter((sample) => sample.at >= cutoff);
  w.lost = w.samples.reduce((total, sample) => total + sample.lost, 0);
  return w;
}
