/**
 * Data contracts for the inventory module.
 *
 * All effectful capabilities (backend calls, navigation approach, chest
 * memory, waiting, food preference lookup) are expressed as narrow injected
 * ports in `ports.ts`. This file only describes plain data crossing those
 * boundaries and returned to callers.
 */

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface BlockPos extends Vec3 {
  readonly name?: string | undefined;
  readonly distance?: number | undefined;
}

export interface InventoryItemView {
  readonly name: string;
  readonly count: number;
  readonly displayName?: string | undefined;
  readonly slot?: number | undefined;
}

export interface InventorySnapshot {
  readonly items?: readonly InventoryItemView[] | undefined;
  readonly counts?: Readonly<Record<string, number>> | undefined;
}

export interface FoodEntry {
  readonly name: string;
  readonly count: number;
  readonly score: number;
}

export interface ItemSelectionSummary {
  readonly bestTools: Readonly<Record<string, string>>;
  readonly foods: readonly FoodEntry[];
}

export interface ActorStateView {
  readonly health?: number | null | undefined;
  readonly food?: number | null | undefined;
  readonly position?: Vec3 | null | undefined;
  readonly blockPosition?: Vec3 | null | undefined;
}

export interface EquipParams {
  readonly item?: string | undefined;
  readonly slot?: number | undefined;
  readonly destination?: string | undefined;
}

/** Backend equip results are returned as-is; the shared result shape covers them. */
export type EquipResult = InventoryResult;

export type ClickMode = 'left' | 'right' | 'quick_move';

export interface ClickParams {
  readonly slot: number;
  readonly mode: ClickMode;
  readonly button: 0 | 1;
}

export interface InteractUseItemParams {
  readonly action: 'use_item';
  readonly holdTicks: number;
  readonly offhand: boolean;
}

export interface InteractDropItemParams {
  readonly action: 'drop_item';
  readonly all: boolean;
  readonly count?: number | undefined;
}

