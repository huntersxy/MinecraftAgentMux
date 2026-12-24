/**
 * Plain data contracts of the idle module (Layer B ambient autonomy).
 *
 * Everything here is structural, JSON-serializable domain data. Effectful
 * capabilities (I/O, timers, navigation, memory, reflex, events) cross the
 * module boundary only through `ports.ts`.
 */

export type IdleJsonRecord = Record<string, unknown>;

export type IdleMode = 'off' | 'follow' | 'guard' | 'wander' | 'free';

export type IdleBehaviorId =
  | 'self_defense'
  | 'night_safety'
  | 'follow_player'
  | 'auto_sleep'
  | 'collect_drops'
  | 'collect_furnace'
  | 'tend_farm'
  | 'inspect_chest'
  | 'gather_nearby'
  | 'explore'
  | 'wander'
  | 'look_around'
  | 'script'
  | 'custom_tool';

export type IdleBehaviorCategory = 'reactive' | 'chore' | 'ambient';

export type IdlePlanSource = 'preset' | 'worker' | 'custom';

export type IdleAnchorType = 'home' | 'current' | 'home_or_current' | 'player' | 'position';

/** Result of one Layer A reflex group run requested by the idle controller. */
export type IdleReflexOutcome = 'none' | 'handled' | 'safety_lock';

export interface IdleVec3 {
  x: number;
  y: number;
  z: number;
}

export interface IdleVec2 {
  x: number;
  z: number;
}

/* -------------------------------------------------------------------------- */
/* IdlePlan                                                                   */
/* -------------------------------------------------------------------------- */

export interface IdlePlanAnchor {
  readonly type: IdleAnchorType;
  readonly homeWaypoint: string | null;
  readonly target: string | null;
  readonly radius: number | null;
  readonly preferSurface: boolean | null;
  readonly position: IdleVec3 | null;
}

export interface IdlePlanActivity {
  behavior: IdleBehaviorId;
  weight: number;
  cooldownMs?: number;
  params: IdleJsonRecord;
}

export interface IdleReplanRules {
  readonly inventoryFreeSlotsLte: number;
  readonly maxDurationMs: number;
  readonly maxNoopTicks: number;
}

export interface IdlePlan {
  readonly id: string;
  name?: string;
  readonly source: IdlePlanSource;
  readonly summary: string;
  readonly createdAt: string;
  readonly anchor: IdlePlanAnchor;
  readonly activities: IdlePlanActivity[];
  readonly replanWhen: IdleReplanRules;
}

export interface IdlePlanActivitySummary {
  readonly behavior: IdleBehaviorId;
  readonly weight: number;
  readonly cooldownMs?: number;
  readonly params?: Readonly<IdleJsonRecord>;
}

export interface IdleActivePlanSummary {
  readonly id: string;
  readonly name?: string;
  readonly source: IdlePlanSource;
  readonly summary: string;
  readonly createdAt: string;
  readonly ageMs: number;
  readonly activities: readonly IdlePlanActivitySummary[];
  readonly anchor: IdlePlanAnchor;
  readonly replanWhen: IdleReplanRules;
}

/** Persisted plan record kept by `IdlePlanStore` (raw JSON-safe map). */
export type IdlePlanRecord = IdleJsonRecord & {
  readonly name: string;
  readonly id: string;
  readonly updatedAt: string;
};

export interface IdleSavedPlanInfo {
  readonly name: string;
  readonly id: string;
  readonly summary: string;
  readonly activities: readonly string[];
  readonly updatedAt: string;
  readonly active: boolean;
}

export interface IdlePlanStoreDocument {
  readonly version: number;
  readonly updatedAt: string;
  readonly lastActiveName: string | null;
  readonly plans: readonly IdleJsonRecord[];
}

/* -------------------------------------------------------------------------- */
/* Presets / behaviors                                                        */
/* -------------------------------------------------------------------------- */

export interface IdlePresetConfig {
  readonly mode: IdleMode;
  readonly radius: number;
  readonly intervalMs: number;
  readonly actionCooldownMs: number;
  readonly idleDelayMs: number;
  readonly autoEat: boolean;
  readonly autoRespawn: boolean;
  readonly autoEquip: boolean;
  readonly autoSleep: boolean;
  readonly preferSurface: boolean;
  readonly activities: readonly IdleBehaviorId[];
  readonly stopDistance?: number;
}

