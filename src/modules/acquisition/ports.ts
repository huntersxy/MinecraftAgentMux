/**
 * Explicit dependency contracts of the acquisition execution layer.
 *
 * Every effect (backend reads/menu actions, container withdrawals, workstation
 * approach/placement, memory, waiting, events and optional learning) is
 * injected. Port methods receive the per-call `ActionContext` for
 * cancellation, deadline and session scope. Dynamic backend payloads are
 * returned as `unknown` and validated by runtime guards in the services.
 */
import type { ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import type { ActionContext } from '../../ports/session.ts';
import type { CraftContextBlock, CraftContextScope } from './craft-context.ts';
import type { ObtainStep } from './obtain-planner.ts';
import type { ContainerEntry, CountMap, Vec3 } from './types.ts';

/* ------------------------------ world access ----------------------------- */

export interface BlockFindQuery {
  readonly blocks: readonly string[];
  readonly radius: number;
  readonly maxCount: number;
}

export interface BlocksAtQuery {
  readonly positions: readonly Vec3[];
}

/**
 * Session-bound world/inventory reads shared by crafting, obtaining and
 * smelting. `blocksAt` and `closeContainer` are required by the smelting port
 * and optional for callers that never need them.
 */
export interface AcquisitionWorldPort {
  inventory(ctx: ActionContext): Promise<unknown>;
  recipes(input: { readonly item: string }, ctx: ActionContext): Promise<unknown>;
  findBlocks(input: BlockFindQuery, ctx: ActionContext): Promise<unknown>;
  blocksAt?(input: BlocksAtQuery, ctx: ActionContext): Promise<unknown>;
  closeContainer?(ctx: ActionContext): Promise<unknown>;
}

/* -------------------------------- crafting -------------------------------- */

export interface CraftAtMenuRequest {
  readonly item: string;
  readonly count: number;
  readonly tablePos: Vec3 | null;
  readonly recipeId: string | null;
  readonly expectedResultCount?: number | undefined;
  readonly preferredIngredients?: readonly string[] | undefined;
}

export interface CraftUseBlockRequest {
  readonly action: 'use_block';
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface CraftUseItemRequest {
  readonly action: 'use_item';
  readonly holdTicks?: number | undefined;
  readonly offhand?: boolean | undefined;
}

export interface CraftDropItemRequest {
  readonly action: 'drop_item';
  readonly all?: boolean | undefined;
  readonly count?: number | undefined;
}

/**
 * Craft execution backend port. Required methods mirror legacy craft:
 * inventory/recipe/block snapshots and `craftAtMenu`; the remaining methods
 * expose optional backend capabilities used by manual workstation menus or
 * adjacent item actions without importing any backend object.
 */
export interface CraftBackendPort extends AcquisitionWorldPort {
  craftAtMenu(request: CraftAtMenuRequest, ctx: ActionContext): Promise<unknown>;
  state?(ctx: ActionContext): Promise<unknown>;
  observe?(ctx: ActionContext): Promise<unknown>;
  equip?(item: string, ctx: ActionContext): Promise<unknown>;
  interact?(request: CraftUseBlockRequest, ctx: ActionContext): Promise<unknown>;
  useItem?(request: CraftUseItemRequest, ctx: ActionContext): Promise<unknown>;
  dropItem?(request: CraftDropItemRequest, ctx: ActionContext): Promise<unknown>;
  stackSize?(item: string, ctx: ActionContext): Promise<unknown> | number;
  readonly requiresManualWorkstationMenu?: boolean | undefined;
}

/* -------------------------------- smelting -------------------------------- */

export interface SmeltOpenContainerOptions {
  readonly block?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface SmeltMoveToSlotRequest {
  readonly slot: 0 | 1;
  readonly item: string;
  readonly count: number;
}

export interface SmeltTakeOutputRequest {
  readonly slot: 2;
  readonly item?: string | undefined;
}

/**
 * Smelting backend port: world scans, opening/closing the furnace menu,
 * reading its slots, moving input/fuel into the menu and taking the output.
 * Menu movement is intentionally expressed as verified slot moves so the
 * service never needs a backend/bot reference.
 */
export interface SmeltBackendPort extends AcquisitionWorldPort {
  blocksAt(input: BlocksAtQuery, ctx: ActionContext): Promise<unknown>;
  closeContainer(ctx: ActionContext): Promise<unknown>;
  openContainerAt(pos: Vec3, options: SmeltOpenContainerOptions, ctx: ActionContext): Promise<unknown>;
  container(ctx: ActionContext): Promise<unknown>;
  moveToSlot(request: SmeltMoveToSlotRequest, ctx: ActionContext): Promise<unknown>;
  takeOutput(request: SmeltTakeOutputRequest, ctx: ActionContext): Promise<unknown>;
  state?(ctx: ActionContext): Promise<unknown>;
}

/* ------------------------------- harvesting ------------------------------- */

/** Mining/collection execution port used for legacy `mine` obtain steps. */
export interface MiningPort {
  mine(args: Readonly<Record<string, unknown>>, ctx: ActionContext): Promise<unknown>;
}

/* ------------------------------ memory scope ------------------------------ */

export interface MemoryGetQuery extends CraftContextScope {
  readonly pos: Vec3;
}

export interface MemoryNearbyQuery extends CraftContextScope {
  readonly origin: Vec3;
  readonly radius: number;
}

export interface MemoryRemoveQuery extends CraftContextScope {
  readonly pos: Vec3;
}

export interface MemoryPlacementQuery {
  readonly scope: CraftContextScope;
  readonly names: readonly string[];
  readonly near: Vec3;
  readonly maxDistance: number;
}

export interface MemoryForgetPlacementQuery {
  readonly scope: CraftContextScope;
  readonly pos: Vec3;
  readonly blockName?: string | undefined;
}

export interface MemoryRecordItem {
  readonly slot?: number | undefined;
  readonly name: string;
  readonly count: number;
  readonly displayName?: string | undefined;
}

export interface MemoryRecordInput extends CraftContextScope {
  readonly pos: Vec3;
  readonly block: string;
  readonly title?: string | null | undefined;
  readonly items: readonly MemoryRecordItem[];
}

/**
 * Chest/container memory plus remembered workstation placements. The
 * composition root may adapt async memory services behind this synchronous
 * read contract (the existing craft-context planner consumes snapshots).
 */
export interface MemoryPort {
  get(query: MemoryGetQuery, ctx: ActionContext): unknown;
  listNearby(query: MemoryNearbyQuery, ctx: ActionContext): readonly ContainerEntry[];
  remove?(query: MemoryRemoveQuery, ctx: ActionContext): unknown;
  findPlacements?(
    query: MemoryPlacementQuery,
    ctx: ActionContext,
  ): readonly CraftContextBlock[] | null | undefined;
  forgetPlacementAt?(query: MemoryForgetPlacementQuery, ctx: ActionContext): void;
  record?(input: MemoryRecordInput, ctx: ActionContext): unknown;
}

/* --------------------------- containers & chests -------------------------- */

export interface WithdrawItem {
  readonly item: string;
  readonly count: number;
}

export interface WithdrawRequest {
  readonly pos: Vec3;
  readonly items: readonly WithdrawItem[];
}

/** Withdraw requested items from a container at a known position. */
export interface ContainerWithdrawPort {
  withdraw(request: WithdrawRequest, ctx: ActionContext): Promise<unknown>;
}

export interface OpenContainerRequest {
  readonly pos: Vec3;
  readonly block?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Open (and optionally index) a container while gathering craft context. */
export interface OpenContainerPort {
  openContainerAt(request: OpenContainerRequest, ctx: ActionContext): Promise<unknown>;
}

export interface DropCollectRequest {
  readonly radius: number;
  readonly max: number;
  readonly item?: string | undefined;
}

/** Collect nearby dropped item entities (legacy inventory collect action). */
export interface DropCollectorPort {
  collectDropped(request: DropCollectRequest, ctx: ActionContext): Promise<unknown>;
}

/* ------------------------------ workstations ------------------------------ */

export interface WorkstationApproachOptions {
  readonly reach: number;
  readonly allowPlace?: boolean | undefined;
  readonly scaffoldMin?: number | undefined;
  readonly scaffoldBudgetMs?: number | undefined;
}

/**
 * Workstation placement and optional approach/retry hooks. The composition
 * root can wire `placeWorkstation` from the building module and
 * `approachBlock`/`withLineOfSightRetry` from the navigation module.
 */
export interface WorkstationPort {
  placeNearby(name: string, ctx: ActionContext): Promise<unknown>;
  approachBlock?(
    pos: Vec3,
    options: WorkstationApproachOptions,
    ctx: ActionContext,
  ): Promise<unknown>;
  withLineOfSightRetry?<T>(
    pos: Vec3,
    interact: () => Promise<T>,
    ctx: ActionContext,
  ): Promise<T>;
}

/* -------------------------- obtain step execution ------------------------- */

/**
 * Queue/step execution port for `obtain`: when supplied, every interpolated
 * plan step is handed to it instead of the built-in craft/smelt/
 * mine/container/wait dispatcher.
 */
export interface ObtainPort {
  executeStep(step: ObtainStep, ctx: ActionContext): Promise<unknown>;
}

export interface ObtainCraftPort {
  craft(args: unknown, ctx: ActionContext): Promise<unknown>;
}

export interface ObtainSmeltPort {
  smelt(args: unknown, ctx: ActionContext): Promise<unknown>;
}

/** Smelt start hook used by craft's `smelt` strategy. */
export interface CraftSmeltRequest {
  readonly item: string;
  readonly input?: string | undefined;
  readonly count: number;
  readonly fuel?: string | undefined;
  readonly fuelCount?: number | undefined;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface CraftSmeltPort {
  start(request: CraftSmeltRequest, ctx: ActionContext): Promise<unknown>;
}

/* ----------------------------- platform hooks ----------------------------- */

export interface WaitPort {
  sleep(ms: number): Promise<void>;
}

export interface AcquisitionEvent {
  readonly type: 'craft_progress' | 'obtain_progress' | 'smelt_progress';
  readonly data: Readonly<Record<string, unknown>>;
}

export interface AcquisitionEventPort {
  emit(event: AcquisitionEvent, ctx: ActionContext): void;
}

export interface LearningChooseInput {
  readonly scope: CraftContextScope;
  readonly skill: 'craft' | 'obtain';
  readonly item: string;
  readonly options: readonly string[];
}

export interface LearningBeginInput {
  readonly scope: CraftContextScope;
  readonly skill: 'craft' | 'obtain' | 'smelt';
  readonly item: string;
  readonly strategy: string;
  readonly backendName?: string | undefined;
  readonly decision?: unknown;
}

export interface LearningAttemptPort {
  finish(outcome: string, facts?: Readonly<Record<string, unknown>>): unknown;
}

/**
 * Optional learning callbacks (legacy TaskLearning integration). They are
 * declared here so the composition root can inject the memory module later;
 * the default execution services do not require them.
 */
export interface AcquisitionLearningPort {
  choose?(input: LearningChooseInput): unknown;
  begin?(input: LearningBeginInput): unknown;
}

/* --------------------------------- bundles -------------------------------- */

export interface CraftDeps {
  readonly backend: CraftBackendPort;
  readonly clock: ClockPort;
  readonly ids?: IdPort | undefined;
  readonly logger?: LoggerPort | undefined;
  readonly memory?: MemoryPort | undefined;
  readonly openContainer?: OpenContainerPort | undefined;
  readonly container?: ContainerWithdrawPort | undefined;
  readonly workstations?: WorkstationPort | undefined;
  readonly smelt?: CraftSmeltPort | undefined;
  readonly wait?: WaitPort | undefined;
  readonly events?: AcquisitionEventPort | undefined;
  readonly learning?: AcquisitionLearningPort | undefined;
}

export interface ObtainDeps {
  readonly backend: AcquisitionWorldPort;
  readonly clock: ClockPort;
  readonly ids?: IdPort | undefined;
  readonly logger?: LoggerPort | undefined;
  readonly memory?: MemoryPort | undefined;
  readonly openContainer?: OpenContainerPort | undefined;
  readonly wait?: WaitPort | undefined;
  readonly events?: AcquisitionEventPort | undefined;
  readonly learning?: AcquisitionLearningPort | undefined;
  readonly craft?: ObtainCraftPort | undefined;
  readonly smelt?: ObtainSmeltPort | undefined;
  readonly container?: ContainerWithdrawPort | undefined;
  readonly executor?: ObtainPort | undefined;
  readonly mining?: MiningPort | undefined;
}

export interface SmeltDeps {
  readonly backend: SmeltBackendPort;
  readonly clock: ClockPort;
  readonly ids?: IdPort | undefined;
  readonly logger?: LoggerPort | undefined;
  readonly memory?: MemoryPort | undefined;
  readonly workstations?: WorkstationPort | undefined;
  readonly collectDrops?: DropCollectorPort | undefined;
  readonly events?: AcquisitionEventPort | undefined;
  readonly learning?: AcquisitionLearningPort | undefined;
}

/** Convenience block-count map alias accepted by callers building snapshots. */
export type AcquisitionCountMap = CountMap;
