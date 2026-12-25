/**
 * Plain data contracts for the reflex (always-on survival policy) module.
 *
 * Everything here is structural, serializable domain data. I/O capabilities
 * live in `ports.ts`; deterministic policy lives in `rules.ts`.
 */
import type { ThreatPriority } from '../perception/index.ts';

export interface ReflexVec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Loose entity view accepted from untyped backend/observation payloads. */
export interface ReflexEntityRecord {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly username?: unknown;
  readonly type?: unknown;
  readonly player?: unknown;
  readonly position?: unknown;
  readonly distance?: unknown;
}

export interface ReflexConfig {
  readonly enabled: boolean;
  readonly autoRespawn: boolean;
  readonly respawnSafety: boolean;
  readonly drowningEscape: boolean;
  readonly autoEat: boolean;
  readonly hazardEscape: boolean;
  readonly underAttackDefense: boolean;
}

export type ReflexConfigKey = keyof ReflexConfig;

export type ReflexCooldownKey =
  | 'auto_respawn'
  | 'auto_oxygen'
  | 'auto_eat'
  | 'hazard_escape'
  | 'hazard_field_escape'
  | 'idle_flee'
  | 'auto_sleep'
  | 'night_cover';

/** Normalized view over an untyped backend/session state snapshot. */
export interface NormalizedReflexState {
  readonly inWorld: boolean;
  readonly dead: boolean;
  readonly health: number;
  readonly food: number;
  readonly oxygen: number | null;
  readonly inWater: boolean;
  readonly isSleeping: boolean;
  readonly position: ReflexVec3 | null;
  readonly blockPosition: ReflexVec3 | null;
  readonly username: string;
  readonly dimension: string;
  readonly gameMode: string;
  readonly nonSurvival: boolean;
  readonly isDay: boolean | null;
  readonly thunder: boolean;
  readonly nightOrStorm: boolean;
}

export type AutoEatNeed = 'none' | 'hungry' | 'injured_with_room';

export interface AutoEatPlan {
  readonly needed: boolean;
  readonly need: AutoEatNeed;
  readonly item: string | null;
  readonly health: number;
  readonly food: number;
}

/** Normalized properties of one observed block for safety/cover rules. */
export interface ReflexBlockInspection {
  readonly name: string;
  readonly airLike: boolean;
  readonly hazard: boolean;
  readonly solidSupport: boolean;
  readonly durable: boolean;
  readonly openable: boolean;
  readonly passable: boolean;
}

export interface ReflexColumnCandidate {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly distance: number;
}

export interface ReflexSafetyProbe {
  readonly candidate: ReflexColumnCandidate;
  readonly floor: ReflexBlockInspection;
  readonly feet: ReflexBlockInspection;
  readonly head: ReflexBlockInspection;
  readonly roof: ReflexBlockInspection;
}

export interface ReflexSafetySelection {
  readonly chosen: ReflexColumnCandidate | null;
  readonly covered: boolean;
}

export interface ReflexHazardRef {
  readonly name: string | null;
  readonly pos: ReflexVec3 | null;
  readonly remembered: boolean;
}

export interface ReflexHazardFieldRef {
  readonly key: string;
  readonly center: ReflexVec3 | null;
  readonly count: number;
  readonly nearest: ReflexVec3 | null;
}

export interface ReflexFleePlan {
  readonly angle: number;
  readonly target: {
    readonly x: number;
    readonly z: number;
  };
  readonly nextAttempt: number;
}

export interface ReflexEmergencyStepPlan {
  readonly yaw: number;
  readonly pitch: number;
  readonly forward: number;
  readonly sprint: boolean;
  readonly jump: boolean;
  readonly durationMs: number;
  readonly emergencyEscape: boolean;
}

export type ReflexDefenseAction = 'flee' | 'engage';

export interface ReflexDefenseState {
  readonly active: boolean;
  readonly startedAt: number;
  readonly lastHitAt: number;
  readonly safeSince: number;
  readonly lastThreatAt: number;
  readonly lastAction: ReflexDefenseAction | null;
  readonly lastReason: string | null;
  readonly evadeFrom: ReflexVec3 | null;
  readonly unattributed: boolean;
}

export interface ReflexDefenseSummary {
  readonly active: boolean;
  readonly startedAt: number;
  readonly lastHitAt: number;
  readonly lastThreatAt: number;
  readonly lastAction: ReflexDefenseAction | null;
  readonly lastReason: string | null;
  readonly unattributed: boolean;
  readonly evadeFrom: ReflexVec3 | null;
  readonly safetyLocked: boolean;
}

export type ReflexAction =
  | 'none'
  | 'wait'
  | 'eat'
  | 'respawn'
  | 'escape_water'
  | 'escape_hazard'
  | 'escape_hazard_field'
  | 'retreat'
  | 'fight'
  | 'seek_safety'
  | 'seek_cover'
  | 'sleep';

export interface ReflexInterruptRequest {
  readonly reason: string;
  readonly priority: ThreatPriority;
  readonly preserveEscape: boolean;
  readonly preemptTasks: boolean;
}

export interface ReflexDecisionTarget {
  readonly id?: unknown;
  readonly name?: string;
  readonly position?: ReflexVec3 | null;
}

export interface ReflexDecision {
  readonly action: ReflexAction;
  readonly reason: string;
  readonly priority: number;
  readonly urgency: ThreatPriority;
  readonly interrupt?: ReflexInterruptRequest;
  readonly target?: ReflexDecisionTarget;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface ReflexDeathRecord {
  readonly at?: unknown;
  readonly sourceName?: unknown;
}

export interface DeathSafetyDeadline {
  readonly deadlineMs: number;
  readonly latestDeathAtMs: number;
  readonly count: number;
  readonly latestSource: string;
}

export interface DeathSafetyLockSummary {
  readonly active: boolean;
  readonly until: string | null;
  readonly remainingMs: number;
}

export type ReflexEventType =
  | 'auto_eat'
  | 'auto_eat_retry'
  | 'auto_respawn'
  | 'idle_avoid_drowning'
  | 'idle_escape_hazard'
  | 'idle_escape_hazard_field'
  | 'idle_hazard_field_route_blocked'
  | 'idle_defense_end'
  | 'idle_flee'
  | 'idle_guard_attack'
  | 'idle_guard_attack_failed'
  | 'idle_respawn_safety_move'
  | 'idle_safety_lock'
  | 'idle_sleep'
  | 'idle_cover_already_safe'
  | 'idle_seek_cover'
  | 'reflex_alert';

export interface ReflexEventRecord {
  readonly type: ReflexEventType;
  readonly at: number;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface ReflexHazardFieldRouteOutcome {
  readonly blocked: boolean;
  readonly state: string | null;
  readonly traveledDistance: number | null;
  readonly reason: string | null;
}
