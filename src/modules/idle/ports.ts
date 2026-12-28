/**
 * Explicit dependency contracts for the idle module.
 *
 * Every effectful capability (state/inventory/world reads, navigation,
 * acquisition, containers, rest, memory, waypoint, reflex, scripts/custom
 * tools, events, timers, clock, ids, persistence and perception context) is a
 * narrow port supplied by the composition root. The module never imports a
 * backend, runtime, Node built-in or platform global.
 */
import type { ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import type { SessionIdentity } from '../../ports/session.ts';
import type { MemoryScope } from '../memory/index.ts';
import type {
  IdleActivePlanSummary,
  IdleBehaviorId,
  IdleBehaviorSummary,
  IdleBlockView,
  IdleEntityView,
  IdleInventoryView,
  IdleJsonRecord,
  IdleLifecycleState,
  IdleOpportunity,
  IdlePlan,
  IdlePlanStoreDocument,
  IdleRuntimeConfig,
  IdleSavedPlanInfo,
  IdleSavedToolInfo,
  IdleState,
  IdleSummary,
  IdleVec3,
} from './types.ts';

/* -------------------------------------------------------------------------- */
/* Platform: timers, events, session                                          */
/* -------------------------------------------------------------------------- */

export interface IdleSchedulerPort {
  /** Schedules a one-shot callback; returns a cancel function. */
  schedule(delayMs: number, callback: () => void): () => void;
  /** Schedules a repeating callback; returns a cancel function. */
  every(intervalMs: number, callback: () => void): () => void;
}

export interface IdleEventPort {
  emit(type: string, data: Readonly<Record<string, unknown>>): void;
}

export interface IdleActiveTask {
  readonly taskId?: unknown;
  readonly state?: unknown;
  readonly goal?: unknown;
  readonly args?: unknown;
}

/** Session facts owned by the runtime: connection, active tasks and queues. */
export interface IdleSessionPort {
  isConnected(): boolean;
  hasOpenContainer?(): boolean;
  isScriptRunning?(): boolean;
  isQueueRunning?(): boolean;
  activeNavigationTask(): IdleActiveTask | null;
  activeDriverTask?(): IdleActiveTask | null;
}

/* -------------------------------------------------------------------------- */
/* World reads                                                                */
/* -------------------------------------------------------------------------- */

export interface IdleFindBlocksQuery {
  readonly blocks: readonly string[];
  readonly radius: number;
  readonly maxCount: number;
}

export interface IdleLookRequest {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly yaw?: number;
  readonly pitch?: number;
}

/**
 * Narrow world read surface. Results are raw (`unknown`) backend payloads and
 * are normalized by the pure guards in `state.ts`.
 */
export interface IdleWorldReadPort {
  readState(): unknown;
  observeEntities(radius: number): unknown;
  findBlocks(query: IdleFindBlocksQuery): unknown;
  blocksAt(positions: readonly IdleVec3[]): unknown;
  look?(request: IdleLookRequest): unknown;
}

/* -------------------------------------------------------------------------- */
/* Action ports                                                               */
/* -------------------------------------------------------------------------- */

export interface IdleGotoRequest {
  readonly x: number;
  readonly z: number;
  readonly y?: number;
  readonly goal?: 'xz';
  readonly range?: number;
  readonly requiredY?: number;
  readonly verticalTolerance?: number;
  readonly timeoutMs?: number;
  readonly stuckMs?: number;
  readonly waitMs?: number;
  readonly allowBreak?: boolean;
  readonly allowPlace?: boolean;
  readonly scaffoldMin?: number;
  readonly scaffoldBudgetMs?: number;
}

export interface IdleFarmRequest {
  readonly action: 'farm';
  readonly radius: number;
  readonly replant: boolean;
  readonly timeoutMs: number;
  readonly waitMs: number;
}

export interface IdleSurfaceRequest {
  readonly action: 'surface';
  readonly radius: number;
  readonly timeoutMs: number;
  readonly waitMs: number;
}

export type IdleNavActionRequest = IdleFarmRequest | IdleSurfaceRequest;

export interface IdleStopRequest {
  readonly taskId?: string;
  readonly cancelReason: string;
}

export interface IdleNavigationPort {
  goto(request: IdleGotoRequest): unknown;
  navAction?(request: IdleNavActionRequest): unknown;
  findHazardNear?(position: IdleVec3): unknown;
  stop?(request: IdleStopRequest): unknown;
}

export interface IdleEquipRequest {
  readonly item: string;
  readonly destination: string;
}

export interface IdleInventoryPort {
  snapshot(): unknown;
  equip?(request: IdleEquipRequest): unknown;
}

export interface IdleMineRequest {
  readonly blocks: readonly string[];
  readonly count: number;
  readonly radius: number;
  readonly legitMine: boolean;
  readonly timeoutMs: number;
  readonly waitMs: number;
  readonly collect: boolean;
}

export interface IdleAcquisitionPort {
  mine(request: IdleMineRequest): unknown;
  cancelActive?(reason?: string): unknown;
}

export interface IdleContainerScanRequest {
  readonly radius: number;
  readonly maxCount: number;
}

export interface IdleContainerInspectRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly timeoutMs: number;
}