export interface IdlePreset {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly config: IdlePresetConfig;
}

/** Optional capability probe (tools/knowledge availability) for preset listing. */
export interface IdleCapabilityPort {
  hasBehavior(behavior: IdleBehaviorId): boolean;
}

export interface IdlePresetSummary {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly mode: IdleMode;
  readonly radius: number;
  readonly activities: readonly IdleBehaviorId[];
  readonly autoEat: boolean;
  readonly autoRespawn: boolean;
  readonly autoEquip: boolean;
  readonly autoSleep: boolean;
  readonly preferSurface: boolean;
  readonly available: boolean;
  readonly unavailableActivities: readonly IdleBehaviorId[];
}

export interface IdleBehaviorSummary {
  readonly id: IdleBehaviorId;
  readonly category: IdleBehaviorCategory;
  readonly description: string;
  readonly defaultWeight: number;
  readonly defaultCooldownMs: number;
}

/* -------------------------------------------------------------------------- */
/* Normalized runtime views (parsed from untyped backend data)                */
/* -------------------------------------------------------------------------- */

export interface IdleState {
  readonly connected: boolean;
  readonly inWorld: boolean;
  readonly dead: boolean;
  readonly sleeping: boolean;
  readonly inWater: boolean;
  readonly username: string;
  readonly position: IdleVec3 | null;
  readonly blockPosition: IdleVec3 | null;
  readonly health: number;
  readonly food: number;
  readonly oxygen: number;
  readonly dimension: string;
  readonly gameMode: string;
  readonly isDay: boolean | null;
  readonly isRaining: boolean;
  readonly thundering: boolean;
  readonly players: readonly string[];
}

export interface IdleItemView {
  readonly name: string;
  readonly count: number;
}

export interface IdleInventoryView {
  readonly items: readonly IdleItemView[];
  readonly armor: readonly IdleItemView[];
  readonly offHand: IdleItemView | null;
  readonly counts: Readonly<Record<string, number>>;
  readonly emptySlots: number | null;
}

export interface IdleEntityView {
  readonly id: unknown;
  readonly name: string;
  readonly username: string;
  readonly type: string;
  readonly player: boolean;
  readonly position: IdleVec3 | null;
  readonly distance: number | null;
  readonly itemName: string | null;
  readonly lineOfSight: boolean;
}

export interface IdleBlockView {
  readonly name: string;
  readonly isAir: boolean;
  readonly solid: boolean;
  readonly boundingBox: string | null;
  readonly x: number | null;
  readonly y: number | null;
  readonly z: number | null;
}

/* -------------------------------------------------------------------------- */
/* Controller configuration / status                                          */
/* -------------------------------------------------------------------------- */

export interface IdleRuntimeConfig {
  enabled: boolean;
  preset: string | null;
  mode: IdleMode;
  target: string | null;
  homeWaypoint: string | null;
  anchorPos: IdleVec3 | null;
  stopDistance: number;
  radius: number;
  autoEat: boolean;
  autoRespawn: boolean;
  autoEquip: boolean;
  autoSleep: boolean;
  preferSurface: boolean;
  intervalMs: number;
  actionCooldownMs: number;
  idleDelayMs: number;
  gatherBlocks: string[];
  activities: IdleBehaviorId[];
}

export interface IdleSavedConfig {
  readonly preset: string | null;
  readonly mode: IdleMode;
  readonly target: string | null;
  readonly homeWaypoint: string | null;
  readonly stopDistance: number;
  readonly radius: number;
  readonly autoEat: boolean;
  readonly autoRespawn: boolean;
  readonly autoEquip: boolean;
  readonly autoSleep: boolean;
  readonly preferSurface: boolean;
  readonly intervalMs: number;
  readonly actionCooldownMs: number;
  readonly idleDelayMs: number;
  readonly gatherBlocks: readonly string[];
  readonly activities: readonly IdleBehaviorId[];
  readonly plan: IdlePlan | null;
}

export type IdleBusyReason =
  | 'disconnected'
  | 'explicit_command'
  | 'script_running'
  | 'queue_running'
  | 'idle_task_running'
  | 'nav_active'
  | 'container_open'
  | 'cooldown';

export type IdleStatusState =
  | 'off'
  | 'disabled'
  | 'watching'
  | 'running_task'
  | 'paused_busy'
  | 'safety_lock';