export interface InteractUseBlockParams {
  readonly action: 'use_block';
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type InteractParams =
  | InteractUseItemParams
  | InteractDropItemParams
  | InteractUseBlockParams;

export interface InteractResult {
  readonly ok?: boolean | undefined;
  readonly dropped?: boolean | undefined;
  readonly droppedCount?: number | string | null | undefined;
  readonly count?: number | string | null | undefined;
  readonly interactionResult?: string | undefined;
  readonly block?: string | undefined;
  readonly itemBefore?: { readonly count?: number | null | undefined } | null | undefined;
}

export interface ContainerSlotView {
  readonly index: number;
  readonly isPlayerSlot?: boolean | undefined;
  readonly empty?: boolean | undefined;
  readonly item?: InventoryItemView | null | undefined;
}

export interface ContainerView {
  readonly open?: boolean | undefined;
  readonly windowId?: string | number | undefined;
  readonly carried?: InventoryItemView | null | undefined;
  readonly slots?: readonly ContainerSlotView[] | undefined;
  readonly title?: string | null | undefined;
}

export interface FindBlocksParams {
  readonly blocks: readonly string[];
  readonly radius: number;
  readonly maxCount?: number | undefined;
}

export interface FindBlocksResult {
  readonly blocks?: readonly BlockPos[] | undefined;
}

export interface BlocksAtParams {
  readonly positions: readonly Vec3[];
}

export interface BlockInfo {
  readonly name?: string | undefined;
  readonly isAir?: boolean | undefined;
  readonly boundingBox?: string | undefined;
}

export interface BlocksAtResult {
  readonly blocks?: readonly BlockInfo[] | undefined;
}

export interface ObserveParams {
  readonly includeBlocks: boolean;
  readonly includeInventory: boolean;
  readonly includeEntities: boolean;
  readonly entityRadius: number;
  readonly chatLimit: number;
}

export interface NearbyEntityView {
  readonly id?: string | number | null | undefined;
  readonly name?: string | null | undefined;
  readonly itemName?: string | null | undefined;
  readonly itemCount?: number | null | undefined;
  readonly position?: Vec3 | null | undefined;
}

export interface ObserveResult {
  readonly nearbyEntities?: { readonly entities?: readonly NearbyEntityView[] | undefined } | null | undefined;
}

export interface ApproachBlockOptions {
  readonly reach: number;
  readonly timeoutMs: number;
}

export interface ApproachBlockResult {
  readonly ok?: boolean | undefined;
}

export interface ChestScopeRef {
  readonly serverKey: string;
  readonly dimension: string;
  readonly worldId?: string | undefined;
}

export interface ChestMemoryGetInput extends ChestScopeRef {
  readonly pos: Vec3;
}

export interface ChestMemoryItemInput {
  readonly slot: number;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly count: number;
}

export interface ChestMemoryRecordInput extends ChestScopeRef {
  readonly pos: Vec3;
  readonly block: string;
  readonly title: string | null;
  readonly items: readonly ChestMemoryItemInput[];
}

export interface ChestMemoryRecordView {
  readonly lastInspectedAt?: string | null | undefined;
  readonly counts?: Readonly<Record<string, number>> | null | undefined;
  readonly totalItems?: number | null | undefined;
}

export interface ChestMemoryMatch {
  readonly pos: Vec3;
}

export interface ChestMemoryFindItemInput extends ChestScopeRef {
  readonly item: string;
  readonly origin?: Vec3 | null | undefined;
  readonly radius?: number | undefined;
}

export interface ChestMemoryFindItemResult {
  readonly totalCount: number;
  readonly matches: readonly ChestMemoryMatch[];
}

export interface FoodDecision {
  readonly selected?: string | undefined;
}

export interface DropPlan {
  readonly hasExplicitCount: boolean;
  readonly requestedCount: number | null;
  readonly dropAll: boolean;
  readonly targetCount: number | null;
  readonly maxIterations: number;
}

export interface TransferRequest {
  readonly item: string;
  readonly count?: number | null | undefined;
}

export interface ArmorEquipmentEntry {
  readonly item: string;
  readonly destination: string;
}

export interface CollectAttempt {
  readonly id: string | number | null;
  readonly itemName: string | null;
  readonly itemCount: number | null;
  readonly position: Vec3;
}

export interface OpenContainerOptions {
  readonly block?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface OpenContainerResult {
  readonly cont: ContainerView;
  readonly recorded: unknown;
}

export interface ContainerMemoryLocation {
  readonly pos: Vec3;
  readonly block?: string | undefined;
}

export interface DepositToOpenContainerOptions {
  readonly items?: readonly TransferRequest[] | null | undefined;
  readonly allExcept?: readonly unknown[] | undefined;
}

export interface ContainerScanEntry {
  readonly pos: Vec3;
  readonly block: string | undefined;
  readonly distance: number | undefined;
  readonly indexed: boolean;
  readonly ageMs: number | null;
  readonly lastInspectedAt: string | null;
  readonly counts: Readonly<Record<string, number>> | null;
  readonly totalItems: number | null;
}

export interface ContainerInspectError {
  readonly pos: Vec3;
  readonly error: string;
}

export interface ContainerSearchEntry {
  readonly inInventory: number;
  readonly inContainers: number;
  readonly total: number;
  readonly containers: readonly ChestMemoryMatch[];
}

export interface InventoryResult {
  readonly ok?: boolean | undefined;
  readonly action?: string | undefined;
  readonly items?: readonly InventoryItemView[] | undefined;
  readonly counts?: Readonly<Record<string, number>> | undefined;
  readonly bestTools?: Readonly<Record<string, string>> | undefined;
  readonly foods?: readonly FoodEntry[] | undefined;
  readonly item?: string | undefined;
  readonly selector?: string | undefined;
  readonly destination?: string | undefined;
  readonly slot?: number | null | undefined;
  readonly equipped?: readonly ArmorEquipmentEntry[] | undefined;
  readonly inventory?: InventorySnapshot | null | undefined;
  readonly strategyDecision?: FoodDecision | undefined;
  readonly consumed?: number | undefined;
  readonly foodBefore?: number | null | undefined;
  readonly foodAfter?: number | null | undefined;
  readonly healthBefore?: number | null | undefined;
  readonly healthAfter?: number | null | undefined;
  readonly interactionResult?: string | undefined;
  readonly all?: boolean | undefined;
  readonly count?: number | string | null | undefined;
  readonly requestedCount?: number | undefined;
  readonly beforeCount?: number | null | undefined;
  readonly afterCount?: number | null | undefined;
  readonly droppedCount?: number | undefined;
  readonly remaining?: number | undefined;
  readonly dropsFound?: number | undefined;
  readonly visited?: number | undefined;
  readonly attempts?: readonly CollectAttempt[] | undefined;
  readonly collected?: Readonly<Record<string, number>> | undefined;
}

export interface ContainerResult {
  readonly ok?: boolean | undefined;
  readonly action?: string | undefined;
  readonly radius?: number | undefined;
  readonly total?: number | undefined;
  readonly indexedCount?: number | undefined;
  readonly unindexedCount?: number | undefined;
  readonly containers?: readonly ContainerScanEntry[] | undefined;
  readonly inspectedCount?: number | undefined;
  readonly inspected?: readonly unknown[] | undefined;
  readonly errors?: readonly ContainerInspectError[] | undefined;
  readonly results?: Readonly<Record<string, ContainerSearchEntry>> | undefined;
  readonly pos?: Vec3 | undefined;
  readonly requested?: readonly TransferRequest[] | undefined;
  readonly withdrawn?: Readonly<Record<string, number>> | undefined;
  readonly takenClicks?: Readonly<Record<string, number>> | undefined;
  readonly deposited?: Readonly<Record<string, number>> | undefined;
  readonly inventory?: InventorySnapshot | null | undefined;
}