/** Container scan/inspect (container memory index write happens inside the port). */
export interface IdleContainerPort {
  scan(request: IdleContainerScanRequest): unknown;
  inspect(request: IdleContainerInspectRequest): unknown;
}

export interface IdleFurnaceCollectRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface IdleFurnacePort {
  collect(request: IdleFurnaceCollectRequest): unknown;
}

export interface IdleSleepRequest {
  readonly radius: number;
}

export interface IdleRestPort {
  sleep(request: IdleSleepRequest): unknown;
}

/* -------------------------------------------------------------------------- */
/* Waypoints, knowledge, scripts and custom tools                             */
/* -------------------------------------------------------------------------- */

export interface IdleWaypoint {
  readonly name?: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly dimension?: string | null;
}

export interface IdleWaypointSetRequest {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly note?: string;
}

export interface IdleWaypointPort {
  get(name: string): unknown;
  setHome?(request: IdleWaypointSetRequest): unknown;
  validate?(waypoint: IdleWaypoint): unknown;
}

export interface IdleHazardOptions {
  readonly includeWater?: boolean;
  readonly includeTnt?: boolean;
}

export interface IdleSolidOptions {
  readonly allowHazards?: boolean;
}

/** Knowledge/capability boundary (equipment scoring, food, block taxonomy). */
export interface IdleKnowledgePort {
  normalizeItemName(name: unknown): string;
  scoreEquipmentItem(itemName: unknown, category: string): number;
  foodScore(itemName: unknown): number;
  isHostileEntityName(name: unknown): boolean;
  isHazardBlockName(blockOrName: unknown, options?: IdleHazardOptions): boolean;
  isReplaceableBlock(blockOrName: unknown): boolean;
  isOpenableBlock(blockOrName: unknown): boolean;
  isSolidSupportBlock(blockOrName: unknown, options?: IdleSolidOptions): boolean;
  isStructuralMaterialSuitable(name: unknown): boolean;
}

export interface IdleScriptValidation {
  readonly ok: boolean;
  readonly message?: string;
}

export interface IdleScriptValidatorPort {
  /** Optional inline-script syntax preflight (the legacy module used node:vm). */
  validate(code: string): IdleScriptValidation;
}

export interface IdleScriptRunRequest {
  readonly code: string;
  readonly params: Readonly<IdleJsonRecord>;
  readonly timeoutMs: number;
  readonly maxCalls: number;
}

export interface IdleStepsRunRequest {
  readonly steps: readonly unknown[];
  readonly timeoutMs: number;
}

export interface IdleCustomToolRunRequest {
  readonly name: string;
  readonly args: Readonly<IdleJsonRecord>;
}

export interface IdleScriptPort {
  runScript?(request: IdleScriptRunRequest): unknown;
  runSteps?(request: IdleStepsRunRequest): unknown;
  runCustomTool?(request: IdleCustomToolRunRequest): unknown;
  cancelActive?(reason: string): void | Promise<void>;
}

export interface IdleCustomToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly kind: 'script' | 'sequence';
  readonly code?: string;
  readonly steps?: readonly unknown[];
  readonly timeoutMs: number;
  readonly maxCalls: number;
  readonly tags: readonly string[];
}

export interface IdleCustomToolPort {
  list(): Promise<readonly IdleSavedToolInfo[]> | readonly IdleSavedToolInfo[];
  upsert(tool: IdleCustomToolDefinition): unknown;
}

/* -------------------------------------------------------------------------- */
/* Memory and perception context                                              */
/* -------------------------------------------------------------------------- */

export interface IdleStructureQuery {
  readonly scope: MemoryScope;
  readonly limit: number;
}

