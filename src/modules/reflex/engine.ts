/**
 * Always-on survival reflex engine (injected dependencies only).
 *
 * Combines the pure policy in `rules.ts` with narrow ports for state reads,
 * actions (eat/respawn), navigation/movement, combat engagement, threat feed
 * subscription and task preemption. No backend, task runtime, timer or
 * wall-clock access is imported or read directly here.
 */
import type { ClockPort, LoggerPort } from '../../ports/platform.ts';
import {
  DANGER_HEALTH,
  classifyDamageSource,
  classifyHostile,
  evaluateCombatReadiness,
  filterReachableHostiles,
  isCombatEngageActive,
  isProjectileEntityName,
  decideEncounterAction,
  computeFleeOrigin,
  isPlayerSource,
} from '../combat/index.ts';
import type { BarrierPosition } from '../combat/index.ts';
import type { ThreatSignal } from '../perception/index.ts';
import {
  AUTO_RESPAWN_COOLDOWN_MS,
  AUTO_EAT_NO_FOOD_PENALTY_MS,
  AUTO_EAT_COOLDOWN_MS,
  AUTO_EAT_RETRY_MS,
  AUTO_EAT_UNKNOWN_INVENTORY_RETRY_MS,
  AUTO_SLEEP_COOLDOWN_MS,
  BODYGUARD_MAX_HITS,
  DEATH_SAFETY_LOCK_MS,
  DEATH_SAFETY_RECORD_INTERVAL_MS,
  DEFENSE_SAFE_CONFIRM_MS,
  DROWNING_BUOYANCY_TICKS,
  DROWNING_COOLDOWN_MS,
  DROWNING_FALLBACK_JUMP_TICKS,
  DROWNING_SURFACE_RADIUS,
  DROWNING_SURFACE_TIMEOUT_MS,
  DROWNING_TRAPPED_RETRY_MS,
  FLEE_COOLDOWN_MS,
  FLEE_DEFAULT_DISTANCE,
  HAZARD_ESCAPE_COOLDOWN_MS,
  HAZARD_FIELD_BLOCKED_COOLDOWN_MS,
  HAZARD_FIELD_ESCAPE_COOLDOWN_MS,
  HAZARD_FIELD_MAX_ENTRIES,
  HAZARD_FIELD_NAV_FLEE_DISTANCE,
  HAZARD_FIELD_ROUTE_CHECK_DELAY_MS,
  HAZARD_FIELD_SEARCH_RADIUS,
  HAZARD_FLEE_DISTANCE,
  HAZARD_FLEE_TIMEOUT_MS,
  IMMEDIATE_THREAT_RADIUS,
  NIGHT_COVER_COOLDOWN_MS,
  NIGHT_SAFETY_TIMEOUT_MS,
  OWNER_ONLINE_SCAN_RADIUS,
  REFLEX_DECISION_PRIORITY,
  RESPAWN_SAFETY_TIMEOUT_MS,
  THREAT_DEFAULT_DEBOUNCE_MS,
  THREAT_DEFAULT_MAX_AGE_MS,
  THREAT_DEFAULT_MIN_CONFIDENCE,
  THREAT_DEFAULT_MIN_PRIORITY,
  UNATTRIBUTED_ATTACK_WINDOW_MS,
  UNATTRIBUTED_NEAREST_RADIUS,
  UNREACHABLE_TARGET_MIN_TTL_MS,
  UNREACHABLE_TARGET_TTL_MS,
  DEFAULT_POLICY_RADIUS,
  buildHazardFieldEscapePlan,
  buildNightSafetyCandidates,
  buildRespawnSafetyCandidates,
  autoEatNeed,
  clearDefenseState,
  computeDeathSafetyDeadline,
  computeDefenseRanges,
  createDefenseState,
  deriveUnderAttackContext,
  entityNameOf,
  evaluateDamageTrigger,
  evaluateHazardFieldRouteOutcome,
  evaluateReflex,
  expireDefenseState,
  extractBlocks,
  filterDefenseDecisionThreats,
  findImmediateThreat,
  findOwnerEntity,
  finiteRadius,
  fleeDistanceOf,
  floorVec3,
  isBodyguardMode,
  isHazardThreatKind,
  isNavigationResultAccepted,
  isOwnerOnline,
  isOverworldDimension,
  isRunningEscapeTask,
  isStillDrowning,
  isUnreachableAbortReason,
  isUnknownArray,
  markDefenseAction,
  mergeReflexConfig,
  noneDecision,
  normalizeFleeDistance,
  normalizeHazardFieldRef,
  normalizeHazardRef,
  normalizeReflexState,
  noteDefenseHit,
  pairSafetyProbes,
  planAutoEat,
  planDrowningAfterBuoyancy,
  planDrowningEscape,
  planEmergencyStep,
  planEncounterDefense,
  readOriginXZ,
  readVec3,
  safetyProbePositions,
  selectNearestNonPlayerPosition,
  selectNightCoverColumn,
  selectRespawnSafetyColumn,
  summarizeDefense,
  threatSignalDecision,
  toReflexEntityRecord,
  DEFAULT_REFLEX_CONFIG,
} from './rules.ts';
import type {
  NormalizedReflexState,
  ReflexColumnCandidate,
  ReflexConfig,
  ReflexDecision,
  ReflexDefenseState,
  ReflexDefenseSummary,
  ReflexEntityRecord,
  ReflexEventRecord,
  ReflexEventType,
  ReflexHazardFieldRouteOutcome,
  ReflexInterruptRequest,
  ReflexVec3,
} from './types.ts';
import type {
  ReflexActionPort,
  ReflexAdoptedTaskKind,
  ReflexCombatPort,
  ReflexCombatRequest,
  ReflexCombatResult,
  ReflexEatRequest,
  ReflexEatResult,
  ReflexEngineDeps,
  ReflexGotoRequest,
  ReflexHazardSensePort,
  ReflexIncidentPort,
  ReflexInterruptPort,
  ReflexMoveRequest,
  ReflexMoveResult,
  ReflexNavActionRequest,
  ReflexNavigationPort,
  ReflexNavigationResult,
  ReflexPolicyOptions,
  ReflexPreemptionRequest,
  ReflexSchedulerPort,
  ReflexSleepRequest,
  ReflexSleepResult,
  ReflexSnapshot,
  ReflexStatePort,
} from './ports.ts';
import { ThreatBoard } from './threat-board.ts';
import type { ThreatBoardEntry, ThreatBoardSnapshot } from './threat-board.ts';

export const DEFAULT_REFLEX_POLICY: ReflexPolicyOptions = Object.freeze({
  mode: 'free',
  preset: null,
  radius: DEFAULT_POLICY_RADIUS,
  target: null,
  threatDebounceMs: THREAT_DEFAULT_DEBOUNCE_MS,
  threatMaxAgeMs: THREAT_DEFAULT_MAX_AGE_MS,
  threatMinPriority: THREAT_DEFAULT_MIN_PRIORITY,
  threatMinConfidence: THREAT_DEFAULT_MIN_CONFIDENCE,
});

export interface ReflexAutoEatOptions {
  readonly reflexOnly?: boolean;
  readonly state?: unknown;
  readonly inventory?: unknown;
}

export interface ReflexDefenseOptions {
  readonly reflexOnly?: boolean;
  readonly followPlayer?: boolean;
  readonly ownerName?: string | null;
  readonly entities?: readonly unknown[];
  readonly inventory?: unknown;
}

export interface ReflexNightSafetyOptions {
  readonly entities?: readonly unknown[];
  readonly ownerName?: string | null;
  readonly ignoreOwnerOnline?: boolean;
}

export interface ReflexCycleOptions {
  readonly includeNightSafety?: boolean;
  readonly reflexOnly?: boolean;
  readonly followPlayer?: boolean;
  /** Yield mob combat/flee preemption to explicit agent work; vitals/hazard/auto-eat stay on. */
  readonly suppressMobPreemption?: boolean;
}

export interface ReflexUnderAttackOptions {
  readonly attacker?: unknown;
  readonly evadeFrom?: unknown;
  readonly unattributed?: boolean;
  readonly recent?: readonly unknown[];
}

export interface ReflexEvaluateOptions {
  readonly entities?: readonly unknown[];
  readonly inventory?: unknown;
  readonly hazard?: unknown;
  readonly hazardField?: unknown;
  readonly reflexOnly?: boolean;
  readonly includeNightSafety?: boolean;
  readonly followPlayer?: boolean;
  readonly ownerName?: string | null;
}

interface FleeDecisionOptions {
  readonly origin: unknown;
  readonly distance: unknown;
  readonly reason: string;
  readonly threatName: string;
  readonly threatCount: number;
}

function resolvePolicy(overrides: Partial<ReflexPolicyOptions> | undefined): ReflexPolicyOptions {
  const source: Partial<ReflexPolicyOptions> = overrides ?? {};
  return {
    mode: source.mode ?? DEFAULT_REFLEX_POLICY.mode,
    preset: source.preset !== undefined ? source.preset : DEFAULT_REFLEX_POLICY.preset,
    radius: finiteRadius(source.radius ?? DEFAULT_REFLEX_POLICY.radius),
    target: source.target !== undefined ? source.target : DEFAULT_REFLEX_POLICY.target,
    threatDebounceMs: source.threatDebounceMs ?? DEFAULT_REFLEX_POLICY.threatDebounceMs,
    threatMaxAgeMs: source.threatMaxAgeMs ?? DEFAULT_REFLEX_POLICY.threatMaxAgeMs,
    threatMinPriority: source.threatMinPriority ?? DEFAULT_REFLEX_POLICY.threatMinPriority,
    threatMinConfidence: source.threatMinConfidence ?? DEFAULT_REFLEX_POLICY.threatMinConfidence,
  };
}

