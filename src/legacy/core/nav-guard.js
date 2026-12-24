import { DANGER_HEALTH } from './damage-assessment.js';
/**
 * Pure decision helpers for high-level navigation safety:
 * danger detection (health / lava / drowning / death) and stuck detection
 * with recovery escalation. Kept free of mineflayer/backend imports so they
 * can be unit tested deterministically.
 */

export const NAV_REASONS = Object.freeze({
  ARRIVED: 'ARRIVED',
  INVALID_ARGS: 'INVALID_ARGS',
  TARGET_NOT_FOUND: 'TARGET_NOT_FOUND',
  NO_PATH: 'NO_PATH',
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

export const DEFAULT_GUARD = Object.freeze({
  // Stop with half a health bar left.  Ranged mobs and modded damage sources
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

import { isLavaBlockName, isWaterBlockName } from './block-taxonomy.js';

export { isLavaBlockName, isWaterBlockName };

export function isWaterVehicleName(name) {
  const s = String(name || '').toLowerCase().replace(/^[^:]+:/, '');
  return s === 'boat' || s.endsWith('_boat') || s.endsWith('_chest_boat') || s === 'raft' || s.endsWith('_raft') || s.endsWith('_chest_raft');
}

/**
 * Evaluate immediate dangers from a snapshot of the bot's surroundings.
 * Returns null when safe, otherwise { kind, reason, message, details }.
 */
export function evaluateDanger(snapshot = {}, guard = DEFAULT_GUARD) {
  const g = { ...DEFAULT_GUARD, ...guard };
  const { dead, health, oxygen, inLava, inWater, feetBlock, headBlock, damageWindow, vehicle } = snapshot;
  if (dead || (typeof health === 'number' && health <= 0)) {
    return { kind: 'death', reason: NAV_REASONS.DEATH, message: 'Bot died during execution' };
  }
  if (inLava || isLavaBlockName(feetBlock) || isLavaBlockName(headBlock)) {
    return { kind: 'lava', reason: NAV_REASONS.DANGER_LAVA, message: 'Bot is in lava', details: { health, feetBlock, headBlock } };
  }
  const inBoat = Boolean(vehicle && isWaterVehicleName(vehicle.name || vehicle.type));
  const waterContact = inWater || isWaterBlockName(feetBlock) || isWaterBlockName(headBlock);
  const lowOxygen = typeof oxygen === 'number' && oxygen <= g.drowningOxygen;
  if (waterContact && ((!inBoat && g.avoidWater) || lowOxygen)) {
    const message = (!inBoat && g.avoidWater)
      ? 'Bot entered water while water avoidance is active'
      : `Bot is drowning (oxygen=${oxygen})`;
    return { kind: 'drowning', reason: NAV_REASONS.DANGER_DROWNING, message, details: { oxygen, health, avoidWater: !!g.avoidWater, inBoat } };
  }
  if (typeof health === 'number' && health <= g.dangerHealth) {
    return { kind: 'low_health', reason: NAV_REASONS.DANGER_LOW_HEALTH, message: `Bot health is critically low (${health} <= ${g.dangerHealth})`, details: { health } };
  }
  if (damageWindow && typeof damageWindow.lost === 'number' && damageWindow.lost >= g.damageWindowMax) {
    return { kind: 'damage_spike', reason: NAV_REASONS.DANGER_LOW_HEALTH, message: `Bot took ${damageWindow.lost} damage within ${g.damageWindowMs}ms`, details: { damageWindow, health } };
  }
  return null;
}

/**
 * Explicit flee goals are the navigation layer's emergency-retreat intent.
 * Ordinary travel, mining, exploration and combat approaches never match.
 */
export function isEmergencyEscapeGoal(goal) {
  return goal?.kind === 'flee';
}

/**
 * While retreating, critical health or a fresh damage spike is the reason to
 * keep moving rather than a reason to freeze in place. Only the low-health and
 * damage-spike abort rules are lifted: death/0 HP, lava, drowning and terrain
 * limits still apply, and the task deadline/stuck detector bound the escape.
 */
export function guardForGoal(goal, guard = DEFAULT_GUARD) {
  const g = { ...DEFAULT_GUARD, ...(guard || {}) };
  if (!isEmergencyEscapeGoal(goal)) return g;
  return { ...g, dangerHealth: 0, damageWindowMax: Number.POSITIVE_INFINITY };
}

export function createStuckTracker() {
  return { lastPos: null, lastProgressAt: 0, attempts: 0 };
}

/** Reset stuck state (call when starting a new goal / target). */
export function resetStuckTracker(tracker, now = Date.now()) {
  tracker.lastPos = null;
  tracker.lastProgressAt = now;
  tracker.attempts = 0;
  return tracker;
}

/**
 * Track movement progress and classify stuck states.
 * Returns { status: 'moving'|'busy'|'at_goal'|'waiting'|'stuck_recover'|'stuck_limit', ... }.
 */
export function updateStuckTracker(tracker, { pos, now = Date.now(), busy = false, atGoal = false, guard = DEFAULT_GUARD } = {}) {
  const g = { ...DEFAULT_GUARD, ...guard };
  if (!pos) return { status: 'unknown' };
  const p = { x: Number(pos.x), y: Number(pos.y), z: Number(pos.z) };
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return { status: 'unknown' };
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
  const verticalProgress = Math.abs(dy) >= (g.verticalProgressEpsilon ?? 1.5);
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
export function updateDamageWindow(window, { health, now = Date.now(), guard = DEFAULT_GUARD } = {}) {
  const g = { ...DEFAULT_GUARD, ...guard };
  const w = window || { lastHealth: null, samples: [], lost: 0 };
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
  w.samples = w.samples.filter((s) => s.at >= cutoff);
  w.lost = w.samples.reduce((n, s) => n + s.lost, 0);
  return w;
}