export interface IdleWorldMemoryPort {
  findStructures(query: IdleStructureQuery): Promise<readonly unknown[]> | readonly unknown[];
  findPlacements?(query: IdleStructureQuery): Promise<readonly unknown[]> | readonly unknown[];
}

export interface IdleChestCountQuery {
  readonly scope: MemoryScope;
  readonly radius?: number | null;
}

export interface IdleChestMemoryPort {
  countNearby(query: IdleChestCountQuery): Promise<number | null> | number | null;
}

export interface IdleOwnerContext {
  readonly name: string;
  readonly online?: boolean;
  readonly position?: IdleVec3 | null;
}

export interface IdleHotspot {
  readonly kind: string;
  readonly label?: string | null;
  readonly position?: IdleVec3 | null;
  readonly affiliation?: string | null;
}

export interface IdleThreatRef {
  readonly target?: string | null;
  readonly priority?: string | null;
  readonly distance?: number | null;
}

/** Owner/perception context (owner identity, hotspots, threat summaries). */
export interface IdlePerceptionPort {
  owner?(): Promise<IdleOwnerContext | null> | IdleOwnerContext | null;
  hotspots?(): Promise<readonly IdleHotspot[]> | readonly IdleHotspot[];
  threats?(): Promise<readonly IdleThreatRef[]> | readonly IdleThreatRef[];
}

/* -------------------------------------------------------------------------- */
/* Reflex collaboration (Layer A lives in the reflex module)                  */
/* -------------------------------------------------------------------------- */

export interface IdleReflexOptions {
  readonly reflexOnly?: boolean;
}

export interface IdleReflexDefenseOptions extends IdleReflexOptions {
  readonly followPlayer?: boolean;
  readonly ownerName?: string | null;
}

export interface IdleReflexNightOptions {
  readonly ownerName?: string | null;
  readonly ignoreOwnerOnline?: boolean;
}

export interface IdleReflexCycleOptions {
  readonly reflexOnly?: boolean;
  readonly includeNightSafety?: boolean;
  readonly followPlayer?: boolean;
}

/**
 * Narrow facade over `ReflexEngine` (see `createIdleReflexAdapter`). The
 * controller never copies reflex rules: it only asks whether a reflex group
 * handled the tick or whether the death safety lock is active.
 */