export class ReflexEngine {
  readonly #clock: ClockPort;
  readonly #logger: LoggerPort | undefined;
  readonly #deps: ReflexEngineDeps;
  readonly #state: ReflexStatePort;
  readonly #actions: ReflexActionPort;
  readonly #navigation: ReflexNavigationPort | undefined;
  readonly #hazards: ReflexHazardSensePort | undefined;
  readonly #combat: ReflexCombatPort | undefined;
  readonly #interrupts: ReflexInterruptPort | undefined;
  readonly #incidents: ReflexIncidentPort | undefined;
  readonly #scheduler: ReflexSchedulerPort | undefined;
  readonly #policy: ReflexPolicyOptions;
  readonly #board: ThreatBoard;
  readonly #scheduled = new Set<() => void>();
  readonly #activityCooldowns = new Map<string, number>();
  readonly #hazardFieldCooldowns = new Map<string, number>();
  readonly #hazardFieldDirections = new Map<string, number>();
  readonly #unreachableTargets = new Map<unknown, number>();
  #config: ReflexConfig;
  #defense: ReflexDefenseState = createDefenseState();
  #started = false;
  #unsubscribeThreats: (() => void) | null = null;
  #safetyLockUntil = 0;
  #lastSafetyLockRecordAt = 0;
  #lastEatFailed = false;
  #eatRetryMs = AUTO_EAT_COOLDOWN_MS;
  #epoch = 0;
  #mobWorkBusyProbe: (() => boolean) | null = null;

  setMobWorkBusyProbe(probe: (() => boolean) | null): void {
    this.#mobWorkBusyProbe = probe;
  }
  #lastDecision: ReflexDecision = noneDecision();

