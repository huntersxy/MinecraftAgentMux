/**
 * Explicit dependency contracts of the inventory module.
 *
 * The backend port covers session-bound item/menu operations. Approach,
 * line-of-sight retry and drop-walk navigation are isolated behind
 * `NavigationApproachPort` so the module never imports the navigation
 * implementation. Chest memory is optional: when omitted, scan reports every
 * container as unindexed, search reports inventory-only totals, and withdraw
 * without explicit coordinates fails with a clear ACTION_FAILED error.
 */
import type { ClockPort, LoggerPort } from '../../ports/platform.ts';
import type { ActionContext } from '../../ports/session.ts';
import type {
  ActorStateView,
  ApproachBlockOptions,
  ApproachBlockResult,
  BlocksAtParams,
  BlocksAtResult,
  ChestMemoryFindItemInput,
  ChestMemoryFindItemResult,
  ChestMemoryGetInput,
  ChestMemoryRecordInput,
  ChestMemoryRecordView,
  ClickParams,
  ContainerView,
  EquipParams,
  EquipResult,
  FindBlocksParams,
  FindBlocksResult,
  FoodDecision,
  InteractParams,
  InteractResult,
  InventorySnapshot,
  ObserveParams,
  ObserveResult,
  Vec3,
} from './types.ts';

export interface InventoryBackendPort {
  inventory(): Promise<InventorySnapshot | null | undefined>;
  state(): Promise<ActorStateView | null | undefined>;
  equip(params: EquipParams): Promise<EquipResult>;
  interact(params: InteractParams): Promise<InteractResult>;
  click(params: ClickParams): Promise<unknown>;
  container(): Promise<ContainerView | null | undefined>;
  closeContainer(): Promise<unknown>;
  findBlocks(params: FindBlocksParams): Promise<FindBlocksResult | null | undefined>;
  blocksAt(params: BlocksAtParams): Promise<BlocksAtResult | null | undefined>;
  observe(params: ObserveParams): Promise<ObserveResult | null | undefined>;
}

export interface NavigationApproachPort {
  approachBlock(
    pos: Vec3,
    options: ApproachBlockOptions,
    ctx: ActionContext,
  ): Promise<ApproachBlockResult | undefined>;
  withLineOfSightRetry<T>(
    pos: Vec3,
    interact: () => Promise<T>,
    ctx: ActionContext,
  ): Promise<T>;
  /** Walk to a nearby dropped item; the adapter keeps legacy safety flags. */
  gotoDrop(pos: Vec3, ctx: ActionContext): Promise<unknown>;
}

export interface MemoryChestPort {
  record(input: ChestMemoryRecordInput): Promise<unknown>;
  get(input: ChestMemoryGetInput): Promise<ChestMemoryRecordView | null | undefined>;
  findItem(input: ChestMemoryFindItemInput): Promise<ChestMemoryFindItemResult>;
}

export interface FoodChoiceRequest {
  readonly ctx: ActionContext;
  readonly candidates: readonly string[];
}

export interface FoodChoicePort {
  chooseFood(
    request: FoodChoiceRequest,
  ): FoodDecision | null | undefined | Promise<FoodDecision | null | undefined>;
}

export interface BackendTraitsPort {
  readonly retryFoodUse: boolean;
}

export interface SleepPort {
  sleep(ms: number): Promise<void>;
}

export interface InventoryDeps {
  readonly backend: InventoryBackendPort;
  readonly navigation: NavigationApproachPort;
  readonly clock: ClockPort;
  readonly wait: SleepPort;
  readonly chestMemory?: MemoryChestPort | undefined;
  readonly foodChoice?: FoodChoicePort | undefined;
  readonly backendTraits?: BackendTraitsPort | undefined;
  readonly logger?: LoggerPort | undefined;
}