export interface IdleReflexPort {
  isEnabled(): boolean;
  isSafetyLocked(): boolean;
  isDefenseActive(): boolean;
  safetyLockSummary(): unknown;
  summary(): unknown;
  configure(patch: unknown): unknown;
  runCycle?(options?: IdleReflexCycleOptions): Promise<boolean>;
  runVitals(): Promise<'none' | 'handled' | 'safety_lock'>;
  runHazard(options?: IdleReflexOptions): Promise<boolean>;
  runAutoEat(options?: IdleReflexOptions): Promise<boolean>;
  runSelfDefense(options?: IdleReflexDefenseOptions): Promise<boolean>;
  runNightSafety(options?: IdleReflexNightOptions): Promise<boolean>;
  refreshDeathSafetyLock?(): unknown;
  tryRespawnSafety?(): Promise<boolean> | boolean;
  noteUnderAttack?(data: unknown): unknown;
  clearDefense?(reason?: string): void;
  resetDefenseState?(): void;
  pruneTransientMaps?(): void;
  resetAutoEatState?(): void;
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                */
/* -------------------------------------------------------------------------- */

export interface IdlePlanRepositoryPort {
  loadDocument(): unknown;
  saveDocument(document: IdlePlanStoreDocument): Promise<void> | void;
}

/* -------------------------------------------------------------------------- */
/* Behavior context                                                           */
/* -------------------------------------------------------------------------- */

export interface IdleBehaviorHost {
  readonly config: Readonly<IdleRuntimeConfig>;
  readonly planSource: IdlePlan['source'] | null;
  isStale(epoch: number, options?: { readonly allowWhenDisabled?: boolean }): boolean;
  onCooldown(activity: string, cooldownMs: number): boolean;
  markActivity(activity: string): void;
  record(action: string, data?: Readonly<Record<string, unknown>>): void;
  adoptTask(result: unknown, epoch: number): Promise<string | null>;
  isEntityBlacklisted(id: unknown): boolean;
  blacklistEntity(id: unknown, durationMs?: number): void;
  registerDropAttempt(id: unknown, nowMs: number): number;
  isPosOnCooldown(pos: IdleVec3): boolean;
  markPosCooldown(pos: IdleVec3, durationMs?: number): void;
  nextExploreSector(): number;
  random(): number;
  nowMs(): number;
  runExclusiveScript<T>(run: () => Promise<T>): Promise<T>;
}

export interface IdleBehaviorPorts {
  readonly clock: ClockPort;
  readonly knowledge: IdleKnowledgePort;
  readonly world: IdleWorldReadPort;
  readonly navigation: IdleNavigationPort;
  readonly inventory: IdleInventoryPort;
  readonly memoryScope: MemoryScope;
  readonly reflex?: IdleReflexPort;
  readonly acquisition?: IdleAcquisitionPort;
  readonly containers?: IdleContainerPort;
  readonly rest?: IdleRestPort;
  readonly furnaces?: IdleFurnacePort;
  readonly worldMemory?: IdleWorldMemoryPort;
  readonly scripts?: IdleScriptPort;
}

export interface IdleBehaviorContext {
  readonly host: IdleBehaviorHost;
  readonly ports: IdleBehaviorPorts;
  readonly state: IdleState;
  readonly anchor: IdleVec3 | null;
  readonly dim: string;
  readonly epoch: number;
  getEntities(radius: number): Promise<readonly IdleEntityView[]>;
  getInventory(): Promise<IdleInventoryView | null>;
  getBlocks(positions: readonly IdleVec3[]): Promise<readonly (IdleBlockView | null)[]>;
}

/* -------------------------------------------------------------------------- */
/* Context digest                                                             */
/* -------------------------------------------------------------------------- */

export type IdleSummaryView = Pick<
  IdleSummary,
  'enabled' | 'active' | 'preset' | 'lifecycleState' | 'reflexes' | 'plan'
>;

export interface IdleContextDeps {
  readonly clock: ClockPort;
  readonly knowledge: IdleKnowledgePort;
  readonly world: IdleWorldReadPort;
  readonly inventory: IdleInventoryPort;
  readonly scope: MemoryScope;
  readonly worldMemory?: IdleWorldMemoryPort;
  readonly chestMemory?: IdleChestMemoryPort;
  readonly perception?: IdlePerceptionPort;
}

export interface IdleContextDigestOptions {
  readonly reason?: string | null;
  readonly availableBehaviors?: readonly IdleBehaviorSummary[];
  readonly idleSummary?: IdleSummaryView | null;
  readonly currentPlan?: IdleActivePlanSummary | null;
  readonly savedPlans?: readonly IdleSavedPlanInfo[];
  readonly savedIdleTools?: readonly IdleSavedToolInfo[];
  readonly homeWaypoint?: string | null;
}

/* -------------------------------------------------------------------------- */
/* Controller deps                                                            */
/* -------------------------------------------------------------------------- */

export interface IdleControllerDeps {
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly scheduler: IdleSchedulerPort;
  readonly session: IdleSessionPort;
  readonly world: IdleWorldReadPort;
  readonly inventory: IdleInventoryPort;
  readonly navigation: IdleNavigationPort;
  readonly identity?: SessionIdentity;
  readonly logger?: LoggerPort;
  readonly events?: IdleEventPort;
  readonly reflex?: IdleReflexPort;
  readonly acquisition?: IdleAcquisitionPort;
  readonly containers?: IdleContainerPort;
  readonly rest?: IdleRestPort;
  readonly furnaces?: IdleFurnacePort;
  readonly scripts?: IdleScriptPort;
  readonly tools?: IdleCustomToolPort;
  readonly waypoints?: IdleWaypointPort;
  readonly knowledge?: IdleKnowledgePort;
  readonly worldMemory?: IdleWorldMemoryPort;
  readonly chestMemory?: IdleChestMemoryPort;
  readonly perception?: IdlePerceptionPort;
  readonly planRepository?: IdlePlanRepositoryPort;
  readonly scriptValidator?: IdleScriptValidatorPort;
  readonly random?: () => number;
  /** Optional capability probe used when listing presets. */
  readonly capabilities?: { hasBehavior(behavior: IdleBehaviorId): boolean };
  /** Worker-facing callback for replan opportunities (`idle_opportunity`). */
  readonly onOpportunity?: (opportunity: IdleOpportunity) => void;
}

/** Re-exported for adapters that need the public summary shape. */
export type { IdleLifecycleState, IdleSavedToolInfo };
