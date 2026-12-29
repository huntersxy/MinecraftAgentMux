/**
 * Injected dependency contracts for the reflex module.
 *
 * Every effectful capability (state/vitals, eating/respawn actions, movement,
 * combat engagement, threat subscription, preemption and timing) is expressed
 * as a narrow port so the engine never touches a backend or runtime directly.
 */
import type { ClockPort, LoggerPort } from '../../ports/platform.ts';
import type { ThreatPriority, ThreatSignal } from '../perception/index.ts';
import type {
  AutoEatNeed,
  DeathSafetyLockSummary,
  ReflexConfig,
  ReflexDecision,
  ReflexDefenseSummary,
  ReflexEventRecord,
  ReflexVec3,
} from './types.ts';

export interface ReflexStatePort {
  /** Backend state snapshot (self health/food/oxygen/position/time/weather/game). */
  readState(): unknown;
  /** Inventory snapshot; `null`/`undefined` means the snapshot is unavailable. */
  readInventory?(): unknown;
  /** Nearby entities within `radius` (untyped external data). */
  readEntities?(radius: number): readonly unknown[] | Promise<readonly unknown[]>;
  /** Block lookup for probe positions (untyped external data, `{ blocks }`). */
  readBlocksAt?(positions: readonly ReflexVec3[]): unknown;
}

export interface ReflexEatRequest {
  /** Preferred food item selected by pure rules, or `null` when unknown. */
  readonly item: string | null;
  readonly health: number;
  readonly food: number;
  readonly reason: AutoEatNeed;
}

export interface ReflexEatResult {
  readonly ok?: unknown;
  readonly item?: unknown;
  readonly foodAfter?: unknown;
  readonly reason?: unknown;
  readonly error?: {
    readonly reason?: unknown;
  } | null;
}

export interface ReflexSleepRequest {
  readonly radius: number;
}

export interface ReflexSleepResult {
  readonly ok?: unknown;
  readonly bed?: unknown;
}

export interface ReflexActionPort {
  /** Equip/consume food; returns the unified inventory-eat style result. */
  eat(request: ReflexEatRequest): Promise<ReflexEatResult | null | undefined> | ReflexEatResult | null | undefined;
  /** Request respawn while dead. */
  respawn(): Promise<unknown>;
  /** Optional bed sleep attempt used by night safety (overworld only). */
  sleep?(request: ReflexSleepRequest): Promise<ReflexSleepResult | null | undefined> | ReflexSleepResult | null | undefined;
}

export interface ReflexNavigationResult {
  readonly ok?: unknown;
  readonly taskId?: unknown;
  readonly state?: unknown;
  readonly result?: {
    readonly traveledDistance?: unknown;
  } | null;
  readonly error?: {
    readonly reason?: unknown;
    readonly details?: {
      readonly reason?: unknown;
    } | null;
  } | null;
}

export interface ReflexMoveResult {
  readonly ok?: unknown;
  readonly reason?: unknown;
  readonly state?: unknown;
}

export interface ReflexMoveRequest {
  readonly forward?: number;
  readonly sprint?: boolean;
  readonly jump?: boolean;
  readonly durationMs?: number;
  readonly ticks?: number;
  readonly allowWater?: boolean;
  readonly yaw?: number;
  readonly pitch?: number;
  readonly emergencyEscape?: boolean;
}

export interface ReflexFleeNavRequest {
  readonly action: 'flee';
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly distance: number;
  readonly timeoutMs: number;
  readonly waitMs: number;
  readonly emergencyEscape?: boolean;
  readonly allowBreak: boolean;
  readonly allowPlace: boolean;
  readonly scaffoldMin: number;
  readonly scaffoldBudgetMs: number;
}

export interface ReflexSurfaceNavRequest {
  readonly action: 'surface';
  readonly radius: number;
  readonly timeoutMs: number;
  readonly waitMs: number;
}

export type ReflexNavActionRequest = ReflexFleeNavRequest | ReflexSurfaceNavRequest;

export interface ReflexGotoRequest {
  readonly x: number;
  readonly z: number;
  readonly y?: number;
  readonly range: number;
  readonly goal?: 'xz';
  readonly requiredY?: number;
  readonly verticalTolerance?: number;
  readonly timeoutMs: number;
  readonly waitMs: number;
  readonly allowBreak: boolean;
  readonly allowPlace: boolean;
  readonly allowParkour?: boolean;
  readonly allowSprint?: boolean;
  readonly maxFallHeight?: number;
  readonly progressive?: boolean;
  readonly progressiveStep?: number;
  readonly progressiveThreshold?: number;
  readonly hazardDetourRadius?: number;
  readonly scaffoldMin: number;
  readonly scaffoldBudgetMs: number;
}

