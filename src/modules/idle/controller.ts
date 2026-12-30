/**
 * IdleController — Layer B ambient autonomy orchestrated over injected ports.
 *
 * Layer A survival reflexes live in the reflex module: the controller only
 * calls its narrow `IdleReflexPort` collaborators (`runVitals`, `runHazard`,
 * `runSelfDefense`, `runAutoEat`, `runNightSafety`, `noteUnderAttack`) and
 * never copies reflex rules. All timers, clocks, ids, storage, events and
 * world actions are injected. No backend or runtime object is retained.
 */
import { AgentError, CODES } from '../../shared/errors.ts';
import type { ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import { normalizeScope, scopeFromIdentity } from '../memory/index.ts';
import type { MemoryScope } from '../memory/index.ts';
import { defaultIdleKnowledgePort } from './adapters.ts';
import { BEHAVIOR_REGISTRY, listBehaviors } from './behaviors.ts';
import { buildIdleContextDigest } from './context.ts';
import {
  buildPlanFromPreset,
  isValidMode,
  normalizeIdlePlan,
} from './plan.ts';
import { IdlePlanStore, normalizePlanName } from './plan-store.ts';
import {
  DEFAULT_GATHER_BLOCKS,
  DEFAULT_IDLE_PRESET,
  IDLE_PRESETS,
  SUPPORTED_ACTIONS,
  SUPPORTED_ACTIVITIES,
  getIdlePreset,
  isIdleBehaviorId,
  listIdlePresets,
} from './presets.ts';
import {
  clampInt,
  errorMessage,
  horizontalDistance,
  isNavigationAccepted,
  isNightOrStorm,
  isOverworldDimension,
  isRecord,
  readBlocks,
  readEntities,
  readIdleState,
  readInventory,
  round1,
  toFiniteNumber,
  toKey,
  toNullableText,
  toText,
} from './state.ts';
import type {
  IdleActionEntry,
  IdleActivePlanSummary,
  IdleBehaviorId,
  IdleBlockView,
  IdleBusyReason,
  IdleEntityView,
  IdleInventoryView,
  IdleJsonRecord,
  IdleLifecycleState,
  IdleMode,
  IdleOpportunity,
  IdlePlan,
  IdlePlanActivity,
  IdlePlanActivitySummary,
  IdlePlanSource,
  IdlePreset,
  IdleRuntimeConfig,
  IdleSavedConfig,
  IdleSavedToolInfo,
  IdleState,
  IdleStatusState,
  IdleSummary,
  IdleVec3,
} from './types.ts';
import type {
  IdleAcquisitionPort,
  IdleActiveTask,
  IdleBehaviorContext,
  IdleBehaviorHost,
  IdleBehaviorPorts,
  IdleContextDeps,
  IdleContextDigestOptions,
  IdleControllerDeps,
  IdleCustomToolDefinition,
  IdleCustomToolPort,
  IdleEventPort,
  IdleInventoryPort,
  IdleKnowledgePort,
  IdleNavigationPort,
  IdleReflexDefenseOptions,
  IdleReflexPort,
  IdleSchedulerPort,
  IdleScriptPort,
  IdleScriptValidatorPort,
  IdleSessionPort,
  IdleSummaryView,
  IdleWaypoint,
  IdleWaypointPort,
  IdleWorldReadPort,
} from './ports.ts';

const ARMOR_SLOTS: readonly { readonly category: string; readonly destination: string }[] = Object.freeze([
  { category: 'helmet', destination: 'head' },
  { category: 'chestplate', destination: 'torso' },
  { category: 'leggings', destination: 'legs' },
  { category: 'boots', destination: 'feet' },
]);

const BUILDING_BLOCK_RE = /leaves|log|planks|slab|stairs|fence|glass|brick|terracotta|concrete|wool|quartz|door|trapdoor|lantern|carpet|torch|bed|chest|barrel|bookshelf|wall$/i;

interface ResolvedAnchor extends IdleVec3 {
  readonly fromWaypoint: boolean;
}

interface ArmorUpgrade {
  readonly item: string;
  readonly destination: string;
  readonly category: string;
  readonly score: number;
}

interface TickContext {
  readonly getEntities: (radius?: number) => Promise<readonly IdleEntityView[]>;
  readonly getInventory: () => Promise<IdleInventoryView | null>;
  readonly getBlocks: (positions: readonly IdleVec3[]) => Promise<readonly (IdleBlockView | null)[]>;
}

const NULL_REFLEX_PORT: IdleReflexPort = Object.freeze({
  isEnabled: (): boolean => false,
  isSafetyLocked: (): boolean => false,
  isDefenseActive: (): boolean => false,
  safetyLockSummary: (): unknown => null,
  summary: (): unknown => null,
  configure: (patch: unknown): unknown => patch,
  runCycle: (): Promise<boolean> => Promise.resolve(false),
  runVitals: (): Promise<'none'> => Promise.resolve('none'),
  runHazard: (): Promise<boolean> => Promise.resolve(false),
  runAutoEat: (): Promise<boolean> => Promise.resolve(false),
  runSelfDefense: (): Promise<boolean> => Promise.resolve(false),
  runNightSafety: (): Promise<boolean> => Promise.resolve(false),
});

async function safeCall<T>(call: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await Promise.resolve(call());
  } catch {
    return fallback;
  }
}

function readWaypointResult(raw: unknown): IdleWaypoint | null {
  if (!isRecord(raw)) return null;
  const waypoint = isRecord(raw['waypoint']) ? raw['waypoint'] : raw;
  const x = toFiniteNumber(waypoint['x']);
  const y = toFiniteNumber(waypoint['y']);
  const z = toFiniteNumber(waypoint['z']);
  if (x === null || y === null || z === null) return null;
  const name = toNullableText(waypoint['name']);
  const dimensionRaw = waypoint['dimension'];
  const dimension = typeof dimensionRaw === 'string' ? dimensionRaw : null;
  return {
    ...(name !== null ? { name } : {}),
    x,
    y,
    z,
    ...(dimension !== null ? { dimension } : {}),
  };
}

function readWaypointValidation(raw: unknown): { readonly ok: boolean; readonly reason: string | null; readonly analysis: unknown } {
  if (!isRecord(raw)) return { ok: true, reason: null, analysis: null };
  const analysis = isRecord(raw['analysis']) ? raw['analysis'] : null;
  const reason = toNullableText(raw['reason'] ?? (analysis ? analysis['reason'] : null));
  return { ok: raw['ok'] !== false, reason, analysis };
}

function readErrorReason(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const details = error['details'];
  if (isRecord(details)) {
    const reason = toNullableText(details['reason']);
    if (reason !== null) return reason;
  }
  return toNullableText(error['reason']);
}

interface BehaviorHostOps {
  readonly getConfig: () => Readonly<IdleRuntimeConfig>;
  readonly getPlanSource: () => IdlePlanSource | null;
  readonly isStale: (epoch: number, options?: { readonly allowWhenDisabled?: boolean }) => boolean;
  readonly onCooldown: (activity: string, cooldownMs: number) => boolean;
  readonly markActivity: (activity: string) => void;
  readonly record: (action: string, data?: Readonly<IdleJsonRecord>) => void;
  readonly adoptTask: (result: unknown, epoch: number) => Promise<string | null>;
  readonly isEntityBlacklisted: (id: unknown) => boolean;
  readonly blacklistEntity: (id: unknown, durationMs?: number) => void;
  readonly registerDropAttempt: (id: unknown, nowMs: number) => number;
  readonly isPosOnCooldown: (pos: IdleVec3) => boolean;
  readonly markPosCooldown: (pos: IdleVec3, durationMs?: number) => void;
  readonly nextExploreSector: () => number;
  readonly random: () => number;
  readonly nowMs: () => number;
  readonly runExclusiveScript: <T>(run: () => Promise<T>) => Promise<T>;
}

class IdleBehaviorHostImpl implements IdleBehaviorHost {
  readonly #ops: BehaviorHostOps;

  constructor(ops: BehaviorHostOps) {
    this.#ops = ops;
  }

  get config(): Readonly<IdleRuntimeConfig> {
    return this.#ops.getConfig();
  }

  get planSource(): IdlePlanSource | null {
    return this.#ops.getPlanSource();
  }

  isStale(epoch: number, options?: { readonly allowWhenDisabled?: boolean }): boolean {
    return this.#ops.isStale(epoch, options);
  }

  onCooldown(activity: string, cooldownMs: number): boolean {
    return this.#ops.onCooldown(activity, cooldownMs);
  }

  markActivity(activity: string): void {
    this.#ops.markActivity(activity);
  }

  record(action: string, data?: Readonly<IdleJsonRecord>): void {
    this.#ops.record(action, data);
  }

  adoptTask(result: unknown, epoch: number): Promise<string | null> {
    return this.#ops.adoptTask(result, epoch);
  }

  isEntityBlacklisted(id: unknown): boolean {
    return this.#ops.isEntityBlacklisted(id);
  }

  blacklistEntity(id: unknown, durationMs?: number): void {
    this.#ops.blacklistEntity(id, durationMs);
  }

  registerDropAttempt(id: unknown, nowMs: number): number {
    return this.#ops.registerDropAttempt(id, nowMs);
  }

  isPosOnCooldown(pos: IdleVec3): boolean {
    return this.#ops.isPosOnCooldown(pos);
  }

  markPosCooldown(pos: IdleVec3, durationMs?: number): void {
    this.#ops.markPosCooldown(pos, durationMs);
  }

  nextExploreSector(): number {
    return this.#ops.nextExploreSector();
  }

  random(): number {
    return this.#ops.random();
  }

  nowMs(): number {
    return this.#ops.nowMs();
  }

  runExclusiveScript<T>(run: () => Promise<T>): Promise<T> {
    return this.#ops.runExclusiveScript(run);
  }
}

export class IdleController {
  readonly #clock: ClockPort;
  readonly #ids: IdPort;
  readonly #scheduler: IdleSchedulerPort;
  readonly #session: IdleSessionPort;
  readonly #world: IdleWorldReadPort;
  readonly #inventory: IdleInventoryPort;
  readonly #navigation: IdleNavigationPort;
  readonly #knowledge: IdleKnowledgePort;
  readonly #reflex: IdleReflexPort;
  readonly #events: IdleEventPort | undefined;
  readonly #logger: LoggerPort | undefined;
  readonly #scripts: IdleScriptPort | undefined;
  readonly #acquisition: IdleAcquisitionPort | undefined;
  readonly #tools: IdleCustomToolPort | undefined;
  readonly #waypoints: IdleWaypointPort | undefined;
  readonly #scriptValidator: IdleScriptValidatorPort | undefined;
  readonly #capabilities: { hasBehavior(behavior: IdleBehaviorId): boolean } | undefined;
  readonly #onOpportunity: ((opportunity: IdleOpportunity) => void) | undefined;
  readonly #random: () => number;
  readonly #memoryScope: MemoryScope;
  readonly #behaviorPorts: IdleBehaviorPorts;
  readonly #behaviorHost: IdleBehaviorHost;
  readonly #contextDeps: IdleContextDeps;
  readonly #planStore: IdlePlanStore;