export type IdleLifecycleState = 'active' | 'standby' | 'disabled' | 'reflex_override';

export interface IdleActionEntry {
  readonly at: string;
  readonly action: string;
  readonly [key: string]: unknown;
}

export interface IdleSummary {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly state: IdleStatusState;
  readonly lifecycleState: IdleLifecycleState;
  readonly preset: string | null;
  readonly mode: IdleMode;
  readonly homeWaypoint: string | null;
  readonly busy: boolean;
  readonly busyReason: IdleBusyReason | null;
  readonly activeIdleTaskId: string | null;
  readonly safetyLock: unknown;
  readonly reflexes: unknown;
  readonly plan: IdleActivePlanSummary | null;
  readonly hasSavedConfig: boolean;
  readonly lastAction: IdleActionEntry | null;
}

/** Worker-facing signal that ambient idle work needs attention (replan etc.). */
export interface IdleOpportunity {
  readonly kind: 'idle_opportunity';
  readonly reason: string;
  readonly replanReason?: string;
  readonly planId?: string | null;
  readonly summary?: string;
  readonly at: string;
  readonly detail?: Readonly<IdleJsonRecord>;
}

/* -------------------------------------------------------------------------- */
/* Context digest                                                             */
/* -------------------------------------------------------------------------- */

export interface IdleContextVitalsDigest {
  readonly inWorld: boolean;
  readonly position: IdleVec3 | null;
  readonly dimension: string | null;
  readonly gameMode: string | null;
  readonly health: number | null;
  readonly food: number | null;
  readonly isDay: boolean | null;
  readonly raining: boolean;
  readonly thundering: boolean;
}

export interface IdleContextInventoryDigest {
  readonly emptySlots: number | null;
  readonly bestPickaxe: string | null;
  readonly bestWeapon: string | null;
  readonly armorPieces: number;
  readonly foodCount: number;
  readonly topItems: readonly string[];
}

export interface IdleContextFacility {
  readonly kind: string;
  readonly origin: IdleVec3 | null;
}

export interface IdleContextWorldFacilitiesDigest {
  readonly hasHomeWaypoint: boolean;
  readonly homeWaypoint: string | null;
  readonly hasFarm: boolean;
  readonly hasShelter: boolean;
  readonly hasAnimalPen: boolean;
  readonly facilities: readonly IdleContextFacility[];
  readonly stations: Readonly<Record<string, number>>;
  readonly indexedChests: number | null;
}

export interface IdleContextPlayersDigest {
  readonly online: readonly string[];
  readonly owner: string | null;
  readonly ownerOnline: boolean;
}

export interface IdleContextHotspot {
  readonly kind: string;
  readonly label: string | null;
  readonly position: IdleVec3 | null;
  readonly affiliation: string | null;
}

export interface IdleContextThreat {
  readonly target: string | null;
  readonly priority: string | null;
  readonly distance: number | null;
}

export interface IdleContextPerceptionDigest {
  readonly hotspots: readonly IdleContextHotspot[];
  readonly threats: readonly IdleContextThreat[];
  readonly ownerPosition: IdleVec3 | null;
}

export interface IdleContextIdleDigest {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly preset: string | null;
  readonly lifecycleState: IdleLifecycleState;
  readonly reflexes: unknown;
  readonly currentPlan: IdleActivePlanSummary | null;
}

export interface IdleSavedToolInfo {
  readonly name: string;
  readonly title: string;
  readonly kind: string;
  readonly tags: readonly string[];
}

export interface IdleContextDigest {
  readonly generatedAt: string;
  readonly reason: string | null;
  readonly vitals: IdleContextVitalsDigest | null;
  readonly inventory: IdleContextInventoryDigest;
  readonly worldFacilities: IdleContextWorldFacilitiesDigest;
  readonly players: IdleContextPlayersDigest;
  readonly perception: IdleContextPerceptionDigest;
  readonly idle: IdleContextIdleDigest | null;
  readonly savedPlans: readonly IdleSavedPlanInfo[];
  readonly savedIdleTools: readonly IdleSavedToolInfo[];
  readonly availableBehaviors: readonly IdleBehaviorSummary[];
}

export interface IdleMemoryScopeLike {
  readonly serverKey?: string;
  readonly dimension?: string;
  readonly worldId?: string;
}

export type IdleMemoryScope = IdleMemoryScopeLike;