export interface ReflexNavigationPort {
  navAction?(
    request: ReflexNavActionRequest,
  ): Promise<ReflexNavigationResult | null | undefined> | ReflexNavigationResult | null | undefined;
  goto?(request: ReflexGotoRequest): Promise<ReflexNavigationResult | null | undefined>;
  move?(request: ReflexMoveRequest): Promise<ReflexMoveResult | null | undefined> | ReflexMoveResult | null | undefined;
  /** Optional path probe used to detect blocked hazard-field escapes. */
  path?(request: { readonly taskId: unknown; readonly probe: true }): unknown;
  /** Optional current navigation task snapshot for escape-preservation checks. */
  activeTask?(): unknown;
  /** Optional check: true shortly after an explicit mc_stop so reflex yields briefly to follow-up mc_goto. */
  isRecentlyStopped?(windowMs?: number): boolean;
  stop?(request: { readonly taskId?: unknown; readonly cancelReason: string }): Promise<unknown>;
}

export interface ReflexHazardSensePort {
  findHazardNear(position: ReflexVec3): unknown;
  findHazardFieldNear(position: ReflexVec3, radius: number): unknown;
}

export interface ReflexCombatRequest {
  readonly entityId: unknown;
  readonly targetName: string;
  readonly kill: boolean;
  readonly maxHits: number;
  readonly timeoutMs: number;
  readonly autoEquip: true;
  readonly useShield: boolean;
  readonly autoFlee: true;
  readonly dangerHealth: number;
  readonly allowTerrainModification: false;
}

export interface ReflexCombatResult {
  readonly ok?: unknown;
  readonly hits?: unknown;
  readonly fled?: unknown;
  readonly killed?: unknown;
  readonly strategy?: unknown;
  readonly abortReason?: unknown;
  readonly error?: {
    readonly reason?: unknown;
  } | null;
}

export interface ReflexCombatPort {
  /** Delegate an actual melee engagement to the combat service/skill. */
  engage(request: ReflexCombatRequest): Promise<ReflexCombatResult | null | undefined> | ReflexCombatResult | null | undefined;
}

export interface ReflexPreemptionRequest {
  readonly reason: string;
  readonly priority: ThreatPriority;
  readonly preserveEscape: boolean;
  readonly preemptTasks: boolean;
  readonly source: 'reflex';
}

export type ReflexAdoptedTaskKind =
  | 'flee'
  | 'surface'
  | 'hazard_escape'
  | 'hazard_field_escape'
  | 'respawn_safety'
  | 'cover';

export interface ReflexTaskAdoption {
  readonly kind: ReflexAdoptedTaskKind;
  readonly result: ReflexNavigationResult;
  readonly taskId: unknown;
}

/** Task runtime / navigation preemption and adoption boundary. */
export interface ReflexInterruptPort {
  /** Ask the task runtime to pause/cancel non-escape work before a reflex acts. */
  preempt(request: ReflexPreemptionRequest): void | Promise<void>;
  /** Make a navigation task started by a reflex known to the task owner. */
  adoptTask?(adoption: ReflexTaskAdoption): void | Promise<void>;
}

export interface ReflexEntityPolicyPort {
  isEntityBlacklisted?(id: unknown): boolean;
  isKnownThreatName?(name: unknown): boolean;
  isKnownEntityHostile?(name: unknown): boolean;
  activeProvokedIds?(): ReadonlySet<unknown>;
  markAttackerProvoked?(attacker: unknown): void;
}

export interface ReflexThreatFeedPort {
  /** Subscribe to perception threat signals; returns an unsubscribe function. */
  subscribeThreats(listener: (signal: ThreatSignal) => void): () => void;
}

export interface ReflexSchedulerPort {
  /** Schedule a one-shot callback; returns a cancel function. */
  schedule(delayMs: number, callback: () => void): () => void;
}

export interface ReflexEventPort {
  record(event: ReflexEventRecord): void;
  emit?(type: string, data: Readonly<Record<string, unknown>>): void;
}

export interface ReflexIncidentPort {
  recentDeaths(query: {
    readonly withinMs: number;
    readonly limit: number;
  }): readonly unknown[] | Promise<readonly unknown[]>;
}

export interface ReflexPolicyOptions {
  readonly mode: string;
  readonly preset: string | null;
  readonly radius: number;
  readonly target: string | null;
  readonly threatDebounceMs: number;
  readonly threatMaxAgeMs: number;
  readonly threatMinPriority: ThreatPriority;
  readonly threatMinConfidence: number;
}

export interface ReflexEngineDeps {
  readonly clock: ClockPort;
  readonly logger?: LoggerPort;
  readonly state: ReflexStatePort;
  readonly actions: ReflexActionPort;
  readonly navigation?: ReflexNavigationPort;
  readonly hazards?: ReflexHazardSensePort;
  readonly combat?: ReflexCombatPort;
  readonly threats?: ReflexThreatFeedPort;
  readonly interrupts?: ReflexInterruptPort;
  readonly incidents?: ReflexIncidentPort;
  readonly entities?: ReflexEntityPolicyPort;
  readonly events?: ReflexEventPort;
  readonly scheduler?: ReflexSchedulerPort;
  readonly policy?: Partial<ReflexPolicyOptions>;
  readonly config?: Partial<ReflexConfig>;
}

export interface ReflexSnapshot {
  readonly config: ReflexConfig;
  readonly started: boolean;
  readonly defense: ReflexDefenseSummary;
  readonly safetyLock: DeathSafetyLockSummary;
  readonly lastDecision: ReflexDecision;
}