  readonly #config: IdleRuntimeConfig;
  #plan: IdlePlan | null = null;
  #planStartedAt = 0;
  #consecutiveNoopTicks = 0;
  #lastReplanEmitAt = 0;
  #exploreSector = -1;
  #savedConfig: IdleSavedConfig | null = null;
  #anchorDimension: string | null = null;
  #reanchorOnSurface = false;
  #timerCancel: (() => void) | null = null;
  #reflexTimerCancel: (() => void) | null = null;
  #ticking = false;
  #reflexTicking = false;
  #pendingUnderAttack: { readonly data: unknown } | null = null;
  #busyCount = 0;
  #epoch = 0;
  #lastBusyAt = 0;
  #lastActionAt = 0;
  #lastAction: IdleActionEntry | null = null;
  readonly #recentActions: IdleActionEntry[] = [];
  readonly #activityCooldowns = new Map<string, number>();
  readonly #entityBlacklist = new Map<unknown, number>();
  readonly #dropAttempts = new Map<unknown, { count: number; lastAt: number }>();
  readonly #posCooldowns = new Map<string, number>();
  #idleTaskId: string | null = null;
  #idleScriptRunning = false;
  #equippedOnce = false;

  constructor(deps: IdleControllerDeps) {
    this.#clock = deps.clock;
    this.#ids = deps.ids;
    this.#scheduler = deps.scheduler;
    this.#session = deps.session;
    this.#world = deps.world;
    this.#inventory = deps.inventory;
    this.#navigation = deps.navigation;
    this.#knowledge = deps.knowledge ?? defaultIdleKnowledgePort;
    this.#reflex = deps.reflex ?? NULL_REFLEX_PORT;
    this.#events = deps.events;
    this.#logger = deps.logger;
    this.#scripts = deps.scripts;
    this.#acquisition = deps.acquisition;
    this.#tools = deps.tools;
    this.#waypoints = deps.waypoints;
    this.#scriptValidator = deps.scriptValidator;
    this.#capabilities = deps.capabilities;
    this.#onOpportunity = deps.onOpportunity;
    this.#random = deps.random ?? Math.random;
    this.#memoryScope = deps.identity ? scopeFromIdentity(deps.identity) : normalizeScope({});
    this.#planStore = new IdlePlanStore({
      clock: deps.clock,
      ids: deps.ids,
      ...(deps.planRepository !== undefined ? { repository: deps.planRepository } : {}),
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    });
    this.#config = {
      enabled: false,
      preset: null,
      mode: 'off',
      target: null,
      homeWaypoint: null,
      anchorPos: null,
      stopDistance: 4,
      radius: 12,
      autoEat: false,
      autoRespawn: false,
      autoEquip: false,
      autoSleep: false,
      preferSurface: false,
      intervalMs: 2500,
      actionCooldownMs: 6500,
      idleDelayMs: 3000,
      gatherBlocks: [...DEFAULT_GATHER_BLOCKS],
      activities: [],
    };
    this.#behaviorPorts = {
      clock: deps.clock,
      knowledge: this.#knowledge,
      world: deps.world,
      navigation: deps.navigation,
      inventory: deps.inventory,
      memoryScope: this.#memoryScope,
      ...(deps.reflex !== undefined ? { reflex: deps.reflex } : {}),
      ...(deps.acquisition !== undefined ? { acquisition: deps.acquisition } : {}),
      ...(deps.containers !== undefined ? { containers: deps.containers } : {}),
      ...(deps.rest !== undefined ? { rest: deps.rest } : {}),
      ...(deps.furnaces !== undefined ? { furnaces: deps.furnaces } : {}),
      ...(deps.worldMemory !== undefined ? { worldMemory: deps.worldMemory } : {}),
      ...(deps.scripts !== undefined ? { scripts: deps.scripts } : {}),
    };
    this.#contextDeps = {
      clock: deps.clock,
      knowledge: this.#knowledge,
      world: deps.world,
      inventory: deps.inventory,
      scope: this.#memoryScope,
      ...(deps.worldMemory !== undefined ? { worldMemory: deps.worldMemory } : {}),
      ...(deps.chestMemory !== undefined ? { chestMemory: deps.chestMemory } : {}),
      ...(deps.perception !== undefined ? { perception: deps.perception } : {}),
    };
    this.#behaviorHost = this.#createBehaviorHost();
  }

  /* ------------------------------------------------------------------ */
  /* Public catalog / summaries                                          */
  /* ------------------------------------------------------------------ */

  listPresets(): ReturnType<typeof listIdlePresets> {
    return listIdlePresets(this.#capabilities);
  }

  listBehaviors(): ReturnType<typeof listBehaviors> {
    return listBehaviors();
  }

  activePlanSummary(): IdleActivePlanSummary | null {
    const plan = this.#plan;
    if (!plan) return null;
    return {
      id: plan.id,
      ...(plan.name !== undefined ? { name: plan.name } : {}),
      source: plan.source,
      summary: plan.summary,
      createdAt: plan.createdAt,
      ageMs: this.#planStartedAt > 0 ? Math.max(0, this.#clock.nowMs() - this.#planStartedAt) : 0,
      activities: plan.activities.map((activity): IdlePlanActivitySummary => ({
        behavior: activity.behavior,
        weight: activity.weight,
        ...(activity.cooldownMs !== undefined ? { cooldownMs: activity.cooldownMs } : {}),
        ...(Object.keys(activity.params).length > 0 ? { params: { ...activity.params } } : {}),
      })),
      anchor: {
        ...plan.anchor,
        position: plan.anchor.position ? { ...plan.anchor.position } : null,
      },
      replanWhen: { ...plan.replanWhen },
    };
  }

  summary(): IdleSummary {
    const busyReason = this.#busyReason();
    return {
      enabled: this.#config.enabled,
      active: this.#isActive(),
      state: this.#statusState(),
      lifecycleState: this.#lifecycleState(),
      preset: this.#config.preset,
      mode: this.#config.mode,
      homeWaypoint: this.#config.homeWaypoint,
      busy: busyReason !== null,
      busyReason,
      activeIdleTaskId: this.#getOwnedActiveTaskId(),
      safetyLock: this.#reflex.safetyLockSummary(),
      reflexes: this.#reflex.summary(),
      plan: this.activePlanSummary(),
      hasSavedConfig: this.#savedConfig !== null || this.#hasBehaviorConfigured(this.#config),
      lastAction: this.#lastAction,
    };
  }

  ownsTask(taskId: unknown): boolean {
    const key = toKey(taskId);
    return key !== '' && this.#idleTaskId !== null && key === this.#idleTaskId;
  }

  /* ------------------------------------------------------------------ */
  /* Lifecycle                                                          */
  /* ------------------------------------------------------------------ */

  enable(options: { autoBindHome?: boolean } = {}): Promise<{ restoredSavedConfig: boolean; usedDefaultPreset: boolean }> {
    return this.#enable(options.autoBindHome ?? true);
  }

  start(options: { autoBindHome?: boolean } = {}): Promise<{ restoredSavedConfig: boolean; usedDefaultPreset: boolean }> {
    return this.enable(options);
  }

  async #enable(autoBindHome: boolean): Promise<{ restoredSavedConfig: boolean; usedDefaultPreset: boolean }> {
    const epoch = this.#epoch;
    let usedDefaultPreset = false;
    let restoredSavedConfig = false;
    if (!this.#hasBehaviorConfigured(this.#config)) {
      if (this.#savedConfig && this.#hasBehaviorConfigured(this.#savedConfig)) {
        this.#restoreConfig(this.#savedConfig);
        restoredSavedConfig = true;
      } else {
        this.#applyPresetFields(this.#requirePreset(DEFAULT_IDLE_PRESET));
        usedDefaultPreset = true;
      }
    }
    if (this.#config.mode === 'follow' && !this.#config.target && !this.#config.preset && !this.#plan) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'idle mode="follow" requires target (player name), or use preset="companion" to auto-follow the nearest player',
      );
    }
    if (autoBindHome && !this.#config.homeWaypoint && this.#config.mode === 'free') {
      await this.#tryAutoBindHomeWaypoint();
      if (epoch !== this.#epoch) {
        return { restoredSavedConfig, usedDefaultPreset };
      }
    }
    if (epoch !== this.#epoch) {
      return { restoredSavedConfig, usedDefaultPreset };
    }
    const wasActive = this.#isActive();
    this.#config.enabled = true;
    this.#consecutiveNoopTicks = 0;
    this.#saveConfigIfMeaningful();
    this.#ensureTimer();
    if (!wasActive && this.#isActive()) {
      this.#emitState({
        enabled: true,
        active: true,
        preset: this.#config.preset,
        mode: this.#config.mode,
        planId: this.#plan?.id ?? null,
        restoredSavedConfig,
        usedDefaultPreset,
      });
    }
    return { restoredSavedConfig, usedDefaultPreset };
  }

  async disable(options: { reason?: string } = {}): Promise<void> {
    const reason = options.reason ?? 'Idle disabled';
    this.#saveConfigIfMeaningful();
    const wasActive = this.#isActive();
    this.#config.enabled = false;
    this.#epoch++;
    this.#cancelTimer();
    await this.#preemptIdleTask(reason);
    if (wasActive) {
      this.#emitState({
        enabled: false,
        active: false,
        preset: this.#config.preset,
        mode: this.#config.mode,
        reason,
      });
    }
  }

  async stop(): Promise<void> {
    this.#saveConfigIfMeaningful();
    const wasActive = this.#isActive();
    this.#epoch++;
    await this.#preemptIdleTask('Idle stopped');
    this.#config.enabled = false;
    this.#config.preset = null;
    this.#config.mode = 'off';
    this.#config.autoEat = false;
    this.#config.autoRespawn = false;
    this.#config.autoEquip = false;
    this.#config.autoSleep = false;
    this.#config.preferSurface = false;
    this.#config.activities = [];
    this.#plan = null;
    this.#planStartedAt = 0;
    this.#consecutiveNoopTicks = 0;
    this.#equippedOnce = false;
    this.#reanchorOnSurface = false;
    this.#idleTaskId = null;
    this.#pendingUnderAttack = null;
    this.#reflex.resetAutoEatState?.();
    this.#cancelTimer();
    this.stopReflexWatcher();
    if (wasActive) {
      this.#emitState({
        enabled: false,
        active: false,
        preset: null,
        mode: 'off',
        reason: 'stopped',
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Busy / preemption                                                  */
  /* ------------------------------------------------------------------ */

  async beginBusy(options: { preempt?: boolean } = {}): Promise<void> {
    this.#busyCount++;
    this.#epoch++;
    this.#lastBusyAt = this.#clock.nowMs();
    if (options.preempt !== false) {
      await this.#preemptIdleTask('Preempted by explicit command');
    }
  }

  endBusy(): void {
    this.#busyCount = Math.max(0, this.#busyCount - 1);
    this.#lastBusyAt = this.#clock.nowMs();
    this.#consecutiveNoopTicks = 0;
  }

  async notifyBusy(options: { preempt?: boolean } = {}): Promise<void> {
    this.#lastBusyAt = this.#clock.nowMs();
    if (options.preempt === true) {
      this.#epoch++;
      await this.#preemptIdleTask('Preempted by explicit command');
    }
  }

  notifyIdle(): void {
    this.#lastBusyAt = this.#clock.nowMs();
  }

  resetSessionEvidence(): void {
    this.#pendingUnderAttack = null;
    this.#anchorDimension = null;
    this.#config.anchorPos = null;
    this.#dropAttempts.clear();
    this.#reflex.resetDefenseState?.();
  }

  notifyUnderAttack(data: unknown): Promise<void> {
    if (this.#ticking || this.#reflexTicking) {
      this.#pendingUnderAttack = { data };
      return Promise.resolve();
    }
    if (!this.#reflex.isEnabled()) {
      if (this.#isActive() && this.#effectiveActivities().includes('self_defense')) {
        this.#lastBusyAt = 0;
        void this.#tick().catch((error: unknown) => {
          this.#logger?.debug('idle defense wake failed', errorMessage(error));
        });
      }
      return Promise.resolve();
    }
    if (!this.#reflex.noteUnderAttack) return Promise.resolve();
    return Promise.resolve(this.#reflex.noteUnderAttack(data)).then(() => undefined);
  }

  async notifyRespawn(): Promise<void> {
    await Promise.resolve(this.#reflex.refreshDeathSafetyLock?.());
    if (this.#reflex.isSafetyLocked()) {
      await Promise.resolve(this.#reflex.tryRespawnSafety?.());
    }
    const reason = this.#busyReason();
    if (reason === null || reason === 'cooldown') {
      if (this.#isActive() && !this.#ticking) {
        this.#lastBusyAt = 0;
        void this.#tick().catch((error: unknown) => {
          this.#logger?.debug('idle respawn wake failed', errorMessage(error));
        });
      }
    }
  }

  async tryRespawnSafety(): Promise<boolean> {
    const result: unknown = await Promise.resolve(this.#reflex.tryRespawnSafety?.());
    return result === true;
  }

  trySelfDefense(): Promise<boolean> {
    return this.#runSelfDefense();
  }

  tryNightSafety(): Promise<boolean> {
    return this.#runNightSafety();
  }

  #runSelfDefense(): Promise<boolean> {
    return this.#reflex.runSelfDefense(this.#defenseOptions());
  }

  #runNightSafety(): Promise<boolean> {
    const ownerName = this.#config.target;
    return this.#reflex.runNightSafety(ownerName === null ? {} : { ownerName });
  }

  #defenseOptions(): IdleReflexDefenseOptions {
    return {
      reflexOnly: false,
      followPlayer: this.#followPlayerFlag(),
      ownerName: this.#config.target,
    };
  }

  #followPlayerFlag(): boolean {
    return this.#config.mode === 'guard' || this.#config.mode === 'follow';
  }

  #emitState(data: IdleJsonRecord): void {
    this.#events?.emit('idle_state', data);
  }

  /* ------------------------------------------------------------------ */
  /* Reflex watcher / cycles                                            */
  /* ------------------------------------------------------------------ */

  startReflexWatcher(): void {
    this.stopReflexWatcher();
    if (!this.#reflex.isEnabled()) return;
    this.#reflexTimerCancel = this.#scheduler.every(3500, () => {
      if (this.#reflex.isEnabled() && this.#effectiveHasReflexWatch()) {
        void this.runReflexTick().catch((error: unknown) => {
          this.#logger?.debug('idle reflex watcher failed', errorMessage(error));
        });
      }
    });
  }

  stopReflexWatcher(): void {
    if (this.#reflexTimerCancel) {
      this.#reflexTimerCancel();
      this.#reflexTimerCancel = null;
    }
  }

  #effectiveHasReflexWatch(): boolean {
    return !this.#isActive() || !this.#effectiveActivities().includes('self_defense');
  }

  async runReflexTick(options: { forceDefense?: boolean } = {}): Promise<boolean> {
    if (!this.#reflex.isEnabled()) return false;
    if (this.#ticking || this.#reflexTicking) return false;
    const forceDefense = options.forceDefense === true;
    if (!forceDefense) {
      const reason = this.#busyReason();
      if (reason !== null && reason !== 'cooldown') return false;
    }
    if (!this.#session.isConnected() || this.#busyCount > 0) return false;
    this.#reflexTicking = true;
    try {
      if (this.#reflex.runCycle) {
        return await this.#reflex.runCycle({ reflexOnly: true });
      }
      const vitals = await this.#reflex.runVitals();
      if (vitals === 'handled') return true;
      const safetyLocked = vitals === 'safety_lock';
      if (!safetyLocked && await this.#reflex.runHazard({ reflexOnly: true })) return true;
      if (await this.#reflex.runSelfDefense(this.#defenseOptions())) return true;
      if (await this.#reflex.runAutoEat({ reflexOnly: true })) return true;
      return false;
    } finally {
      this.#reflexTicking = false;
      const pending = this.#pendingUnderAttack;
      this.#pendingUnderAttack = null;
      if (pending) {
        void this.notifyUnderAttack(pending.data).catch((error: unknown) => {
          this.#logger?.debug('idle pending under-attack handling failed', errorMessage(error));
        });
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Ambient tick                                                       */
  /* ------------------------------------------------------------------ */

  tick(): Promise<void> {
    return this.#tick();
  }

  async #tick(): Promise<void> {
    if (this.#ticking || !this.#isActive() || this.#isAgentBusy()) return;
    this.#ticking = true;
    const epoch = this.#epoch;
    let acted = false;
    try {
      this.#pruneTransientMaps();
      if (this.#idleTaskId !== null && this.#getOwnedActiveTaskId() === null) this.#idleTaskId = null;

      const state = await this.#readState();
      if (!state || this.#isStale(epoch)) return;

      const acts = this.#effectiveActivities();
      const tickCtx = this.#createTickContext(acts);
      const nonSurvival = state.gameMode === 'creative' || state.gameMode === 'spectator';
      const reflex = this.#reflex;

      // Layer A: vitals reflexes (respawn, death safety lock, drowning)
      const vitals = await reflex.runVitals();
      if (vitals === 'handled') {
        acted = true;
        return;
      }
      const safetyLocked = vitals === 'safety_lock';
      if (safetyLocked) {
        if (!nonSurvival) {
          const defended = await reflex.runSelfDefense(this.#defenseOptions());
          if (defended) {
            acted = true;
            return;
          }
        }
        if (await reflex.runAutoEat({ reflexOnly: false })) {
          acted = true;
          return;
        }
        return;
      }

      if (acts.length === 0) {
        if (await reflex.runAutoEat({ reflexOnly: false })) acted = true;
        return;
      }

      // Auto-equip armor upgrades on idle start (re-checked every 60s)
      if (this.#config.autoEquip && (!this.#equippedOnce || !this.#onCooldown('auto_equip', 60000))) {
        this.#equippedOnce = true;
        this.#markActivity('auto_equip');
        const inv = await tickCtx.getInventory();
        if (this.#isStale(epoch)) return;
        if (inv && this.#findArmorUpgrades(inv).length > 0) {
          const eq = await this.#equipArmorUpgrades(inv, epoch);
          if (eq.length > 0) {
            this.#record('idle_auto_equip', { equipped: eq.map((entry) => entry.item) });
            acted = true;
            return;
          }
        }
      }

      const anchor = await this.#resolveAnchor(state);
      if (this.#isStale(epoch)) return;
      const pos = state.position;
      const dim = state.dimension;
      const nightOrStorm = isNightOrStorm(state);
      const specs = this.#planSpecsFor(acts);
      const specById = new Map<IdleBehaviorId, IdlePlanActivity>();
      for (const spec of specs) specById.set(spec.behavior, spec);
      const ctx: IdleBehaviorContext = {
        host: this.#behaviorHost,
        ports: this.#behaviorPorts,
        state,
        anchor: anchor ? { x: anchor.x, y: anchor.y, z: anchor.z } : null,
        dim,
        epoch,
        getEntities: tickCtx.getEntities,
        getInventory: tickCtx.getInventory,
        getBlocks: tickCtx.getBlocks,
      };

      // Seek cover before night-time hazard escape or combat decisions
      if (!nonSurvival) {
        const nightSpec = specById.get('night_safety');
        if (nightSpec && nightOrStorm && !this.#onCooldown('night_safety', nightSpec.cooldownMs ?? 20000)) {
          const didSeekCover = await BEHAVIOR_REGISTRY.night_safety.run(ctx, nightSpec.params);
          if (didSeekCover || this.#isStale(epoch)) {
            acted = didSeekCover;
            return;
          }
        }
      }

      // Layer A: hazard & dense hazard-field escape reflexes
      if (await reflex.runHazard({ reflexOnly: false })) {
        acted = true;
        return;
      }

      // High-priority reactive behaviors
      if (!nonSurvival) {
        const defenseSpec = specById.get('self_defense');
        if (defenseSpec) {
          const didDefend = await BEHAVIOR_REGISTRY.self_defense.run(ctx, defenseSpec.params);
          if (didDefend || this.#isStale(epoch)) {
            acted = didDefend;
            return;
          }
        }
      }

      // Eat in a safe gap after combat/flee has been given first refusal.
      if (await reflex.runAutoEat({ reflexOnly: false })) {
        acted = true;
        return;
      }
      if (reflex.isSafetyLocked()) return;

      const followSpec = specById.get('follow_player');
      if (followSpec) {
        const didFollow = await BEHAVIOR_REGISTRY.follow_player.run(ctx, followSpec.params);
        if (didFollow || this.#isStale(epoch)) {
          acted = didFollow;
          return;
        }
      }

      // Anti-caveman surface preference (Overworld only)
      if (this.#config.preferSurface && pos && isOverworldDimension(dim) && !followSpec && !this.#onCooldown('auto_surface', 25000)) {
        const underground = await this.#isUnderground(state, anchor);
        if (this.#isStale(epoch)) return;
        if (!underground && this.#reanchorOnSurface) {
          this.#reanchorOnSurface = false;
          if (!this.#config.homeWaypoint) {
            this.#config.anchorPos = { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) };
            this.#anchorDimension = dim === '' ? null : dim;
          }
        }
        if (underground) {
          this.#markActivity('auto_surface');
          if (this.#config.homeWaypoint && anchor?.fromWaypoint && anchor.y > pos.y + 4) {
            const homeAnchor: ResolvedAnchor = anchor;
            const res = await safeCall(() => Promise.resolve(this.#navigation.goto({
              x: homeAnchor.x,
              y: homeAnchor.y,
              z: homeAnchor.z,
              requiredY: homeAnchor.y,
              verticalTolerance: 2,
              range: 3,
              timeoutMs: 25000,
              waitMs: 0,
              allowBreak: false,
              allowPlace: false,
              scaffoldMin: 0,
              scaffoldBudgetMs: 0,
            })), null);
            const taskId = await this.#adoptIdleTask(res, epoch);
            if (taskId !== null || (isNavigationAccepted(res) && !this.#isStale(epoch))) {
              this.#record('idle_return_surface_home', {
                home: this.#config.homeWaypoint,
                anchor: { x: homeAnchor.x, y: homeAnchor.y, z: homeAnchor.z },
              });
              acted = true;
              return;
            }
          }
          const navActionAvailable = this.#navigation.navAction !== undefined;
          if (navActionAvailable) {
            const res = await safeCall(() => Promise.resolve(this.#navigation.navAction?.({
              action: 'surface',
              radius: 24,
              timeoutMs: 30000,
              waitMs: 0,
            })), null);
            const taskId = await this.#adoptIdleTask(res, epoch);
            if (taskId !== null) {
              this.#reanchorOnSurface = !this.#config.homeWaypoint;
              this.#record('idle_go_surface', { fromY: Math.round(pos.y), taskId });
              acted = true;
              return;
            }
          }
        }
      }

      // Gentle leash back to anchor/home if drifted far outside radius
      if (anchor && pos && this.#config.mode !== 'follow' && !followSpec) {
        const distHome = horizontalDistance(pos, anchor);
        if (distHome > this.#config.radius + 6 && !this.#onCooldown('return_home', 15000)) {
          this.#markActivity('return_home');
          const res = await safeCall(() => Promise.resolve(this.#navigation.goto({
            x: anchor.x,
            y: anchor.y,
            z: anchor.z,
            requiredY: anchor.y,
            verticalTolerance: 2,
            range: Math.max(3, Math.floor(this.#config.radius / 2)),
            timeoutMs: 12000,
            waitMs: 0,
            allowBreak: false,
            allowPlace: false,
            scaffoldMin: 0,
            scaffoldBudgetMs: 0,
          })), null);
          const taskId = await this.#adoptIdleTask(res, epoch);
          if (taskId !== null || (isNavigationAccepted(res) && !this.#isStale(epoch))) {
            this.#record('idle_return_home', {
              distanceFromHome: round1(distHome),
              anchor: { x: anchor.x, y: anchor.y, z: anchor.z },
            });
            acted = true;
            return;
          }
        }
      }

      // Respect global ambient action cooldown
      if (this.#clock.nowMs() - this.#lastActionAt < this.#config.actionCooldownMs) return;

      // Data-driven chore behaviors (ordered by weight descending)
      const choreSpecs = specs
        .filter((spec) => BEHAVIOR_REGISTRY[spec.behavior].category === 'chore')
        .sort((a, b) => b.weight - a.weight);
      for (const spec of choreSpecs) {
        if (this.#isStale(epoch)) return;
        const def = BEHAVIOR_REGISTRY[spec.behavior];
        if (spec.behavior === 'auto_sleep' && !this.#config.autoSleep && this.#plan?.source !== 'worker') continue;
        if (def.canRun && !def.canRun(ctx, spec.params)) continue;
        const cd = spec.cooldownMs ?? def.defaultCooldownMs;
        if (this.#onCooldown(spec.behavior, cd)) continue;
        const ok = await def.run(ctx, spec.params);
        if (ok) {
          acted = true;
          return;
        }
      }

      // Data-driven ambient behaviors (weighted variety rotation)
      const ambientSpecs = specs.filter((spec) => BEHAVIOR_REGISTRY[spec.behavior].category === 'ambient');
      if (ambientSpecs.length > 0) {
        const lastEntry = this.#recentActions[this.#recentActions.length - 1];
        const lastAct = lastEntry ? lastEntry.action : '';
        const ordered = [...ambientSpecs].sort((a, b) => {
          const aRecent = lastAct.includes(a.behavior) ? 1 : 0;
          const bRecent = lastAct.includes(b.behavior) ? 1 : 0;
          if (aRecent !== bRecent) return aRecent - bRecent;
          const scoreA = a.weight * (0.6 + this.#random() * 0.8);
          const scoreB = b.weight * (0.6 + this.#random() * 0.8);
          return scoreB - scoreA;
        });
        for (const spec of ordered) {
          if (this.#isStale(epoch)) return;
          const def = BEHAVIOR_REGISTRY[spec.behavior];
          if (def.canRun && !def.canRun(ctx, spec.params)) continue;
          const cd = spec.cooldownMs ?? def.defaultCooldownMs;
          const customName = toText(spec.params['name']);
          const cdKey = spec.behavior === 'custom_tool' && customName !== ''
            ? `custom_tool:${customName}`
            : spec.behavior === 'script'
              ? `script:${toText(spec.params['saveAs'] ?? spec.params['name']) || 'inline'}`
              : spec.behavior;
          if (this.#onCooldown(cdKey, cd)) continue;
          const ok = await def.run(ctx, spec.params);
          if (ok) {
            acted = true;
            return;
          }
        }
      }

      // Check Worker-plan replan triggers when nothing fired or inventory filled
      await this.#checkReplanTriggers(tickCtx);
    } finally {
      if (acted) this.#consecutiveNoopTicks = 0;
      else this.#consecutiveNoopTicks++;
      this.#ticking = false;
      if (this.#pendingUnderAttack !== null) {
        const pending = this.#pendingUnderAttack;
        this.#pendingUnderAttack = null;
        void this.notifyUnderAttack(pending.data).catch((error: unknown) => {
          this.#logger?.debug('idle pending under-attack handling failed', errorMessage(error));
        });
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Handle dispatcher (tool-compatible argument surface)               */
  /* ------------------------------------------------------------------ */

  async handle(rawArgs: unknown = {}): Promise<IdleJsonRecord> {
    const input: IdleJsonRecord = isRecord(rawArgs) ? rawArgs : {};
    const keys = Object.keys(input).filter((key) => input[key] !== undefined);
    const actionRaw = input['action'];
    const action = actionRaw !== undefined ? toText(actionRaw).trim().toLowerCase() : null;
    if (action !== null && !SUPPORTED_ACTIONS.has(action)) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        `Unknown idle action "${toText(actionRaw)}". Supported: ${[...SUPPORTED_ACTIONS].join(', ')}`,
      );
    }

    if (action === 'presets' || action === 'list_presets') {
      return {
        ok: true,
        action: 'presets',
        enabled: this.#config.enabled,
        active: this.#isActive(),
        activePreset: this.#config.preset,
        presets: this.listPresets(),
      };
    }
    if (action === 'behaviors') {
      return { ok: true, action: 'behaviors', behaviors: this.listBehaviors() };
    }
    if (action === 'list_plans') {
      return { ok: true, action: 'list_plans', plans: await this.#planStore.list() };
    }
    if (action === 'save_plan') {
      const targetPlanRaw = input['plan'];
      const targetPlan = targetPlanRaw !== undefined
        ? normalizeIdlePlan(targetPlanRaw, { ...this.#planDeps(), source: 'worker' })
        : this.#plan;
      if (!targetPlan) {
        throw new AgentError(CODES.INVALID_ARGS, 'No active idle plan to save; provide plan or call set_plan first');
      }
      const persistedTools = await this.#persistInlineScripts(targetPlan);
      const rawName = input['planName'] ?? input['name'];
      const saved = await this.#planStore.save(targetPlan, {
        name: toNullableText(rawName) ?? targetPlan.name ?? null,
        markActive: this.#plan === targetPlan,
      });
      return this.#statusPayload({
        action: 'save_plan',
        savedPlan: saved,
        persistedTools,
      });
    }
    if (action === 'load_plan') {
      const ref = toNullableText(input['planName'] ?? input['name']);
      const loaded = ref !== null ? await this.#planStore.get(ref) : await this.#planStore.getLastActive();
      if (!loaded) {
        throw new AgentError(
          CODES.INVALID_ARGS,
          ref !== null ? `Saved idle plan "${ref}" not found` : 'No saved idle plan available to load',
        );
      }
      const sourceRaw = loaded['source'];
      const source: IdlePlanSource = sourceRaw === 'preset' || sourceRaw === 'custom' || sourceRaw === 'worker'
        ? sourceRaw
        : 'worker';
      const plan = normalizeIdlePlan(loaded, { ...this.#planDeps(), source });
      plan.name = loaded.name;
      this.#applyPlanFields(plan);
      if (plan.anchor.type === 'home' || plan.anchor.type === 'home_or_current') {
        if (!this.#config.homeWaypoint) await this.#tryAutoBindHomeWaypoint();
      }
      if (input['enabled'] !== false) {
        this.#config.enabled = true;
        this.#saveConfigIfMeaningful();
        this.#ensureTimer();
      } else {
        await this.disable({ reason: 'Loaded idle plan while disabled' });
      }
      return this.#statusPayload({ action: 'load_plan', loadedPlan: plan.name });
    }
    if (action === 'delete_plan') {
      const ref = toNullableText(input['planName'] ?? input['name']);
      if (ref === null) {
        throw new AgentError(CODES.INVALID_ARGS, 'delete_plan requires planName (or name)');
      }
      const deleted = await this.#planStore.delete(ref);
      return {
        ok: true,
        action: 'delete_plan',
        name: ref,
        deleted,
        plans: await this.#planStore.list(),
      };
    }
    if (action === 'plan_context') {
      const digest = await buildIdleContextDigest(
        this.#contextDeps,
        await this.#contextOptionsAsync(toNullableText(input['reason']) ?? 'requested'),
      );
      return { ok: true, action: 'plan_context', context: digest };
    }
    if (action === 'reflexes') {
      const reflexPatch = input['reflexes'];
      if (isRecord(reflexPatch)) this.#reflex.configure(reflexPatch);
      return this.#statusPayload({ action: 'reflexes' });
    }
    if (action === 'set_home') {
      const waypoints = this.#waypoints;
      if (!waypoints?.setHome) throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Waypoint set_home is not available');
      const request: { x?: number; y?: number; z?: number; note?: string } = {};
      const x = toFiniteNumber(input['x']);
      const y = toFiniteNumber(input['y']);
      const z = toFiniteNumber(input['z']);
      const note = toNullableText(input['note']);
      if (x !== null) request.x = Math.round(x);
      if (y !== null) request.y = Math.round(y);
      if (z !== null) request.z = Math.round(z);
      if (note !== null) request.note = note;
      const saved = await Promise.resolve(waypoints.setHome(request));
      const waypoint = readWaypointResult(saved);
      if (waypoint?.dimension) this.#anchorDimension = waypoint.dimension;
      return this.#statusPayload({
        action: 'set_home',
        waypoint: isRecord(saved) ? saved['waypoint'] ?? waypoint : waypoint,
      });
    }
    if (keys.length === 0 || action === 'status') {
      return this.#statusPayload({ action: 'status' });
    }
    if (action === 'stop') {
      await this.stop();
      return this.#statusPayload({ action: 'stop' });
    }

    const reflexPatch = input['reflexes'];
    if (isRecord(reflexPatch)) this.#reflex.configure(reflexPatch);

    if (action === 'set_plan' || input['plan'] !== undefined) {
      const plan = normalizeIdlePlan(input['plan'], { ...this.#planDeps(), source: 'worker' });
      const persistedTools = await this.#persistInlineScripts(plan);
      const shouldPersistPlan = input['persist'] === true
        || toNullableText(input['planName']) !== null
        || toNullableText(input['name']) !== null
        || plan.name !== undefined;
      let savedPlan: { readonly name: string; readonly id: string } | null = null;
      if (shouldPersistPlan) {
        const rawName = input['planName'] ?? input['name'] ?? plan.name ?? plan.id;
        const planName = normalizePlanName(rawName, plan.id);
        plan.name = planName;
        const stored = await this.#planStore.save(plan, { name: planName, markActive: true });
        savedPlan = { name: stored.name, id: stored.id };
      }
      this.#applyPlanFields(plan);
      if (plan.anchor.type === 'home' || plan.anchor.type === 'home_or_current') {
        if (!this.#config.homeWaypoint) await this.#tryAutoBindHomeWaypoint();
      }
      if (input['enabled'] !== false) {
        this.#config.enabled = true;
        this.#saveConfigIfMeaningful();
        this.#ensureTimer();
        this.#emitState({
          enabled: true,
          active: true,
          preset: this.#config.preset,
          mode: this.#config.mode,
          planId: plan.id,
          planSummary: plan.summary,
        });
      } else {
        await this.disable({ reason: 'Idle plan pre-configured while disabled' });
      }
      return this.#statusPayload({
        action: action ?? 'set_plan',
        ...(savedPlan !== null ? { savedPlan } : {}),
        ...(persistedTools.length > 0 ? { persistedTools } : {}),
      });
    }

    // Handle preset="off" / "none" shorthand
    if (input['preset'] !== undefined) {
      const pKey = toText(input['preset']).trim().toLowerCase();
      if (pKey === 'off' || pKey === 'none') {
        await this.stop();
        return this.#statusPayload({ action: 'stop' });
      }
    }

    // Toggle fast-path when turning OFF
    if (action === 'toggle' && (this.#config.enabled || this.#isActive())) {
      await this.disable({ reason: 'Idle toggled off by AI' });
      return this.#statusPayload({ action: 'toggle', toggledTo: false });
    }

    // Apply named preset first, then allow explicit fields to override it
    if (input['preset'] !== undefined) {
      const pKey = toText(input['preset']).trim().toLowerCase();
      const preset = getIdlePreset(pKey);
      if (!preset) {
        throw new AgentError(
          CODES.INVALID_ARGS,
          `Unknown idle preset "${toText(input['preset'])}". Supported: ${Object.keys(IDLE_PRESETS).join(', ')}, off`,
        );
      }
      this.#applyPresetFields(preset);
      if (input['homeWaypoint'] === undefined && !this.#config.homeWaypoint && preset.config.mode === 'free') {
        await this.#tryAutoBindHomeWaypoint();
      }
    }

    if (input['mode'] !== undefined) {
      const modeRaw = toText(input['mode']).trim().toLowerCase();
      if (!isValidMode(modeRaw)) {
        throw new AgentError(
          CODES.INVALID_ARGS,
          `Invalid idle mode "${toText(input['mode'])}". Supported: off, follow, guard, wander, free`,
        );
      }
      this.#config.mode = modeRaw as IdleMode;
      if (input['preset'] === undefined) {
        this.#config.preset = null;
        this.#plan = null;
      }
    }
    if (input['target'] !== undefined) this.#config.target = toNullableText(input['target']);
    if (input['homeWaypoint'] !== undefined) {
      this.#config.homeWaypoint = toNullableText(input['homeWaypoint']);
      this.#config.anchorPos = null;
    }
    if (input['stopDistance'] !== undefined) this.#config.stopDistance = clampInt(input['stopDistance'], 1, 24, 4);
    if (input['radius'] !== undefined) this.#config.radius = clampInt(input['radius'], 2, 64, 12);
    if (input['autoEat'] !== undefined) this.#config.autoEat = Boolean(input['autoEat']);
    if (input['autoRespawn'] !== undefined) this.#config.autoRespawn = Boolean(input['autoRespawn']);
    if (input['autoEquip'] !== undefined) this.#config.autoEquip = Boolean(input['autoEquip']);
    if (input['autoSleep'] !== undefined) this.#config.autoSleep = Boolean(input['autoSleep']);
    if (input['preferSurface'] !== undefined) this.#config.preferSurface = Boolean(input['preferSurface']);
    if (input['intervalMs'] !== undefined) this.#config.intervalMs = clampInt(input['intervalMs'], 1000, 30000, 2500);
    if (input['actionCooldownMs'] !== undefined) {
      this.#config.actionCooldownMs = clampInt(input['actionCooldownMs'], 1000, 120000, 6500);
    }
    if (input['idleDelayMs'] !== undefined) this.#config.idleDelayMs = clampInt(input['idleDelayMs'], 0, 60000, 3000);
    const activitiesRaw = input['activities'];
    if (Array.isArray(activitiesRaw)) {
      const normalized = activitiesRaw.map((activity) => toText(activity).trim().toLowerCase());
      const invalid = normalized.filter((activity) => !SUPPORTED_ACTIVITIES.has(activity as IdleBehaviorId));
      if (invalid.length > 0) {
        throw new AgentError(
          CODES.INVALID_ARGS,
          `Unknown idle activity(s): ${invalid.join(', ')}. Supported: ${[...SUPPORTED_ACTIVITIES].join(', ')}`,
        );
      }
      this.#config.activities = normalized.filter(isIdleBehaviorId);
    }
    const gatherBlocksRaw = input['gatherBlocks'];
    if (Array.isArray(gatherBlocksRaw) && gatherBlocksRaw.length > 0) {
      const blocks = gatherBlocksRaw
        .map((block) => toText(block).trim().toLowerCase())
        .filter((block) => block !== '');
      if (blocks.length > 0) this.#config.gatherBlocks = blocks;
    }

    if (this.#config.mode === 'follow' && !this.#config.target && !this.#config.preset && !this.#plan) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'idle mode="follow" requires target (player name), or use preset="companion" to auto-follow the nearest player',
      );
    }

    const wantsDisable = action === 'disable' || action === 'off' || action === 'pause' || input['enabled'] === false;
    const wantsEnable = action === 'enable' || action === 'on' || action === 'start' || action === 'resume'
      || action === 'toggle' || input['enabled'] === true;
    if (wantsDisable) {
      await this.disable({ reason: action === 'pause' ? 'Idle paused by AI' : 'Idle disabled by AI' });
      return this.#statusPayload({ action: action ?? 'disable' });
    }
    if (wantsEnable) {
      const meta = await this.enable({ autoBindHome: input['homeWaypoint'] === undefined });
      return this.#statusPayload({
        action: action ?? 'enable',
        ...(action === 'toggle' ? { toggledTo: true } : {}),
        ...meta,
      });
    }

    if (input['mode'] !== undefined && this.#config.mode === 'off' && input['autoEat'] !== true && input['autoRespawn'] !== true) {
      await this.disable({ reason: 'Idle mode set to off' });
      return this.#statusPayload({ action: 'disable' });
    }

    const implicitActivate = input['preset'] !== undefined
      || (input['mode'] !== undefined && this.#config.mode !== 'off')
      || input['autoEat'] === true
      || input['autoRespawn'] === true;
    if (implicitActivate) this.#config.enabled = true;
    this.#saveConfigIfMeaningful();
    this.#ensureTimer();
    return this.#statusPayload();
  }

  /* ------------------------------------------------------------------ */
  /* Internal helpers                                                    */
  /* ------------------------------------------------------------------ */

  #createBehaviorHost(): IdleBehaviorHost {
    return new IdleBehaviorHostImpl({
      getConfig: (): Readonly<IdleRuntimeConfig> => this.#config,
      getPlanSource: (): IdlePlanSource | null => this.#plan?.source ?? null,
      isStale: (epoch: number, options?: { readonly allowWhenDisabled?: boolean }): boolean =>
        this.#isStale(epoch, options),
      onCooldown: (activity: string, cooldownMs: number): boolean =>
        this.#onCooldown(activity, cooldownMs),
      markActivity: (activity: string): void => {
        this.#markActivity(activity);
      },
      record: (action: string, data?: Readonly<IdleJsonRecord>): void => {
        this.#record(action, data);
      },
      adoptTask: (result: unknown, epoch: number): Promise<string | null> =>
        this.#adoptIdleTask(result, epoch),
      isEntityBlacklisted: (id: unknown): boolean => this.#isEntityBlacklisted(id),
      blacklistEntity: (id: unknown, durationMs?: number): void => {
        this.#blacklistEntity(id, durationMs);
      },
      registerDropAttempt: (id: unknown, nowMs: number): number =>
        this.#registerDropAttempt(id, nowMs),
      isPosOnCooldown: (pos: IdleVec3): boolean => this.#isPosOnCooldown(pos),
      markPosCooldown: (pos: IdleVec3, durationMs?: number): void => {
        this.#markPosCooldown(pos, durationMs);
      },
      nextExploreSector: (): number => {
        this.#exploreSector = (this.#exploreSector + 1) % 8;
        return this.#exploreSector;
      },
      random: (): number => this.#random(),
      nowMs: (): number => this.#clock.nowMs(),
      runExclusiveScript: async <T>(run: () => Promise<T>): Promise<T> => {
        const previous = this.#idleScriptRunning;
        this.#idleScriptRunning = true;
        try {
          return await run();
        } finally {
          this.#idleScriptRunning = previous;
        }
      },
    });
  }

  #planDeps(): {
    clock: ClockPort;
    ids: IdPort;
    scriptValidator?: IdleScriptValidatorPort;
  } {
    return {
      clock: this.#clock,
      ids: this.#ids,
      ...(this.#scriptValidator !== undefined ? { scriptValidator: this.#scriptValidator } : {}),
    };
  }

  #contextOptions(reason: string | null): IdleContextDigestOptions {
    const summary = this.summary();
    const summaryView: IdleSummaryView = {
      enabled: summary.enabled,
      active: summary.active,
      preset: summary.preset,
      lifecycleState: summary.lifecycleState,
      reflexes: summary.reflexes,
      plan: summary.plan,
    };
    return {
      reason,
      availableBehaviors: this.listBehaviors(),
      idleSummary: summaryView,
      currentPlan: this.activePlanSummary(),
      savedPlans: [],
      savedIdleTools: [],
      homeWaypoint: this.#config.homeWaypoint,
    };
  }

  async #contextOptionsAsync(reason: string | null): Promise<IdleContextDigestOptions> {
    const base = this.#contextOptions(reason);
    const savedPlans = await this.#planStore.list();
    let savedIdleTools: IdleSavedToolInfo[] = [];
    if (this.#tools) {
      const listed = await safeCall(() => Promise.resolve(this.#tools?.list() ?? []), []);
      savedIdleTools = listed.slice(0, 12).map((tool) => ({
        name: tool.name,
        title: tool.title || tool.name,
        kind: tool.kind,
        tags: [...tool.tags],
      }));
    }
    return { ...base, savedPlans: savedPlans.slice(0, 12), savedIdleTools };
  }

  #hasBehaviorConfigured(config: IdleRuntimeConfig | IdleSavedConfig = this.#config): boolean {
    return Boolean(this.#plan) || config.mode !== 'off' || config.autoEat || config.autoRespawn;
  }

  #isActive(): boolean {
    return this.#config.enabled && this.#hasBehaviorConfigured(this.#config);
  }

  #snapshotConfig(): IdleSavedConfig {
    return {
      preset: this.#config.preset,
      mode: this.#config.mode,
      target: this.#config.target,
      homeWaypoint: this.#config.homeWaypoint,
      stopDistance: this.#config.stopDistance,
      radius: this.#config.radius,
      autoEat: this.#config.autoEat,
      autoRespawn: this.#config.autoRespawn,
      autoEquip: this.#config.autoEquip,
      autoSleep: this.#config.autoSleep,
      preferSurface: this.#config.preferSurface,
      intervalMs: this.#config.intervalMs,
      actionCooldownMs: this.#config.actionCooldownMs,
      idleDelayMs: this.#config.idleDelayMs,
      gatherBlocks: [...this.#config.gatherBlocks],
      activities: [...this.#config.activities],
      plan: this.#plan ? structuredClone(this.#plan) : null,
    };
  }

  #saveConfigIfMeaningful(): void {
    if (this.#hasBehaviorConfigured(this.#config)) {
      this.#savedConfig = this.#snapshotConfig();
    }
  }

  #restoreConfig(snap: IdleSavedConfig): void {
    this.#config.preset = snap.preset;
    this.#config.mode = snap.mode;
    this.#config.target = snap.target;
    this.#config.homeWaypoint = snap.homeWaypoint;
    this.#config.stopDistance = snap.stopDistance;
    this.#config.radius = snap.radius;
    this.#config.autoEat = snap.autoEat;
    this.#config.autoRespawn = snap.autoRespawn;
    this.#config.autoEquip = snap.autoEquip;
    this.#config.autoSleep = snap.autoSleep;
    this.#config.preferSurface = snap.preferSurface;
    this.#config.intervalMs = snap.intervalMs;
    this.#config.actionCooldownMs = snap.actionCooldownMs;
    this.#config.idleDelayMs = snap.idleDelayMs;
    if (snap.gatherBlocks.length > 0) this.#config.gatherBlocks = [...snap.gatherBlocks];
    this.#config.activities = [...snap.activities];
    this.#plan = snap.plan ? structuredClone(snap.plan) : null;
    if (this.#plan) {
      this.#planStartedAt = this.#clock.nowMs();
      this.#consecutiveNoopTicks = 0;
    }
  }

  #requirePreset(presetId: string): IdlePreset {
    const preset = getIdlePreset(presetId);
    if (!preset) throw new AgentError(CODES.INVALID_ARGS, `Unknown idle preset "${presetId}"`);
    return preset;
  }

  #applyPresetFields(preset: IdlePreset): void {
    this.#config.preset = preset.id;
    this.#config.mode = preset.config.mode;
    this.#config.radius = preset.config.radius;
    this.#config.intervalMs = preset.config.intervalMs;
    this.#config.actionCooldownMs = preset.config.actionCooldownMs;
    this.#config.idleDelayMs = preset.config.idleDelayMs;
    this.#config.autoEat = preset.config.autoEat;
    this.#config.autoRespawn = preset.config.autoRespawn;
    this.#config.autoEquip = preset.config.autoEquip;
    this.#config.autoSleep = preset.config.autoSleep;
    this.#config.preferSurface = preset.config.preferSurface;
    this.#config.activities = [...preset.config.activities];
    if (preset.config.stopDistance !== undefined) this.#config.stopDistance = preset.config.stopDistance;
    this.#config.anchorPos = null;
    this.#anchorDimension = null;
    this.#reanchorOnSurface = false;
    this.#equippedOnce = false;
    this.#reflex.resetAutoEatState?.();
    this.#activityCooldowns.clear();
    const plan = buildPlanFromPreset(preset.id, this.#planDeps());
    if (!plan) throw new AgentError(CODES.INVALID_ARGS, `Unknown idle preset "${preset.id}"`);
    this.#plan = plan;
    this.#planStartedAt = this.#clock.nowMs();
    this.#consecutiveNoopTicks = 0;
  }

  #applyPlanFields(plan: IdlePlan): void {
    this.#plan = plan;
    this.#planStartedAt = this.#clock.nowMs();
    this.#consecutiveNoopTicks = 0;
    this.#lastReplanEmitAt = 0;
    this.#config.preset = plan.source === 'preset' ? this.#config.preset : 'custom_plan';
    this.#config.mode = plan.anchor.type === 'player' ? 'follow' : 'free';
    this.#config.activities = plan.activities.map((activity) => activity.behavior);
    this.#config.autoEat = true;
    this.#config.autoRespawn = true;
    this.#config.autoEquip = true;
    this.#config.autoSleep = this.#config.activities.includes('auto_sleep');
    if (plan.anchor.radius !== null) this.#config.radius = plan.anchor.radius;
    if (plan.anchor.preferSurface !== null) this.#config.preferSurface = plan.anchor.preferSurface;
    if (plan.anchor.homeWaypoint !== null) {
      this.#config.homeWaypoint = plan.anchor.homeWaypoint;
      this.#config.anchorPos = null;
    } else if (plan.anchor.type === 'position' && plan.anchor.position) {
      this.#config.anchorPos = { ...plan.anchor.position };
    } else if (plan.anchor.type === 'current') {
      this.#config.homeWaypoint = null;
      this.#config.anchorPos = null;
    }
    if (plan.anchor.target !== null) this.#config.target = plan.anchor.target;
    const gatherSpec = plan.activities.find((activity) => activity.behavior === 'gather_nearby');
    const blocksRaw = gatherSpec?.params['blocks'];
    if (Array.isArray(blocksRaw) && blocksRaw.length > 0) {
      const blocks = blocksRaw.map((block) => toText(block).trim().toLowerCase()).filter((block) => block !== '');
      if (blocks.length > 0) this.#config.gatherBlocks = blocks;
    }
    this.#activityCooldowns.clear();
  }

  #getActiveBackendNav(): IdleActiveTask | null {
    return this.#session.activeNavigationTask();
  }

  #getActiveDriverTask(): IdleActiveTask | null {
    return this.#session.activeDriverTask?.() ?? null;
  }

  #getOwnedActiveTaskId(): string | null {
    if (this.#idleTaskId === null) return null;
    const active = this.#getActiveBackendNav();
    if (active && toKey(active.taskId) === this.#idleTaskId && toText(active.state).toLowerCase() === 'running') {
      return this.#idleTaskId;
    }
    return null;
  }

  async #preemptIdleTask(reason = 'Preempted by explicit command'): Promise<void> {
    if (this.#idleScriptRunning && this.#scripts?.cancelActive) {
      try {
        await Promise.resolve(this.#scripts.cancelActive(reason));
      } catch {
        /* ignore script cancel failure */
      }
    }
    const taskId = this.#idleTaskId;
    this.#idleTaskId = null;
    if (taskId !== null && taskId.startsWith('idle-mine-') && this.#acquisition?.cancelActive) {
      try {
        await Promise.resolve(this.#acquisition.cancelActive(reason));
      } catch {
        /* ignore mining cancel failure */
      }
      return;
    }
    if (taskId === null) return;
    const active = this.#getActiveBackendNav();
    const activeId = active ? toKey(active.taskId) : '';
    if (activeId !== '' && activeId === taskId && this.#navigation.stop) {
      try {
        await Promise.resolve(this.#navigation.stop({ taskId: activeId, cancelReason: reason }));
      } catch {
        /* task already finished */
      }
    }
  }

  async #adoptIdleTask(
    result: unknown,
    epoch: number,
    options: { readonly allowWhenDisabled?: boolean } = {},
  ): Promise<string | null> {
    if (!isNavigationAccepted(result) || !isRecord(result)) return null;
    const taskId = toKey(result['taskId']);
    if (taskId === '') return null;
    if (epoch !== this.#epoch || (!options.allowWhenDisabled && !this.#isActive()) || this.#busyCount > 0) {
      if (this.#navigation.stop) {
        try {
          await Promise.resolve(this.#navigation.stop({ taskId, cancelReason: 'Preempted before idle task settled' }));
        } catch {
          /* ignore */
        }
      }
      return null;
    }
    this.#idleTaskId = taskId;
    return taskId;
  }

  #effectiveActivities(): IdleBehaviorId[] {
    if (this.#config.activities.length > 0) return [...this.#config.activities];
    switch (this.#config.mode) {
      case 'follow':
        return ['follow_player'];
      case 'guard':
        return ['self_defense'];
      case 'wander':
        return ['wander', 'look_around'];
      case 'free':
        return ['self_defense', 'collect_drops', 'look_around', 'wander'];
      case 'off':
      default:
        return [];
    }
  }

  #planSpecsFor(acts: readonly IdleBehaviorId[]): IdlePlanActivity[] {
    const byBehavior = new Map<IdleBehaviorId, IdlePlanActivity>();
    if (this.#plan) {
      for (const entry of this.#plan.activities) byBehavior.set(entry.behavior, entry);
    }
    return acts.map((behavior): IdlePlanActivity => {
      const planned = byBehavior.get(behavior);
      if (planned) {
        return {
          behavior,
          weight: planned.weight,
          ...(planned.cooldownMs !== undefined ? { cooldownMs: planned.cooldownMs } : {}),
          params: { ...planned.params },
        };
      }
      const def = BEHAVIOR_REGISTRY[behavior];
      return {
        behavior,
        weight: def.defaultWeight,
        cooldownMs: def.defaultCooldownMs,
        params: {},
      };
    });
  }

  async #tryAutoBindHomeWaypoint(): Promise<void> {
    const waypoints = this.#waypoints;
    if (!waypoints) return;
    try {
      const waypoint = readWaypointResult(await Promise.resolve(waypoints.get('home')));
      if (waypoint) {
        this.#config.homeWaypoint = 'home';
        this.#config.anchorPos = { x: waypoint.x, y: waypoint.y, z: waypoint.z };
        this.#anchorDimension = waypoint.dimension ?? null;
      }
    } catch {
      /* no home waypoint saved yet */
    }
  }

  async #resolveAnchor(state: IdleState): Promise<ResolvedAnchor | null> {
    const dim = state.dimension === '' ? null : state.dimension;
    if (this.#anchorDimension !== null && dim !== null && this.#anchorDimension !== dim) {
      this.#config.anchorPos = null;
      this.#anchorDimension = dim;
    }
    const homeWaypoint = this.#config.homeWaypoint;
    const waypoints = this.#waypoints;
    if (homeWaypoint !== null && waypoints) {
      try {
        const waypoint = readWaypointResult(await Promise.resolve(waypoints.get(homeWaypoint)));
        if (waypoint) {
          if (waypoints.validate) {
            const validationRaw = await Promise.resolve(waypoints.validate(waypoint)).catch(() => ({ ok: true }));
            const validation = readWaypointValidation(validationRaw);
            if (!validation.ok) {
              this.#record('idle_home_waypoint_invalid', {
                name: homeWaypoint,
                reason: validation.reason ?? 'WAYPOINT_TARGET_INVALID',
                analysis: validation.analysis,
              });
              this.#config.homeWaypoint = null;
              this.#config.anchorPos = null;
              return state.position ? { ...state.position, fromWaypoint: false } : null;
            }
          }
          this.#anchorDimension = dim ?? waypoint.dimension ?? null;
          return { x: waypoint.x, y: waypoint.y, z: waypoint.z, fromWaypoint: true };
        }
      } catch (error) {
        const reason = readErrorReason(error);
        if (reason === 'WAYPOINT_WORLD_MISMATCH' || reason === 'WAYPOINT_WORLD_UNVERIFIED') {
          const details = isRecord(error) && isRecord(error['details']) ? error['details'] : {};
          this.#record('idle_home_waypoint_unusable', {
            name: homeWaypoint,
            reason,
            waypoint: details['waypoint'] ?? null,
          });
          this.#config.homeWaypoint = null;
          this.#config.anchorPos = null;
          return state.position ? { ...state.position, fromWaypoint: false } : null;
        }
      }
    }
    if (!this.#config.anchorPos && state.position) {
      this.#config.anchorPos = {
        x: Math.round(state.position.x),
        y: Math.round(state.position.y),
        z: Math.round(state.position.z),
      };
      this.#anchorDimension = dim;
    }
    const anchorPos = this.#config.anchorPos;
    if (anchorPos) return { x: anchorPos.x, y: anchorPos.y, z: anchorPos.z, fromWaypoint: false };
    return state.position ? { ...state.position, fromWaypoint: false } : null;
  }

  #createTickContext(acts: readonly IdleBehaviorId[]): TickContext {
    let entitiesPromise: Promise<readonly IdleEntityView[]> | null = null;
    let entitiesRadius = 0;
    let inventoryPromise: Promise<IdleInventoryView | null> | null = null;
    const maxNeededRadius = acts.includes('follow_player')
      ? 48
      : Math.max(12, Math.min(20, this.#config.radius));
    return {
      getEntities: (radius = 12): Promise<readonly IdleEntityView[]> => {
        if (!entitiesPromise || radius > entitiesRadius) {
          entitiesRadius = Math.max(radius, maxNeededRadius);
          const requestedRadius = entitiesRadius;
          entitiesPromise = safeCall<unknown>(() => Promise.resolve(this.#world.observeEntities(requestedRadius)), null)
            .then((raw) => readEntities(raw));
        }
        return entitiesPromise;
      },
      getInventory: (): Promise<IdleInventoryView | null> => {
        inventoryPromise ??= safeCall<unknown>(() => Promise.resolve(this.#inventory.snapshot()), null)
          .then((raw) => (raw === null ? null : readInventory(raw)));
        return inventoryPromise;
      },
      getBlocks: (positions: readonly IdleVec3[]): Promise<readonly (IdleBlockView | null)[]> =>
        safeCall<unknown>(() => Promise.resolve(this.#world.blocksAt(positions)), null)
          .then((raw) => readBlocks(raw)),
    };
  }

  async #checkReplanTriggers(tickCtx: TickContext): Promise<void> {
    const plan = this.#plan;
    if (plan?.source !== 'worker') return;
    const now = this.#clock.nowMs();
    if (now - this.#lastReplanEmitAt < 60000) return;
    const rules = plan.replanWhen;
    let triggerReason: string | null = null;
    if (rules.maxDurationMs > 0 && this.#planStartedAt > 0 && now - this.#planStartedAt >= rules.maxDurationMs) {
      triggerReason = 'plan_duration_reached';
    } else if (rules.maxNoopTicks > 0 && this.#consecutiveNoopTicks >= rules.maxNoopTicks) {
      triggerReason = 'plan_exhausted_no_work';
    } else if (rules.inventoryFreeSlotsLte > 0) {
      const inv = await tickCtx.getInventory();
      if (inv && inv.emptySlots !== null && inv.emptySlots <= rules.inventoryFreeSlotsLte) {
        triggerReason = 'inventory_nearly_full';
      }
    }
    if (triggerReason === null) return;
    this.#lastReplanEmitAt = now;
    this.#consecutiveNoopTicks = 0;
    this.#record('idle_replan_needed', { reason: triggerReason, planId: plan.id, summary: plan.summary });
    this.#events?.emit('idle_replan_needed', { reason: triggerReason, planId: plan.id, summary: plan.summary });
    this.#onOpportunity?.({
      kind: 'idle_opportunity',
      reason: 'replan',
      replanReason: triggerReason,
      planId: plan.id,
      summary: plan.summary,
      at: this.#clock.nowIso(),
      detail: { planId: plan.id },
    });
  }

  #findArmorUpgrades(inv: IdleInventoryView): ArmorUpgrade[] {
    const upgrades: ArmorUpgrade[] = [];
    for (const slot of ARMOR_SLOTS) {
      let wornBest = 0;
      for (const worn of inv.armor) {
        const score = this.#knowledge.scoreEquipmentItem(worn.name, slot.category);
        if (score > wornBest) wornBest = score;
      }
      let invBest: { readonly name: string } | null = null;
      let invBestScore = wornBest;
      for (const item of inv.items) {
        const score = this.#knowledge.scoreEquipmentItem(item.name, slot.category);
        if (score > invBestScore) {
          invBestScore = score;
          invBest = item;
        }
      }
      if (invBest) {
        upgrades.push({ item: invBest.name, destination: slot.destination, category: slot.category, score: invBestScore });
      }
    }
    if (!inv.offHand) {
      const shield = inv.items.find((item) => this.#knowledge.scoreEquipmentItem(item.name, 'shield') > 0);
      if (shield) upgrades.push({ item: shield.name, destination: 'offhand', category: 'shield', score: 100 });
    }
    return upgrades;
  }

  async #equipArmorUpgrades(inv: IdleInventoryView, epoch: number): Promise<ArmorUpgrade[]> {
    const upgrades = this.#findArmorUpgrades(inv);
    if (upgrades.length === 0 || !this.#inventory.equip) return [];
    const equipped: ArmorUpgrade[] = [];
    for (const upgrade of upgrades) {
      if (this.#isStale(epoch)) break;
      const res = await safeCall(() => Promise.resolve(this.#inventory.equip?.({
        item: upgrade.item,
        destination: upgrade.destination,
      })), null);
      if (res !== null && !(isRecord(res) && res['ok'] === false)) equipped.push(upgrade);
    }
    return equipped;
  }

  async #isUnderground(state: IdleState, anchor: ResolvedAnchor | null): Promise<boolean> {
    const pos = state.blockPosition ?? (state.position
      ? { x: Math.floor(state.position.x), y: Math.floor(state.position.y), z: Math.floor(state.position.z) }
      : null);
    if (!pos) return false;
    if (this.#config.homeWaypoint !== null && anchor?.fromWaypoint) {
      const distHome = horizontalDistance(pos, anchor);
      if (distHome <= this.#config.radius && Math.abs(pos.y - anchor.y) <= 4) return false;
    }
    const checks: IdleVec3[] = [{ x: pos.x, y: pos.y - 1, z: pos.z }];
    for (let dy = 2; dy <= 28; dy += 2) checks.push({ x: pos.x, y: pos.y + dy, z: pos.z });
    const raw = await safeCall<unknown>(() => Promise.resolve(this.#world.blocksAt(checks)), null);
    const blocks = readBlocks(raw);
    if (blocks.length === 0) return false;
    const under = blocks[0];
    const underName = under ? under.name : '';
    if (/leaves$/i.test(underName)) return true;
    const overhead = blocks.slice(1);
    const solidOverhead = overhead.filter((block) => block !== null && block.solid && !BUILDING_BLOCK_RE.test(block.name));
    return solidOverhead.length >= 2;
  }

  #busyReason(): IdleBusyReason | null {
    if (!this.#session.isConnected()) return 'disconnected';
    if (this.#busyCount > 0) return 'explicit_command';
    if (!this.#idleScriptRunning && this.#session.isScriptRunning?.() === true) return 'script_running';
    if (this.#session.isQueueRunning?.() === true) return 'queue_running';
    const idleTaskId = this.#idleTaskId;
    const activeNav = this.#getActiveBackendNav();
    if (activeNav && toText(activeNav.state).toLowerCase() === 'running') {
      const taskId = toKey(activeNav.taskId);
      return taskId !== '' && idleTaskId !== null && taskId === idleTaskId ? 'idle_task_running' : 'nav_active';
    }
    const activeDriver = this.#getActiveDriverTask();
    if (activeDriver && toText(activeDriver.state).toLowerCase() === 'running') {
      const taskId = toKey(activeDriver.taskId);
      return taskId !== '' && idleTaskId !== null && taskId === idleTaskId ? 'idle_task_running' : 'nav_active';
    }
    if (this.#session.hasOpenContainer?.() === true) return 'container_open';
    const delayMs = this.#config.idleDelayMs;
    if (delayMs > 0 && this.#clock.nowMs() - this.#lastBusyAt < delayMs) return 'cooldown';
    return null;
  }

  #isAgentBusy(): boolean {
    return this.#busyReason() !== null;
  }

  #isStale(epoch: number, options: { readonly allowWhenDisabled?: boolean } = {}): boolean {
    if (epoch !== this.#epoch) return true;
    if (options.allowWhenDisabled !== true && !this.#isActive()) return true;
    if (this.#isAgentBusy()) return true;
    return false;
  }

  #statusState(): IdleStatusState {
    if (!this.#config.enabled) {
      return this.#hasBehaviorConfigured(this.#config) || this.#savedConfig ? 'disabled' : 'off';
    }
    if (!this.#isActive()) return 'off';
    const reason = this.#busyReason();
    if (reason === 'idle_task_running') return 'running_task';
    if (reason !== null) return 'paused_busy';
    if (this.#reflex.isSafetyLocked()) return 'safety_lock';
    return 'watching';
  }

  #lifecycleState(): IdleLifecycleState {
    if (this.#reflex.isSafetyLocked() || this.#reflexTicking) return 'reflex_override';
    if (this.#isActive()) {
      const reason = this.#busyReason();
      return reason !== null && reason !== 'idle_task_running' ? 'standby' : 'active';
    }
    return this.#reflex.isEnabled() ? 'standby' : 'disabled';
  }

  #statusPayload(extra: IdleJsonRecord = {}): IdleJsonRecord {
    const busyReason = this.#busyReason();
    const summary = this.summary();
    return {
      ok: true,
      enabled: this.#config.enabled,
      active: this.#isActive(),
      state: summary.state,
      lifecycleState: summary.lifecycleState,
      busy: busyReason !== null,
      busyReason,
      safetyLock: this.#reflex.safetyLockSummary(),
      reflexes: this.#reflex.summary(),
      plan: summary.plan,
      activeIdleTaskId: summary.activeIdleTaskId,
      hasSavedConfig: this.#savedConfig !== null || this.#hasBehaviorConfigured(this.#config),
      config: {
        ...this.#config,
        anchorPos: this.#config.anchorPos ? { ...this.#config.anchorPos } : null,
        gatherBlocks: [...this.#config.gatherBlocks],
        activities: [...this.#config.activities],
      },
      lastAction: this.#lastAction,
      recentActions: this.#recentActions.slice(-8),
      availablePresets: Object.keys(IDLE_PRESETS),
      availableBehaviors: Object.keys(BEHAVIOR_REGISTRY),
      ...extra,
    };
  }

  #nextTickDelayMs(): number {
    const base = Math.max(1000, Number.isFinite(this.#config.intervalMs) ? this.#config.intervalMs : 2500);
    if (this.#consecutiveNoopTicks <= 2) return base;
    const factor = Math.min(3, 1 + (this.#consecutiveNoopTicks - 2) * 0.4);
    return Math.min(10000, Math.round(base * factor));
  }

  #ensureTimer(): void {
    this.#cancelTimer();
    if (!this.#isActive()) return;
    this.#scheduleNextTick();
  }

  #cancelTimer(): void {
    if (this.#timerCancel) {
      this.#timerCancel();
      this.#timerCancel = null;
    }
  }

  #scheduleNextTick(): void {
    this.#cancelTimer();
    if (!this.#isActive()) return;
    this.#timerCancel = this.#scheduler.schedule(this.#nextTickDelayMs(), () => {
      this.#timerCancel = null;
      void this.#tick()
        .catch((error: unknown) => {
          this.#logger?.debug('idle tick failed', errorMessage(error));
        })
        .finally(() => {
          if (this.#isActive()) this.#scheduleNextTick();
        });
    });
  }

  #onCooldown(activity: string, cooldownMs: number): boolean {
    if (cooldownMs <= 0) return false;
    const last = this.#activityCooldowns.get(activity) ?? 0;
    return this.#clock.nowMs() - last < cooldownMs;
  }

  #markActivity(activity: string): void {
    this.#activityCooldowns.set(activity, this.#clock.nowMs());
  }

  #isEntityBlacklisted(id: unknown): boolean {
    if (id === undefined || id === null) return false;
    const until = this.#entityBlacklist.get(id);
    if (until === undefined) return false;
    if (this.#clock.nowMs() >= until) {
      this.#entityBlacklist.delete(id);
      return false;
    }
    return true;
  }

  #blacklistEntity(id: unknown, durationMs = 20000): void {
    if (id === undefined || id === null) return;
    this.#entityBlacklist.set(id, this.#clock.nowMs() + durationMs);
  }

  #registerDropAttempt(id: unknown, nowMs: number): number {
    const previous = this.#dropAttempts.get(id);
    const attempts = previous && nowMs - previous.lastAt < 30000 ? previous.count + 1 : 1;
    this.#dropAttempts.set(id, { count: attempts, lastAt: nowMs });
    return attempts;
  }

  #posKey(pos: IdleVec3): string {
    return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
  }

  #isPosOnCooldown(pos: IdleVec3): boolean {
    const key = this.#posKey(pos);
    const until = this.#posCooldowns.get(key);
    if (until === undefined) return false;
    if (this.#clock.nowMs() >= until) {
      this.#posCooldowns.delete(key);
      return false;
    }
    return true;
  }

  #markPosCooldown(pos: IdleVec3, durationMs = 60000): void {
    this.#posCooldowns.set(this.#posKey(pos), this.#clock.nowMs() + durationMs);
  }

  #pruneTransientMaps(): void {
    const now = this.#clock.nowMs();
    if (this.#entityBlacklist.size > 64) {
      for (const [key, until] of this.#entityBlacklist) {
        if (now >= until) this.#entityBlacklist.delete(key);
      }
    }
    if (this.#posCooldowns.size > 128) {
      for (const [key, until] of this.#posCooldowns) {
        if (now >= until) this.#posCooldowns.delete(key);
      }
    }
    if (this.#dropAttempts.size > 64) {
      for (const [key, value] of this.#dropAttempts) {
        if (now - value.lastAt > 60000) this.#dropAttempts.delete(key);
      }
    }
    this.#reflex.pruneTransientMaps?.();
  }

  async #readState(): Promise<IdleState | null> {
    const raw = await safeCall<unknown>(() => Promise.resolve(this.#world.readState()), null);
    return raw === null || raw === undefined ? null : readIdleState(raw);
  }

  #record(action: string, data: Readonly<IdleJsonRecord> = {}): void {
    this.#lastActionAt = this.#clock.nowMs();
    const entry: IdleActionEntry = { at: this.#clock.nowIso(), action, ...data };
    this.#lastAction = entry;
    this.#recentActions.push(entry);
    if (this.#recentActions.length > 25) this.#recentActions.shift();
    const payload: IdleJsonRecord = { action, ...data };
    this.#events?.emit('idle_action', payload);
  }

  async #persistInlineScripts(plan: IdlePlan): Promise<string[]> {
    const persistedTools: string[] = [];
    const tools = this.#tools;
    if (!tools) return persistedTools;
    for (const activity of plan.activities) {
      if (activity.behavior !== 'script') continue;
      const params = activity.params;
      if (!params['persist'] && !params['saveAs']) continue;
      const rawName = toText(params['saveAs'] ?? params['name'], '') || `idle_script_${this.#clock.nowMs().toString(36)}`;
      const safeName = rawName.trim()
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^[^a-zA-Z0-9]+/, '')
        .slice(0, 48) || `idle_${this.#clock.nowMs().toString(36)}`;
      const code = typeof params['code'] === 'string' && params['code'].trim().length > 0 ? params['code'] : null;
      const stepsRaw = params['steps'];
      const steps = Array.isArray(stepsRaw) ? stepsRaw : null;
      const timeoutMs = Math.max(1000, Math.min(30000, toFiniteNumber(params['timeoutMs']) ?? 12000));
      const maxCalls = Math.max(1, Math.min(40, toFiniteNumber(params['maxCalls']) ?? 12));
      const title = toText(params['title'], '') || safeName;
      const description = toText(params['description'], '')
        || `AI-authored idle behavior (${plan.summary || 'idle'})`;
      const tool: IdleCustomToolDefinition = {
        name: safeName,
        title,
        description,
        kind: code !== null ? 'script' : 'sequence',
        ...(code !== null ? { code } : (steps !== null ? { steps } : {})),
        timeoutMs,
        maxCalls,
        tags: ['idle', 'ai_generated'],
      };
      await Promise.resolve(tools.upsert(tool));
      persistedTools.push(safeName);
      activity.behavior = 'custom_tool';
      const rawArgs = params['args'] ?? params['params'];
      activity.params = { name: safeName, args: isRecord(rawArgs) ? { ...rawArgs } : {} };
    }
    return persistedTools;
  }
}

export function createIdleController(deps: IdleControllerDeps): IdleController {
  return new IdleController(deps);
}