  constructor(deps: ReflexEngineDeps) {
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#deps = deps;
    this.#state = deps.state;
    this.#actions = deps.actions;
    this.#navigation = deps.navigation;
    this.#hazards = deps.hazards;
    this.#combat = deps.combat;
    this.#interrupts = deps.interrupts;
    this.#incidents = deps.incidents;
    this.#scheduler = deps.scheduler;
    this.#config = mergeReflexConfig(DEFAULT_REFLEX_CONFIG, deps.config);
    this.#policy = resolvePolicy(deps.policy);
    this.#eatRetryMs = AUTO_EAT_COOLDOWN_MS;
    this.#board = new ThreatBoard({
      clock: deps.clock,
      maxAgeMs: this.#policy.threatMaxAgeMs,
      debounceMs: this.#policy.threatDebounceMs,
      minPriority: this.#policy.threatMinPriority,
      minConfidence: this.#policy.threatMinConfidence,
    });
  }

  // ---------------------------------------------------------------------------
  // Configuration & status
  // ---------------------------------------------------------------------------

  get config(): ReflexConfig {
    return { ...this.#config };
  }

  summary(): ReflexConfig {
    return { ...this.#config };
  }

  configure(patch: unknown): ReflexConfig {
    this.#config = mergeReflexConfig(this.#config, patch);
    this.#epoch += 1;
    return this.summary();
  }

  isEnabled(): boolean {
    return this.#config.enabled;
  }

  isStarted(): boolean {
    return this.#started;
  }

  /** Backoff delay after the most recent auto-eat decision. */
  get eatRetryMs(): number {
    return this.#eatRetryMs;
  }

  /** True when the last auto-eat inventory scan found no edible item. */
  get lastEatFailed(): boolean {
    return this.#lastEatFailed;
  }

  lastDecision(): ReflexDecision {
    return this.#lastDecision;
  }

  snapshot(): ReflexSnapshot {
    return {
      config: this.summary(),
      started: this.#started,
      defense: this.defenseSummary(),
      safetyLock: this.safetyLockSummary(),
      lastDecision: this.#lastDecision,
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle: always-on threat subscription
  // ---------------------------------------------------------------------------

  start(): void {
    if (this.#started) return;
    this.#started = true;
    const threats = this.#deps.threats;
    if (!threats) return;
    try {
      this.#unsubscribeThreats = threats.subscribeThreats((signal: ThreatSignal): void => {
        void this.onThreat(signal).catch((error: unknown): void => {
          this.#logger?.warn('reflex threat handling failed', error);
        });
      });
    } catch (error) {
      this.#logger?.warn('reflex threat subscription failed', error);
      this.#unsubscribeThreats = null;
    }
  }

  stop(): void {
    const unsubscribe = this.#unsubscribeThreats;
    this.#unsubscribeThreats = null;
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch (error) {
        this.#logger?.warn('reflex threat unsubscribe failed', error);
      }
    }
    this.#started = false;
    this.#epoch += 1;
    this.#clearScheduled();
    this.#board.clear();
    if (this.#defense.active) this.clearDefense('stopped');
  }

  dispose(): void {
    this.stop();
  }

  // ---------------------------------------------------------------------------
  // Threat board & alerts
  // ---------------------------------------------------------------------------

  threats(nowMs: number = this.#clock.nowMs()): readonly ThreatBoardEntry[] {
    return this.#board.activeThreats(nowMs);
  }

  threatBoardSnapshot(nowMs: number = this.#clock.nowMs()): ThreatBoardSnapshot {
    return this.#board.snapshot(nowMs);
  }

  clearThreats(): void {
    this.#board.clear();
  }

  /**
   * Ingest one perception ThreatSignal. Freshness/confidence/priority filtering
   * and per-key debounce live in ThreatBoard; a fresh alert preempts running
   * work (preserving an active escape) and then drives the survival response.
   */
  async onThreat(signal: unknown): Promise<ReflexDecision> {
    const now = this.#clock.nowMs();
    const update = this.#board.ingest(signal, now);
    const entry = update.entry;
    if (!update.accepted || entry === null) {
      return this.#decide(noneDecision(`threat_${update.reason}`));
    }
    const threat = entry.signal;
    const target = {
      ...(threat.target.id !== undefined ? { id: threat.target.id } : {}),
      name: threat.target.name,
      position: threat.position ?? null,
    };
    if (!update.alert) {
      const reason = update.reason === 'debounced' ? 'threat_debounced' : `threat_${update.reason}`;
      return this.#decide(noneDecision(reason, { key: entry.key, priority: threat.priority, target: threat.target.name }));
    }
    if (!this.#config.enabled || !this.#config.underAttackDefense) {
      return this.#decide(noneDecision(this.#config.enabled ? 'defense_disabled' : 'disabled'));
    }
    if (!isHazardThreatKind(threat.kind) && this.#mobWorkBusyProbe?.() === true && !this.#defense.active) {
      return this.#decide(noneDecision('mob_threat_yielded_to_explicit_work'));
    }
    this.#record('reflex_alert', {
      key: entry.key,
      kind: threat.kind,
      priority: threat.priority,
      target: threat.target.name,
      alertCount: entry.alertCount,
      ...(threat.position !== undefined ? { position: threat.position } : {}),
      ...(threat.distance !== undefined ? { distance: threat.distance } : {}),
    });
    const interrupt: ReflexInterruptRequest = {
      reason: `Threat signal: ${threat.kind} (${threat.target.name})`,
      priority: threat.priority,
      preserveEscape: true,
      preemptTasks: true,
    };
    await this.#preempt(interrupt);
    if (this.#isEscapeInProgress()) {
      return this.#decide({
        action: 'wait',
        reason: 'escape_in_progress',
        priority: REFLEX_DECISION_PRIORITY.defensePending,
        urgency: 'high',
        interrupt,
        target,
        detail: { key: entry.key, priority: threat.priority },
      });
    }
    if (isHazardThreatKind(threat.kind)) {
      const escape = await this.#runHazardEscapeInternal(undefined);
      if (escape.action !== 'none' && escape.action !== 'wait') return this.#decide(escape);
    } else {
      const defense = await this.#runSelfDefenseInternal(undefined, { reflexOnly: true }, true);
      if (defense.action !== 'none') {
        return this.#decide({ ...defense, interrupt });
      }
    }
    return this.#decide({ ...threatSignalDecision(threat), interrupt });
  }

  // ---------------------------------------------------------------------------
  // Pure evaluation (no I/O)
  // ---------------------------------------------------------------------------

  evaluate(
    state: unknown,
    threats: readonly ThreatSignal[] = [],
    options: ReflexEvaluateOptions = {},
  ): ReflexDecision {
    return evaluateReflex({
      state,
      nowMs: this.#clock.nowMs(),
      threats,
      config: this.#config,
      safetyLocked: this.isSafetyLocked(),
      defense: this.#defense,
      reflexOnly: options.reflexOnly ?? true,
      includeNightSafety: options.includeNightSafety === true,
      followPlayer: options.followPlayer === true,
      ownerName: options.ownerName ?? this.#policy.target,
      mode: this.#policy.mode,
      preset: this.#policy.preset,
      radius: this.#policy.radius,
      ...(options.entities !== undefined ? { entities: options.entities } : {}),
      ...(options.inventory !== undefined ? { inventory: options.inventory } : {}),
      ...(options.hazard !== undefined ? { hazard: options.hazard } : {}),
      ...(options.hazardField !== undefined ? { hazardField: options.hazardField } : {}),
      isEntityBlacklisted: (id: unknown): boolean => this.#deps.entities?.isEntityBlacklisted?.(id) === true,
      knownHostile: (name: unknown): boolean => this.#isKnownHostile(name),
      provokedIds: this.#provokedIds(),
    });
  }

  // ---------------------------------------------------------------------------
  // Death safety lock
  // ---------------------------------------------------------------------------

  applyDeathRecords(deaths: readonly unknown[]): void {
    const now = this.#clock.nowMs();
    const deadline = computeDeathSafetyDeadline(deaths, now);
    if (!deadline) return;
    if (this.#safetyLockUntil >= deadline.deadlineMs) return;
    this.#safetyLockUntil = deadline.deadlineMs;
    if (this.#lastSafetyLockRecordAt !== 0 && now - this.#lastSafetyLockRecordAt < DEATH_SAFETY_RECORD_INTERVAL_MS) {
      return;
    }
    this.#lastSafetyLockRecordAt = now;
    this.#record('idle_safety_lock', {
      durationMs: DEATH_SAFETY_LOCK_MS,
      deaths: deadline.count,
      latestSource: deadline.latestSource,
    });
  }

  async refreshDeathSafetyLock(): Promise<readonly unknown[]> {
    if (!this.#incidents) return [];
    let deaths: readonly unknown[];
    try {
      deaths = await this.#incidents.recentDeaths({ withinMs: DEATH_SAFETY_LOCK_MS, limit: 20 });
    } catch (error) {
      this.#logger?.warn('reflex death history query failed', error);
      return [];
    }
    this.applyDeathRecords(deaths);
    return deaths;
  }

  isSafetyLocked(): boolean {
    return this.#safetyLockUntil > this.#clock.nowMs();
  }

  safetyLockSummary(): { readonly active: boolean; readonly until: string | null; readonly remainingMs: number } {
    const remainingMs = Math.max(0, this.#safetyLockUntil - this.#clock.nowMs());
    const active = remainingMs > 0;
    return {
      active,
      until: active ? new Date(this.#safetyLockUntil).toISOString() : null,
      remainingMs,
    };
  }

  // ---------------------------------------------------------------------------
  // Defense episode state
  // ---------------------------------------------------------------------------

  isDefenseActive(): boolean {
    const now = this.#clock.nowMs();
    const { state, endedReason } = expireDefenseState(this.#defense, now);
    if (endedReason !== null) {
      const durationMs = this.#defense.startedAt ? now - this.#defense.startedAt : 0;
      this.#defense = state;
      this.#record('idle_defense_end', { reason: endedReason, durationMs });
      return false;
    }
    return state.active;
  }

  defenseSummary(): ReflexDefenseSummary {
    this.isDefenseActive();
    return summarizeDefense(this.#defense, this.isSafetyLocked());
  }

  clearDefense(reason = '', options: { readonly silent?: boolean } = {}): void {
    const defense = this.#defense;
    if (!defense.active) return;
    const durationMs = defense.startedAt ? this.#clock.nowMs() - defense.startedAt : 0;
    this.#defense = clearDefenseState(defense);
    if (options.silent !== true && reason !== '') {
      this.#record('idle_defense_end', { reason, durationMs });
    }
  }

  resetDefenseState(): void {
    this.clearDefense('', { silent: true });
    this.#unreachableTargets.clear();
  }

  isTargetUnreachable(id: unknown): boolean {
    if (id === undefined || id === null) return false;
    const until = this.#unreachableTargets.get(id) ?? 0;
    if (until <= this.#clock.nowMs()) {
      if (until !== 0) this.#unreachableTargets.delete(id);
      return false;
    }
    return true;
  }

  pruneTransientMaps(): void {
    if (this.#hazardFieldDirections.size > HAZARD_FIELD_MAX_ENTRIES) {
      for (const key of [...this.#hazardFieldDirections.keys()]) {
        if (!this.#hazardFieldCooldowns.has(key)) this.#hazardFieldDirections.delete(key);
      }
    }
    const now = this.#clock.nowMs();
    for (const [id, until] of [...this.#unreachableTargets]) {
      if (until <= now) this.#unreachableTargets.delete(id);
    }
    for (const [key, until] of [...this.#hazardFieldCooldowns]) {
      if (until <= now) this.#hazardFieldCooldowns.delete(key);
    }
  }

  // ---------------------------------------------------------------------------
  // Public reflex runners
  // ---------------------------------------------------------------------------

  async runCycle(options: ReflexCycleOptions = {}): Promise<ReflexDecision> {
    if (!this.#config.enabled) return this.#decide(noneDecision('disabled'));
    const state = await this.#readState();
    if (state === null || state === undefined) return this.#decide(noneDecision('no_state'));
    const normalized = normalizeReflexState(state);
    const vitals = await this.#runVitalsOnState(state);
    const safetyLocked = vitals.action === 'wait' && vitals.reason === 'death_safety_lock';
    if (vitals.action !== 'none' && !safetyLocked) {
      await this.#preemptIfNeeded(vitals);
      return this.#decide(vitals);
    }
    if (normalized.nonSurvival) return this.#decide(noneDecision('non_survival_mode'));
    if (!safetyLocked) {
      const hazard = await this.#runHazardEscapeInternal(state);
      if (hazard.action !== 'none') {
        await this.#preemptIfNeeded(hazard);
        return this.#decide(hazard);
      }
    }
    const reflexOnly = options.reflexOnly ?? true;
    const suppressMob = options.suppressMobPreemption === true || this.#mobWorkBusyProbe?.() === true;
    if (suppressMob && this.#defense.active) this.clearDefense('explicit_work_active');
    const defense = suppressMob
      ? noneDecision('mob_preemption_yielded_to_explicit_work')
      : await this.#runSelfDefenseInternal(state, {
        reflexOnly,
        followPlayer: options.followPlayer === true,
      }, false);
    if (defense.action !== 'none') {
      await this.#preemptIfNeeded(defense);
      return this.#decide(defense);
    }
    const eat = await this.#runAutoEatInternal({ reflexOnly, state });
    if (eat.action === 'eat') return this.#decide(eat);
    if (options.includeNightSafety === true) {
      const night = await this.#runNightSafetyInternal(state, {});
      if (night.action !== 'none') return this.#decide(night);
    }
    if (safetyLocked) return this.#decide(vitals);
    if (eat.action === 'wait') return this.#decide(eat);
    return this.#decide(noneDecision('no_reflex_needed'));
  }

  async runVitals(): Promise<ReflexDecision> {
    const state = await this.#readState();
    const result = await this.#runVitalsOnState(state);
    await this.#preemptIfNeeded(result);
    return this.#decide(result);
  }

  async runAutoEat(options: ReflexAutoEatOptions = {}): Promise<ReflexDecision> {
    return this.#decide(await this.#runAutoEatInternal(options));
  }

  async runHazardEscape(stateOverride?: unknown): Promise<ReflexDecision> {
    const result = await this.#runHazardEscapeInternal(stateOverride);
    await this.#preemptIfNeeded(result);
    return this.#decide(result);
  }

  async runSelfDefense(stateOverride?: unknown, options: ReflexDefenseOptions = {}): Promise<ReflexDecision> {
    const result = await this.#runSelfDefenseInternal(stateOverride, options, false);
    await this.#preemptIfNeeded(result);
    return this.#decide(result);
  }

  async runNightSafety(stateOverride?: unknown, options: ReflexNightSafetyOptions = {}): Promise<ReflexDecision> {
    return this.#decide(await this.#runNightSafetyInternal(stateOverride, options));
  }

  async tryRespawnSafety(): Promise<boolean> {
    const state = await this.#readState();
    return await this.#runRespawnSafetyOnState(state);
  }

  async runRespawnSafety(): Promise<boolean> {
    return await this.tryRespawnSafety();
  }

  /**
   * Under-attack event entry: classify damage via combat rules, update the
   * defense episode, preempt non-escape work and immediately run self-defense.
   */
  async noteUnderAttack(data: unknown, options: ReflexUnderAttackOptions = {}): Promise<ReflexDecision> {
    if (!this.#config.enabled || !this.#config.underAttackDefense) {
      return this.#decide(noneDecision(this.#config.enabled ? 'defense_disabled' : 'disabled'));
    }
    const damage = evaluateDamageTrigger(data, options.recent ?? []);
    if (!damage.trigger) {
      return this.#decide(noneDecision('damage_not_dangerous', { damageReason: damage.reason }));
    }
    const source = classifyDamageSource(data);
    if (source.category === 'environmental' && options.attacker === undefined && options.evadeFrom === undefined) {
      // Do not flee from nearby entities or preempt work as an "unknown attacker"
      // when the cause is non-entity (e.g. starvation, drowning, fall, fire, poison).
      if (source.cause === 'drown' && typeof this.#navigation?.move === 'function') {
        const drownState = await this.#readState();
        const drownNormalized = normalizeReflexState(drownState);
        if (drownNormalized.inWater) {
          await this.#callMove({ jump: true, allowWater: true, forward: 0, ticks: DROWNING_BUOYANCY_TICKS });
        }
      } else if (source.cause === 'starve') {
        const eatState = await this.#readState();
        const eat = await this.#runAutoEatInternal({ reflexOnly: true, state: eatState });
        if (eat.action !== 'none') return this.#decide(eat);
      }
      return this.#decide(noneDecision('non_entity_damage', {
        damageReason: damage.reason,
        damageCause: source.cause,
      }));
    }
    const now = this.#clock.nowMs();
    const context = deriveUnderAttackContext(data, {
      ...(options.attacker !== undefined ? { attacker: options.attacker } : {}),
      ...(options.evadeFrom !== undefined ? { evadeFrom: options.evadeFrom } : {}),
      ...(options.unattributed !== undefined ? { unattributed: options.unattributed } : {}),
    });
    if (context.attacker && !isPlayerSource(context.attacker)) {
      const attackerName = typeof context.attacker === 'object' && context.attacker !== null
        ? (context.attacker as Record<string, unknown>)['name']
        : undefined;
      if (!isProjectileEntityName(attackerName)) {
        this.#deps.entities?.markAttackerProvoked?.(context.attacker);
      }
    }
    this.#defense = noteDefenseHit(this.#defense, now, {
      ...(context.attacker ? { attacker: context.attacker } : {}),
      ...(context.evadeFrom ? { evadeFrom: context.evadeFrom } : {}),
      unattributed: context.unattributed,
    });
    if (this.#isEscapeInProgress() || isCombatEngageActive() || this.#navigation?.isRecentlyStopped?.(6000) === true) {
      return this.#decide({
        action: 'wait',
        reason: isCombatEngageActive()
          ? 'explicit_attack_in_progress'
          : this.#navigation?.isRecentlyStopped?.(6000) === true
            ? 'nav_recently_stopped'
            : 'escape_in_progress',
        priority: REFLEX_DECISION_PRIORITY.defensePending,
        urgency: 'high',
        detail: { damageReason: damage.reason },
      });
    }
    // Being hit is never yielded to explicit work: standing still taking damage while
    // "busy" is how bots die mid-task or mid-thought. Always preempt and defend.
    await this.#preempt({
      reason: 'Preempted by under_attack self-defense',
      priority: 'high',
      preserveEscape: true,
      preemptTasks: true,
    });
    // If taking damage while submerged/in water, surface immediately before fighting or fleeing
    // so the bot never sinks to the riverbed while waiting for oxygen <= 8.
    const attackState = await this.#readState();
    const attackNormalized = normalizeReflexState(attackState);
    if (attackNormalized.inWater && typeof this.#navigation?.move === 'function') {
      await this.#callMove({ jump: true, allowWater: true, forward: 0, ticks: DROWNING_BUOYANCY_TICKS });
    }
    const defense = await this.#runSelfDefenseInternal(undefined, { reflexOnly: true }, false);
    if (defense.action !== 'none') return this.#decide(defense);
    const evadeFrom = this.#defense.evadeFrom;
    if (evadeFrom) {
      const state = await this.#readState();
      const normalized = normalizeReflexState(state);
      const fled = await this.#startFlee(normalized, {
        origin: evadeFrom,
        distance: FLEE_DEFAULT_DISTANCE,
        reason: 'unattributed_attack',
        threatName: 'unknown attacker',
        threatCount: 0,
      });
      if (fled) return this.#decide(fled);
    }
    return this.#decide({
      action: 'wait',
      reason: 'defense_pending',
      priority: REFLEX_DECISION_PRIORITY.defensePending,
      urgency: 'high',
      detail: { damageReason: damage.reason },
    });
  }

  /** Report a blocked hazard-field route (normally from the scheduled path probe). */
  noteHazardFieldRouteOutcome(
    fieldKey: string,
    snapshot: unknown,
    options: { readonly taskId?: unknown } = {},
  ): ReflexHazardFieldRouteOutcome {
    const outcome = evaluateHazardFieldRouteOutcome(snapshot);
    if (!outcome.blocked) return outcome;
    const now = this.#clock.nowMs();
    this.#hazardFieldCooldowns.set(fieldKey, now + HAZARD_FIELD_BLOCKED_COOLDOWN_MS);
    this.#record('idle_hazard_field_route_blocked', {
      fieldKey,
      taskId: options.taskId ?? null,
      reason: outcome.reason ?? 'NO_PROGRESS',
      state: outcome.state,
      traveledDistance: outcome.traveledDistance,
    });
    if (this.#hazardFieldCooldowns.size > HAZARD_FIELD_MAX_ENTRIES) {
      for (const [key, until] of [...this.#hazardFieldCooldowns]) {
        if (until <= now) this.#hazardFieldCooldowns.delete(key);
      }
    }
    return outcome;
  }

  // ---------------------------------------------------------------------------
  // Vitals: respawn, death safety lock, drowning
  // ---------------------------------------------------------------------------

  async #runVitalsOnState(state: unknown): Promise<ReflexDecision> {
    if (!this.#config.enabled) return noneDecision('disabled');
    const normalized = normalizeReflexState(state);
    if (normalized.dead) {
      if (!this.#config.autoRespawn) return noneDecision('respawn_disabled');
      if (!this.#isOnCooldown('auto_respawn', AUTO_RESPAWN_COOLDOWN_MS)) {
        this.#markActivity('auto_respawn');
        try {
          await this.#actions.respawn();
        } catch (error) {
          this.#logger?.warn('reflex respawn action failed', error);
        }
        this.#record('auto_respawn', {});
      }
      return {
        action: 'respawn',
        reason: 'dead',
        priority: REFLEX_DECISION_PRIORITY.respawn,
        urgency: 'critical',
        interrupt: { reason: 'Auto respawn', priority: 'critical', preserveEscape: false, preemptTasks: false },
      };
    }
    if (!normalized.inWorld) return noneDecision('not_in_world');
    if (this.#incidents) await this.refreshDeathSafetyLock();
    if (this.isSafetyLocked()) {
      if (!this.#defense.active) await this.tryRespawnSafety();
      return {
        action: 'wait',
        reason: 'death_safety_lock',
        priority: REFLEX_DECISION_PRIORITY.safetyLock,
        urgency: 'medium',
        detail: { ...this.safetyLockSummary() },
      };
    }
    if (normalized.nonSurvival) return noneDecision('non_survival_mode');
    const drowning = await this.#executeDrowning(state, normalized);
    if (drowning) return drowning;
    // Also surface when actively under attack in water even if oxygen telemetry is missing/high.
    if (
      normalized.inWater
      && this.#defense.active
      && this.#mobWorkBusyProbe?.() !== true
      && this.#config.drowningEscape
      && typeof this.#navigation?.move === 'function'
      && !this.#isOnCooldown('auto_oxygen', DROWNING_TRAPPED_RETRY_MS)
    ) {
      this.#markActivity('auto_oxygen');
      await this.#callMove({ jump: true, allowWater: true, forward: 0, ticks: DROWNING_BUOYANCY_TICKS });
      return {
        action: 'escape_water',
        reason: 'under_attack_in_water',
        priority: REFLEX_DECISION_PRIORITY.drowning,
        urgency: 'critical',
        interrupt: { reason: 'Surface while attacked in water', priority: 'critical', preserveEscape: true, preemptTasks: true },
      };
    }
    return noneDecision();
  }

  async #executeDrowning(state: unknown, normalized: NormalizedReflexState): Promise<ReflexDecision | null> {
    const nav = this.#navigation;
    const canMove = typeof nav?.move === 'function';
    const canSurface = typeof nav?.navAction === 'function';
    const plan = planDrowningEscape(state, {
      enabled: this.#config.drowningEscape,
      cooldownReady: !this.#isOnCooldown('auto_oxygen', DROWNING_COOLDOWN_MS),
      canMove,
      canSurface,
    });
    if (plan.mode === 'none') return null;
    this.#markActivity('auto_oxygen');
    const epoch = this.#epoch;
    if (plan.mode === 'buoyancy') {
      const result = await this.#callMove({ jump: true, allowWater: true, forward: 0, ticks: DROWNING_BUOYANCY_TICKS });
      this.#record('idle_avoid_drowning', {
        oxygen: normalized.oxygen,
        ok: result ? result.ok : false,
        reason: result ? (result.reason ?? null) : null,
      });
      if (!isStillDrowning(result)) {
        return {
          action: 'escape_water',
          reason: 'drowning_buoyancy',
          priority: REFLEX_DECISION_PRIORITY.drowning,
          urgency: 'critical',
          interrupt: { reason: 'Drowning escape', priority: 'critical', preserveEscape: true, preemptTasks: true },
          ...(normalized.oxygen !== null ? { detail: { oxygen: normalized.oxygen } } : {}),
        };
      }
      // Still trapped under ice/ceiling: retry the buoyancy attempt sooner.
      this.#activityCooldowns.set('auto_oxygen', this.#clock.nowMs() - (DROWNING_COOLDOWN_MS - DROWNING_TRAPPED_RETRY_MS));
      if (epoch !== this.#epoch) return null;
      const next = planDrowningAfterBuoyancy(state, { canMove, canSurface });
      if (next.mode === 'surface') return await this.#escapeWaterSurface(normalized.oxygen);
      if (next.mode === 'jump') return await this.#jumpWaterFallback(normalized.oxygen);
      return null;
    }
    if (plan.mode === 'surface') return await this.#escapeWaterSurface(normalized.oxygen);
    return await this.#jumpWaterFallback(normalized.oxygen);
  }

  async #escapeWaterSurface(oxygen: number | null): Promise<ReflexDecision | null> {
    const epoch = this.#epoch;
    await this.#preempt({ reason: 'Drowning escape', priority: 'critical', preserveEscape: true, preemptTasks: true });
    if (epoch !== this.#epoch) return null;
    const result = await this.#callNavAction({
      action: 'surface',
      radius: DROWNING_SURFACE_RADIUS,
      timeoutMs: DROWNING_SURFACE_TIMEOUT_MS,
      waitMs: 0,
    });
    const taskId = await this.#adoptTask('surface', result);
    if (taskId !== null || (isNavigationResultAccepted(result) && epoch === this.#epoch)) {
      this.#record('idle_avoid_drowning', { oxygen, taskId });
      return {
        action: 'escape_water',
        reason: 'drowning_surface',
        priority: REFLEX_DECISION_PRIORITY.drowning,
        urgency: 'critical',
        interrupt: { reason: 'Drowning escape', priority: 'critical', preserveEscape: true, preemptTasks: true },
        ...(oxygen !== null ? { detail: { oxygen, taskId } } : { detail: { taskId } }),
      };
    }
    return null;
  }

  async #jumpWaterFallback(oxygen: number | null): Promise<ReflexDecision | null> {
    const nav = this.#navigation;
    if (typeof nav?.move !== 'function') return null;
    await this.#callMove({ jump: true, ticks: DROWNING_FALLBACK_JUMP_TICKS });
    this.#record('idle_avoid_drowning', { oxygen });
    return {
      action: 'escape_water',
      reason: 'drowning_jump',
      priority: REFLEX_DECISION_PRIORITY.drowning,
      urgency: 'critical',
      interrupt: { reason: 'Drowning escape', priority: 'critical', preserveEscape: true, preemptTasks: true },
      ...(oxygen !== null ? { detail: { oxygen } } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Auto-eat
  // ---------------------------------------------------------------------------

  async #runAutoEatInternal(options: ReflexAutoEatOptions): Promise<ReflexDecision> {
    if (!this.#config.enabled || !this.#config.autoEat) return noneDecision('auto_eat_disabled');
    const state = options.state !== undefined ? options.state : await this.#readState();
    const normalized = normalizeReflexState(state);
    if (normalized.nonSurvival) return noneDecision('non_survival_mode');
    const need = autoEatNeed(state);
    if (need === 'none') return noneDecision('not_hungry');
    const cooldownMs = this.#lastEatFailed ? AUTO_EAT_NO_FOOD_PENALTY_MS : this.#eatRetryMs;
    if (this.#isOnCooldown('auto_eat', cooldownMs)) return noneDecision('auto_eat_cooldown');
    const reflexOnly = options.reflexOnly ?? true;
    if ((reflexOnly || this.#defense.active) && this.#config.underAttackDefense) {
      const entities = await this.#readEntities(IMMEDIATE_THREAT_RADIUS);
      const threat = findImmediateThreat(entities, normalized.position, IMMEDIATE_THREAT_RADIUS, {
        knownHostile: (name: unknown): boolean => this.#isKnownHostile(name),
        provokedIds: this.#provokedIds(),
      });
      if (threat) return noneDecision('immediate_threat', { target: entityNameOf(threat) });
    }
    const epoch = this.#epoch;
    const inventory = 'inventory' in options ? options.inventory : await this.#readInventory();
    if (epoch !== this.#epoch) return noneDecision('stale');
    if (inventory === null || inventory === undefined) {
      // An unavailable snapshot is not evidence of having no food.
      this.#lastEatFailed = false;
      this.#eatRetryMs = AUTO_EAT_UNKNOWN_INVENTORY_RETRY_MS;
      this.#markActivity('auto_eat');
      return noneDecision('inventory_unavailable');
    }
    const plan = planAutoEat(state, inventory, { hasInventory: true });
    const item = plan.item;
    if (item === null) {
      this.#lastEatFailed = true;
      this.#markActivity('auto_eat');
      return noneDecision('no_food');
    }
    this.#lastEatFailed = false;
    this.#eatRetryMs = AUTO_EAT_RETRY_MS;
    this.#markActivity('auto_eat');
    const request: ReflexEatRequest = { item, health: normalized.health, food: normalized.food, reason: plan.need };
    const result = await this.#callEat(request);
    this.#markActivity('auto_eat');
    if (result !== null && Boolean(result.ok)) {
      this.#eatRetryMs = AUTO_EAT_COOLDOWN_MS;
      this.#lastEatFailed = false;
      const eatenItem = typeof result.item === 'string' && result.item !== '' ? result.item : item;
      const foodAfter = typeof result.foodAfter === 'number' && Number.isFinite(result.foodAfter) ? result.foodAfter : null;
      this.#record('auto_eat', { item: eatenItem, foodAfter });
      return {
        action: 'eat',
        reason: plan.need,
        priority: REFLEX_DECISION_PRIORITY.eat,
        urgency: 'medium',
        detail: { item: eatenItem, foodAfter },
      };
    }
    // Food exists, so the stack is not the problem: retry soon after a safe gap.
    this.#lastEatFailed = false;
    this.#eatRetryMs = AUTO_EAT_RETRY_MS;
    const attemptedItem = result && typeof result.item === 'string' && result.item !== '' ? result.item : item;
    const rawReason = result?.error?.reason ?? result?.reason;
    const failure = typeof rawReason === 'string' && rawReason !== '' ? rawReason : 'EAT_NOT_CONFIRMED';
    this.#record('auto_eat_retry', { item: attemptedItem, reason: failure });
    return {
      action: 'wait',
      reason: 'auto_eat_retry',
      priority: REFLEX_DECISION_PRIORITY.eat,
      urgency: 'medium',
      detail: { item: attemptedItem, failure },
    };
  }

  // ---------------------------------------------------------------------------
  // Hazard & hazard-field escape
  // ---------------------------------------------------------------------------

  async #runHazardEscapeInternal(stateOverride: unknown): Promise<ReflexDecision> {
    if (!this.#config.enabled || !this.#config.hazardEscape) return noneDecision('hazard_escape_disabled');
    const state = stateOverride !== undefined ? stateOverride : await this.#readState();
    const normalized = normalizeReflexState(state);
    if (normalized.nonSurvival) return noneDecision('non_survival_mode');
    const position = normalized.position;
    if (!position) return noneDecision('no_position');
    const hazards = this.#hazards;
    if (!hazards) return noneDecision('no_hazard_sense');
    const now = this.#clock.nowMs();
    const epoch = this.#epoch;
    if (!this.#isOnCooldown('hazard_escape', HAZARD_ESCAPE_COOLDOWN_MS)) {
      let rawHazard: unknown = null;
      try {
        rawHazard = hazards.findHazardNear(position);
      } catch (error) {
        this.#logger?.warn('reflex hazard sense failed', error);
      }
      const hazard = normalizeHazardRef(rawHazard);
      if (hazard?.pos) {
        this.#markActivity('hazard_escape');
        await this.#preempt({ reason: 'Hazard nearby', priority: 'high', preserveEscape: true, preemptTasks: true });
        if (epoch !== this.#epoch) return noneDecision('stale');
        const result = await this.#callNavAction({
          action: 'flee',
          x: hazard.pos.x,
          y: hazard.pos.y,
          z: hazard.pos.z,
          distance: HAZARD_FLEE_DISTANCE,
          timeoutMs: HAZARD_FLEE_TIMEOUT_MS,
          waitMs: 0,
          allowBreak: false,
          allowPlace: false,
          scaffoldMin: 0,
          scaffoldBudgetMs: 0,
        });
        const taskId = await this.#adoptTask('hazard_escape', result);
        if (taskId !== null || (isNavigationResultAccepted(result) && epoch === this.#epoch)) {
          this.#record('idle_escape_hazard', {
            hazard: hazard.name ?? 'environmental hazard',
            position: hazard.pos,
            remembered: hazard.remembered,
            taskId,
          });
          return {
            action: 'escape_hazard',
            reason: 'hazard_nearby',
            priority: REFLEX_DECISION_PRIORITY.hazard,
            urgency: 'high',
            interrupt: { reason: 'Hazard nearby', priority: 'high', preserveEscape: true, preemptTasks: true },
            target: { ...(hazard.name !== null ? { name: hazard.name } : {}), position: hazard.pos },
            detail: { remembered: hazard.remembered, taskId },
          };
        }
      }
    }
    if (!this.#isOnCooldown('hazard_field_escape', HAZARD_FIELD_ESCAPE_COOLDOWN_MS)) {
      let rawField: unknown = null;
      try {
        rawField = hazards.findHazardFieldNear(position, HAZARD_FIELD_SEARCH_RADIUS);
      } catch (error) {
        this.#logger?.warn('reflex hazard field sense failed', error);
      }
      const field = normalizeHazardFieldRef(rawField);
      if (field) {
        const blockedUntil = this.#hazardFieldCooldowns.get(field.key) ?? 0;
        if (blockedUntil <= now) {
          this.#markActivity('hazard_field_escape');
          const attempt = this.#hazardFieldDirections.get(field.key) ?? 0;
          const escape = buildHazardFieldEscapePlan(position, field, attempt);
          this.#hazardFieldDirections.set(field.key, escape.nextAttempt);
          const nav = this.#navigation;
          await this.#preempt({ reason: 'Dense hazard field nearby', priority: 'high', preserveEscape: true, preemptTasks: true });
          if (epoch !== this.#epoch) return noneDecision('stale');
          let result: ReflexNavigationResult | null = null;
          if (typeof nav?.goto === 'function') {
            result = await this.#callGoto({
              x: escape.target.x,
              z: escape.target.z,
              goal: 'xz',
              range: 2,
              timeoutMs: 16000,
              waitMs: 0,
              allowBreak: false,
              allowPlace: false,
              allowParkour: false,
              allowSprint: false,
              maxFallHeight: 2,
              progressive: true,
              progressiveStep: 10,
              progressiveThreshold: 12,
              hazardDetourRadius: 10,
              scaffoldMin: 0,
              scaffoldBudgetMs: 0,
            });
          } else if (typeof nav?.navAction === 'function') {
            const centerX = field.center ? field.center.x : position.x;
            const centerY = field.center ? field.center.y : position.y;
            const centerZ = field.center ? field.center.z : position.z;
            result = await this.#callNavAction({
              action: 'flee',
              x: centerX,
              y: centerY,
              z: centerZ,
              distance: HAZARD_FIELD_NAV_FLEE_DISTANCE,
              timeoutMs: 16000,
              waitMs: 0,
              allowBreak: false,
              allowPlace: false,
              scaffoldMin: 0,
              scaffoldBudgetMs: 0,
            });
          }
          const taskId = await this.#adoptTask('hazard_field_escape', result);
          if (taskId !== null || (isNavigationResultAccepted(result) && epoch === this.#epoch)) {
            if (taskId !== null) this.#watchHazardFieldEscape(taskId, field.key);
            this.#record('idle_escape_hazard_field', {
              count: field.count,
              center: field.center,
              fieldKey: field.key,
              nearest: field.nearest,
              target: escape.target,
              taskId,
            });
            return {
              action: 'escape_hazard_field',
              reason: 'hazard_field_nearby',
              priority: REFLEX_DECISION_PRIORITY.hazard - 5,
              urgency: 'high',
              interrupt: { reason: 'Dense hazard field nearby', priority: 'high', preserveEscape: true, preemptTasks: true },
              target: { position: { x: escape.target.x, y: position.y, z: escape.target.z } },
              detail: { fieldKey: field.key, count: field.count, center: field.center, target: escape.target, taskId },
            };
          }
        }
      }
    }
    return noneDecision('no_hazard');
  }

  #watchHazardFieldEscape(taskId: unknown, fieldKey: string): void {
    const nav = this.#navigation;
    if (typeof nav?.path !== 'function' || !this.#scheduler) return;
    const epoch = this.#epoch;
    this.#schedule(HAZARD_FIELD_ROUTE_CHECK_DELAY_MS, (): void => {
      void this.#probeHazardFieldRoute(taskId, fieldKey, epoch);
    });
  }

  async #probeHazardFieldRoute(taskId: unknown, fieldKey: string, epoch: number): Promise<void> {
    const nav = this.#navigation;
    if (typeof nav?.path !== 'function') return;
    let snapshot: unknown;
    try {
      snapshot = await nav.path({ taskId, probe: true });
    } catch (error) {
      this.#logger?.debug('reflex hazard field route probe failed', error);
      return;
    }
    if (epoch !== this.#epoch) return;
    this.noteHazardFieldRouteOutcome(fieldKey, snapshot, { taskId });
  }

  // ---------------------------------------------------------------------------
  // Self-defense / fight / flee
  // ---------------------------------------------------------------------------

  async #runSelfDefenseInternal(
    stateOverride: unknown,
    options: ReflexDefenseOptions,
    fromThreatSignal: boolean,
  ): Promise<ReflexDecision> {
    if (!this.#config.enabled || !this.#config.underAttackDefense) return noneDecision('defense_disabled');
    if (this.#isEscapeInProgress() || isCombatEngageActive() || this.#navigation?.isRecentlyStopped?.(6000) === true) {
      return {
        action: 'wait',
        reason: isCombatEngageActive()
          ? 'explicit_attack_in_progress'
          : this.#navigation?.isRecentlyStopped?.(6000) === true
            ? 'nav_recently_stopped'
            : 'escape_in_progress',
        priority: REFLEX_DECISION_PRIORITY.defensePending,
        urgency: 'high',
      };
    }
    const state = stateOverride !== undefined ? stateOverride : await this.#readState();
    const normalized = normalizeReflexState(state);
    if (normalized.nonSurvival) return noneDecision('non_survival_mode');
    const reflexOnly = options.reflexOnly ?? true;
    const epoch = this.#epoch;
    const baseRadius = reflexOnly ? 12 : this.#policy.radius;
    const isBodyguard = !reflexOnly && isBodyguardMode(this.#policy.mode, this.#policy.preset);
    const ranges = computeDefenseRanges({ reflexOnly, isBodyguard, night: normalized.nightOrStorm, baseRadius });
    const rawEntities = options.entities ?? await this.#readEntities(ranges.scanRange);
    if (epoch !== this.#epoch) return noneDecision('stale');
    const entityRecords: ReflexEntityRecord[] = [];
    for (const raw of rawEntities) {
      const record = toReflexEntityRecord(raw);
      if (record) entityRecords.push(record);
    }
    const nonBlacklisted = entityRecords.filter((entity) => (
      !isPlayerSource(entity)
      && (entity.id === undefined || entity.id === null || this.#deps.entities?.isEntityBlacklisted?.(entity.id) !== true)
    ));
    const threats = await filterReachableHostiles<ReflexEntityRecord>(nonBlacklisted, normalized.position, {
      blocksAt: (query: { readonly positions: readonly BarrierPosition[] }): unknown => (
        this.#readBlocksAt(query.positions)
      ),
      maxDistance: ranges.scanRange,
      provokedIds: this.#provokedIds(),
      knownHostile: (name: unknown): boolean => this.#isKnownHostile(name),
      includeBlocked: true,
    });
    if (epoch !== this.#epoch) return noneDecision('stale');
    const now = this.#clock.nowMs();
    const decisionThreats = filterDefenseDecisionThreats(threats, {
      isBodyguard,
      guardRange: ranges.guardRange,
      scanRange: ranges.scanRange,
    });
    const defenseActive = this.isDefenseActive();
    if (decisionThreats.length === 0) {
      const defense = this.#defense;
      let evadeOrigin: ReflexVec3 | null = defense.evadeFrom;
      if (defense.active && defense.unattributed && !evadeOrigin) {
        evadeOrigin = selectNearestNonPlayerPosition(entityRecords, normalized.position, UNATTRIBUTED_NEAREST_RADIUS);
      }
      if (defense.active && evadeOrigin && (defense.unattributed || now - defense.lastHitAt < UNATTRIBUTED_ATTACK_WINDOW_MS)) {
        this.#defense = { ...defense, safeSince: 0 };
        const fled = await this.#startFlee(normalized, {
          origin: evadeOrigin,
          distance: FLEE_DEFAULT_DISTANCE,
          reason: 'unattributed_attack',
          threatName: 'unknown attacker',
          threatCount: threats.length,
        });
        return fled ?? noneDecision('flee_failed', { reason: 'unattributed_attack' });
      }
      if (defense.active) {
        const safeSince = defense.safeSince !== 0 ? defense.safeSince : now;
        this.#defense = { ...defense, safeSince };
        if (safeSince !== 0 && now - safeSince >= DEFENSE_SAFE_CONFIRM_MS) {
          this.clearDefense('threats_cleared');
        }
      }
      return noneDecision('no_threat', { defenseActive });
    }
    if (this.#defense.active) {
      this.#defense = { ...this.#defense, safeSince: 0, lastThreatAt: now };
    }
    let ownerPos: ReflexVec3 | null = null;
    if (!reflexOnly && options.followPlayer === true) {
      const owner = findOwnerEntity(
        entityRecords,
        options.ownerName !== undefined ? options.ownerName : this.#policy.target,
        normalized.username,
      );
      ownerPos = owner ? readVec3(owner.position) : null;
    }
    const inventory = options.inventory !== undefined ? options.inventory : await this.#readInventory();
    if (epoch !== this.#epoch) return noneDecision('stale');
    const reachableThreats = decisionThreats.filter((t) => !this.isTargetUnreachable(t.entity.id));
    if (reachableThreats.length === 0) return noneDecision('all_threats_unreachable');
    const readiness = evaluateCombatReadiness(inventory);
    const fleeHp = readiness.bestWeapon || readiness.shieldEquipped ? 5 : 8;
    const encounter = decideEncounterAction<ReflexEntityRecord>({
      state: { health: normalized.health, position: normalized.position },
      threats: reachableThreats,
      readiness,
      fleeHealth: fleeHp,
      mode: reflexOnly ? 'free' : this.#policy.mode,
      preset: reflexOnly ? null : this.#policy.preset,
      ownerPos,
      allowFight: true,
      guardRadius: ranges.guardRange,
    });
    const plan = planEncounterDefense(encounter, {
      isUnreachable: (id: unknown): boolean => this.isTargetUnreachable(id),
      botPos: normalized.position,
      threats: decisionThreats,
    });
    if (plan.action === 'none') return noneDecision('encounter_none');
    if (plan.action === 'flee') {
      const primary = plan.primaryThreat ?? decisionThreats[0] ?? null;
      const origin = plan.fleeOrigin ?? primary?.entity.position ?? normalized.position;
      const threatName = entityNameOf(primary?.entity) || 'hostile';
      const fled = await this.#startFlee(normalized, {
        origin,
        distance: fleeDistanceOf(primary?.profile),
        reason: plan.reason,
        threatName,
        threatCount: decisionThreats.length,
      });
      return fled ?? noneDecision('flee_failed', { reason: plan.reason });
    }
    // Engage: the reflex owns trigger/strategy, combat owns melee execution.
    const target = plan.target;
    const targetName = entityNameOf(target) || 'hostile';
    if (this.#defense.active) this.#defense = markDefenseAction(this.#defense, 'engage', plan.strategy);
    const request: ReflexCombatRequest = {
      entityId: target.id,
      targetName,
      kill: true,
      maxHits: isBodyguard ? Math.max(BODYGUARD_MAX_HITS, 20) : 24,
      timeoutMs: 20_000,
      autoEquip: true,
      useShield: plan.useShield,
      autoFlee: true,
      dangerHealth: fleeHp,
      allowTerrainModification: false,
    };
    const result = await this.#callCombat(request);
    if (epoch !== this.#epoch) return noneDecision('stale');
    const hits = result !== null && typeof result.hits === 'number' && Number.isFinite(result.hits) ? result.hits : 0;
    const fledCombat = result?.fled === true;
    const killed = result?.killed === true;
    if (result !== null && (Boolean(result.ok) || hits > 0 || fledCombat)) {
      const strategy = typeof result.strategy === 'string' && result.strategy !== '' ? result.strategy : plan.strategy;
      this.#emit('hostile_encounter', {
        action: fledCombat ? 'flee' : 'engage',
        target: targetName,
        strategy,
        hits,
        killed,
        fled: fledCombat,
      });
      this.#record(fledCombat ? 'idle_flee' : 'idle_guard_attack', {
        target: targetName,
        entityId: target.id ?? null,
        strategy,
        hits: typeof result.hits === 'number' ? hits : 1,
        killed,
      });
      if (this.#defense.active) {
        this.#defense = markDefenseAction(this.#defense, fledCombat ? 'flee' : 'engage', fledCombat ? 'combat_auto_flee' : plan.strategy);
      }
      return fledCombat
        ? {
          action: 'retreat',
          reason: 'combat_auto_flee',
          priority: REFLEX_DECISION_PRIORITY.defense,
          urgency: 'high',
          interrupt: { reason: 'Self-defense: flee', priority: 'high', preserveEscape: true, preemptTasks: true },
          target: { ...(target.id !== undefined ? { id: target.id } : {}), name: targetName },
          detail: { target: targetName, strategy, hits, killed },
        }
        : {
          action: 'fight',
          reason: `engage_${plan.strategy}`,
          priority: REFLEX_DECISION_PRIORITY.fight,
          urgency: 'high',
          interrupt: { reason: 'Self-defense: engage', priority: 'high', preserveEscape: true, preemptTasks: true },
          target: { ...(target.id !== undefined ? { id: target.id } : {}), name: targetName },
          detail: { target: targetName, strategy, hits, killed },
        };
    }
    const rawAbort = result?.abortReason ?? result?.error?.reason;
    const abortReason = typeof rawAbort === 'string' && rawAbort !== '' ? rawAbort : 'COMBAT_FAILED';
    if (isUnreachableAbortReason(abortReason)) this.#markTargetUnreachable(target.id);
    this.#record('idle_guard_attack_failed', {
      target: targetName || null,
      entityId: target.id ?? null,
      reason: abortReason,
    });
    const primary = plan.threats[0] ?? decisionThreats[0] ?? null;
    const fallbackOrigin = computeFleeOrigin(normalized.position, decisionThreats)
      ?? readVec3(primary?.entity.position)
      ?? readVec3(target.position)
      ?? normalized.position;
    const fallback = await this.#startFlee(normalized, {
      origin: fallbackOrigin,
      distance: fleeDistanceOf(primary?.profile),
      reason: `combat_failed:${abortReason}`,
      threatName: targetName,
      threatCount: decisionThreats.length,
    });
    return fallback ?? {
      action: 'wait',
      reason: 'combat_failed',
      priority: REFLEX_DECISION_PRIORITY.defensePending,
      urgency: 'high',
      detail: { abortReason, fromThreatSignal },
    };
  }

  async #startFlee(
    normalized: NormalizedReflexState,
    options: FleeDecisionOptions,
  ): Promise<ReflexDecision | null> {
    if (this.#isOnCooldown('idle_flee', FLEE_COOLDOWN_MS)) return null;
    if (this.#navigation?.isRecentlyStopped?.(6000) === true) return null;
    const position = normalized.position;
    const rawOrigin = readOriginXZ(options.origin);
    const from = rawOrigin ?? (position ? { x: position.x, y: position.y, z: position.z } : null);
    if (!from) return null;
    const desiredDistance = normalizeFleeDistance(options.distance, FLEE_DEFAULT_DISTANCE);
    this.#markActivity('idle_flee');
    const originY = from.y ?? position?.y ?? 64;
    const epoch = this.#epoch;
    const nav = this.#navigation;
    let navAttempted = false;
    if (typeof nav?.navAction === 'function') {
      navAttempted = true;
      await this.#preempt({
        reason: options.reason,
        priority: 'high',
        preserveEscape: true,
        preemptTasks: true,
      });
      if (epoch !== this.#epoch) return null;
      const result = await this.#callNavAction({
        action: 'flee',
        x: from.x,
        y: originY,
        z: from.z,
        distance: desiredDistance,
        timeoutMs: desiredDistance >= 24 ? 15000 : 12000,
        waitMs: 0,
        emergencyEscape: true,
        allowBreak: false,
        allowPlace: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      });
      const taskId = await this.#adoptTask('flee', result);
      if (taskId !== null || (isNavigationResultAccepted(result) && epoch === this.#epoch)) {
        return this.#fleeDecision(normalized, options, desiredDistance, from, originY, taskId, null);
      }
    }
    const moved = await this.#emergencyStep(normalized, from);
    if (moved) {
      return this.#fleeDecision(
        normalized,
        options,
        desiredDistance,
        from,
        originY,
        null,
        navAttempted ? 'nav_failed_direct_step' : 'direct_step',
      );
    }
    return null;
  }

  #fleeDecision(
    normalized: NormalizedReflexState,
    options: FleeDecisionOptions,
    desiredDistance: number,
    from: { readonly x: number; readonly z: number },
    originY: number,
    taskId: unknown,
    fallback: string | null,
  ): ReflexDecision {
    const origin: ReflexVec3 = { x: from.x, y: originY, z: from.z };
    const reason = fallback === null ? options.reason : `${options.reason}:direct_step`;
    if (this.#defense.active) this.#defense = markDefenseAction(this.#defense, 'flee', options.reason);
    this.#emit('hostile_encounter', {
      action: 'flee',
      reason,
      threat: options.threatName,
      threatCount: options.threatCount,
      health: normalized.health,
    });
    this.#record('idle_flee', {
      threat: options.threatName,
      reason: options.reason,
      threatCount: options.threatCount,
      health: normalized.health,
      distance: desiredDistance,
      origin,
      taskId,
      emergencyEscape: true,
      ...(fallback !== null ? { fallback } : {}),
    });
    const lowHealth = normalized.health <= DANGER_HEALTH;
    return {
      action: 'retreat',
      reason,
      priority: lowHealth ? REFLEX_DECISION_PRIORITY.lowHealthRetreat : REFLEX_DECISION_PRIORITY.defense,
      urgency: lowHealth ? 'critical' : 'high',
      interrupt: {
        reason: `Self-defense: ${options.reason}`,
        priority: lowHealth ? 'critical' : 'high',
        preserveEscape: true,
        preemptTasks: true,
      },
      target: { name: options.threatName, position: origin },
      detail: {
        threatCount: options.threatCount,
        distance: desiredDistance,
        taskId,
        ...(fallback !== null ? { fallback } : {}),
      },
    };
  }

  async #emergencyStep(normalized: NormalizedReflexState, origin: unknown): Promise<boolean> {
    const nav = this.#navigation;
    if (typeof nav?.move !== 'function' || !normalized.position) return false;
    const plan = planEmergencyStep(normalized.position, origin);
    const result = await this.#callMove({
      forward: plan.forward,
      sprint: plan.sprint,
      jump: plan.jump,
      durationMs: plan.durationMs,
      yaw: plan.yaw,
      pitch: plan.pitch,
      emergencyEscape: plan.emergencyEscape,
    });
    return result !== null && result.ok !== false;
  }

  // ---------------------------------------------------------------------------
  // Respawn safety & night/cover safety
  // ---------------------------------------------------------------------------

  async #runRespawnSafetyOnState(state: unknown): Promise<boolean> {
    if (!this.#config.enabled || !this.#config.respawnSafety) return false;
    if (this.#navigation?.isRecentlyStopped?.(6000) === true) return false;
    const normalized = normalizeReflexState(state);
    if (!normalized.inWorld || normalized.dead) return false;
    const base = normalized.blockPosition ?? (normalized.position ? floorVec3(normalized.position) : null);
    if (!base) return false;
    const candidates = buildRespawnSafetyCandidates(base);
    const epoch = this.#epoch;
    const read = await this.#readBlocksAt(safetyProbePositions(candidates));
    if (epoch !== this.#epoch) return false;
    const probes = pairSafetyProbes(candidates, extractBlocks(read));
    if (probes.length === 0) return false;
    const entities = await this.#readEntities(16);
    const hostilePositions: ReflexVec3[] = [];
    for (const raw of entities) {
      const record = toReflexEntityRecord(raw);
      if (!record || isPlayerSource(record)) continue;
      const position = readVec3(record.position);
      if (!position) continue;
      if (classifyHostile(record.name).hostile || this.#isKnownHostile(record.name)) hostilePositions.push(position);
    }
    const hazards = this.#hazards;
    const selected = selectRespawnSafetyColumn(probes, {
      night: normalized.nightOrStorm,
      isHazardAt: (candidate: ReflexColumnCandidate): boolean => this.#isHazardAt(hazards, candidate),
      hostileWithin: (candidate: ReflexColumnCandidate): boolean => hostilePositions.some((hostile) => (
        Math.hypot((candidate.x + 0.5) - hostile.x, (candidate.z + 0.5) - hostile.z) <= 16
      )),
    });
    const chosen = selected.chosen;
    if (!chosen) return false;
    const position = normalized.position;
    if (chosen.distance === 0 && position
      && Math.hypot(position.x - (chosen.x + 0.5), position.z - (chosen.z + 0.5)) <= 1.5
      && Math.abs(position.y - chosen.y) <= 1.5) {
      return true;
    }
    if (typeof this.#navigation?.goto !== 'function') return false;
    const result = await this.#callGoto({
      x: chosen.x,
      y: chosen.y,
      z: chosen.z,
      range: 1,
      requiredY: chosen.y,
      verticalTolerance: 1,
      timeoutMs: RESPAWN_SAFETY_TIMEOUT_MS,
      waitMs: 8000,
      allowBreak: false,
      allowPlace: false,
      allowParkour: false,
      allowSprint: false,
      scaffoldMin: 0,
      scaffoldBudgetMs: 0,
    });
    const taskId = await this.#adoptTask('respawn_safety', result);
    if (epoch !== this.#epoch) return false;
    if (taskId !== null || isNavigationResultAccepted(result)) {
      const safePosition: ReflexVec3 = { x: chosen.x, y: chosen.y, z: chosen.z };
      this.#emit('idle_action', { action: 'idle_respawn_safety_move', position: safePosition });
      this.#record('idle_respawn_safety_move', { position: safePosition, covered: selected.covered, taskId });
      return true;
    }
    return false;
  }

  async #runNightSafetyInternal(stateOverride: unknown, options: ReflexNightSafetyOptions): Promise<ReflexDecision> {
    if (!this.#config.enabled) return noneDecision('disabled');
    if (this.#navigation?.isRecentlyStopped?.(6000) === true) return noneDecision('nav_recently_stopped');
    const state = stateOverride !== undefined ? stateOverride : await this.#readState();
    const normalized = normalizeReflexState(state);
    if (normalized.nonSurvival) return noneDecision('non_survival_mode');
    if (!normalized.nightOrStorm) return noneDecision('not_night_or_storm');
    if (normalized.isSleeping) return noneDecision('sleeping');
    if (!isOverworldDimension(normalized.dimension)) return noneDecision('not_overworld');
    const entities = options.entities ?? await this.#readEntities(OWNER_ONLINE_SCAN_RADIUS);
    const ownerName = options.ownerName !== undefined ? options.ownerName : this.#policy.target;
    if (options.ignoreOwnerOnline !== true
      && isOwnerOnline(entities, { selfName: normalized.username, ownerName })) {
      return noneDecision('owner_online');
    }
    if (typeof this.#actions.sleep === 'function' && !this.#isOnCooldown('auto_sleep', AUTO_SLEEP_COOLDOWN_MS)) {
      this.#markActivity('auto_sleep');
      const result = await this.#callSleep({ radius: Math.min(20, Math.max(8, this.#policy.radius)) });
      if (result !== null && Boolean(result.ok)) {
        const bed = result.bed ?? null;
        this.#record('idle_sleep', { bed });
        return {
          action: 'sleep',
          reason: 'slept_in_bed',
          priority: REFLEX_DECISION_PRIORITY.sleep,
          urgency: 'medium',
          detail: { bed },
        };
      }
    }
    const base = normalized.blockPosition ?? (normalized.position ? floorVec3(normalized.position) : null);
    if (!base) return noneDecision('no_position');
    const candidates = buildNightSafetyCandidates(base);
    const epoch = this.#epoch;
    const read = await this.#readBlocksAt(safetyProbePositions(candidates));
    if (epoch !== this.#epoch) return noneDecision('stale');
    const probes = pairSafetyProbes(candidates, extractBlocks(read));
    if (probes.length === 0) return noneDecision('no_blocks');
    const hazards = this.#hazards;
    const chosen = selectNightCoverColumn(probes, {
      isHazardAt: (candidate: ReflexColumnCandidate): boolean => this.#isHazardAt(hazards, candidate),
    });
    if (!chosen) return noneDecision('no_cover');
    const position: ReflexVec3 = { x: chosen.x, y: chosen.y, z: chosen.z };
    const current = normalized.position;
    if (current
      && Math.hypot(current.x - (chosen.x + 0.5), current.z - (chosen.z + 0.5)) <= 1.5
      && Math.abs(current.y - chosen.y) <= 1.5) {
      this.#record('idle_cover_already_safe', { position });
      return {
        action: 'seek_cover',
        reason: 'already_sheltered',
        priority: REFLEX_DECISION_PRIORITY.cover,
        urgency: 'medium',
        detail: { position },
      };
    }
    if (typeof this.#navigation?.goto !== 'function') return noneDecision('no_navigation');
    if (this.#isOnCooldown('night_cover', NIGHT_COVER_COOLDOWN_MS)) {
      return noneDecision('cover_cooldown');
    }
    this.#markActivity('night_cover');
    const result = await this.#callGoto({
      x: chosen.x,
      y: chosen.y,
      z: chosen.z,
      range: 1,
      requiredY: chosen.y,
      verticalTolerance: 1,
      timeoutMs: NIGHT_SAFETY_TIMEOUT_MS,
      waitMs: 0,
      allowBreak: false,
      allowPlace: false,
      scaffoldMin: 0,
      scaffoldBudgetMs: 0,
    });
    const taskId = await this.#adoptTask('cover', result);
    if (taskId !== null || isNavigationResultAccepted(result)) {
      this.#record('idle_seek_cover', { position, taskId });
      return {
        action: 'seek_cover',
        reason: 'cover_found',
        priority: REFLEX_DECISION_PRIORITY.cover,
        urgency: 'medium',
        target: { position },
        detail: { taskId },
      };
    }
    return noneDecision('cover_navigation_failed');
  }

  #isHazardAt(hazards: ReflexHazardSensePort | undefined, candidate: ReflexColumnCandidate): boolean {
    if (!hazards) return false;
    try {
      const near = hazards.findHazardNear({ x: candidate.x, y: candidate.y, z: candidate.z });
      return Boolean(near);
    } catch (error) {
      this.#logger?.debug('reflex local hazard sense failed', error);
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Port helpers
  // ---------------------------------------------------------------------------

  async #readState(): Promise<unknown> {
    try {
      return await this.#state.readState();
    } catch (error) {
      this.#logger?.warn('reflex state read failed', error);
      return null;
    }
  }

  async #readInventory(): Promise<unknown> {
    const port = this.#state;
    if (!port.readInventory) return null;
    try {
      return await port.readInventory();
    } catch (error) {
      this.#logger?.warn('reflex inventory read failed', error);
      return null;
    }
  }

  async #readEntities(radius: number): Promise<readonly unknown[]> {
    const port = this.#state;
    if (!port.readEntities) return [];
    try {
      const list = await port.readEntities(radius);
      return isUnknownArray(list) ? list : [];
    } catch (error) {
      this.#logger?.warn('reflex entity read failed', error);
      return [];
    }
  }

  async #readBlocksAt(positions: readonly ReflexVec3[]): Promise<unknown> {
    const port = this.#state;
    if (!port.readBlocksAt) return null;
    try {
      return await port.readBlocksAt(positions);
    } catch (error) {
      this.#logger?.warn('reflex block read failed', error);
      return null;
    }
  }

  async #callEat(request: ReflexEatRequest): Promise<ReflexEatResult | null> {
    try {
      return (await this.#actions.eat(request)) ?? null;
    } catch (error) {
      this.#logger?.warn('reflex eat action failed', error);
      return null;
    }
  }

  async #callSleep(request: ReflexSleepRequest): Promise<ReflexSleepResult | null> {
    const actions = this.#actions;
    if (!actions.sleep) return null;
    try {
      return (await actions.sleep(request)) ?? null;
    } catch (error) {
      this.#logger?.warn('reflex sleep action failed', error);
      return null;
    }
  }

  async #callCombat(request: ReflexCombatRequest): Promise<ReflexCombatResult | null> {
    const combat = this.#combat;
    if (!combat) return null;
    try {
      return (await combat.engage(request)) ?? null;
    } catch (error) {
      this.#logger?.warn('reflex combat action failed', error);
      return null;
    }
  }

  async #callNavAction(request: ReflexNavActionRequest): Promise<ReflexNavigationResult | null> {
    const nav = this.#navigation;
    if (typeof nav?.navAction !== 'function') return null;
    try {
      return (await nav.navAction(request)) ?? null;
    } catch (error) {
      this.#logger?.warn('reflex navigation action failed', error);
      return null;
    }
  }

  async #callGoto(request: ReflexGotoRequest): Promise<ReflexNavigationResult | null> {
    const nav = this.#navigation;
    if (typeof nav?.goto !== 'function') return null;
    try {
      return (await nav.goto(request)) ?? null;
    } catch (error) {
      this.#logger?.warn('reflex navigation goto failed', error);
      return null;
    }
  }

  async #callMove(request: ReflexMoveRequest): Promise<ReflexMoveResult | null> {
    const nav = this.#navigation;
    if (typeof nav?.move !== 'function') return null;
    try {
      return (await nav.move(request)) ?? null;
    } catch (error) {
      this.#logger?.warn('reflex move failed', error);
      return null;
    }
  }

  async #adoptTask(kind: ReflexAdoptedTaskKind, result: ReflexNavigationResult | null): Promise<unknown> {
    if (!result) return null;
    const taskId = result.taskId ?? null;
    const interrupts = this.#interrupts;
    if (typeof interrupts?.adoptTask === 'function') {
      try {
        await interrupts.adoptTask({ kind, result, taskId });
      } catch (error) {
        this.#logger?.warn('reflex task adoption failed', error);
      }
    }
    return taskId;
  }

  async #preempt(request: ReflexInterruptRequest): Promise<void> {
    const interrupts = this.#interrupts;
    if (!interrupts) return;
    const payload: ReflexPreemptionRequest = {
      reason: request.reason,
      priority: request.priority,
      preserveEscape: request.preserveEscape,
      preemptTasks: request.preemptTasks,
      source: 'reflex',
    };
    try {
      await interrupts.preempt(payload);
    } catch (error) {
      this.#logger?.warn('reflex preemption failed', error);
    }
  }

  async #preemptIfNeeded(decision: ReflexDecision): Promise<void> {
    if (decision.action === 'none' || decision.action === 'wait' || decision.action === 'eat' || decision.action === 'sleep') {
      return;
    }
    if (decision.interrupt) await this.#preempt(decision.interrupt);
  }

  #isEscapeInProgress(): boolean {
    const nav = this.#navigation;
    if (typeof nav?.activeTask !== 'function') return false;
    return isRunningEscapeTask(nav.activeTask());
  }

  #isKnownHostile(name: unknown): boolean {
    const policy = this.#deps.entities;
    return policy?.isKnownThreatName?.(name) === true || policy?.isKnownEntityHostile?.(name) === true;
  }

  #provokedIds(): ReadonlySet<unknown> {
    return this.#deps.entities?.activeProvokedIds?.() ?? new Set<unknown>();
  }

  #markTargetUnreachable(id: unknown, durationMs: number = UNREACHABLE_TARGET_TTL_MS): void {
    if (id === undefined || id === null) return;
    this.#unreachableTargets.set(id, this.#clock.nowMs() + Math.max(UNREACHABLE_TARGET_MIN_TTL_MS, durationMs));
  }

  #isOnCooldown(key: string, cooldownMs: number): boolean {
    if (cooldownMs <= 0) return false;
    const last = this.#activityCooldowns.get(key) ?? 0;
    return this.#clock.nowMs() - last < cooldownMs;
  }

  #markActivity(key: string): void {
    this.#activityCooldowns.set(key, this.#clock.nowMs());
  }

  #schedule(delayMs: number, callback: () => void): boolean {
    const scheduler = this.#scheduler;
    if (!scheduler) return false;
    let cancel: (() => void) | null = null;
    const wrapped = (): void => {
      if (cancel) this.#scheduled.delete(cancel);
      callback();
    };
    const handle = scheduler.schedule(Math.max(0, delayMs), wrapped);
    cancel = (): void => {
      handle();
    };
    this.#scheduled.add(cancel);
    return true;
  }

  #clearScheduled(): void {
    for (const cancel of [...this.#scheduled]) {
      try {
        cancel();
      } catch (error) {
        this.#logger?.warn('reflex scheduled task cancel failed', error);
      }
    }
    this.#scheduled.clear();
  }

  #record(type: ReflexEventType, data: Readonly<Record<string, unknown>> = {}): ReflexEventRecord {
    const event: ReflexEventRecord = { type, at: this.#clock.nowMs(), data };
    try {
      this.#deps.events?.record(event);
    } catch (error) {
      this.#logger?.warn('reflex event sink failed', error);
    }
    return event;
  }

  #emit(type: string, data: Readonly<Record<string, unknown>>): void {
    try {
      this.#deps.events?.emit?.(type, data);
    } catch (error) {
      this.#logger?.warn('reflex event emitter failed', error);
    }
  }

  #decide(decision: ReflexDecision): ReflexDecision {
    this.#lastDecision = decision;
    return decision;
  }
}

export function createReflexEngine(deps: ReflexEngineDeps): ReflexEngine {
  return new ReflexEngine(deps);
}
