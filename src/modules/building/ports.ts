/**
 * Explicit dependency contracts of the building execution layer.
 *
 * Every effect (world reads, inventory, placement/digging, approach/navigation,
 * memory registration, clock and identifiers) is injected. Port methods take an
 * `ActionContext` for cancellation, deadline and memory scope, and return
 * `unknown` snapshots that the module validates with runtime guards.
 */
import type { ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import type { ActionContext } from '../../ports/session.ts';
import type { Vec3 } from './types.ts';

export interface BuildScopeRef {
  readonly serverKey: string;
  readonly dimension: string;
  readonly worldId?: string | undefined;
}

export interface BuildBounds {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

export interface BuildStationRef {
  readonly name: string;
  readonly pos: Vec3;
}

export interface RememberStructureInput {
  readonly scope: BuildScopeRef;
  readonly name: string;
  readonly kind: string;
  readonly bounds: BuildBounds;
  readonly margin: number;
  readonly origin: Vec3;
  readonly stations: readonly BuildStationRef[];
}

export interface RememberPlacementInput {
  readonly scope: BuildScopeRef;
  readonly blockName: string;
  readonly pos: Vec3;
  readonly kind: 'station';
}

export interface ForgetPlacementInput {
  readonly scope: BuildScopeRef;
  readonly pos: Vec3;
  readonly blockName: string;
}

export interface FindPlacementsQuery {
  readonly scope: BuildScopeRef;
  readonly names: readonly string[];
  readonly near: Vec3;
  readonly maxDistance: number;
}

/**
 * Narrow view of WorldMemory used by building: remembered structures are the
 * protection zones, station placements are deduplicated by coordinate.
 */
export interface BuildMemoryPort {
  rememberStructure(input: RememberStructureInput, ctx: ActionContext): Promise<unknown>;
  rememberPlacement?(input: RememberPlacementInput, ctx: ActionContext): Promise<unknown>;
  forgetPlacementAt?(input: ForgetPlacementInput, ctx: ActionContext): Promise<unknown>;
  findPlacements?(query: FindPlacementsQuery, ctx: ActionContext): Promise<unknown>;
}

export interface BuildLookParams {
  readonly yaw?: number | undefined;
  readonly pitch?: number | undefined;
}

export interface BuildFindBlocksQuery {
  readonly blocks: readonly string[];
  readonly radius: number;
  readonly maxCount: number;
}

export interface BuildPlaceBlockAction {
  readonly action: 'place_block';
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly item?: string | undefined;
  readonly face?: string | undefined;
  readonly facing?: string | undefined;
  readonly half?: 'top' | 'bottom' | undefined;
  readonly pitch?: number | undefined;
  readonly skipApproach?: boolean | undefined;
  readonly replaceExisting?: boolean | undefined;
}

export interface BuildDigBlockAction {
  readonly action: 'dig_block';
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly timeoutMs?: number | undefined;
}

export type BuildInteractParams = BuildPlaceBlockAction | BuildDigBlockAction;

/**
 * Session-bound world/item port. `interact` is the legacy-shaped action union
 * (place_block / dig_block); callers never talk to a bot or backend object.
 */
export interface BuildBackendPort {
  state(ctx: ActionContext): Promise<unknown>;
  blocksAt(positions: readonly Vec3[], ctx: ActionContext): Promise<unknown>;
  inventory(ctx: ActionContext): Promise<unknown>;
  interact(params: BuildInteractParams, ctx: ActionContext): Promise<unknown>;
  equip(item: string, ctx: ActionContext): Promise<unknown>;
  look?(params: BuildLookParams, ctx: ActionContext): Promise<unknown>;
  findBlocks?(query: BuildFindBlocksQuery, ctx: ActionContext): Promise<unknown>;
  findHazardNear?(pos: Vec3, ctx: ActionContext): Promise<unknown>;
}

export interface BuildApproachOptions {
  readonly reach: number;
  readonly allowBreak: false;
  readonly avoidPositions?: readonly Vec3[] | undefined;
}

export interface BuildGotoRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly goal?: 'block' | undefined;
  readonly range?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly waitMs?: number | undefined;
  readonly allowBreak?: boolean | undefined;
  readonly allowPlace?: boolean | undefined;
  readonly allowParkour?: boolean | undefined;
  readonly allowSprint?: boolean | undefined;
  readonly scaffoldMin?: number | undefined;
  readonly scaffoldBudgetMs?: number | undefined;
  readonly avoidPositions?: readonly Vec3[] | undefined;
  readonly maxReach?: number | undefined;
  readonly noFallback?: boolean | undefined;
}

/**
 * Navigation capabilities used by building. `goto` drives safe-exit and
 * side-viewpoint retries; `withLineOfSightRetry` optionally wraps a single
 * placement attempt with the navigation module's visibility retry.
 */
export interface BuildApproachPort {
  approachBlock(pos: Vec3, options: BuildApproachOptions, ctx: ActionContext): Promise<unknown>;
  goto(request: BuildGotoRequest, ctx: ActionContext): Promise<unknown>;
  withLineOfSightRetry?<T>(
    pos: Vec3,
    interact: () => Promise<T>,
    ctx: ActionContext,
  ): Promise<T>;
}

export interface BuildEvent {
  readonly type: 'build_progress' | 'build_block_failed';
  readonly data: Readonly<Record<string, unknown>>;
}

export interface BuildEventPort {
  emit(event: BuildEvent, ctx: ActionContext): void;
}

/** Optional timer injection for workstation confirmation polling. */
export interface BuildWaitPort {
  sleep(ms: number): Promise<void>;
}

export interface BuildingDeps {
  readonly backend: BuildBackendPort;
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly approach?: BuildApproachPort | undefined;
  readonly memory?: BuildMemoryPort | undefined;
  readonly events?: BuildEventPort | undefined;
  readonly logger?: LoggerPort | undefined;
  readonly wait?: BuildWaitPort | undefined;
}
