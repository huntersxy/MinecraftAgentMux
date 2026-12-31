/**
 * Explicit dependency contracts for the navigation execution/service layer.
 *
 * Every effectful capability is injected by the composition root: world state
 * and block/entity reads, movement/look controls, optional block breaking and
 * placement, inventory/scaffold supply, target resolvers (perception places /
 * memory waypoints), time, ids, logging and task lifecycle events. No backend
 * object, filesystem, DOM or timer is referenced here.
 */
import type { LoggerPort } from '../../ports/platform.ts';
import type { SessionIdentity } from '../../ports/session.ts';
import type { PathBounds, PathResult, PlanUnifiedPathOptions } from './pathfinder.ts';

export interface NavigationPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/* ------------------------------- world reads ------------------------------ */

export interface NavigationWorldState {
  readonly position?: NavigationPosition | null;
  /** Unsnapped feet coordinates retained by the navigation executor. */
  readonly actualPosition?: NavigationPosition | null;
  readonly dimension?: string | null;
  readonly inWorld?: boolean | null;
  readonly health?: number | null;
  readonly oxygen?: number | null;
  readonly onGround?: boolean | null;
  readonly inLava?: boolean | null;
  readonly inWater?: boolean | null;
  readonly headInWater?: boolean | null;
  readonly dead?: boolean | null;
  readonly flying?: boolean | null;
  readonly vehicle?: { readonly name?: unknown; readonly type?: unknown } | null;
}

export type NavigationBlocksResult =
  | readonly unknown[]
  | { readonly blocks?: readonly unknown[] | null }
  | null
  | undefined;

export type NavigationEntitiesResult =
  | readonly unknown[]
  | { readonly entities?: readonly unknown[] | null }
  | null
  | undefined;

export type NavigationFindBlocksResult =
  | readonly unknown[]
  | { readonly blocks?: readonly unknown[] | null }
  | null
  | undefined;

export interface NavigationBlocksQuery {
  readonly positions: readonly NavigationPosition[];
}

export interface NavigationEntitiesQuery {
  readonly radius: number;
}

export interface NavigationFindBlocksQuery {
  readonly blocks: readonly string[];
  readonly radius: number;
  readonly maxCount: number;
}

export interface NavigationWorldPort {
  state(): Promise<NavigationWorldState | null | undefined>;
  blocksAt(query: NavigationBlocksQuery): Promise<NavigationBlocksResult> | NavigationBlocksResult;
  /** Optional batched region reader; callers fall back to chunked `blocksAt`. */
  blocksBox?(bounds: PathBounds): Promise<NavigationBlocksResult> | NavigationBlocksResult;
  entities?(query: NavigationEntitiesQuery): Promise<NavigationEntitiesResult> | NavigationEntitiesResult;
  findBlocks?(query: NavigationFindBlocksQuery): Promise<NavigationFindBlocksResult> | NavigationFindBlocksResult;
}

/* ------------------------------ movement/control --------------------------- */

export interface NavigationLookRequest {
  readonly yaw: number;
  readonly pitch?: number | null;
}

export interface NavigationMoveRequest {
  readonly forward: number;
  readonly strafe?: number;
  readonly jump?: boolean;
  readonly sneak?: boolean;
  readonly sprint?: boolean;
  readonly durationMs?: number;
  readonly allowWater?: boolean;
  readonly emergencyEscape?: boolean;
  readonly signal?: AbortSignal;
}

export interface NavigationMoveResult {
  readonly ok?: boolean;
  readonly reason?: string | null;
  readonly message?: string | null;
  readonly state?: NavigationWorldState | null;
}

export interface NavigationMoverPort {
  look(request: NavigationLookRequest): unknown;
  move(request: NavigationMoveRequest): Promise<NavigationMoveResult | null | undefined> | NavigationMoveResult | null | undefined;
  /** Optional single-tick jump / raw held-control capabilities for adapters. */
  jump?(request?: { readonly signal?: AbortSignal }): unknown;
  setControl?(control: {
    readonly forward?: number;
    readonly strafe?: number;
    readonly jump?: boolean;
    readonly sneak?: boolean;
    readonly sprint?: boolean;
    readonly signal?: AbortSignal;
  }): unknown;
  /** Best-effort release of any held movement controls when a task ends. */
  release?(): unknown;
}

/* ---------------------------- block operations ----------------------------- */

export interface NavigationDigRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly expectedName?: string;
  readonly taskId?: string;
  readonly reason?: string;
  readonly signal?: AbortSignal;
}

export interface NavigationDigResult {
  readonly ok?: boolean;
  readonly broken?: boolean;
  readonly blockBefore?: string | null;
  readonly reason?: string | null;
  readonly message?: string | null;
  readonly details?: unknown;
}

export interface NavigationPlaceBlockRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly face?: string;
  readonly item?: string;
  readonly taskId?: string;
  readonly signal?: AbortSignal;
}

