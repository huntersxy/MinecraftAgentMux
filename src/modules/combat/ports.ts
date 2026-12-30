/**
 * Explicit dependency contracts for the combat module.
 *
 * Effectful capabilities (world state, entity lookup, attacking/moving,
 * inventory/equipment, navigation, timing) are injected by the composition
 * root. Pure tactical and damage rules are exposed as narrow ports too so the
 * service can be tested with alternate policies.
 */
import { normalizeItemName } from '../knowledge/index.ts';
import {
  classifyHostile,
  evaluateCombatReadiness,
  filterReachableHostiles,
  weaponCooldownMs,
} from './combat-tactics.ts';
import type {
  BarrierPosition,
  CombatEntityLike,
  CombatReadiness,
  FilterReachableHostilesOptions,
  HostileProfile,
  ReachableHostile,
} from './combat-tactics.ts';

export interface CombatPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface CombatEntityRecord extends CombatEntityLike {
  readonly position?: CombatPosition | null;
  readonly distance?: number | null;
}

export interface CombatHeldItem {
  readonly name?: string | null;
}

export interface CombatStateView {
  readonly health?: number;
  readonly position?: CombatPosition | null;
  readonly heldItem?: CombatHeldItem | null;
}

export interface CombatObserveQuery {
  readonly includeBlocks: false;
  readonly includeInventory: false;
  readonly includeEntities: true;
  readonly entityRadius: number;
  readonly chatLimit: 0;
}

export interface CombatObserveResult {
  readonly nearbyEntities?: {
    readonly entities?: readonly CombatEntityRecord[] | null;
  } | null;
}

export interface CombatEntitySearchQuery {
  readonly type?: string;
  readonly radius: number;
  readonly maxCount: number;
}

export interface CombatEntityListObject {
  readonly entities?: readonly CombatEntityRecord[] | null;
}

export type CombatEntityListResult = readonly CombatEntityRecord[] | CombatEntityListObject | null | undefined;

export interface CombatEntitySearchResult {
  readonly entities?: readonly CombatEntityRecord[] | null;
}

export interface CombatBlocksQuery {
  readonly positions: readonly BarrierPosition[];
}

export interface CombatBlocksResult {
  readonly blocks?: readonly unknown[] | null;
}

export interface CombatBackendPort {
  state(): Promise<CombatStateView>;
  observe(query: CombatObserveQuery): Promise<CombatObserveResult | null | undefined>;
  listEntities?(radius: number, limit: number): CombatEntityListResult | Promise<CombatEntityListResult>;
  findEntities?(query: CombatEntitySearchQuery): Promise<CombatEntitySearchResult | null | undefined>;
  blocksAt?(query: CombatBlocksQuery): CombatBlocksResult | Promise<CombatBlocksResult> | null | undefined;
}

export interface CombatEquipRequest {
  readonly selector: 'best_sword' | 'best_axe' | 'best_pickaxe' | 'shield' | 'best_armor';
  readonly destination?: 'hand' | 'offhand' | 'head' | 'torso' | 'legs' | 'feet';
  /** Explicit item name to equip (used for auto-armor pieces). */
  readonly item?: string;
}

export interface CombatEquipResponse {
  readonly ok?: unknown;
  readonly item?: unknown;
  readonly destination?: unknown;
}

export interface CombatInventoryPort {
  snapshot(): Promise<unknown>;
  equip(request: CombatEquipRequest): Promise<CombatEquipResponse | null | undefined>;
}

export interface CombatAttackRequest {
  readonly entityId: unknown;
  readonly radius: number;
}

export interface CombatAttackOutcome {
  readonly entityStillPresent?: unknown;
}

export interface CombatLookRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface CombatMoveRequest {
  readonly forward: number;
  readonly ticks: number;
  readonly strafe?: number;
  readonly jump?: boolean;
  readonly allowWater?: boolean;
}

export interface CombatAttackPort {
  attackEntity(request: CombatAttackRequest): Promise<CombatAttackOutcome>;
  useOffhandItem(request: { readonly holdTicks: number }): Promise<unknown>;
  lookAt?(request: CombatLookRequest): Promise<unknown>;
  move?(request: CombatMoveRequest): Promise<unknown>;
}

export interface CombatGotoRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly range: number;
  readonly timeoutMs: number;
  readonly allowBreak?: boolean;
  readonly allowPlace?: boolean;
  readonly allowWater?: boolean;
  readonly avoidHostileMobs?: boolean;
  readonly scaffoldMin?: number;
  readonly scaffoldBudgetMs?: number;
}

export interface CombatGotoError {
  readonly reason?: string | null;
  readonly message?: string | null;
  readonly details?: unknown;
}

export interface CombatGotoResult {
  readonly ok?: unknown;
  readonly running?: unknown;
  readonly state?: unknown;
  readonly error?: CombatGotoError | null;
  readonly taskId?: unknown;
  readonly goal?: unknown;
  readonly result?: {
    readonly goal?: unknown;
    readonly elapsedMs?: unknown;
  } | null;
  readonly elapsedMs?: unknown;
  readonly position?: unknown;
}

export interface CombatStopRequest {
  readonly taskId?: unknown;
  readonly cancelReason: string;
}

export interface CombatFleeRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly distance: number;
  readonly timeoutMs: number;
  readonly waitMs: number;
}

export interface CombatNavigationPort {
  goto(request: CombatGotoRequest): Promise<CombatGotoResult | null | undefined>;
  stop?(request: CombatStopRequest): Promise<unknown>;
  flee?(request: CombatFleeRequest): Promise<unknown>;
}

export interface CombatKnowledgePort {
  normalizeItemName(name: unknown): string;
  classifyHostile(entityName: unknown): HostileProfile;
  weaponCooldownMs(itemName: unknown): number;
  evaluateCombatReadiness(inventory: unknown): CombatReadiness;
  filterReachableHostiles<T extends CombatEntityLike>(
    entities: readonly (T | null | undefined)[] | null | undefined,
    botPos: unknown,
    options?: FilterReachableHostilesOptions<T>,
  ): Promise<ReachableHostile<T>[]>;
}

export const defaultCombatKnowledge: CombatKnowledgePort = Object.freeze({
  normalizeItemName,
  classifyHostile,
  weaponCooldownMs,
  evaluateCombatReadiness,
  filterReachableHostiles,
});