export interface NavigationPlaceBlockResult {
  readonly ok?: boolean;
  readonly placed?: boolean;
  readonly reason?: string | null;
  readonly message?: string | null;
  readonly details?: unknown;
}

export interface NavigationUseBlockRequest {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly taskId?: string;
  readonly signal?: AbortSignal;
}

export interface NavigationUseBlockResult {
  readonly ok?: boolean;
  readonly used?: boolean;
  readonly opened?: boolean;
  readonly block?: string | null;
  readonly properties?: unknown;
  readonly reason?: string | null;
  readonly message?: string | null;
  readonly details?: unknown;
}

export interface NavigationBlockOpsPort {
  dig(request: NavigationDigRequest): Promise<NavigationDigResult | null | undefined> | NavigationDigResult | null | undefined;
  placeBlock(
    request: NavigationPlaceBlockRequest,
  ): Promise<NavigationPlaceBlockResult | null | undefined> | NavigationPlaceBlockResult | null | undefined;
  /** Optional block interaction used for opening doors, fence gates, and trapdoors during navigation. */
  useBlock?(
    request: NavigationUseBlockRequest,
  ): Promise<NavigationUseBlockResult | null | undefined> | NavigationUseBlockResult | null | undefined;
}

/* -------------------------------- inventory -------------------------------- */

export interface NavigationEquipRequest {
  readonly item: string;
  readonly destination?: 'hand';
}

export interface NavigationEquipResult {
  readonly ok?: boolean;
  readonly item?: unknown;
  readonly reason?: string | null;
  readonly message?: string | null;
}

export interface NavigationInventoryPort {
  /** Raw material rows (`{ name, count }`) used to pick a safe scaffold block. */
  materials(): Promise<readonly unknown[] | null | undefined> | readonly unknown[] | null | undefined;
  equip?(request: NavigationEquipRequest): Promise<NavigationEquipResult | null | undefined> | NavigationEquipResult | null | undefined;
}

/* --------------------------- resolvers / verification ----------------------- */

export interface NavigationResolution {
  readonly position: NavigationPosition;
  readonly dimension?: string | null;
  readonly worldId?: string | null;
  readonly label?: string | null;
  readonly stale?: boolean;
  readonly info?: unknown;
}

export interface NavigationVerification {
  readonly ok?: boolean;
  readonly valid?: boolean;
  readonly reason?: string | null;
  readonly message?: string | null;
  readonly info?: unknown;
}

export interface PlaceResolveQuery {
  readonly placeId?: string;
  readonly placeType?: string;
  readonly label?: string;
  readonly dimension?: string;
  readonly identity: SessionIdentity;
}

export interface PlaceVerifyQuery {
  readonly resolution: NavigationResolution;
  readonly position: NavigationPosition;
  readonly placeId?: string;
  readonly placeType?: string;
  readonly label?: string;
  readonly dimension?: string;
  readonly identity: SessionIdentity;
}

export interface PlaceResolverPort {
  resolve(query: PlaceResolveQuery): Promise<NavigationResolution | null | undefined> | NavigationResolution | null | undefined;
  verify?(query: PlaceVerifyQuery): Promise<NavigationVerification | null | undefined> | NavigationVerification | null | undefined;
}

export interface WaypointResolveQuery {
  readonly name: string;
  readonly dimension?: string;
  readonly identity: SessionIdentity;
}

export interface WaypointVerifyQuery {
  readonly resolution: NavigationResolution;
  readonly position: NavigationPosition;
  readonly name: string;
  readonly dimension?: string;
  readonly identity: SessionIdentity;
}

export interface WaypointResolverPort {
  resolve(query: WaypointResolveQuery): Promise<NavigationResolution | null | undefined> | NavigationResolution | null | undefined;
  verify?(query: WaypointVerifyQuery): Promise<NavigationVerification | null | undefined> | NavigationVerification | null | undefined;
}

/* ------------------------------ scheduling/events --------------------------- */

export type NavigationSleep = (milliseconds: number) => Promise<void>;

export type NavigationEventType =
  | 'start'
  | 'plan'
  | 'task_completed'
  | 'task_failed'
  | 'task_cancelled'
  | 'task_timeout';

export interface NavigationEvent {
  readonly type: NavigationEventType;
  readonly taskId: string | null;
  readonly atMs: number;
  readonly message?: string;
  readonly data?: unknown;
}

export interface NavigationEventSinkPort {
  emit(event: NavigationEvent): void;
}

/** Narrow logger facade so tests can inject silence without Node/console. */
export type NavigationLoggerPort = LoggerPort;

/** Async planner seam. Implementations may use a worker thread or a local planner. */
export interface NavigationPlannerPort {
  plan(options: PlanUnifiedPathOptions, signal?: AbortSignal): Promise<PathResult>;
}
