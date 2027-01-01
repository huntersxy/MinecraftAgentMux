/**
 * Navigation execution service: one-shot arrival (`goto`), continuous entity
 * following (`follow`), cooperative cancellation (`stop`) and task queries.
 *
 * Migrated from the executor parts of `core/unified-navigator.js`,
 * `core/navigation-tasks.js` and `core/nav-store.js`. The planning/safety
 * layers (`planUnifiedPath`, `createNavConfig`, `evaluateDanger`, `guardForGoal`,
 * `updateDamageWindow`) are reused directly; every effect (world reads,
 * movement, block ops, resolvers, time, ids) goes through injected ports.
 */
import type { ClockPort, IdPort, LoggerPort } from '../../ports/index.ts';
import type { ActionContext, SessionIdentity } from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { isBlockOpen, isHazardBlockName, isSafeBuildingBlockItem, isSolidSupportBlock, isStructureBlockName } from '../knowledge/index.ts';
import {
  DEFAULT_PATHFINDER_CONFIG,
  blockKey,
  doorwayLane,
  isHostileEntity,
  isKnownDryBlock,
  normalizeBlockName,
  normalizeBlockRecord,
  planUnifiedPath,
} from './pathfinder.ts';
import type {
  NormalizedBlockRecord,
  PathBounds,
  PathNode,
  PlanUnifiedPathOptions,
  PathPlacement,
  PathPosition,
  PathResult,
  PathfinderConfigInput,
} from './pathfinder.ts';
import { NAV_ENGINE, createNavConfig } from './config.ts';
import { actualLandingPosition, assessLanding, deepWaterPreflightPositions, hasNoDryDeepWaterArrival, landingSamplePositions } from './arrival-safety.ts';
import type { NavConfig, NavConfigPatch } from './config.ts';
import {
  NAV_REASONS,
  evaluateDanger,
  guardForGoal,
  updateDamageWindow,
} from './guard.ts';
import type { DangerResult, DamageWindowState, NavigationGuardConfig, NavigationGuardInput } from './guard.ts';
import {
  clampInt,
  isRecord,
  isUnknownArray,
  normalizeBlockPosition,
  readField,
  toFiniteNumber,
} from './internal.ts';
import type {
  NavigationBlockOpsPort,
  NavigationBlocksResult,
  NavigationEntitiesResult,
  NavigationEvent,
  NavigationEventSinkPort,
  NavigationEventType,
  NavigationFindBlocksResult,
  NavigationInventoryPort,
  NavigationLookRequest,
  NavigationMoverPort,
  NavigationMoveRequest,
  NavigationMoveResult,
  NavigationPlaceBlockResult,
  NavigationPosition,
  NavigationResolution,
  NavigationSleep,
  NavigationUseBlockResult,
  NavigationVerification,
  NavigationWorldPort,
  NavigationWorldState,
  NavigationPlannerPort,
  PlaceResolveQuery,
  PlaceResolverPort,
  WaypointResolveQuery,
  WaypointResolverPort,
} from './ports.ts';
import { normalizeDimensionName } from './waypoints.ts';

/* -------------------------------- public types ------------------------------ */

export type NavigationTaskType = 'goto' | 'follow';
export type NavigationTaskState = 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';
export type NavigationFinalState = Exclude<NavigationTaskState, 'running'>;
export type NavigationTargetKind = 'position' | 'block' | 'entity' | 'place' | 'waypoint';

export interface PositionTarget {
  readonly kind: 'position';
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface BlockTarget {
  readonly kind: 'block';
  readonly block: string;
  readonly radius?: number;
}

export interface EntitySelector {
  readonly player?: string;
  readonly entityId?: number;
  readonly type?: string;
}

export interface EntityTarget extends EntitySelector {
  readonly kind: 'entity';
}

export interface PlaceTarget {
  readonly kind: 'place';
  readonly placeId?: string;
  readonly placeType?: string;
  readonly label?: string;
}

export interface WaypointTarget {
  readonly kind: 'waypoint';
  readonly name: string;
}

export type NavigationTarget = PositionTarget | BlockTarget | EntityTarget | PlaceTarget | WaypointTarget;

export interface GotoArgs {
  readonly target: NavigationTarget;
  /** Arrival tolerance in blocks; per-kind defaults apply when omitted. */
  readonly range?: number;
  readonly timeoutMs?: number;
  readonly dimension?: string;
  /** Breaking is opt-in and additionally requires config + blockOps.dig. */
  readonly allowBreak?: boolean;
  /** Placement is opt-in and additionally requires config + blockOps + inventory. */
  readonly allowPlace?: boolean;
  /** Allow swimming/wading through water pools instead of detouring or failing. */
  readonly allowWater?: boolean;
  /** Strict dry routes and verified dry endpoints; stop on water contact. */
  readonly dryOnly?: boolean;
  /** Override configured hostile-mob avoidance for this call (e.g. false when engaging a mob in combat). */
  readonly avoidHostileMobs?: boolean;
  readonly background?: boolean;
  /** Lift low-health and damage-spike aborts so critically injured bots can path to safety. */
  readonly emergencyEscape?: boolean;
  readonly stepMs?: number;
  readonly nodesPerPlan?: number;
  readonly progressive?: boolean;
  readonly progressiveStep?: number;
  readonly progressiveThreshold?: number;
}

export interface FollowTarget extends EntitySelector {
  readonly kind?: 'entity';
}

export interface FollowArgs {
  readonly target: FollowTarget;
  /** Stop distance in blocks (alias: `distance`, default 3). */
  readonly range?: number;
  readonly distance?: number;
  readonly timeoutMs?: number;
  readonly dimension?: string;
  readonly allowBreak?: boolean;
  readonly allowPlace?: boolean;
  readonly allowWater?: boolean;
  readonly background?: boolean;
  /** End as soon as the target is within range instead of following continuously. */
  readonly once?: boolean;
  readonly pollMs?: number;
  readonly stepTimeoutMs?: number;
  readonly stepMs?: number;
}

export interface NavigationErrorInfo {
  readonly code: string;
  readonly reason?: string;
  readonly message: string;
  readonly details?: unknown;
}

export interface NavigationRouteSummary {
  readonly status: string;
  readonly length: number;
  readonly next?: readonly NavigationPosition[];
}

export interface NavigationProgress {
  readonly moves: number;
  readonly replans: number;
  readonly blocksDug: number;
  readonly blocksPlaced: number;
  readonly pathLength?: number;
  readonly distance?: number;
  readonly following?: boolean;
  readonly position?: NavigationPosition | null;
  readonly target?: NavigationPosition | null;
  readonly route?: NavigationRouteSummary;
}

export interface NavigationTaskResult {
  readonly ok: boolean;
  readonly action: NavigationTaskType;
  readonly state: NavigationTaskState;
  readonly running: boolean;
  readonly engine: string;
  readonly taskId?: string;
  readonly startedAt: number;
  readonly elapsedMs: number;
  readonly deadlineMs: number;
  readonly position?: NavigationPosition | null;
  readonly target?: NavigationPosition | null;
  readonly targetKind?: NavigationTargetKind;
  readonly targetLabel?: string;
  readonly distance?: number;
  readonly reason?: string;
  readonly message?: string;
  readonly error?: NavigationErrorInfo;
  readonly arrived?: boolean;
  readonly following?: boolean;
  readonly endedBy?: string;
  readonly stale?: boolean;
  readonly verified?: boolean;
  readonly route?: NavigationRouteSummary;
  readonly progress?: NavigationProgress;
  readonly nextToolCall?: { readonly tool: string; readonly arguments: Readonly<Record<string, unknown>> };
  readonly hint?: string;
}

export type GotoResult = NavigationTaskResult;
export type FollowResult = NavigationTaskResult;

export interface NavigationIdleStatus {
  readonly ok: true;
  readonly action: 'status';
  readonly state: 'idle';
  readonly running: false;
  readonly engine: string;
  readonly taskId: null;
  readonly activeTaskId: null;
  readonly tasks: readonly NavigationTaskResult[];
}

export interface NavigationMissingTaskStatus {
  readonly ok: false;
  readonly action: 'status';
  readonly state: 'not_found';
  readonly running: false;
  readonly engine: string;
  readonly taskId: string;
  readonly activeTaskId: string | null;
  readonly reason: 'TASK_NOT_FOUND';
  readonly message: string;
  readonly tasks: readonly NavigationTaskResult[];
}

export type NavigationStatusResult = NavigationTaskResult | NavigationIdleStatus | NavigationMissingTaskStatus;

export interface NavigationStopResult {
  readonly ok: boolean;
  readonly action: 'stop';
  readonly stopped: boolean;
  readonly taskId: string | null;
  readonly state: NavigationTaskState | 'idle';
  readonly cancelReason?: string;
  readonly reason?: string;
  readonly message?: string;
}

export interface NavigationServiceDeps {
  readonly world: NavigationWorldPort;
  readonly mover: NavigationMoverPort;
  readonly blockOps?: NavigationBlockOpsPort;
  readonly inventory?: NavigationInventoryPort;
  readonly places?: PlaceResolverPort;
  readonly waypoints?: WaypointResolverPort;
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly sleep: NavigationSleep;
  readonly logger?: LoggerPort;
  readonly events?: NavigationEventSinkPort;
  readonly config?: NavConfigPatch;
  readonly pathfinder?: PathfinderConfigInput;
  readonly guard?: NavigationGuardInput;
  /** Optional build/route protection hook from memory/building modules. */
  readonly protectedBlocks?: (position: NavigationPosition, blockName?: string) => boolean;
  /** Zone 'place' permission check for navigation scaffold placement (distinct from break permission). */
  readonly protectedPlaceBlocks?: (position: NavigationPosition, blockName?: string) => boolean;
  /** Optional zone entry guard (`allowEnter: false` zones such as "闲人勿进"). */
  readonly checkEnter?: (position: NavigationPosition) => { readonly allowed: boolean; readonly reason?: string } | null;
  /** Optimization hint: skip pathfinder `isRisky` callback when no no-entry zones exist. */
  readonly hasForbiddenEnter?: () => boolean;
  readonly onTaskFinished?: (result: NavigationTaskResult) => void;
  readonly taskHistoryLimit?: number;
  /** Optional asynchronous planner used for Baritone-style look-ahead. */
  readonly planner?: NavigationPlannerPort;
}

/* ------------------------------- internal types ----------------------------- */

interface TaskRecord {
  readonly taskId: string;
  readonly action: NavigationTaskType;
  readonly identity: SessionIdentity;
  readonly startedAt: number;
  readonly deadlineMs: number;
  readonly controller: AbortController;
  readonly done: Promise<NavigationTaskResult>;
  readonly resolveDone: (result: NavigationTaskResult) => void;
  readonly sequence: number;
  readonly blockedNodes: Set<string>;
  emergencyEscape: boolean;
  state: NavigationTaskState;
  endedAt: number | null;
  position: NavigationPosition | null;
  targetPosition: NavigationPosition | null;
  targetKind: NavigationTargetKind | null;
  targetLabel: string | null;
  distance: number | null;
  arrived: boolean | null;
  following: boolean | null;
  endedBy: string | null;
  reason: string | null;
  message: string | null;
  error: NavigationErrorInfo | null;
  stale: boolean | null;
  verified: boolean | null;
  route: NavigationRouteSummary | null;
  moves: number;
  replans: number;
  blocksDug: number;
  blocksPlaced: number;
  failedMoves: number;
  pathLength: number | null;
  damageWindow: DamageWindowState | null;
  detachedSignal: (() => void) | null;
  planAhead: PlanAheadRecord | null;
}

interface PlanAheadRecord {
  readonly start: NavigationPosition;
  readonly goalKey: string;
  readonly promise: Promise<PlanSegmentResult | null>;
  readonly controller: AbortController;
}

interface TaskOutcome {
  readonly state: NavigationFinalState;
  readonly reason?: string;
  readonly message?: string;
  readonly errorCode?: string;
  readonly errorDetails?: unknown;
  readonly arrived?: boolean;
  readonly following?: boolean;
  readonly endedBy?: string;
  readonly stale?: boolean;
  readonly verified?: boolean;
  readonly position?: NavigationPosition | null;
  readonly distance?: number | null;
}

type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string; readonly details?: unknown };

function invalid<T>(message: string, details?: unknown): Parsed<T> {
  return { ok: false, message, ...(details !== undefined ? { details } : {}) };
}

interface NormalizedGotoOptions {
  readonly target: NavigationTarget;
  readonly range: number | undefined;
  readonly timeoutMs: number | undefined;
  readonly dimension: string | undefined;
  readonly allowBreak: boolean;
  readonly allowPlace: boolean;
  readonly allowWater: boolean;
  readonly dryOnly: boolean;
  readonly avoidHostileMobs: boolean | undefined;
  readonly background: boolean;
  readonly emergencyEscape: boolean;
  readonly stepMs: number | undefined;
  readonly nodesPerPlan: number | undefined;
  readonly progressive: boolean | undefined;
  readonly progressiveStep: number | undefined;
  readonly progressiveThreshold: number | undefined;
}

interface NormalizedFollowOptions {
  readonly target: FollowTarget;
  readonly range: number;
  readonly timeoutMs: number | undefined;
  readonly dimension: string | undefined;
  readonly allowBreak: boolean;
  readonly allowPlace: boolean;
  readonly allowWater: boolean;
  readonly background: boolean;
  readonly once: boolean;
  readonly pollMs: number;
  readonly stepTimeoutMs: number;
  readonly stepMs: number | undefined;
}

type PlannerGoalKind = 'near' | 'follow' | 'xz';

interface PlannerGoal {
  readonly kind: PlannerGoalKind;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly range: number;
  readonly intermediate?: boolean;
  /** Position targets are measured at the actual feet, or by cell for range zero. */
  readonly positionTarget?: boolean;
}

interface ResolvedNavigationTarget {
  readonly kind: NavigationTargetKind;
  readonly position: NavigationPosition;
  readonly range: number;
  readonly label?: string;
  readonly stale: boolean;
  readonly verify?: (
    arrival: NavigationPosition,
  ) => Promise<NavigationVerification | null | undefined> | NavigationVerification | null | undefined;
}

type ResolveTargetResult =
  | { readonly ok: true; readonly target: ResolvedNavigationTarget }
  | { readonly ok: false; readonly reason: string; readonly message: string; readonly code: string; readonly details?: unknown };

interface ParsedEntity {
  readonly id: number | string | null;
  readonly username: string | null;
  readonly name: string | null;
  readonly displayName: string | null;
  readonly type: string | null;
  readonly position: NavigationPosition;
  readonly label: string;
}

type FindEntityResult =
  | { readonly ok: true; readonly entity: ParsedEntity; readonly position: NavigationPosition }
  | { readonly ok: false; readonly reason: string; readonly message: string; readonly code: string };

interface RunToGoalOptions {
  readonly excludedGoalNodes?: ReadonlySet<string>;
  readonly allowBreak: boolean;
  readonly allowPlace: boolean;
  readonly allowWater?: boolean | undefined;
  readonly dryOnly?: boolean | undefined;
  readonly avoidHostileMobs?: boolean | undefined;
  readonly stepMs?: number | undefined;
  readonly nodesPerPlan?: number | undefined;
  readonly progressive?: boolean | undefined;
  readonly progressiveStep?: number | undefined;
  readonly progressiveThreshold?: number | undefined;
  readonly segmentDeadlineMs?: number | undefined;
  readonly stuckMs?: number | undefined;
}

interface GoalRunResult {
  readonly ok: boolean;
  readonly arrived?: boolean;
  readonly reason: string;
  readonly message: string;
  readonly details?: unknown;
  readonly position?: NavigationPosition;
  readonly distance?: number;
  readonly state?: 'failed' | 'timeout';
  readonly next?: PathPosition;
}

interface PlanSegmentResult {
  readonly result: PathResult;
  readonly segment: PlannerGoal;
  readonly worldVersion: string;
}

interface PlannerSample {
  readonly bounds: PathBounds;
  readonly blocks: readonly unknown[];
  readonly entities: readonly unknown[];
  readonly blockedNodes: ReadonlySet<string>;
  readonly worldVersion: string;
}

type ExecutePathResult =
  | { readonly ok: true; readonly arrived: boolean; readonly state: NavigationWorldState; readonly replanned?: boolean }
  | {
    readonly ok: false;
    readonly reason: string;
    readonly message: string;
    readonly state?: NavigationWorldState | null;
    readonly details?: unknown;
    readonly next?: PathPosition;
  };
type ExecutePathFailure = Extract<ExecutePathResult, { readonly ok: false }>;

type MoveOneResult =
  | { readonly ok: true; readonly state: NavigationWorldState }
  | {
    readonly ok: false;
    readonly reason: string;
    readonly message: string;
    readonly state?: NavigationWorldState | null;
    readonly details?: unknown;
  };

interface SafetyCheck {
  readonly danger: DangerResult | null;
}

interface VerifyResult {
  readonly ok: boolean;
  readonly verified: boolean;
  readonly reason?: string;
  readonly message?: string;
  readonly details?: unknown;
}

interface ResolveTargetEnv {
  readonly state: NavigationWorldState;
  readonly dimension: string;
  readonly identity: SessionIdentity;
  readonly range: number | undefined;
}

const DEFAULT_GOTO_TIMEOUT_MS = 180_000;
const DEFAULT_FOLLOW_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 1_800_000;
const DEFAULT_FOLLOW_RANGE = 3;
const ENTITY_SEARCH_RADIUS = 64;
const DEFAULT_BLOCK_SEARCH_RADIUS = 32;
const DEFAULT_POLL_MS = 200;
const DEFAULT_STEP_TIMEOUT_MS = 1200;
const REGION_BATCH_SIZE = 800;

/* --------------------------------- utilities -------------------------------- */

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function normalizePosition(value: unknown, floor: boolean): NavigationPosition | null {
  if (!isRecord(value)) return null;
  if (floor) {
    const block = normalizeBlockPosition(value);
    return block ? { x: block.x, y: block.y, z: block.z } : null;
  }
  const x = toFiniteNumber(readField(value, 'x'));
  const y = toFiniteNumber(readField(value, 'y'));
  const z = toFiniteNumber(readField(value, 'z'));
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

function floorPosition(position: NavigationPosition): NavigationPosition {
  return { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
}

function distance3D(a: NavigationPosition, b: NavigationPosition): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function horizontalDistance(a: { readonly x: number; readonly z: number }, b: { readonly x: number; readonly z: number }): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function yawForDirection(dx: number, dz: number): number {
  return (Math.atan2(-dx, dz) * 180) / Math.PI;
}

function messageOf(error: unknown): string {
  if (isRecord(error)) {
    const message = readField(error, 'message');
    if (typeof message === 'string' && message !== '') return message;
    if (typeof message === 'number' || typeof message === 'boolean' || typeof message === 'bigint') return String(message);
  }
  if (typeof error === 'string' && error !== '') return error;
  return 'Unknown navigation error';
}

function errorCodeOf(error: unknown, fallback: string): string {
  if (isRecord(error)) {
    const code = readField(error, 'code');
    if (typeof code === 'string' && code !== '') return code;
  }
  return fallback;
}

function errorReasonOf(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const details = readField(error, 'details');
  if (isRecord(details)) {
    const detailReason = readField(details, 'reason');
    if (typeof detailReason === 'string' && detailReason !== '') return detailReason;
  }
  const reason = readField(error, 'reason');
  if (typeof reason === 'string' && reason !== '') return reason;
  return null;
}

function signalReason(signal: AbortSignal): string {
  const raw: unknown = Reflect.get(signal, 'reason');
  if (typeof raw === 'string' && raw !== '') return raw;
  return 'Navigation cancelled';
}

function extractList(result: unknown, key: 'blocks' | 'entities'): readonly unknown[] {
  if (result === null || result === undefined) return [];
  if (isUnknownArray(result)) return result;
  if (isRecord(result)) {
    const nested = readField(result, key);
    if (isUnknownArray(nested)) return nested;
  }
  return [];
}

function parseOptionalNumber(
  value: unknown,
  name: string,
  min: number,
  max: number,
  integer = false,
): Parsed<number | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'number' || !Number.isFinite(value)) return invalid(`${name} must be a finite number`);
  if (value < min || value > max) return invalid(`${name} must be between ${min} and ${max}`);
  if (integer && !Number.isInteger(value)) return invalid(`${name} must be an integer`);
  return { ok: true, value };
}

function parseOptionalBoolean(value: unknown, name: string): Parsed<boolean | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'boolean') return invalid(`${name} must be a boolean`);
  return { ok: true, value };
}

function parseDimensionOption(value: unknown): Parsed<string | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  const text = readNonEmptyString(value);
  if (!text) return invalid('dimension must be a non-empty string');
  return { ok: true, value: normalizeDimensionName(text) };
}

function parseEntitySelector(value: unknown): Parsed<EntitySelector> {
  if (!isRecord(value)) return invalid('entity selector must be an object');
  const selector: { player?: string; entityId?: number; type?: string } = {};
  const playerRaw = readField(value, 'player');
  if (playerRaw !== undefined) {
    const player = readNonEmptyString(playerRaw);
    if (!player) return invalid('entity target player must be a non-empty string');
    selector.player = player;
  }
  const entityIdRaw = readField(value, 'entityId');
  if (entityIdRaw !== undefined) {
    const entityId = toFiniteNumber(entityIdRaw);
    if (entityId === null || !Number.isInteger(entityId)) return invalid('entityId must be an integer');
    selector.entityId = entityId;
  }
  const typeRaw = readField(value, 'type');
  if (typeRaw !== undefined) {
    const type = readNonEmptyString(typeRaw);
    if (!type) return invalid('entity target type must be a non-empty string');
    selector.type = type;
  }
  return { ok: true, value: selector };
}

function hasEntitySelector(selector: EntitySelector): boolean {
  return selector.player !== undefined || selector.entityId !== undefined || selector.type !== undefined;
}

function parseTarget(value: unknown): Parsed<NavigationTarget> {
  if (!isRecord(value)) return invalid('target must be an object');
  const kind = readField(value, 'kind');
  switch (kind) {
    case 'position': {
      const position = normalizePosition(value, false);
      if (!position) return invalid('position target requires finite x, y and z');
      return { ok: true, value: { kind: 'position', x: position.x, y: position.y, z: position.z } };
    }
    case 'block': {
      const block = readNonEmptyString(readField(value, 'block'));
      if (!block) return invalid('block target requires a non-empty block name');
      const radiusRaw = readField(value, 'radius');
      if (radiusRaw === undefined) return { ok: true, value: { kind: 'block', block } };
      const radius = toFiniteNumber(radiusRaw);
      if (radius === null || radius <= 0) return invalid('block target radius must be a positive finite number');
      return { ok: true, value: { kind: 'block', block, radius } };
    }
    case 'entity': {
      const selector = parseEntitySelector(value);
      if (!selector.ok) return invalid(selector.message);
      if (!hasEntitySelector(selector.value)) return invalid('entity target requires player, entityId or type');
      return { ok: true, value: { kind: 'entity', ...selector.value } };
    }
    case 'place': {
      const fields: { placeId?: string; placeType?: string; label?: string } = {};
      let provided = 0;
      for (const key of ['placeId', 'placeType', 'label'] as const) {
        const raw = readField(value, key);
        if (raw === undefined) continue;
        const text = readNonEmptyString(raw);
        if (!text) return invalid(`place target ${key} must be a non-empty string`);
        fields[key] = text;
        provided += 1;
      }
      if (provided === 0) return invalid('place target requires placeId, placeType or label');
      return { ok: true, value: { kind: 'place', ...fields } };
    }
    case 'waypoint': {
      const name = readNonEmptyString(readField(value, 'name'));
      if (!name) return invalid('waypoint target requires a non-empty name');
      return { ok: true, value: { kind: 'waypoint', name } };
    }
    default:
      return invalid('target.kind must be one of position, block, entity, place, waypoint');
  }
}

function parseFollowTarget(value: unknown): Parsed<FollowTarget> {
  if (!isRecord(value)) return invalid('follow target must be an object');
  const kind = readField(value, 'kind');
  if (kind !== undefined && kind !== 'entity') return invalid("follow target kind must be 'entity'");
  const selector = parseEntitySelector(value);
  if (!selector.ok) return invalid(selector.message);
  if (!hasEntitySelector(selector.value)) return invalid('follow target requires player, entityId or type');
  return { ok: true, value: selector.value };
}

function validateGotoArgs(args: GotoArgs): Parsed<NormalizedGotoOptions> {
  const target = parseTarget(args.target);
  if (!target.ok) return invalid(target.message);
  const range = parseOptionalNumber(args.range, 'range', 0, 256);
  if (!range.ok) return invalid(range.message);
  const timeoutMs = parseOptionalNumber(args.timeoutMs, 'timeoutMs', 1, MAX_TIMEOUT_MS);
  if (!timeoutMs.ok) return invalid(timeoutMs.message);
  const dimension = parseDimensionOption(args.dimension);
  if (!dimension.ok) return invalid(dimension.message);
  const stepMs = parseOptionalNumber(args.stepMs, 'stepMs', 40, 800);
  if (!stepMs.ok) return invalid(stepMs.message);
  const nodesPerPlan = parseOptionalNumber(args.nodesPerPlan, 'nodesPerPlan', 1, 8, true);
  if (!nodesPerPlan.ok) return invalid(nodesPerPlan.message);
  const progressive = parseOptionalBoolean(args.progressive, 'progressive');
  if (!progressive.ok) return invalid(progressive.message);
  const progressiveStep = parseOptionalNumber(args.progressiveStep, 'progressiveStep', 4, 32, true);
  if (!progressiveStep.ok) return invalid(progressiveStep.message);
  const progressiveThreshold = parseOptionalNumber(args.progressiveThreshold, 'progressiveThreshold', 1, 64, true);
  if (!progressiveThreshold.ok) return invalid(progressiveThreshold.message);
  const avoidHostileMobs = parseOptionalBoolean(args.avoidHostileMobs, 'avoidHostileMobs');
  if (!avoidHostileMobs.ok) return invalid(avoidHostileMobs.message);
  return {
    ok: true,
    value: {
      target: target.value,
      range: range.value,
      timeoutMs: timeoutMs.value,
      dimension: dimension.value,
      allowBreak: args.allowBreak === true,
      allowPlace: args.allowPlace === true,
      allowWater: args.allowWater === true && args.dryOnly !== true,
      dryOnly: args.dryOnly === true,
      avoidHostileMobs: avoidHostileMobs.value,
      background: args.background === true,
      emergencyEscape: args.emergencyEscape === true,
      stepMs: stepMs.value,
      nodesPerPlan: nodesPerPlan.value,
      progressive: progressive.value,
      progressiveStep: progressiveStep.value,
      progressiveThreshold: progressiveThreshold.value,
    },
  };
}

function validateFollowArgs(args: FollowArgs): Parsed<NormalizedFollowOptions> {
  const target = parseFollowTarget(args.target);
  if (!target.ok) return invalid(target.message);
  const rangeOpt = parseOptionalNumber(args.range, 'range', 1, 32);
  if (!rangeOpt.ok) return invalid(rangeOpt.message);
  const distanceOpt = parseOptionalNumber(args.distance, 'distance', 1, 32);
  if (!distanceOpt.ok) return invalid(distanceOpt.message);
  const timeoutMs = parseOptionalNumber(args.timeoutMs, 'timeoutMs', 1, MAX_TIMEOUT_MS);
  if (!timeoutMs.ok) return invalid(timeoutMs.message);
  const dimension = parseDimensionOption(args.dimension);
  if (!dimension.ok) return invalid(dimension.message);
  const once = parseOptionalBoolean(args.once, 'once');
  if (!once.ok) return invalid(once.message);
  const pollMs = parseOptionalNumber(args.pollMs, 'pollMs', 10, 5000);
  if (!pollMs.ok) return invalid(pollMs.message);
  const stepTimeoutMs = parseOptionalNumber(args.stepTimeoutMs, 'stepTimeoutMs', 50, 30_000);
  if (!stepTimeoutMs.ok) return invalid(stepTimeoutMs.message);
  const stepMs = parseOptionalNumber(args.stepMs, 'stepMs', 40, 800);
  if (!stepMs.ok) return invalid(stepMs.message);
  return {
    ok: true,
    value: {
      target: target.value,
      range: rangeOpt.value ?? distanceOpt.value ?? DEFAULT_FOLLOW_RANGE,
      timeoutMs: timeoutMs.value,
      dimension: dimension.value,
      allowBreak: args.allowBreak === true,
      allowPlace: args.allowPlace === true,
      allowWater: args.allowWater === true,
      background: args.background === true,
      once: once.value === true,
      pollMs: pollMs.value ?? DEFAULT_POLL_MS,
      stepTimeoutMs: stepTimeoutMs.value ?? DEFAULT_STEP_TIMEOUT_MS,
      stepMs: stepMs.value,
    },
  };
}

function parseEntity(value: unknown): ParsedEntity | null {
  if (!isRecord(value)) return null;
  const positionRaw = readField(value, 'position') ?? value;
  const position = normalizePosition(positionRaw, false);
  if (!position) return null;
  const rawId = readField(value, 'id') ?? readField(value, 'entityId');
  const id = typeof rawId === 'number' || typeof rawId === 'string' ? rawId : null;
  const username = readNonEmptyString(readField(value, 'username'));
  const name = readNonEmptyString(readField(value, 'name'));
  const displayName = readNonEmptyString(readField(value, 'displayName'));
  const type = readNonEmptyString(readField(value, 'type'));
  let label = username ?? displayName ?? name ?? type ?? 'entity';
  if (username === null && displayName === null && name === null && type === null && id !== null) {
    label = `entity:${String(id)}`;
  }
  return { id, username, name, displayName, type, position, label };
}

function entityMatches(selector: EntitySelector, entity: ParsedEntity): boolean {
  if (selector.entityId !== undefined) {
    if (entity.id === null || String(entity.id) !== String(selector.entityId)) return false;
  }
  if (selector.player !== undefined) {
    const wanted = selector.player.toLowerCase();
    const names = [entity.username, entity.name, entity.displayName]
      .filter((value): value is string => value !== null)
      .map((value) => value.toLowerCase());
    if (!names.includes(wanted)) return false;
  }
  if (selector.type !== undefined) {
    const wanted = selector.type.toLowerCase();
    const types = [entity.type, entity.name]
      .filter((value): value is string => value !== null)
      .map((value) => value.toLowerCase());
    if (!types.includes(wanted)) return false;
  }
  return true;
}

function describeSelector(selector: EntitySelector): string {
  const parts: string[] = [];
  if (selector.player !== undefined) parts.push(`player=${selector.player}`);
  if (selector.entityId !== undefined) parts.push(`entityId=${String(selector.entityId)}`);
  if (selector.type !== undefined) parts.push(`type=${selector.type}`);
  return parts.join(', ');
}

function positionSatisfies(position: NavigationPosition, goal: PlannerGoal): boolean {
  switch (goal.kind) {
    case 'near':
      if (goal.positionTarget === true) {
        if (goal.range === 0) return blockKey(position.x, position.y, position.z) === blockKey(goal.x, goal.y, goal.z);
        return distance3D(position, goal) <= goal.range;
      }
      // Keep the established interaction tolerance for block/entity/place/waypoint targets.
      return distance3D(position, goal) <= goal.range + 0.55;
    case 'follow':
      return horizontalDistance(position, goal) <= goal.range;
    case 'xz':
      return horizontalDistance(position, goal) <= goal.range + 0.45;
  }
}

function acceptancePosition(state: NavigationWorldState, goal: PlannerGoal): NavigationPosition | null | undefined {
  return goal.positionTarget === true && goal.range > 0
    ? state.actualPosition ?? state.position
    : state.position;
}

function stateSatisfies(state: NavigationWorldState, goal: PlannerGoal): boolean {
  const position = acceptancePosition(state, goal);
  return position ? positionSatisfies(position, goal) : false;
}

function goalDistance(position: NavigationPosition, goal: PlannerGoal): number {
  if (goal.kind === 'follow' || goal.kind === 'xz') return horizontalDistance(position, goal);
  return distance3D(position, goal);
}

function gridState(state: NavigationWorldState, position: NavigationPosition): NavigationWorldState {
  if (state.onGround !== true || state.inWater === true || state.inLava === true) {
    return { ...state, position };
  }
  const top = Math.ceil(position.y);
  if (top === position.y || top - position.y > 0.125) return { ...state, position };
  return { ...state, position: { x: position.x, y: top, z: position.z } };
}

/* ---------------------------------- service --------------------------------- */

export class NavigationService {
  private readonly deps: NavigationServiceDeps;
  private readonly config: NavConfig;
  private readonly guardOverrides: NavigationGuardInput;
  private readonly tasks = new Map<string, TaskRecord>();
  private activeTaskId: string | null = null;
  private admissionPending = false;
  private admissionGeneration = 0;
  private sequence = 0;
  private lastManualStopAt = 0;
  private releasePromise: Promise<void> = Promise.resolve();

  constructor(deps: NavigationServiceDeps) {
    this.deps = deps;
    this.config = createNavConfig(deps.config ?? {});
    this.guardOverrides = deps.guard ?? {};
  }

  /* ------------------------------- public API ------------------------------ */

  /** Includes admissions before a task has an ID and movement cleanup after it ends. */
  async isBusy(): Promise<boolean> {
    await this.releasePromise;
    return this.admissionPending || this.activeTask() !== null;
  }

  async goto(args: GotoArgs, ctx: ActionContext): Promise<NavigationTaskResult> {
    const validated = validateGotoArgs(args);
    if (!validated.ok) {
      return this.immediateFailure('goto', 'failed', 'INVALID_ARGS', validated.message, CODES.INVALID_ARGS, validated.details);
    }
    const options = validated.value;
    const signal = ctx.signal;
    const isSignalAborted = (): boolean => signal?.aborted === true;
    if (isSignalAborted()) {
      return this.immediateFailure('goto', 'cancelled', NAV_REASONS.CANCELLED, signal !== undefined ? signalReason(signal) : 'Navigation cancelled', CODES.CANCELLED, undefined, 'cancelled');
    }
    const busy = this.activeTask();
    if (this.admissionPending) {
      return this.immediateFailure('goto', 'failed', 'BUSY', 'Navigation task admission is in progress', CODES.ACTION_FAILED);
    }
    if (busy) {
      return this.immediateFailure(
        'goto',
        'failed',
        'BUSY',
        'Navigation task already running',
        CODES.ACTION_FAILED,
        {
          activeTaskId: busy.taskId,
          activeAction: busy.action,
          ...(busy.targetLabel !== null ? { activeTarget: busy.targetLabel } : {}),
        },
      );
    }
    const admissionGen = this.admissionGeneration;
    this.admissionPending = true;
    let task: TaskRecord;
    let state: NavigationWorldState;
    let currentDimension: string;
    try {
      const initial = await this.initialState('goto');
      if (this.admissionGeneration !== admissionGen || isSignalAborted()) {
        return this.immediateFailure('goto', 'cancelled', NAV_REASONS.CANCELLED, 'Navigation cancelled during admission', CODES.CANCELLED, undefined, 'cancelled');
      }
      if (!initial.ok) {
        return initial.failure;
      }
      state = initial.state;
      currentDimension = normalizeDimensionName(state.dimension ?? ctx.identity.dimension);
      if (options.dimension !== undefined && options.dimension !== currentDimension) {
        return this.immediateFailure(
          'goto',
          'failed',
          'DIMENSION_MISMATCH',
          `Target dimension ${options.dimension} does not match current dimension ${currentDimension}`,
          CODES.INVALID_ARGS,
          { requestedDimension: options.dimension, currentDimension },
        );
      }
      const timeoutMs = options.timeoutMs ?? DEFAULT_GOTO_TIMEOUT_MS;
      task = this.createTask('goto', ctx, timeoutMs);
      task.emergencyEscape = options.emergencyEscape;
    } finally {
      if (this.admissionGeneration === admissionGen) {
        this.admissionPending = false;
      }
    }
    if (!this.checkpoint(task)) return this.snapshot(task);
    let resolved: ResolveTargetResult;
    try {
      resolved = await this.resolveTarget(options.target, {
        state,
        dimension: currentDimension,
        identity: ctx.identity,
        range: options.range,
      });
    } catch (error: unknown) {
      this.finalize(task, 'failed', {
        state: 'failed',
        reason: errorReasonOf(error) ?? 'TARGET_LOOKUP_FAILED',
        message: messageOf(error),
        errorCode: errorCodeOf(error, CODES.ACTION_FAILED),
        endedBy: 'resolve_failed',
      });
      await this.releasePromise;
      return this.snapshot(task);
    }
    if (task.state !== 'running') return this.snapshot(task);
    if (!resolved.ok) {
      this.finalize(task, 'failed', {
        state: 'failed',
        reason: resolved.reason,
        message: resolved.message,
        errorCode: resolved.code,
        errorDetails: resolved.details,
        endedBy: 'resolve_failed',
      });
      await this.releasePromise;
      return this.snapshot(task);
    }
    const target = resolved.target;
    task.position = state.position ?? null;
    task.targetPosition = target.position;
    task.targetKind = target.kind;
    task.targetLabel = target.label ?? null;
    task.stale = target.stale ? true : null;
    void this.executeTask(task, () => this.runGoto(task, options, target));
    if (options.background) return this.snapshot(task);
    const result = await task.done;
    await this.releasePromise;
    return result;
  }

  async follow(args: FollowArgs, ctx: ActionContext): Promise<NavigationTaskResult> {
    const validated = validateFollowArgs(args);
    if (!validated.ok) {
      return this.immediateFailure('follow', 'failed', 'INVALID_ARGS', validated.message, CODES.INVALID_ARGS, validated.details);
    }
    const options = validated.value;
    const signal = ctx.signal;
    const isSignalAborted = (): boolean => signal?.aborted === true;
    if (isSignalAborted()) {
      return this.immediateFailure('follow', 'cancelled', NAV_REASONS.CANCELLED, signal !== undefined ? signalReason(signal) : 'Navigation cancelled', CODES.CANCELLED, undefined, 'cancelled');
    }
    const busy = this.activeTask();
    if (this.admissionPending) {
      return this.immediateFailure('follow', 'failed', 'BUSY', 'Navigation task admission is in progress', CODES.ACTION_FAILED);
    }
    if (busy) {
      return this.immediateFailure(
        'follow',
        'failed',
        'BUSY',
        'Navigation task already running',
        CODES.ACTION_FAILED,
        {
          activeTaskId: busy.taskId,
          activeAction: busy.action,
          ...(busy.targetLabel !== null ? { activeTarget: busy.targetLabel } : {}),
        },
      );
    }
    const admissionGen = this.admissionGeneration;
    this.admissionPending = true;
    let task: TaskRecord;
    let state: NavigationWorldState;
    try {
      const initial = await this.initialState('follow');
      if (this.admissionGeneration !== admissionGen || isSignalAborted()) {
        return this.immediateFailure('follow', 'cancelled', NAV_REASONS.CANCELLED, 'Navigation cancelled during admission', CODES.CANCELLED, undefined, 'cancelled');
      }
      if (!initial.ok) {
        return initial.failure;
      }
      state = initial.state;
      const currentDimension = normalizeDimensionName(state.dimension ?? ctx.identity.dimension);
      if (options.dimension !== undefined && options.dimension !== currentDimension) {
        return this.immediateFailure(
          'follow',
          'failed',
          'DIMENSION_MISMATCH',
          `Target dimension ${options.dimension} does not match current dimension ${currentDimension}`,
          CODES.INVALID_ARGS,
          { requestedDimension: options.dimension, currentDimension },
        );
      }
      const timeoutMs = options.timeoutMs ?? DEFAULT_FOLLOW_TIMEOUT_MS;
      task = this.createTask('follow', ctx, timeoutMs);
    } finally {
      if (this.admissionGeneration === admissionGen) {
        this.admissionPending = false;
      }
    }
    if (!this.checkpoint(task)) return this.snapshot(task);
    let found: FindEntityResult;
    try {
      found = await this.findEntityTarget(options.target, state);
    } catch (error: unknown) {
      this.finalize(task, 'failed', {
        state: 'failed',
        reason: errorReasonOf(error) ?? 'TARGET_LOOKUP_FAILED',
        message: messageOf(error),
        errorCode: errorCodeOf(error, CODES.ACTION_FAILED),
        endedBy: 'target_not_found',
        following: false,
      });
      await this.releasePromise;
      return this.snapshot(task);
    }
    if (task.state !== 'running') return this.snapshot(task);
    if (!found.ok) {
      this.finalize(task, 'failed', {
        state: 'failed',
        reason: found.reason,
        message: found.message,
        errorCode: found.code,
        endedBy: 'target_not_found',
        following: false,
      });
      await this.releasePromise;
      return this.snapshot(task);
    }
    task.position = state.position ?? null;
    task.targetPosition = found.position;
    task.targetKind = 'entity';
    task.targetLabel = found.entity.label;
    task.distance = horizontalDistance(state.position ?? { x: 0, y: 0, z: 0 }, found.position);
    task.following = true;
    void this.executeTask(task, () => this.runFollow(task, options));
    if (options.background) return this.snapshot(task);
    const result = await task.done;
    await this.releasePromise;
    return result;
  }

  isRecentlyStopped(windowMs = 6000): boolean {
    if (this.lastManualStopAt <= 0) return false;
    return this.deps.clock.nowMs() - this.lastManualStopAt < windowMs;
  }

  async stop(taskId?: string, cancelReason = 'Navigation cancelled by mc_stop'): Promise<NavigationStopResult> {
    if (!/Preempted by|Self-defense|Drowning escape|Hazard nearby|Dense hazard/i.test(cancelReason)) {
      this.lastManualStopAt = this.deps.clock.nowMs();
    }
    if (taskId !== undefined) {
      const task = this.tasks.get(taskId);
      if (!task) {
        return {
          ok: false,
          action: 'stop',
          stopped: false,
          taskId,
          state: 'idle',
          reason: 'TASK_NOT_FOUND',
          message: 'Unknown navigation taskId',
        };
      }
      if (task.state !== 'running') {
        return {
          ok: true,
          action: 'stop',
          stopped: false,
          taskId: task.taskId,
          state: task.state,
          cancelReason,
        };
      }
      this.cancelTask(task, cancelReason);
      await this.releasePromise;
      return {
        ok: true,
        action: 'stop',
        stopped: true,
        taskId: task.taskId,
        state: 'cancelled',
        cancelReason,
        reason: NAV_REASONS.CANCELLED,
      };
    }
    const wasAdmitting = this.admissionPending;
    this.admissionGeneration += 1;
    this.admissionPending = false;
    const active = this.activeTask();
    if (!active) {
      await this.releasePromise;
      return {
        ok: true,
        action: 'stop',
        stopped: wasAdmitting,
        taskId: null,
        state: wasAdmitting ? 'cancelled' : 'idle',
        cancelReason,
        ...(wasAdmitting ? { reason: NAV_REASONS.CANCELLED } : {}),
      };
    }
    this.cancelTask(active, cancelReason);
    await this.releasePromise;
    return {
      ok: true,
      action: 'stop',
      stopped: true,
      taskId: active.taskId,
      state: 'cancelled',
      cancelReason,
      reason: NAV_REASONS.CANCELLED,
    };
  }

  status(taskId?: string): NavigationStatusResult {
    if (taskId !== undefined) {
      const task = this.tasks.get(taskId);
      if (!task) {
        return {
          ok: false,
          action: 'status',
          state: 'not_found',
          running: false,
          engine: NAV_ENGINE,
          taskId,
          activeTaskId: this.activeTaskId,
          reason: 'TASK_NOT_FOUND',
          message: 'Unknown navigation taskId',
          tasks: this.listTasks(),
        };
      }
      return this.snapshot(task);
    }
    const active = this.activeTask();
    if (active) return this.snapshot(active);
    return {
      ok: true,
      action: 'status',
      state: 'idle',
      running: false,
      engine: NAV_ENGINE,
      taskId: null,
      activeTaskId: null,
      tasks: this.listTasks(),
    };
  }

  getTask(taskId: string): NavigationTaskResult | null {
    const task = this.tasks.get(taskId);
    return task ? this.snapshot(task) : null;
  }

  listTasks(): readonly NavigationTaskResult[] {
    const output: NavigationTaskResult[] = [];
    for (const task of this.tasks.values()) output.push(this.snapshot(task));
    output.sort((a, b) => {
      const taskA = a.taskId === undefined ? undefined : this.tasks.get(a.taskId);
      const taskB = b.taskId === undefined ? undefined : this.tasks.get(b.taskId);
      return (taskA?.sequence ?? 0) - (taskB?.sequence ?? 0);
    });
    return output;
  }

  list(): readonly NavigationTaskResult[] {
    return this.listTasks();
  }

  /* ----------------------------- task lifecycle ---------------------------- */

  private activeTask(): TaskRecord | null {
    if (this.activeTaskId === null) return null;
    const task = this.tasks.get(this.activeTaskId);
    return task?.state === 'running' ? task : null;
  }

  private isRunning(task: TaskRecord): boolean {
    return task.state === 'running';
  }

  private createTask(action: NavigationTaskType, ctx: ActionContext, timeoutMs: number): TaskRecord {
    const now = this.deps.clock.nowMs();
    const timeoutDeadline = now + timeoutMs;
    const deadlineMs = ctx.deadlineMs !== undefined ? Math.min(timeoutDeadline, ctx.deadlineMs) : timeoutDeadline;
    const taskId = this.deps.ids.uuid();
    const { promise, resolve } = Promise.withResolvers<NavigationTaskResult>();
    const controller = new AbortController();
    const task: TaskRecord = {
      taskId,
      action,
      identity: ctx.identity,
      startedAt: now,
      deadlineMs,
      controller,
      done: promise,
      resolveDone: resolve,
      sequence: ++this.sequence,
      blockedNodes: new Set<string>(),
      emergencyEscape: false,
      state: 'running',
      endedAt: null,
      position: null,
      targetPosition: null,
      targetKind: null,
      targetLabel: null,
      distance: null,
      arrived: null,
      following: null,
      endedBy: null,
      reason: null,
      message: null,
      error: null,
      stale: null,
      verified: null,
      route: null,
      moves: 0,
      replans: 0,
      blocksDug: 0,
      blocksPlaced: 0,
      failedMoves: 0,
      pathLength: null,
      damageWindow: null,
      detachedSignal: null,
      planAhead: null,
    };
    this.tasks.set(taskId, task);
    this.activeTaskId = taskId;
    const signal = ctx.signal;
    if (signal) {
      const onAbort = (): void => {
        this.cancelTask(task, signalReason(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      task.detachedSignal = (): void => {
        signal.removeEventListener('abort', onAbort);
      };
    }
    this.emitEvent('start', task, `${action} navigation started`);
    return task;
  }

  private snapshot(task: TaskRecord): NavigationTaskResult {
    const now = this.deps.clock.nowMs();
    const endedAt = task.endedAt ?? now;
    const progress: NavigationProgress = {
      moves: task.moves,
      replans: task.replans,
      blocksDug: task.blocksDug,
      blocksPlaced: task.blocksPlaced,
      ...(task.pathLength !== null ? { pathLength: task.pathLength } : {}),
      ...(task.distance !== null ? { distance: task.distance } : {}),
      ...(task.following !== null ? { following: task.following } : {}),
      ...(task.position !== null ? { position: task.position } : {}),
      ...(task.targetPosition !== null ? { target: task.targetPosition } : {}),
      ...(task.route !== null ? { route: task.route } : {}),
    };
    const navReason = task.reason ?? '';
    const wantsTerrainView = (task.state === 'failed' || task.state === 'timeout')
      && !/^(DANGER_|CANCELLED|DISCONNECTED|BUSY|INVALID_ARGS|DIMENSION_MISMATCH|SAFETY|ZONE_|PROTECTED)/.test(navReason);
    return {
      ok: task.state === 'running' || task.state === 'completed',
      action: task.action,
      state: task.state,
      running: task.state === 'running',
      engine: NAV_ENGINE,
      taskId: task.taskId,
      startedAt: task.startedAt,
      elapsedMs: Math.max(0, endedAt - task.startedAt),
      deadlineMs: task.deadlineMs,
      progress,
      ...(task.position !== null ? { position: task.position } : {}),
      ...(task.targetPosition !== null ? { target: task.targetPosition } : {}),
      ...(task.targetKind !== null ? { targetKind: task.targetKind } : {}),
      ...(task.targetLabel !== null ? { targetLabel: task.targetLabel } : {}),
      ...(task.distance !== null ? { distance: task.distance } : {}),
      ...(task.reason !== null ? { reason: task.reason } : {}),
      ...(task.message !== null
        ? { message: wantsTerrainView && !task.message.includes('drone_image') ? `${task.message}（先看地形：mc_observe({"action":"drone_image","radius":10}) 或无视觉模型用 action:"slices"）` : task.message }
        : {}),
      ...(task.error !== null ? { error: task.error } : {}),
      ...(task.arrived !== null ? { arrived: task.arrived } : {}),
      ...(task.following !== null ? { following: task.following } : {}),
      ...(task.endedBy !== null ? { endedBy: task.endedBy } : {}),
      ...(task.stale !== null ? { stale: task.stale } : {}),
      ...(task.verified !== null ? { verified: task.verified } : {}),
      ...(task.route !== null ? { route: task.route } : {}),
      ...(wantsTerrainView
        ? {
            nextToolCall: { tool: 'mc_observe', arguments: { action: 'drone_image', radius: 10 } },
            hint: '寻路受阻先看清地形：调用 nextToolCall 看四格三视图（俯视图+双斜视图+水平剖切面）；若图片显示 [image unavailable] 或你不支持看图，改调 mc_observe({"action":"slices","radius":10}) 看纯文字三视图，然后按图中连通洞道分段 mc_goto。',
          }
        : {}),
    };
  }

  private finalize(task: TaskRecord, state: NavigationFinalState, outcome: TaskOutcome = { state: 'failed' }): NavigationTaskResult {
    if (task.state !== 'running') return this.snapshot(task);
    task.state = state;
    task.endedAt = this.deps.clock.nowMs();
    if (task.detachedSignal) {
      task.detachedSignal();
      task.detachedSignal = null;
    }
    if (outcome.position !== undefined) task.position = outcome.position;
    if (outcome.distance !== undefined) task.distance = outcome.distance;
    if (outcome.arrived !== undefined) task.arrived = outcome.arrived;
    if (outcome.following !== undefined) task.following = outcome.following;
    if (outcome.endedBy !== undefined) task.endedBy = outcome.endedBy;
    if (outcome.stale !== undefined) task.stale = outcome.stale;
    if (outcome.verified !== undefined) task.verified = outcome.verified;
    const fallbackReason = state === 'completed'
      ? NAV_REASONS.ARRIVED
      : state === 'cancelled'
        ? NAV_REASONS.CANCELLED
        : state === 'timeout'
          ? NAV_REASONS.TIMEOUT
          : 'FAILED';
    const reason = outcome.reason ?? fallbackReason;
    const message = outcome.message ?? (
      state === 'completed'
        ? 'Navigation completed'
        : state === 'cancelled'
          ? 'Navigation cancelled'
          : state === 'timeout'
            ? 'Navigation timed out'
            : 'Navigation failed'
    );
    task.reason = reason;
    task.message = message;
    if (state === 'completed') {
      task.error = null;
    } else {
      const code = outcome.errorCode ?? (
        state === 'timeout' ? CODES.TIMEOUT : state === 'cancelled' ? CODES.CANCELLED : CODES.ACTION_FAILED
      );
      task.error = {
        code,
        reason,
        message,
        ...(outcome.errorDetails !== undefined ? { details: outcome.errorDetails } : {}),
      };
    }
    task.planAhead = null;
    task.controller.abort();
    if (this.activeTaskId === task.taskId) this.activeTaskId = null;
    const snapshot = this.snapshot(task);
    this.scheduleRelease();
    task.resolveDone(snapshot);
    const eventType: NavigationEventType = state === 'completed'
      ? 'task_completed'
      : state === 'cancelled'
        ? 'task_cancelled'
        : state === 'timeout'
          ? 'task_timeout'
          : 'task_failed';
    this.emitEvent(eventType, task, message, snapshot);
    this.notifyFinished(snapshot);
    this.trimHistory();
    return snapshot;
  }

  private cancelTask(task: TaskRecord, cancelReason: string): NavigationTaskResult {
    return this.finalize(task, 'cancelled', {
      state: 'cancelled',
      reason: NAV_REASONS.CANCELLED,
      message: cancelReason,
      errorCode: CODES.CANCELLED,
      endedBy: 'cancelled',
    });
  }

  private checkpoint(task: TaskRecord): boolean {
    if (task.state !== 'running') return false;
    if (this.deps.clock.nowMs() >= task.deadlineMs) {
      this.finalize(task, 'timeout', {
        state: 'timeout',
        reason: NAV_REASONS.TIMEOUT,
        message: 'Navigation timed out',
        errorCode: CODES.TIMEOUT,
        endedBy: 'timeout',
      });
      return false;
    }
    return true;
  }

  private async executeTask(task: TaskRecord, work: () => Promise<TaskOutcome | null>): Promise<void> {
    try {
      await this.releasePromise;
      if (task.state !== 'running') return;
      const outcome = await work();
      if (!this.isRunning(task)) return;
      if (outcome) {
        this.finalize(task, outcome.state, outcome);
      } else {
        this.finalize(task, 'failed', {
          state: 'failed',
          reason: NAV_REASONS.INTERNAL_ERROR,
          message: 'Navigation task ended without a result',
          errorCode: CODES.INTERNAL_ERROR,
          endedBy: 'error',
        });
      }
    } catch (error) {
      if (task.state !== 'running') return;
      const code = errorCodeOf(error, CODES.ACTION_FAILED);
      const reason = errorReasonOf(error) ?? code;
      const detailsRaw = isRecord(error) ? readField(error, 'details') : undefined;
      this.finalize(task, 'failed', {
        state: 'failed',
        reason,
        message: messageOf(error),
        errorCode: code,
        ...(detailsRaw !== undefined ? { errorDetails: detailsRaw } : {}),
        endedBy: 'error',
      });
    }
  }

  private scheduleRelease(): void {
    const mover = this.deps.mover;
    if (!mover.release) return;
    const previous = this.releasePromise;
    this.releasePromise = previous.then(async () => {
      try {
        await mover.release?.();
      } catch (error) {
        this.deps.logger?.debug('navigation control release failed', { error: messageOf(error) });
      }
    });
  }

  private emitEvent(type: NavigationEventType, task: TaskRecord | null, message?: string, data?: unknown): void {
    const sink = this.deps.events;
    if (!sink) return;
    const event: NavigationEvent = {
      type,
      taskId: task?.taskId ?? null,
      atMs: this.deps.clock.nowMs(),
      ...(message !== undefined ? { message } : {}),
      ...(data !== undefined ? { data } : {}),
    };
    try {
      sink.emit(event);
    } catch (error) {
      this.deps.logger?.debug('navigation event listener failed', { error: messageOf(error) });
    }
  }

  private notifyFinished(result: NavigationTaskResult): void {
    const callback = this.deps.onTaskFinished;
    if (!callback) return;
    try {
      callback(result);
    } catch (error) {
      this.deps.logger?.debug('navigation finish callback failed', { error: messageOf(error) });
    }
  }

  private trimHistory(): void {
    const limit = clampInt(this.deps.taskHistoryLimit ?? 50, 1, 500, 50);
    if (this.tasks.size <= limit) return;
    const finished = [...this.tasks.values()]
      .filter((task) => task.state !== 'running')
      .sort((a, b) => a.sequence - b.sequence);
    let remaining = this.tasks.size;
    for (const task of finished) {
      if (remaining <= limit) break;
      this.tasks.delete(task.taskId);
      remaining -= 1;
    }
  }

  private immediateFailure(
    action: NavigationTaskType,
    state: Exclude<NavigationFinalState, 'timeout'> | 'timeout',
    reason: string,
    message: string,
    code: string,
    details?: unknown,
    endedBy?: string,
  ): NavigationTaskResult {
    const now = this.deps.clock.nowMs();
    return {
      ok: false,
      action,
      state,
      running: false,
      engine: NAV_ENGINE,
      startedAt: now,
      elapsedMs: 0,
      deadlineMs: now,
      reason,
      message,
      error: {
        code,
        reason,
        message,
        ...(details !== undefined ? { details } : {}),
      },
      ...(endedBy !== undefined ? { endedBy } : {}),
    };
  }

  /* ------------------------------- world reads ------------------------------ */

  private normalizeRawState(raw: NavigationWorldState | null | undefined): NavigationWorldState | null {
    if (!raw || raw.inWorld === false) return null;
    const position = normalizePosition(raw.position, false);
    if (!position) return null;
    return { ...gridState(raw, position), actualPosition: position };
  }

  private async readState(): Promise<NavigationWorldState | null> {
    const raw = await this.deps.world.state();
    return this.normalizeRawState(raw);
  }

  private async initialState(
    action: NavigationTaskType,
  ): Promise<{ readonly ok: true; readonly state: NavigationWorldState } | { readonly ok: false; readonly failure: NavigationTaskResult }> {
    try {
      const state = await this.readState();
      if (!state) {
        return {
          ok: false,
          failure: this.immediateFailure(action, 'failed', 'NOT_IN_WORLD', 'Player is not in a world', CODES.NOT_IN_WORLD),
        };
      }
      return { ok: true, state };
    } catch (error) {
      return {
        ok: false,
        failure: this.immediateFailure(action, 'failed', 'BACKEND_ERROR', messageOf(error), errorCodeOf(error, CODES.BACKEND_ERROR)),
      };
    }
  }

  private async readBlocksNormalized(positions: readonly NavigationPosition[]): Promise<readonly NormalizedBlockRecord[]> {
    if (positions.length === 0) return [];
    const result: NavigationBlocksResult = await this.deps.world.blocksAt({ positions });
    const rows = extractList(result, 'blocks');
    const output: NormalizedBlockRecord[] = [];
    for (const row of rows) {
      const record = normalizeBlockRecord(row);
      if (record) output.push(record);
    }
    return output;
  }

  private async readBlockAt(x: number, y: number, z: number): Promise<NormalizedBlockRecord | null> {
    const blocks = await this.readBlocksNormalized([{ x, y, z }]);
    return blocks.find((block) => block.x === x && block.y === y && block.z === z) ?? null;
  }

  private async readPlannerEntities(): Promise<readonly unknown[]> {
    if (!this.deps.world.entities) return [];
    try {
      const result: NavigationEntitiesResult = await this.deps.world.entities({ radius: 18 });
      return extractList(result, 'entities');
    } catch (error) {
      this.deps.logger?.debug('navigation entity observation failed', { error: messageOf(error) });
      return [];
    }
  }

  private regionBounds(
    start: NavigationPosition,
    target: NavigationPosition,
    radius: number | null,
    terrain: boolean,
  ): PathBounds {
    const pathConfig = this.deps.pathfinder;
    let padding = radius === null
      ? clampInt(pathConfig?.regionPadding ?? 8, 1, 14, 8)
      : clampInt(radius, 4, 24, 16);
    const maxBlocks = clampInt(
      pathConfig?.regionMaxBlocks ?? DEFAULT_PATHFINDER_CONFIG.regionMaxBlocks,
      2000,
      32000,
      28000,
    );
    const yRadius = Math.max(4, Math.min(8, this.config.maxFallHeight + 3));
    const verticalSpan = Math.abs(target.y - start.y);
    const horizontal = Math.max(Math.abs(target.x - start.x), Math.abs(target.z - start.z));
    const height = terrain
      ? Math.max(
        yRadius,
        Math.min(
          Math.max(14, Math.ceil(verticalSpan / 2) + yRadius),
          horizontal + verticalSpan / 2 + 3,
          Math.floor(26000 / ((Math.abs(target.x - start.x) + 3) * (Math.abs(target.z - start.z) + 3))) - 1,
        ),
      )
      : yRadius;
    const maxYExtra = terrain ? height : Math.min(5, yRadius);
    const make = (pad: number): PathBounds => ({
      minX: Math.min(start.x, target.x) - pad,
      maxX: Math.max(start.x, target.x) + pad,
      minY: Math.min(start.y, target.y) - height,
      maxY: Math.max(start.y, target.y) + maxYExtra,
      minZ: Math.min(start.z, target.z) - pad,
      maxZ: Math.max(start.z, target.z) + pad,
    });
    let bounds = make(padding);
    const volume = (box: PathBounds): number =>
      (box.maxX - box.minX + 1) * (box.maxY - box.minY + 1) * (box.maxZ - box.minZ + 1);
    while (volume(bounds) > maxBlocks && padding > 1) {
      padding -= 1;
      bounds = make(padding);
    }
    if (volume(bounds) > 32000) {
      const shrinkHeight = (box: PathBounds): PathBounds => {
        const excess = Math.ceil((volume(box) - 30000) / ((box.maxX - box.minX + 1) * (box.maxZ - box.minZ + 1))) + 1;
        const trimBottom = Math.min(height - 4, Math.floor(excess / 2));
        const trimTop = Math.min(maxYExtra - 3, excess - trimBottom);
        return { ...box, minY: box.minY + Math.max(0, trimBottom), maxY: box.maxY - Math.max(0, trimTop) };
      };
      bounds = shrinkHeight(bounds);
    }
    if (volume(bounds) > 32000) {
      throw new AgentError(CODES.INVALID_ARGS, 'Navigation region is too large. Reduce the segment length or vertical distance.', {
        bounds,
        volume: volume(bounds),
      });
    }
    return bounds;
  }

  private async readRegion(
    start: NavigationPosition,
    target: NavigationPosition,
    radius: number | null,
    terrain: boolean,
  ): Promise<{ readonly bounds: PathBounds; readonly blocks: readonly unknown[] }> {
    const bounds = this.regionBounds(start, target, radius, terrain);
    if (this.deps.world.blocksBox) {
      const boxed: NavigationBlocksResult = await this.deps.world.blocksBox(bounds);
      const blocks = extractList(boxed, 'blocks');
      if (blocks.length > 0) return { bounds, blocks };
    }
    const positions: NavigationPosition[] = [];
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
      for (let y = bounds.minY; y <= bounds.maxY; y += 1) {
        for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) positions.push({ x, y, z });
      }
    }
    const blocks: unknown[] = [];
    for (let index = 0; index < positions.length; index += REGION_BATCH_SIZE) {
      const result: NavigationBlocksResult = await this.deps.world.blocksAt({
        positions: positions.slice(index, index + REGION_BATCH_SIZE),
      });
      blocks.push(...extractList(result, 'blocks'));
    }
    return { bounds, blocks };
  }

  /* ------------------------------ target resolves --------------------------- */

  private async findEntityTarget(selector: EntitySelector, state: NavigationWorldState): Promise<FindEntityResult> {
    if (!this.deps.world.entities) {
      return {
        ok: false,
        reason: 'UNSUPPORTED_TARGET',
        message: 'World port does not support entity queries',
        code: CODES.UNSUPPORTED_BY_MODE,
      };
    }
    let raw: NavigationEntitiesResult;
    try {
      raw = await this.deps.world.entities({ radius: ENTITY_SEARCH_RADIUS });
    } catch (error) {
      return {
        ok: false,
        reason: 'TARGET_LOOKUP_FAILED',
        message: messageOf(error),
        code: errorCodeOf(error, CODES.BACKEND_ERROR),
      };
    }
    const rows = extractList(raw, 'entities');
    const candidates: ParsedEntity[] = [];
    for (const row of rows) {
      const entity = parseEntity(row);
      if (entity && entityMatches(selector, entity)) candidates.push(entity);
    }
    if (candidates.length === 0) {
      return {
        ok: false,
        reason: NAV_REASONS.TARGET_NOT_FOUND,
        message: `No entity matched ${describeSelector(selector)}`,
        code: CODES.ACTION_FAILED,
      };
    }
    const origin = state.position ?? { x: 0, y: 0, z: 0 };
    candidates.sort((a, b) => distance3D(origin, a.position) - distance3D(origin, b.position));
    const best = candidates[0];
    if (!best) {
      return {
        ok: false,
        reason: NAV_REASONS.TARGET_NOT_FOUND,
        message: `No entity matched ${describeSelector(selector)}`,
        code: CODES.ACTION_FAILED,
      };
    }
    return { ok: true, entity: best, position: best.position };
  }

  private async resolveTarget(target: NavigationTarget, env: ResolveTargetEnv): Promise<ResolveTargetResult> {
    switch (target.kind) {
      case 'position':
        return {
          ok: true,
          target: {
            kind: 'position',
            position: { x: target.x, y: target.y, z: target.z },
            range: env.range ?? 1,
            stale: false,
          },
        };
      case 'block': {
        if (!this.deps.world.findBlocks) {
          return {
            ok: false,
            reason: 'UNSUPPORTED_TARGET',
            message: 'World port does not support block search',
            code: CODES.UNSUPPORTED_BY_MODE,
          };
        }
        const blockName = normalizeBlockName(target.block);
        const radius = target.radius ?? DEFAULT_BLOCK_SEARCH_RADIUS;
        let raw: NavigationFindBlocksResult;
        try {
          raw = await this.deps.world.findBlocks({ blocks: [blockName], radius, maxCount: 1 });
        } catch (error) {
          return {
            ok: false,
            reason: 'TARGET_LOOKUP_FAILED',
            message: messageOf(error),
            code: errorCodeOf(error, CODES.BACKEND_ERROR),
          };
        }
        const rows = extractList(raw, 'blocks');
        let position: NavigationPosition | null = null;
        for (const row of rows) {
          const candidate = normalizePosition(row, true);
          if (candidate) {
            position = candidate;
            break;
          }
        }
        if (!position) {
          return {
            ok: false,
            reason: NAV_REASONS.TARGET_NOT_FOUND,
            message: `Block ${target.block} was not found within radius ${radius}`,
            code: CODES.ACTION_FAILED,
          };
        }
        return {
          ok: true,
          target: {
            kind: 'block',
            position,
            range: env.range ?? 2,
            label: target.block,
            stale: false,
          },
        };
      }
      case 'entity': {
        const found = await this.findEntityTarget(target, env.state);
        if (!found.ok) return { ok: false, reason: found.reason, message: found.message, code: found.code };
        return {
          ok: true,
          target: {
            kind: 'entity',
            position: found.position,
            range: env.range ?? 2,
            label: found.entity.label,
            stale: false,
          },
        };
      }
      case 'place':
        return this.resolvePlace(target, env);
      case 'waypoint':
        return this.resolveWaypoint(target, env);
    }
  }

  private async resolvePlace(target: PlaceTarget, env: ResolveTargetEnv): Promise<ResolveTargetResult> {
    const resolver = this.deps.places;
    if (!resolver) {
      return {
        ok: false,
        reason: 'UNSUPPORTED_TARGET',
        message: 'No place resolver is configured for place targets',
        code: CODES.UNSUPPORTED_BY_MODE,
      };
    }
    const query: PlaceResolveQuery = {
      identity: env.identity,
      dimension: env.dimension,
      ...(target.placeId !== undefined ? { placeId: target.placeId } : {}),
      ...(target.placeType !== undefined ? { placeType: target.placeType } : {}),
      ...(target.label !== undefined ? { label: target.label } : {}),
    };
    let resolution: NavigationResolution | null | undefined;
    try {
      resolution = await resolver.resolve(query);
    } catch (error) {
      return {
        ok: false,
        reason: 'TARGET_LOOKUP_FAILED',
        message: messageOf(error),
        code: errorCodeOf(error, CODES.BACKEND_ERROR),
      };
    }
    if (!resolution) {
      return {
        ok: false,
        reason: NAV_REASONS.TARGET_NOT_FOUND,
        message: 'Place target was not found',
        code: CODES.ACTION_FAILED,
      };
    }
    const position = normalizePosition(resolution.position, false);
    if (!position) {
      return {
        ok: false,
        reason: NAV_REASONS.TARGET_NOT_FOUND,
        message: 'Place resolver returned an invalid position',
        code: CODES.ACTION_FAILED,
      };
    }
    if (resolution.dimension !== undefined && resolution.dimension !== null) {
      const resolvedDimension = normalizeDimensionName(resolution.dimension);
      if (resolvedDimension !== env.dimension) {
        return {
          ok: false,
          reason: 'DIMENSION_MISMATCH',
          message: `Resolved place is in dimension ${resolvedDimension}, not ${env.dimension}`,
          code: CODES.INVALID_ARGS,
          details: { requestedDimension: resolvedDimension, currentDimension: env.dimension },
        };
      }
    }
    const verifyFn = resolver.verify?.bind(resolver);
    const label = resolution.label ?? target.label ?? target.placeId ?? target.placeType ?? 'place';
    return {
      ok: true,
      target: {
        kind: 'place',
        position,
        range: env.range ?? 2,
        label,
        stale: resolution.stale === true,
        ...(verifyFn
          ? {
            verify: (arrival: NavigationPosition): Promise<NavigationVerification | null | undefined> | NavigationVerification | null | undefined =>
              verifyFn({
                resolution,
                position: arrival,
                identity: env.identity,
                dimension: env.dimension,
                ...(target.placeId !== undefined ? { placeId: target.placeId } : {}),
                ...(target.placeType !== undefined ? { placeType: target.placeType } : {}),
                ...(target.label !== undefined ? { label: target.label } : {}),
              }),
          }
          : {}),
      },
    };
  }

  private async resolveWaypoint(target: WaypointTarget, env: ResolveTargetEnv): Promise<ResolveTargetResult> {
    const resolver = this.deps.waypoints;
    if (!resolver) {
      return {
        ok: false,
        reason: 'UNSUPPORTED_TARGET',
        message: 'No waypoint resolver is configured for waypoint targets',
        code: CODES.UNSUPPORTED_BY_MODE,
      };
    }
    const query: WaypointResolveQuery = {
      name: target.name,
      identity: env.identity,
      dimension: env.dimension,
    };
    let resolution: NavigationResolution | null | undefined;
    try {
      resolution = await resolver.resolve(query);
    } catch (error) {
      return {
        ok: false,
        reason: 'TARGET_LOOKUP_FAILED',
        message: messageOf(error),
        code: errorCodeOf(error, CODES.BACKEND_ERROR),
      };
    }
    if (!resolution) {
      return {
        ok: false,
        reason: NAV_REASONS.TARGET_NOT_FOUND,
        message: `Waypoint "${target.name}" was not found in this save/dimension`,
        code: CODES.ACTION_FAILED,
      };
    }
    const position = normalizePosition(resolution.position, false);
    if (!position) {
      return {
        ok: false,
        reason: NAV_REASONS.TARGET_NOT_FOUND,
        message: 'Waypoint resolver returned an invalid position',
        code: CODES.ACTION_FAILED,
      };
    }
    if (resolution.dimension !== undefined && resolution.dimension !== null) {
      const resolvedDimension = normalizeDimensionName(resolution.dimension);
      if (resolvedDimension !== env.dimension) {
        return {
          ok: false,
          reason: 'DIMENSION_MISMATCH',
          message: `Resolved waypoint is in dimension ${resolvedDimension}, not ${env.dimension}`,
          code: CODES.INVALID_ARGS,
          details: { requestedDimension: resolvedDimension, currentDimension: env.dimension },
        };
      }
    }
    const verifyFn = resolver.verify?.bind(resolver);
    const label = resolution.label ?? target.name;
    return {
      ok: true,
      target: {
        kind: 'waypoint',
        position,
        range: env.range ?? 1,
        label,
        stale: resolution.stale === true,
        ...(verifyFn
          ? {
            verify: (arrival: NavigationPosition): Promise<NavigationVerification | null | undefined> | NavigationVerification | null | undefined =>
              verifyFn({ resolution, position: arrival, name: target.name, identity: env.identity, dimension: env.dimension }),
          }
          : {}),
      },
    };
  }

  private async verifyArrival(target: ResolvedNavigationTarget, arrival: NavigationPosition): Promise<VerifyResult> {
    if (!target.verify) {
      if (target.stale) {
        return {
          ok: false,
          verified: false,
          reason: 'TARGET_STALE',
          message: 'Target location is stale and no on-site verifier is available',
        };
      }
      return { ok: true, verified: true };
    }
    let result: NavigationVerification | null | undefined;
    try {
      result = await target.verify(arrival);
    } catch (error) {
      return { ok: false, verified: false, reason: 'TARGET_STALE', message: messageOf(error), details: error };
    }
    if (result && (result.ok === true || result.valid === true)) return { ok: true, verified: true };
    const reason = result && typeof result.reason === 'string' && result.reason !== ''
      ? result.reason
      : 'TARGET_STALE';
    const message = result && typeof result.message === 'string' && result.message !== ''
      ? result.message
      : 'Target could not be verified at the arrival location';
    const info = result?.info;
    return {
      ok: false,
      verified: false,
      reason,
      message,
      ...(info !== undefined ? { details: info } : {}),
    };
  }

  /* --------------------------------- goto run ------------------------------- */

  private async runGoto(
    task: TaskRecord,
    options: NormalizedGotoOptions,
    target: ResolvedNavigationTarget,
  ): Promise<TaskOutcome | null> {
    const allowBreak = options.allowBreak && this.config.allowBreak && this.deps.blockOps !== undefined;
    const allowPlace = options.allowPlace
      && this.config.allowPlace
      && this.deps.blockOps !== undefined
      && this.deps.inventory !== undefined;
    const enterCheck = this.deps.checkEnter?.(target.position);
    if (enterCheck !== null && enterCheck !== undefined && !enterCheck.allowed) {
      return {
        state: 'failed',
        reason: 'ZONE_NO_ENTRY',
        message: enterCheck.reason ?? `Refusing to enter restricted zone at ${target.position.x},${target.position.y},${target.position.z}`,
        arrived: false,
        endedBy: 'failed',
      };
    }
    const goal: PlannerGoal = {
      kind: 'near',
      x: target.position.x,
      y: target.position.y,
      z: target.position.z,
      range: target.range,
      positionTarget: target.kind === 'position',
    };
    // The old distance-only acceptance could report arrival with the player's
    // center above deep water, supported only by a neighboring shore edge.
    // Where the small observed search region proves no support, fail before
    // any movement, rather than walking onto that edge.
    if (goal.positionTarget === true && !options.allowWater && !allowPlace) {
      const samplesAt = deepWaterPreflightPositions(goal, goal.range);
      if (samplesAt.length > 0) {
        let samples: readonly NormalizedBlockRecord[] = [];
        try { samples = await this.readBlocksNormalized(samplesAt); }
        catch { /* A missing sample is not proof of an impossible goal. */ }
        if (!this.checkpoint(task)) return null;
        if (hasNoDryDeepWaterArrival(goal, samplesAt, samples)) {
          return {
            state: 'failed', reason: NAV_REASONS.UNSAFE_ARRIVAL,
            message: 'No dry supported arrival within the requested range of the observed deep-water target',
            errorDetails: { reason: 'DEEP_WATER_PREFLIGHT', range: goal.range, preflight: true },
            arrived: false, verified: false, endedBy: 'failed',
          };
        }
      }
    }
    const result = await this.runToGoal(task, goal, {
      allowBreak,
      allowPlace,
      allowWater: options.allowWater,
      dryOnly: options.dryOnly,
      avoidHostileMobs: options.avoidHostileMobs,
      stepMs: options.stepMs,
      nodesPerPlan: options.nodesPerPlan,
      progressive: options.progressive,
      progressiveStep: options.progressiveStep,
      progressiveThreshold: options.progressiveThreshold,
    });
    if (result === null) return null;
    if (!result.ok) {
      return {
        state: result.state ?? 'failed',
        reason: result.reason,
        message: result.message,
        ...(result.details !== undefined ? { errorDetails: result.details } : {}),
        arrived: false,
        endedBy: result.state === 'timeout' ? 'timeout' : 'failed',
        ...(result.position !== undefined ? { position: result.position } : {}),
      };
    }
    let arrival = result.position ?? task.position;
    if (!arrival) {
      return {
        state: 'failed',
        reason: NAV_REASONS.NO_PATH,
        message: 'Arrived without a recorded position',
        arrived: false,
        endedBy: 'failed',
      };
    }
    // One final gate covers every runToGoal success path (including already
    // in range, snapped starts, movement, door traversal and pillar-up).
    // Water-authorized goals keep their existing swim semantics.
    let verifiedDistance = result.distance;
    if ((goal.positionTarget === true && !options.allowWater) || options.dryOnly) {
      let landingState = await this.readState().catch(() => null);
      if (landingState !== null) landingState = await this.groundedState(task, landingState);
      if (!this.checkpoint(task)) return null;
      const initialLanding = landingState === null ? null : actualLandingPosition(landingState);
      let landing = landingState === null || initialLanding === null ? null
        : assessLanding(landingState, await this.readBlocksNormalized(landingSamplePositions(initialLanding)).catch(() => []), options.dryOnly);
      if (landing?.ok && landing.wetEdge && initialLanding !== null) {
        // Movement controllers may have stopped before the physics engine
        // completely settles. No extra movement: observe a short dry pause.
        await this.deps.sleep(100);
        if (!this.checkpoint(task)) return null;
        const next = await this.readState().catch(() => null);
        const nextPosition = next === null ? null : actualLandingPosition(next);
        if (next !== null && nextPosition !== null && horizontalDistance(nextPosition, initialLanding) <= 0.05) {
          landingState = next;
          landing = assessLanding(next, await this.readBlocksNormalized(landingSamplePositions(nextPosition)).catch(() => []), options.dryOnly);
        } else landing = { ok: false, wetEdge: true, reason: 'LANDING_DRIFT' };
      }
      if (!this.checkpoint(task)) return null;
      const actual = landingState === null ? null : actualLandingPosition(landingState);
      const acceptedPosition = landingState === null ? null : acceptancePosition(landingState, goal);
      const accepted = acceptedPosition !== null && acceptedPosition !== undefined && positionSatisfies(acceptedPosition, goal);
      if (!landing?.ok || !accepted || actual === null) {
        return {
          state: 'failed', reason: NAV_REASONS.UNSAFE_ARRIVAL,
          message: 'Requested arrival has no verified stable supported endpoint',
          errorDetails: { reason: landing?.reason ?? (accepted ? 'LANDING_UNVERIFIED' : 'RANGE_AFTER_SETTLE'), range: goal.range },
          arrived: false, verified: false, endedBy: 'failed',
          ...(actual !== null ? { position: actual, distance: goalDistance(actual, goal) } : {}),
        };
      }
      arrival = acceptedPosition;
      verifiedDistance = goalDistance(acceptedPosition, goal);
      task.position = acceptedPosition;
      task.distance = verifiedDistance;
    }
    const verification = await this.verifyArrival(target, arrival);
    if (task.state !== 'running') return null;
    if (!verification.ok) {
      return {
        state: 'failed',
        reason: verification.reason ?? 'TARGET_STALE',
        message: verification.message ?? 'Target could not be verified at the arrival location',
        ...(verification.details !== undefined ? { errorDetails: verification.details } : {}),
        arrived: true,
        verified: false,
        endedBy: 'verification_failed',
        position: arrival,
        ...(verifiedDistance !== undefined ? { distance: verifiedDistance } : {}),
      };
    }
    return {
      state: 'completed',
      reason: NAV_REASONS.ARRIVED,
      message: 'Arrived at target',
      arrived: true,
      following: false,
      verified: verification.verified,
      endedBy: 'arrived',
      position: arrival,
      ...(verifiedDistance !== undefined ? { distance: verifiedDistance } : {}),
      ...(target.stale ? { stale: true } : {}),
    };
  }

  /* -------------------------------- follow run ------------------------------ */

  private async runFollow(
    task: TaskRecord,
    options: NormalizedFollowOptions,
  ): Promise<TaskOutcome | null> {
    const allowBreak = options.allowBreak && this.config.allowBreak && this.deps.blockOps !== undefined;
    const allowPlace = options.allowPlace
      && this.config.allowPlace
      && this.deps.blockOps !== undefined
      && this.deps.inventory !== undefined;
    let wasFollowing = false;
    let targetPosition: NavigationPosition | null = task.targetPosition;
    let lastDistance = task.distance ?? 0;
    for (;;) {
      if (!this.checkpoint(task)) return null;
      let state: NavigationWorldState | null;
      try {
        state = await this.readState();
      } catch (error) {
        return {
          state: 'failed',
          reason: 'BACKEND_ERROR',
          message: messageOf(error),
          errorCode: errorCodeOf(error, CODES.BACKEND_ERROR),
          following: wasFollowing,
          endedBy: 'error',
        };
      }
      if (!state) {
        return {
          state: 'failed',
          reason: 'NOT_IN_WORLD',
          message: 'World state unavailable while following',
          errorCode: CODES.NOT_IN_WORLD,
          following: wasFollowing,
          endedBy: 'disconnected',
        };
      }
      const safety = await this.checkSafety(task, state);
      if (safety.danger) {
        const abort = this.safetyAbortInfo(task, safety.danger);
        return {
          state: 'failed',
          reason: safety.danger.reason,
          message: abort.message,
          errorDetails: abort.details,
          following: wasFollowing,
          endedBy: 'danger',
          position: state.position ?? null,
        };
      }
      const found = await this.findEntityTarget(options.target, state);
      if (!found.ok) {
        if (found.reason === 'UNSUPPORTED_TARGET' || found.reason === 'TARGET_LOOKUP_FAILED') {
          return {
            state: 'failed',
            reason: found.reason,
            message: found.message,
            errorCode: found.code,
            following: wasFollowing,
            endedBy: 'error',
            position: state.position ?? null,
          };
        }
        const lost = wasFollowing;
        return {
          state: 'failed',
          reason: lost ? NAV_REASONS.TARGET_LOST : NAV_REASONS.TARGET_NOT_FOUND,
          message: lost ? 'Follow target was lost' : found.message,
          errorCode: CODES.ACTION_FAILED,
          errorDetails: { selector: describeSelector(options.target) },
          following: wasFollowing,
          endedBy: lost ? 'target_lost' : 'target_not_found',
          position: state.position ?? null,
        };
      }
      const entity = found.entity;
      targetPosition = found.position;
      const currentPosition = state.position ?? { x: 0, y: 0, z: 0 };
      const distance = horizontalDistance(currentPosition, targetPosition);
      lastDistance = distance;
      task.position = state.position ?? task.position;
      task.targetPosition = targetPosition;
      task.targetLabel = entity.label;
      task.distance = distance;
      task.following = true;
      if (distance <= options.range) {
        if (options.once) {
          return {
            state: 'completed',
            reason: NAV_REASONS.ARRIVED,
            message: `Reached follow target within ${options.range} blocks`,
            arrived: true,
            following: true,
            endedBy: 'arrived',
            position: state.position ?? null,
            distance,
          };
        }
        if (!this.checkpoint(task)) return null;
        await this.deps.sleep(options.pollMs);
        continue;
      }
      wasFollowing = true;
      task.following = true;
      const approachRange = Math.max(Math.SQRT1_2, options.range - 0.35);
      const enterCheck = this.deps.checkEnter?.(targetPosition);
      if (enterCheck !== null && enterCheck !== undefined && !enterCheck.allowed) {
        return {
          state: 'failed',
          reason: 'ZONE_NO_ENTRY',
          message: enterCheck.reason ?? `Refusing to follow into restricted zone at ${targetPosition.x},${targetPosition.y},${targetPosition.z}`,
          arrived: false,
          endedBy: 'failed',
        };
      }
      const goal: PlannerGoal = {
        kind: 'follow',
        x: targetPosition.x,
        y: currentPosition.y,
        z: targetPosition.z,
        range: approachRange,
      };
      const segmentDeadlineMs = this.deps.clock.nowMs() + options.stepTimeoutMs;
      const step = await this.runToGoal(task, goal, {
        allowBreak,
        allowPlace,
        allowWater: options.allowWater,
        stepMs: options.stepMs,
        segmentDeadlineMs,
      });
      if (step === null) return null;
      if (!step.ok) {
        if (step.reason === NAV_REASONS.TIMEOUT || step.reason === NAV_REASONS.STUCK) {
          await this.deps.sleep(50);
          continue;
        }
        return {
          state: step.state ?? 'failed',
          reason: step.reason,
          message: step.message,
          ...(step.details !== undefined ? { errorDetails: step.details } : {}),
          following: wasFollowing,
          endedBy: step.state === 'timeout' ? 'timeout' : 'failed',
          ...(step.position !== undefined ? { position: step.position } : {}),
          distance: lastDistance,
        };
      }
      const reachedPosition = step.position ?? task.position ?? currentPosition;
      task.position = reachedPosition;
      task.distance = horizontalDistance(reachedPosition, targetPosition);
      await this.deps.sleep(50);
    }
  }

  /* ------------------------------ planning/execution ------------------------ */

  private planForSegment(current: NavigationPosition, goal: PlannerGoal, options: RunToGoalOptions): PlannerGoal {
    if (positionSatisfies(current, goal)) return goal;
    const segmentLength = clampInt(
      options.progressiveStep ?? this.deps.pathfinder?.segmentLength ?? DEFAULT_PATHFINDER_CONFIG.segmentLength,
      4,
      32,
      12,
    );
    const threshold = clampInt(options.progressiveThreshold ?? segmentLength, segmentLength, 64, segmentLength);
    const horizontal = horizontalDistance(current, goal);
    const vertical = Math.abs(goal.y - current.y);
    if (horizontal <= threshold + 0.5 && vertical <= 8) return goal;
    if (options.progressive === false) return goal;
    const distance = Math.hypot(goal.x - current.x, goal.y - current.y, goal.z - current.z);
    const ratio = Math.min(1, segmentLength / Math.max(1, distance));
    return {
      kind: 'near',
      x: Math.round(current.x + (goal.x - current.x) * ratio),
      y: Math.round(current.y + (goal.y - current.y) * ratio),
      z: Math.round(current.z + (goal.z - current.z) * ratio),
      range: 5,
      intermediate: true,
    };
  }

  private async planSegment(
    task: TaskRecord,
    current: NavigationPosition,
    goal: PlannerGoal,
    options: RunToGoalOptions,
  ): Promise<PlanSegmentResult | null> {
    const start = floorPosition(current);
    const goalKey = JSON.stringify(goal);
    const cached = task.planAhead;
    task.planAhead = null;
    const segment = this.planForSegment(current, goal, options);
    let planned: PlanSegmentResult | null = null;
    let sample: PlannerSample | undefined;
    if (cached?.goalKey === goalKey && blockKey(cached.start.x, cached.start.y, cached.start.z) === blockKey(start.x, start.y, start.z)) {
      sample = await this.sampleForSegment(task, current, segment, true);
      const ready = await cached.promise;
      if (ready?.result.ok === true && ready.worldVersion === sample.worldVersion) planned = ready;
    } else {
      cached?.controller.abort();
    }
    if (!this.checkpoint(task)) return null;
    planned ??= await this.calculateSegment(task, current, segment, options, task.controller.signal, sample);
    if (planned === null || !this.checkpoint(task)) return null;
    this.publishPlan(task, current, planned.result);
    return planned;
  }

  private planAheadFromPath(
    task: TaskRecord,
    result: PathResult,
    goal: PlannerGoal,
    options: RunToGoalOptions,
  ): void {
    const maxNodes = clampInt(options.nodesPerPlan ?? 6, 1, 12, 6);
    const nextStart = result.path[maxNodes];
    if (!nextStart || result.path.length <= maxNodes + 1 || !this.checkpoint(task)) {
      task.planAhead = null;
      return;
    }
    const start = { x: nextStart.x, y: nextStart.y, z: nextStart.z };
    const controller = new AbortController();
    const signal = AbortSignal.any([task.controller.signal, controller.signal]);
    const segment = this.planForSegment(start, goal, options);
    task.planAhead = {
      start,
      goalKey: JSON.stringify(goal),
      controller,
      promise: this.calculateSegment(task, start, segment, options, signal, undefined, true).catch((error: unknown) => {
        if (!signal.aborted) this.deps.logger?.debug('navigation next segment precomputation failed', { error: messageOf(error) });
        return null;
      }),
    };
  }

  private publishPlan(task: TaskRecord, current: NavigationPosition, result: PathResult): void {
    task.replans += 1;
    task.pathLength = result.path.length;
    const next = result.path.slice(1, 33).map((node) => ({ x: node.x, y: node.y, z: node.z }));
    task.route = {
      status: result.reason,
      length: result.path.length,
      ...(next.length > 0 ? { next } : {}),
    };
    task.position = current;
    this.emitEvent('plan', task, result.ok ? `Planned ${result.path.length} nodes` : `Planning failed: ${result.reason}`, {
      status: result.reason,
      expanded: result.expanded,
      sampled: result.sampled,
      pathLength: result.path.length,
      start: floorPosition(current),
    });
  }

  private async sampleForSegment(
    task: TaskRecord,
    current: NavigationPosition,
    segment: PlannerGoal,
    versioned: boolean,
  ): Promise<PlannerSample> {
    const startBlock = floorPosition(current);
    const target = floorPosition(segment);
    const region = await this.readRegion(
      startBlock,
      target,
      segment.intermediate === true && segment.kind !== 'xz' ? 10 : null,
      segment.kind === 'xz' || segment.intermediate === true,
    );
    const entities = await this.readPlannerEntities();
    const blockedNodes = new Set(task.blockedNodes);
    // Compare the terrain, hostile positions and blocked nodes used by this segment.
    const worldVersion = versioned ? JSON.stringify({
      segment,
      blocks: region.blocks.map((block) => normalizeBlockRecord(block)),
      hostiles: entities.filter(isHostileEntity).map((entity) => readField(entity, 'position') ?? entity),
      blockedNodes: [...blockedNodes].sort((a, b) => a.localeCompare(b)),
    }) : '';
    return { ...region, entities, blockedNodes, worldVersion };
  }

  private async calculateSegment(
    task: TaskRecord,
    current: NavigationPosition,
    segment: PlannerGoal,
    options: RunToGoalOptions,
    signal: AbortSignal,
    sample?: PlannerSample,
    versioned = false,
  ): Promise<PlanSegmentResult | null> {
    const region = sample ?? await this.sampleForSegment(task, current, segment, versioned);
    if (!this.checkpoint(task)) return null;
    const protectedBlocks = this.deps.protectedBlocks;
    const baseConfig: PathfinderConfigInput = {
      ...DEFAULT_PATHFINDER_CONFIG,
      ...this.deps.pathfinder,
      allowBreak: options.allowBreak,
      allowPlace: options.allowPlace,
      allowWater: options.allowWater === true,
      dryOnly: options.dryOnly === true,
      allowParkour: this.config.allowParkour,
      allowSprint: this.config.allowSprint,
      canOpenDoors: this.config.canOpenDoors && typeof this.deps.blockOps?.useBlock === 'function',
      maxFallHeight: this.config.maxFallHeight,
      avoidHazards: this.config.avoidHazards,
      avoidHostileMobs: options.avoidHostileMobs ?? this.config.avoidHostileMobs,
      hostileAvoidRadius: this.config.hostileAvoidRadius,
      protectBuilds: this.config.protectBuilds,
      autoTool: this.config.autoTool,
      digCost: options.allowBreak ? await this.resolveDigCost() : this.config.digCost,
      placeCost: this.config.placeCost,
      dontMineUnderFallingBlock: this.config.dontMineUnderFallingBlock,
      dontCreateFlow: this.config.dontCreateFlow,
      blocksToAvoidBreaking: this.config.blocksToAvoidBreaking,
      scaffold: null,
      survey: segment.intermediate === true,
      allowPartialPath: true,
      ...(protectedBlocks && options.allowBreak
        ? {
          isProtected: (block: NormalizedBlockRecord): boolean =>
            protectedBlocks({ x: block.x, y: block.y, z: block.z }, block.name),
        }
        : {}),
      ...(options.allowPlace
        ? {
          isPlaceProtected: (block: NormalizedBlockRecord): boolean =>
            this.isPlaceProtectedPosition({ x: block.x, y: block.y, z: block.z }),
        }
        : {}),
      ...(this.deps.checkEnter !== undefined && this.deps.hasForbiddenEnter?.() !== false
        ? {
          isRisky: (pos: PathPosition): boolean =>
            this.deps.checkEnter?.({ x: pos.x, y: pos.y, z: pos.z })?.allowed === false,
        }
        : {}),
    };
    // The planner targets cell-centers while the executor verifies live feet.
    // A zero-range position explicitly means the containing voxel, which is
    // also how the building service asks for a specific standing cell.
    const plannerGoal = segment.kind === 'near' && segment.positionTarget === true && segment.range === 0
      ? { kind: 'cell', x: Math.floor(segment.x), y: Math.floor(segment.y), z: Math.floor(segment.z), range: 0 }
      : {
        kind: segment.kind,
        x: segment.x,
        y: segment.y,
        z: segment.z,
        range: segment.kind === 'near' && segment.positionTarget !== true && segment.intermediate !== true
          ? segment.range + 0.55
          : segment.range,
      };
    const planWith = async (config: PathfinderConfigInput): Promise<PathResult> => {
      const planOptions: PlanUnifiedPathOptions = {
        start: current,
        goal: plannerGoal,
        blocks: region.blocks,
        entities: region.entities,
        config,
        bounds: region.bounds,
        blockedNodes: region.blockedNodes,
        ...(segment.intermediate !== true && options.excludedGoalNodes !== undefined
          ? { excludedGoalNodes: new Set(options.excludedGoalNodes) }
          : {}),
        clock: this.deps.clock,
      };
      if (this.deps.planner !== undefined) return await this.deps.planner.plan(planOptions, signal);
      return planUnifiedPath(planOptions);
    };
    let result = await planWith(baseConfig);
    if (!result.ok && options.allowPlace && this.deps.inventory && this.deps.blockOps) {
      const scaffold = await this.findScaffoldMaterial();
      if (scaffold !== null) {
        result = await planWith({ ...baseConfig, scaffold });
      }
    }
    if (signal.aborted || !this.checkpoint(task)) return null;
    return { result, segment, worldVersion: region.worldVersion };
  }

  private async resolveDigCost(): Promise<number> {
    // Without a pickaxe, mining stone is 10-20x slower per block than walking;
    // price tunnel breaking accordingly so A* prefers natural corridors/soft dirt.
    const inventory = this.deps.inventory;
    if (!inventory) return this.config.digCost;
    try {
      const rows = await inventory.materials();
      if (!isUnknownArray(rows)) return this.config.digCost;
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const rawName = readField(row, 'name');
        const count = toFiniteNumber(readField(row, 'count'));
        if (typeof rawName === 'string' && count !== null && count > 0 && rawName.endsWith('_pickaxe')) {
          return Math.max(8, this.config.digCost);
        }
      }
    } catch {
      return this.config.digCost;
    }
    return 55;
  }

  private async findScaffoldMaterial(): Promise<string | null> {
    const inventory = this.deps.inventory;
    if (!inventory) return null;
    try {
      const rows = await inventory.materials();
      if (!isUnknownArray(rows)) return null;
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const rawName = readField(row, 'name');
        const count = toFiniteNumber(readField(row, 'count'));
        if (typeof rawName !== 'string' || rawName === '' || count === null || count <= 0) continue;
        if (!isSafeBuildingBlockItem({ name: rawName, count })) continue;
        const normalized = normalizeBlockName(rawName);
        return normalized === '' ? null : normalized;
      }
    } catch (error) {
      this.deps.logger?.debug('navigation scaffold lookup failed', { error: messageOf(error) });
    }
    return null;
  }

  private async runToGoal(task: TaskRecord, goal: PlannerGoal, options: RunToGoalOptions): Promise<GoalRunResult | null> {
    const limit = options.segmentDeadlineMs !== undefined
      ? Math.min(task.deadlineMs, options.segmentDeadlineMs)
      : task.deadlineMs;
    const stuckMs = options.stuckMs ?? Math.max(2000, this.config.stuckMs);
    let lastCell = '';
    let lastCellAt = this.deps.clock.nowMs();
    let resampledAtMove = -1;
    let stalledReplans = 0;
    let buoyancyPulses = 0;
    const cellVisits = new Map<string, { count: number; lastAt: number }>();
    const excludedGoalNodes = new Set<string>();
    const planningOptions = { ...options, excludedGoalNodes };
    for (;;) {
      if (!this.checkpoint(task)) return null;
      if (this.deps.clock.nowMs() >= limit) {
        return {
          ok: false,
          reason: NAV_REASONS.TIMEOUT,
          message: 'Navigation segment timed out',
          state: 'timeout',
          ...(task.position ? { position: task.position } : {}),
        };
      }
      let rawState: NavigationWorldState | null;
      try {
        rawState = await this.readState();
      } catch (error) {
        return {
          ok: false,
          reason: 'BACKEND_ERROR',
          message: messageOf(error),
          details: { code: errorCodeOf(error, CODES.BACKEND_ERROR) },
        };
      }
      if (!rawState) {
        return {
          ok: false,
          reason: NAV_REASONS.DISCONNECTED,
          message: 'World state unavailable during navigation',
          state: 'failed',
        };
      }
      const state = await this.groundedState(task, rawState);
      if (state === null) return null;
      if (options.dryOnly && (state.inWater !== false || state.headInWater === true)) {
        return { ok: false, reason: NAV_REASONS.DANGER_DROWNING, message: 'Dry-only route stopped: water contact or uncertain water state', ...(state.position ? { position: state.position } : {}) };
      }
      const safety = await this.checkSafety(task, state);
      if (safety.danger) {
        const abort = this.safetyAbortInfo(task, safety.danger);
        return {
          ok: false,
          reason: safety.danger.reason,
          message: abort.message,
          details: abort.details,
          ...(state.position ? { position: state.position } : {}),
        };
      }
      const arrivalPosition = acceptancePosition(state, goal);
      if (arrivalPosition && positionSatisfies(arrivalPosition, goal)) {
        const distance = goalDistance(arrivalPosition, goal);
        task.position = arrivalPosition;
        task.distance = distance;
        return {
          ok: true,
          arrived: true,
          reason: NAV_REASONS.ARRIVED,
          message: 'Arrived at target',
          position: arrivalPosition,
          distance,
        };
      }
      const current = state.position ?? task.position ?? { x: 0, y: 0, z: 0 };
      const cell = blockKey(current.x, current.y, current.z);
      const nowVisitMs = this.deps.clock.nowMs();
      const prevVisit = cellVisits.get(cell);
      const visits = prevVisit === undefined
        ? 1
        : (cell !== lastCell || nowVisitMs - prevVisit.lastAt >= 1000 ? prevVisit.count + 1 : prevVisit.count);
      if (prevVisit === undefined || visits !== prevVisit.count) {
        cellVisits.set(cell, { count: visits, lastAt: nowVisitMs });
      }
      if (visits > 10) {
        return {
          ok: false,
          reason: NAV_REASONS.NO_PATH,
          message: 'Navigation is oscillating between visited cells without reaching target',
          position: current,
          details: { reason: 'OSCILLATING_CELLS', cell, visits },
        };
      }
      if (lastCell !== cell) {
        lastCell = cell;
        lastCellAt = this.deps.clock.nowMs();
        stalledReplans = 0;
        buoyancyPulses = 0;
      } else if (this.deps.clock.nowMs() - lastCellAt >= stuckMs) {
        return {
          ok: false,
          reason: NAV_REASONS.STUCK,
          message: 'Repeated movement failed to leave the current cell',
          position: current,
        };
      }
      // Head-submerged in water: pure buoyancy rises straight to the surface
      // (forward-driving against underwater walls causes stuck loops). Once the
      // head is above water, A* handles walking through shallow water to shore.
      if (state.headInWater === true && state.inLava !== true && buoyancyPulses < 8) {
        buoyancyPulses += 1;
        const up = await this.deps.mover.move({
          forward: 0,
          jump: true,
          allowWater: true,
          durationMs: 600,
          signal: task.controller.signal,
        });
        task.moves += 1;
        const upState = up?.state ? this.normalizeRawState(up.state) : await this.readState();
        if (upState?.position) task.position = upState.position;
        await this.deps.sleep(50);
        continue;
      }
      const planned = await this.planSegment(task, current, goal, planningOptions);
      if (planned === null) return null;
      const { result } = planned;
      if (!result.ok) {
        if (result.reason === 'START_BLOCKED') {
          if (resampledAtMove !== task.moves) {
            resampledAtMove = task.moves;
            await this.deps.sleep(220);
            continue;
          }
          return {
            ok: false,
            reason: NAV_REASONS.NO_PATH,
            message: `Start position is blocked (${result.reason}). Inspect mc_observe action drone_image, then retry with allowBreak or allowPlace only when the needed terrain change is safe.`,
            details: {
              plannerReason: result.reason,
              sampled: result.sampled,
              recoveryTool: 'mc_observe',
              recoveryAction: 'drone_image',
              retryWithAllowBreak: true,
              retryWithAllowPlace: true,
            },
            position: current,
          };
        }
        if (result.reason === 'TIME_BUDGET' || result.reason === 'EXPANSION_LIMIT') {
          stalledReplans += 1;
          if (stalledReplans > 6) {
            return {
              ok: false,
              reason: NAV_REASONS.NO_PATH,
              message: `Navigation planner repeatedly hit ${result.reason} without progress`,
              details: {
                plannerReason: result.reason,
                closest: result.closest,
                closestDistance: result.closestDistance,
                sampled: result.sampled,
                recoveryTool: 'mc_observe',
                recoveryAction: 'drone_image',
              },
              position: current,
            };
          }
          await this.deps.sleep(20);
          continue;
        }
        return {
          ok: false,
          reason: NAV_REASONS.NO_PATH,
          message: `Navigation planner could not find a safe path (${result.reason})`,
          details: {
            plannerReason: result.reason,
            closest: result.closest,
            closestDistance: result.closestDistance,
            retryTarget: result.closest !== undefined
              ? {
                kind: 'position',
                x: result.closest.x,
                y: result.closest.y,
                z: result.closest.z,
                range: Math.max(goal.range, result.closestDistance ?? goal.range),
              }
              : undefined,
            sampled: result.sampled,
            recoveryTool: 'mc_observe',
            recoveryAction: 'drone_image',
          },
          position: current,
        };
      }
      const hasStartRecovery = (result.startBreakPositions?.length ?? 0) > 0
        || (result.startOpenPositions?.length ?? 0) > 0
        || result.startPlace !== undefined;
      if (result.path.length <= 1 && !hasStartRecovery) {
        // The standable center can satisfy the goal even when the live player
        // is near an edge of that cell. Re-sampling the same cell cannot fix
        // that discrepancy; take a short, guarded in-cell centering step.
        if (result.reason === 'ARRIVED' && planned.segment.intermediate !== true
          && goal.kind === 'near' && stalledReplans < 3 && result.path[0] !== undefined) {
          const centered = await this.centerInGoalCell(task, result.path[0], goal, options.dryOnly === true);
          if (centered === null) return null;
          if (centered) {
            stalledReplans += 1;
            continue;
          }
        }
        // A standable grid node can have a different physical surface height
        // (slab/stair/snow etc.). When centering cannot bring the actual feet
        // into tolerance, let A* search a different endpoint, not merely the
        // same one-node path. Do not blacklist this cell for traversal.
        if (result.reason === 'ARRIVED' && planned.segment.intermediate !== true
          && goal.positionTarget === true && result.path[0] !== undefined) {
          const node = result.path[0];
          excludedGoalNodes.add(blockKey(node.x, node.y, node.z));
          task.planAhead = null;
        }
        stalledReplans += 1;
        if (stalledReplans > 6) {
          return {
            ok: false,
            reason: NAV_REASONS.NO_PATH,
            message: 'Navigation planner returned an empty segment repeatedly',
            details: {
              plannerReason: result.reason,
              closest: result.closest,
              closestDistance: result.closestDistance,
              sampled: result.sampled,
            },
            position: current,
          };
        }
        await this.deps.sleep(50);
        continue;
      }
      const openedStart = await this.prepareStartCell(task, result, options);
      if (openedStart === null) return null;
      if (openedStart !== true) {
        if (openedStart.reason === NAV_REASONS.STUCK) {
          await this.deps.sleep(50);
          continue;
        }
        return {
          ok: false,
          reason: openedStart.reason,
          message: openedStart.message,
          ...(openedStart.details !== undefined ? { details: openedStart.details } : {}),
          position: openedStart.state?.position ?? current,
        };
      }
      if (result.path.length <= 1) {
        stalledReplans += 1;
        if (stalledReplans > 8) {
          return {
            ok: false,
            reason: NAV_REASONS.NO_PATH,
            message: 'Navigation path could not advance past the current position',
            details: { plannerReason: result.reason, closest: result.closest },
            position: current,
          };
        }
        await this.deps.sleep(50);
        continue;
      }
      this.planAheadFromPath(task, result, goal, planningOptions);
      const executed = await this.executePath(task, result.path, goal, options);
      if (executed === null) return null;
      if (!executed.ok) {
        if (executed.reason === NAV_REASONS.STUCK) {
          if (executed.next) task.blockedNodes.add(blockKey(executed.next.x, executed.next.y, executed.next.z));
          if (task.failedMoves > Math.max(2, this.config.maxStuckRecoveries + 1)) {
            return {
              ok: false,
              reason: NAV_REASONS.STUCK,
              message: 'Repeated short-step movement made no progress',
              details: executed.details,
              position: executed.state?.position ?? current,
            };
          }
          continue;
        }
        return {
          ok: false,
          reason: executed.reason,
          message: executed.message,
          ...(executed.details !== undefined ? { details: executed.details } : {}),
          position: executed.state?.position ?? current,
        };
      }
      if (executed.arrived) {
        const finalPosition = acceptancePosition(executed.state, goal) ?? current;
        const distance = goalDistance(finalPosition, goal);
        task.position = finalPosition;
        task.distance = distance;
        return {
          ok: true,
          arrived: true,
          reason: NAV_REASONS.ARRIVED,
          message: 'Arrived at target',
          position: finalPosition,
          distance,
        };
      }
    }
  }

  private async centerInGoalCell(task: TaskRecord, cell: PathPosition, goal: PlannerGoal, dryOnly = false): Promise<boolean | null> {
    const state = await this.readState();
    const position = state?.position;
    if (!position || state.onGround !== true || state.inWater === true || state.inLava === true
      || state.flying === true || state.dead === true) return false;
    if (Math.floor(position.x) !== cell.x || Math.floor(position.z) !== cell.z) return false;
    if (dryOnly && (state.inWater !== false || state.headInWater === true)) return false;
    const center = { x: cell.x + 0.5, y: acceptancePosition(state, goal)?.y ?? position.y, z: cell.z + 0.5 };
    if (!positionSatisfies(center, goal) || this.deps.checkEnter?.(center)?.allowed === false) return false;
    const cells = await this.readBlocksNormalized([
      { x: cell.x, y: cell.y - 1, z: cell.z },
      { x: cell.x, y: cell.y, z: cell.z },
      { x: cell.x, y: cell.y + 1, z: cell.z },
    ]);
    const support = cells.find((block) => block.y === cell.y - 1);
    const feet = cells.find((block) => block.y === cell.y);
    const head = cells.find((block) => block.y === cell.y + 1);
    // Be intentionally conservative for this extra movement. Uncertain or
    // obstructed cells should be handled by normal navigation/recovery.
    if (!support?.known || !isSolidSupportBlock(support)
      || !feet?.known || !feet.isAir || !head?.known || !head.isAir) return false;
    if (dryOnly && ![support, feet, head].every(isKnownDryBlock)) return false;
    const surfaceY = support.y + (support.standingHeight ?? 1);
    if (Math.abs((state.actualPosition ?? position).y - surfaceY) > 0.125) return false;
    const safety = await this.checkSafety(task, state);
    if (safety.danger) return false;
    const dx = center.x - position.x;
    const dz = center.z - position.z;
    const distance = Math.hypot(dx, dz);
    if (distance < 0.08) return false;
    if (!this.checkpoint(task)) return null;
    await this.deps.mover.look({ yaw: yawForDirection(dx, dz), pitch: 0 });
    if (!this.checkpoint(task)) return null;
    // Sneaking avoids a ledge fall and keeps the corrective move inside the
    // sampled standable cell. Never dig, place, jump or traverse another cell.
    const moved = await this.deps.mover.move({
      forward: 1,
      sneak: true,
      sprint: false,
      durationMs: Math.max(50, Math.min(250, Math.floor(distance / 1.3 * 1000))),
      allowWater: false,
      signal: task.controller.signal,
    });
    task.moves += 1;
    if (moved?.ok === false) return false;
    await this.deps.sleep(100);
    return this.checkpoint(task) ? true : null;
  }

  private async groundedState(task: TaskRecord, initial: NavigationWorldState): Promise<NavigationWorldState | null> {
    let state = initial;
    for (let tick = 0; tick < 12 && state.onGround === false; tick += 1) {
      if (state.inWater === true || state.inLava === true || state.dead === true || state.flying === true) break;
      if (!this.checkpoint(task)) return null;
      await this.deps.sleep(50);
      if (!this.checkpoint(task)) return null;
      let next: NavigationWorldState | null;
      try {
        next = await this.readState();
      } catch (error) {
        this.deps.logger?.debug('navigation state read while settling failed', { error: messageOf(error) });
        break;
      }
      if (!next) break;
      state = next;
    }
    return state;
  }

  private async executePath(
    task: TaskRecord,
    path: readonly PathNode[],
    goal: PlannerGoal,
    options: RunToGoalOptions,
  ): Promise<ExecutePathResult | null> {
    const maxNodes = clampInt(options.nodesPerPlan ?? 6, 1, 12, 6);
    let currentState: NavigationWorldState;
    try {
      const state = await this.readState();
      if (!state) {
        return { ok: false, reason: NAV_REASONS.DISCONNECTED, message: 'World state unavailable before path execution' };
      }
      currentState = state;
    } catch (error) {
      return { ok: false, reason: 'BACKEND_ERROR', message: messageOf(error), details: { code: errorCodeOf(error, CODES.BACKEND_ERROR) } };
    }
    for (let index = 1; index < path.length && index <= maxNodes; index += 1) {
      if (!this.checkpoint(task)) return null;
      if (options.dryOnly && (currentState.inWater !== false || currentState.headInWater === true)) {
        return { ok: false, reason: NAV_REASONS.DANGER_DROWNING, message: 'Dry-only route stopped: water contact or uncertain water state', state: currentState };
      }
      const safety = await this.checkSafety(task, currentState);
      if (safety.danger) {
        const abort = this.safetyAbortInfo(task, safety.danger);
        return {
          ok: false,
          reason: safety.danger.reason,
          message: abort.message,
          state: currentState,
          details: abort.details,
        };
      }
      const prevPosition = currentState.position ?? task.position;
      if (!prevPosition) {
        return { ok: false, reason: NAV_REASONS.DISCONNECTED, message: 'Player position is unavailable', state: currentState };
      }
      const prevFloor = floorPosition(prevPosition);
      const from = floorPosition(prevPosition);
      const next = path[index];
      const expectedFrom = path[index - 1];
      if (!next || !expectedFrom) break;
      const exactMatch = from.x === expectedFrom.x && from.y === expectedFrom.y && from.z === expectedFrom.z;
      // When the planner snapped start from a sub-height block (farmland/slab/chest)
      // or a 0.6x0.6 AABB ledge overhang, accept index === 1 without spinning in a replan loop.
      const snappedStartMatch = index === 1 && (
        (from.x === expectedFrom.x && from.z === expectedFrom.z && expectedFrom.y === from.y + 1 && (prevPosition.y - from.y) > 0.25)
        || (
          Math.abs(prevPosition.x - (expectedFrom.x + 0.5)) <= 1.5
          && Math.abs(prevPosition.z - (expectedFrom.z + 0.5)) <= 1.5
          && Math.abs(expectedFrom.y - prevPosition.y) <= 2
        )
      );
      if (!exactMatch && !snappedStartMatch) {
        return {
          ok: true,
          arrived: stateSatisfies(currentState, goal),
          state: currentState,
          replanned: true,
        };
      }
      const effectivePrevFloor = snappedStartMatch ? expectedFrom : prevFloor;
      const place = next.edge?.place;
      const isVerticalPillar = place !== undefined
        && next.x === effectivePrevFloor.x
        && next.z === effectivePrevFloor.z
        && next.y === effectivePrevFloor.y + 1;
      const breakPositions = next.edge?.breakPositions ?? [];
      if (isVerticalPillar) {
        // Clear any headroom obstruction (e.g. tree leaves) before jump-placing underfoot.
        for (const block of breakPositions) {
          const breakOutcome = await this.applyBreak(task, block, options, currentState);
          if (breakOutcome !== true) return breakOutcome;
          if (!this.checkpoint(task)) return null;
        }
        const placeOutcome = await this.applyPlacement(task, place, options, currentState);
        if (placeOutcome !== true) {
          await this.reclaimScaffoldBlock(task, place);
          return placeOutcome;
        }
        if (!this.checkpoint(task)) return null;
        const postPillar = await this.readState();
        if (!postPillar?.position) {
          return { ok: false, reason: NAV_REASONS.DISCONNECTED, message: 'Player position unavailable after pillar-up', state: currentState };
        }
        currentState = postPillar;
        task.position = postPillar.position;
        task.moves += 1;
        if (stateSatisfies(postPillar, goal)) {
          return { ok: true, arrived: true, state: currentState };
        }
        const postFloor = floorPosition(postPillar.position);
        if (postFloor.y < next.y) {
          await this.reclaimScaffoldBlock(task, place);
          task.failedMoves += 1;
          return {
            ok: false,
            reason: NAV_REASONS.STUCK,
            message: 'Vertical pillar-up did not elevate player onto the new block',
            state: currentState,
            next: { x: next.x, y: next.y, z: next.z },
          };
        }
        continue;
      }
      let placedBridge: PathPlacement | null = null;
      if (place) {
        const placeOutcome = await this.applyPlacement(task, place, options, currentState);
        if (placeOutcome !== true) {
          await this.reclaimScaffoldBlock(task, place);
          return placeOutcome;
        }
        placedBridge = place;
        if (!this.checkpoint(task)) return null;
      }
      for (const block of breakPositions) {
        const breakOutcome = await this.applyBreak(task, block, options, currentState);
        if (breakOutcome !== true) return breakOutcome;
        if (!this.checkpoint(task)) return null;
      }
      const openPositions = next.edge?.openPositions ?? [];
      for (const door of openPositions) {
        const openOutcome = await this.applyOpen(task, door, next, currentState);
        if (openOutcome !== true) return openOutcome;
        if (!this.checkpoint(task)) return null;
      }
      const step = next.edge?.doorway === true
        ? await this.moveDoorway(task, effectivePrevFloor, next, currentState)
        : await this.moveOne(task, prevPosition, effectivePrevFloor, next, options, currentState.inWater === true);
      if (step === null) {
        if (placedBridge !== null) await this.reclaimScaffoldBlock(task, placedBridge);
        return null;
      }
      if (!step.ok) {
        if (placedBridge !== null) await this.reclaimScaffoldBlock(task, placedBridge);
        return {
          ok: false,
          reason: step.reason,
          message: step.message,
          state: step.state ?? currentState,
          ...(step.details !== undefined ? { details: step.details } : {}),
          ...(step.reason === NAV_REASONS.STUCK ? { next: { x: next.x, y: next.y, z: next.z } } : {}),
        };
      }
      currentState = step.state;
      const actual = currentState.position;
      if (!actual) {
        return { ok: false, reason: NAV_REASONS.DISCONNECTED, message: 'Player position unavailable after move', state: currentState };
      }
      task.position = actual;
      if (stateSatisfies(currentState, goal)) {
        return { ok: true, arrived: true, state: currentState };
      }
      const moved = horizontalDistance(actual, prevPosition);
      if (moved < 0.08) {
        task.failedMoves += 1;
        return {
          ok: false,
          reason: NAV_REASONS.STUCK,
          message: 'Short-step movement made no progress',
          state: currentState,
          next: { x: next.x, y: next.y, z: next.z },
        };
      }
      const actualFloor = floorPosition(actual);
      const inWaterBobbing = currentState.inWater === true
        && actualFloor.x === next.x
        && actualFloor.z === next.z
        && Math.abs(actualFloor.y - next.y) <= 1;
      if (!inWaterBobbing && (actualFloor.x !== next.x || actualFloor.y !== next.y || actualFloor.z !== next.z)) {
        if (placedBridge !== null
          && !(placedBridge.x === actualFloor.x && placedBridge.z === actualFloor.z && placedBridge.y === actualFloor.y - 1)) {
          await this.reclaimScaffoldBlock(task, placedBridge);
        }
        return { ok: true, arrived: stateSatisfies(currentState, goal), state: currentState, replanned: true };
      }
    }
    return {
      ok: true,
      arrived: stateSatisfies(currentState, goal),
      state: currentState,
    };
  }

  private async prepareStartCell(
    task: TaskRecord,
    result: PathResult,
    options: RunToGoalOptions,
  ): Promise<true | ExecutePathFailure | null> {
    if ((result.startOpenPositions?.length ?? 0) === 0
      && (result.startBreakPositions?.length ?? 0) === 0
      && result.startPlace === undefined) return true;
    if (result.startPlace !== undefined) {
      const placeState = await this.readState();
      if (!placeState) return { ok: false, reason: NAV_REASONS.DISCONNECTED, message: 'World state unavailable before placing a start scaffold' };
      const placed = await this.applyPlacement(task, result.startPlace, options, placeState);
      if (placed !== true) {
        if (placed.ok) return true;
        return placed;
      }
      if (!this.checkpoint(task)) return null;
    }
    const state = await this.readState();
    if (!state) return { ok: false, reason: NAV_REASONS.DISCONNECTED, message: 'World state unavailable before clearing a blocked start' };
    const safety = await this.checkSafety(task, state);
    if (safety.danger) {
      if (result.startPlace !== undefined) await this.reclaimScaffoldBlock(task, result.startPlace);
      const abort = this.safetyAbortInfo(task, safety.danger);
      return { ok: false, reason: safety.danger.reason, message: abort.message, state, details: abort.details };
    }
    for (const door of result.startOpenPositions ?? []) {
      const opened = await this.applyOpen(task, door, result.path[0] ?? { x: 0, y: 0, z: 0 }, state);
      if (opened !== true) {
        if (opened.ok) return true;
        return opened;
      }
      if (!this.checkpoint(task)) return null;
    }
    for (const block of result.startBreakPositions ?? []) {
      const broken = await this.applyBreak(task, block, options, state);
      if (broken === null) return null;
      if (broken !== true) {
        if (broken.ok) return true;
        return broken;
      }
      if (!this.checkpoint(task)) return null;
    }
    if ((result.startOpenPositions?.length ?? 0) > 0 || (result.startBreakPositions?.length ?? 0) > 0) {
      await this.deps.sleep(60);
    }
    return true;
  }

  private async applyPlacement(
    task: TaskRecord,
    place: PathPlacement,
    options: RunToGoalOptions,
    currentState: NavigationWorldState,
  ): Promise<true | ExecutePathResult> {
    const blockOps = this.deps.blockOps;
    const inventory = this.deps.inventory;
    if (!options.allowPlace || !blockOps || !inventory) {
      return {
        ok: false,
        reason: 'PLACEMENT_DISABLED',
        message: 'Placing blocks is not allowed for this navigation task',
        state: currentState,
      };
    }
    if (this.isPlaceProtectedPosition(place)) {
      return {
        ok: false,
        reason: 'PROTECTED_BLOCK',
        message: `Refusing to place scaffold at position ${place.x},${place.y},${place.z} (place or cleanup not permitted)`,
        state: currentState,
      };
    }
    if (inventory.equip) {
      let equipped: { readonly ok?: boolean; readonly message?: string | null; readonly reason?: string | null } | null | undefined;
      try {
        equipped = await inventory.equip({ item: place.item, destination: 'hand' });
      } catch (error) {
        return {
          ok: false,
          reason: 'EQUIP_FAILED',
          message: messageOf(error),
          state: currentState,
          details: { code: errorCodeOf(error, CODES.ACTION_FAILED) },
        };
      }
      if (equipped?.ok === false) {
        return {
          ok: false,
          reason: 'EQUIP_FAILED',
          message: equipped.message ?? equipped.reason ?? `Could not equip ${place.item}`,
          state: currentState,
        };
      }
    }
    let placed: NavigationPlaceBlockResult | null | undefined;
    try {
      placed = await blockOps.placeBlock({
        x: place.x,
        y: place.y,
        z: place.z,
        face: place.face,
        item: place.item,
        taskId: task.taskId,
        signal: task.controller.signal,
      });
    } catch (error) {
      return {
        ok: false,
        reason: 'PLACE_FAILED',
        message: messageOf(error),
        state: currentState,
        details: { code: errorCodeOf(error, CODES.ACTION_FAILED) },
      };
    }
    if (!placed || placed.ok === false || placed.placed === false) {
      return {
        ok: false,
        reason: 'PLACE_FAILED',
        message: placed?.message ?? placed?.reason ?? 'Could not place scaffold block',
        state: currentState,
        ...(placed?.details !== undefined ? { details: placed.details } : {}),
      };
    }
    const sample = await this.readBlockAt(place.x, place.y, place.z);
    if (!sample || !isSolidSupportBlock(sample)) {
      return {
        ok: false,
        reason: 'SCAFFOLD_UNVERIFIED',
        message: `Placed scaffold at ${place.x},${place.y},${place.z} is not solid support`,
        state: currentState,
      };
    }
    task.blocksPlaced += 1;
    return true;
  }

  private async applyOpen(
    task: TaskRecord,
    door: { readonly x: number; readonly y: number; readonly z: number; readonly name: string },
    targetNode: PathNode,
    currentState: NavigationWorldState,
  ): Promise<true | ExecutePathResult> {
    const blockOps = this.deps.blockOps;
    if (!this.config.canOpenDoors || typeof blockOps?.useBlock !== 'function') {
      return {
        ok: false,
        reason: NAV_REASONS.STUCK,
        message: `Cannot open ${door.name} at ${door.x},${door.y},${door.z} (door interaction unavailable)`,
        state: currentState,
        next: { x: targetNode.x, y: targetNode.y, z: targetNode.z },
      };
    }
    let before: NormalizedBlockRecord | null = null;
    try {
      before = await this.readBlockAt(door.x, door.y, door.z);
    } catch (error) {
      this.deps.logger?.debug('navigation door pre-check read failed', { error: messageOf(error) });
    }
    if (before && before.known && (before.isAir || !before.solid || isBlockOpen(before))) {
      return true;
    }
    let used: NavigationUseBlockResult | null | undefined;
    try {
      used = await blockOps.useBlock({
        x: door.x,
        y: door.y,
        z: door.z,
        taskId: task.taskId,
        signal: task.controller.signal,
      });
    } catch (error) {
      task.failedMoves += 1;
      return {
        ok: false,
        reason: NAV_REASONS.STUCK,
        message: `Failed to open ${door.name}: ${messageOf(error)}`,
        state: currentState,
        details: { code: errorCodeOf(error, CODES.ACTION_FAILED), door },
        next: { x: targetNode.x, y: targetNode.y, z: targetNode.z },
      };
    }
    if (used?.opened === true) return true;
    let after: NormalizedBlockRecord | null = null;
    try {
      after = await this.readBlockAt(door.x, door.y, door.z);
    } catch (error) {
      this.deps.logger?.debug('navigation door verification read failed', { error: messageOf(error) });
    }
    if (after && after.known && (after.isAir || !after.solid || isBlockOpen(after))) {
      return true;
    }
    task.failedMoves += 1;
    return {
      ok: false,
      reason: NAV_REASONS.STUCK,
      message: used?.message ?? used?.reason ?? `${door.name} at ${door.x},${door.y},${door.z} did not open`,
      state: currentState,
      details: { door },
      next: { x: targetNode.x, y: targetNode.y, z: targetNode.z },
    };
  }

  private async applyBreak(
    task: TaskRecord,
    block: { readonly x: number; readonly y: number; readonly z: number; readonly name: string },
    options: RunToGoalOptions,
    currentState: NavigationWorldState,
  ): Promise<true | ExecutePathResult | null> {
    const blockOps = this.deps.blockOps;
    if (!options.allowBreak || !blockOps) {
      return {
        ok: false,
        reason: 'PROTECTED_BLOCK',
        message: `Breaking ${block.name} is not allowed for this navigation task`,
        state: currentState,
      };
    }
    if (this.isProtectedPosition(block)) {
      return {
        ok: false,
        reason: 'PROTECTED_BLOCK',
        message: `Refusing to break protected block ${block.name} at ${block.x},${block.y},${block.z}`,
        state: currentState,
      };
    }
    let dug: { readonly ok?: boolean; readonly broken?: boolean; readonly message?: string | null; readonly reason?: string | null; readonly details?: unknown } | null | undefined;
    try {
      if (this.config.protectBuilds) {
        const live = await this.readBlockAt(block.x, block.y, block.z);
        if (!this.checkpoint(task)) return null;
        if (!live?.known) {
          return {
            ok: false,
            reason: NAV_REASONS.NO_PATH,
            message: `Cannot verify dig target at ${block.x},${block.y},${block.z}`,
            state: currentState,
          };
        }
        if (live.isAir) return true;
        if (isStructureBlockName(live) || this.deps.protectedBlocks?.({ x: live.x, y: live.y, z: live.z }, live.name) === true) {
          return {
            ok: false,
            reason: 'PROTECTED_BLOCK',
            message: `Refusing to break protected block ${live.name} at ${live.x},${live.y},${live.z}`,
            state: currentState,
          };
        }
      }
      dug = await blockOps.dig({
        x: block.x,
        y: block.y,
        z: block.z,
        expectedName: block.name,
        taskId: task.taskId,
        reason: 'navigation-path',
        signal: task.controller.signal,
      });
    } catch (error) {
      return {
        ok: false,
        reason: NAV_REASONS.NO_PATH,
        message: messageOf(error),
        state: currentState,
        details: { code: errorCodeOf(error, CODES.ACTION_FAILED) },
      };
    }
    if (!dug || dug.ok === false || dug.broken === false) {
      return {
        ok: false,
        reason: NAV_REASONS.NO_PATH,
        message: dug?.message ?? dug?.reason ?? `Could not clear ${block.name} at ${block.x},${block.y},${block.z}`,
        state: currentState,
        ...(dug?.details !== undefined ? { details: dug.details } : {}),
      };
    }
    let sample: NormalizedBlockRecord | null = null;
    try {
      sample = await this.readBlockAt(block.x, block.y, block.z);
    } catch (error) {
      this.deps.logger?.debug('navigation dig verification read failed', { error: messageOf(error) });
    }
    if (sample && sample.known && !sample.isAir && sample.solid) {
      return {
        ok: false,
        reason: NAV_REASONS.NO_PATH,
        message: `Block ${sample.name} at ${block.x},${block.y},${block.z} is still present after digging`,
        state: currentState,
      };
    }
    task.blocksDug += 1;
    return true;
  }

  /**
   * Fail-closed local swept footprint check for a short, flat doorway move.
   * Only used on marked passage edges, not on ordinary navigation.
   */
  private async doorwaySweepClear(start: NavigationPosition, end: NavigationPosition, y: number): Promise<boolean> {
    const radius = 0.3;
    const minX = Math.min(start.x, end.x) - radius;
    const maxX = Math.max(start.x, end.x) + radius;
    const minZ = Math.min(start.z, end.z) - radius;
    const maxZ = Math.max(start.z, end.z) + radius;
    const sampled: NavigationPosition[] = [];
    for (let x = Math.floor(minX + 1e-6); x <= Math.floor(maxX - 1e-6); x++) {
      for (let z = Math.floor(minZ + 1e-6); z <= Math.floor(maxZ - 1e-6); z++) {
        if (this.deps.checkEnter?.({ x: x + 0.5, y, z: z + 0.5 })?.allowed === false) return false;
        for (const dy of [-1, 0, 1]) sampled.push({ x, y: y + dy, z });
      }
    }
    if (sampled.length > 36) return false;
    let rows: readonly NormalizedBlockRecord[];
    try {
      rows = await this.readBlocksNormalized(sampled);
    } catch {
      return false;
    }
    for (const p of sampled) {
      const b = rows.find((row) => row.x === p.x && row.y === p.y && row.z === p.z);
      if (!b?.known || isHazardBlockName(b, { includeWater: true, includeTnt: true })) return false;
      const waterlogged = readField(b.properties, 'waterlogged');
      if (waterlogged === true || waterlogged === 'true') return false;
      if (p.y === y - 1) {
        if (!isSolidSupportBlock(b) || (b.standingHeight ?? 1) !== 1) return false;
        continue;
      }
      if (!b.name.includes(':') && b.name.endsWith('_door')) {
        if (!isBlockOpen(b) || b.nativeDoorShapes === undefined) return false;
        for (const shape of b.nativeDoorShapes) {
          const [a, h, c, d, j, f] = shape;
          if (a === undefined || h === undefined || c === undefined || d === undefined || j === undefined || f === undefined
            || a >= d || h >= j || c >= f) return false;
          if (b.y + j <= y || b.y + h >= y + 1.8) continue;
          if (b.x + a < maxX && b.x + d > minX && b.z + c < maxZ && b.z + f > minZ) return false;
        }
      } else if (!b.isAir && b.solid) return false;
    }
    return this.deps.checkEnter?.(end)?.allowed !== false;
  }

  /**
   * Local lane following through an actual native doorway. Align sideways
   * first, then follow the clear corridor using bounded ordinary sneak moves.
   * Every pulse is freshly sampled; no jumps, fluid traversal, placement,
   * teleportation or fallback to walking through an unknown door shape.
   */
  private async moveDoorway(
    task: TaskRecord,
    from: PathPosition,
    next: PathPosition,
    initial: NavigationWorldState,
  ): Promise<MoveOneResult | null> {
    let state = initial;
    const failure = (message: string): MoveOneResult => ({ ok: false, reason: NAV_REASONS.STUCK, message, state });
    const alongX = from.x !== next.x;
    const position = (): NavigationPosition | undefined => state.actualPosition ?? state.position ?? undefined;
    const safeState = (): boolean => {
      const p = position();
      return p !== undefined && state.onGround === true && state.inWater === false
        && state.headInWater !== true && state.inLava !== true && state.dead !== true
        && state.flying !== true && Math.abs(p.y - from.y) <= 0.125;
    };
    const start = position();
    const startCell = start ? floorPosition(start) : null;
    if (from.y !== next.y || Math.abs(next.x - from.x) + Math.abs(next.z - from.z) !== 1 || !safeState()
      || startCell?.x !== from.x || startCell.y !== from.y || startCell.z !== from.z) {
      return failure('Doorway requires a known dry, flat standing position');
    }
    const cells = [from, next].flatMap((p) => [p, { x: p.x, y: p.y + 1, z: p.z }]);
    let doors: readonly NormalizedBlockRecord[];
    try {
      doors = (await this.readBlocksNormalized(cells))
        .filter((b) => b.nativeDoorShapes !== undefined);
    } catch {
      return failure('Doorway collision data unavailable');
    }
    if (doors.length === 0) return failure('Doorway collision data unavailable');
    const lane = doorwayLane(from, next, doors);
    if (lane === null) return failure('Doorway has no verified body-width lane for this direction');
    const center = (alongX ? next.x : next.z) + 0.5;
    const lateral = (p: NavigationPosition): number => alongX ? p.z : p.x;
    const longitudinal = (p: NavigationPosition): number => alongX ? p.x : p.z;
    const point = (axis: number, side: number): NavigationPosition => alongX
      ? { x: axis, y: from.y, z: side }
      : { x: side, y: from.y, z: axis };

    const pulse = async (target: NavigationPosition): Promise<MoveOneResult | null> => {
      const p = position();
      if (!p || !safeState()) return failure('Doorway movement lost dry ground');
      const dx = target.x - p.x;
      const dz = target.z - p.z;
      const distance = Math.hypot(dx, dz);
      if (distance < 0.02) return { ok: true, state };
      // Check intended sweep plus a short braking margin (within the same
      // two-cell corridor) against the newly sampled blocks.
      const end = { x: target.x + dx / distance * 0.07, y: from.y, z: target.z + dz / distance * 0.07 };
      if (!await this.doorwaySweepClear(p, end, from.y)) return failure('Doorway sweep is blocked, wet, unsupported or outside permitted space');
      if (!this.checkpoint(task)) return null;
      const safety = await this.checkSafety(task, state);
      if (safety.danger) {
        const abort = this.safetyAbortInfo(task, safety.danger);
        return { ok: false, reason: safety.danger.reason, message: abort.message, state, details: abort.details };
      }
      if (!this.checkpoint(task)) return null;
      try {
        await this.deps.mover.look({ yaw: yawForDirection(dx, dz), pitch: 0 });
        if (!this.checkpoint(task)) return null;
        const moved = await this.deps.mover.move({
          forward: 1, sneak: true, sprint: false, allowWater: false,
          durationMs: Math.max(50, Math.min(250, Math.round(distance / 1.3 * 1000))),
          signal: task.controller.signal,
          ...(task.emergencyEscape ? { emergencyEscape: true } : {}),
        });
        task.moves += 1;
        if (moved?.ok === false) {
          const latest = await this.readState();
          if (latest) state = latest;
          return { ok: false, reason: moved.reason ?? NAV_REASONS.STUCK, message: moved.message ?? 'Doorway movement failed', state };
        }
        await this.deps.sleep(100);
        if (!this.checkpoint(task)) return null;
        const latest = await this.readState();
        if (!latest) return failure('Doorway position unavailable after move');
        state = latest;
      } catch (error) {
        return failure(messageOf(error));
      }
      const actual = position();
      if (!actual || !safeState()) return failure('Doorway movement lost dry ground');
      const afterSafety = await this.checkSafety(task, state);
      if (afterSafety.danger) {
        const abort = this.safetyAbortInfo(task, afterSafety.danger);
        return { ok: false, reason: afterSafety.danger.reason, message: abort.message, state, details: abort.details };
      }
      if (horizontalDistance(actual, p) < 0.015) return failure('Doorway movement made no progress');
      return { ok: true, state };
    };

    // Preserve alignment order. Never steer diagonally into the door leaf.
    for (let i = 0; i < 5; i++) {
      const p = position();
      if (!p) return failure('Doorway position unavailable');
      if (Math.abs(lateral(p) - lane) <= 0.045) break;
      const aligned = await pulse(point(longitudinal(p), lane));
      if (!aligned?.ok) return aligned;
    }
    const aligned = position();
    if (!aligned || Math.abs(lateral(aligned) - lane) > 0.045) return failure('Could not align with verified doorway lane');
    for (let i = 0; i < 10; i++) {
      const p = position();
      if (!p || Math.abs(lateral(p) - lane) > 0.06) return failure('Doorway lane drifted outside verified clearance');
      const feet = floorPosition(p);
      if (feet.x === next.x && feet.y === next.y && feet.z === next.z && Math.abs(longitudinal(p) - center) <= 0.11) {
        return { ok: true, state };
      }
      // Keep the attained lateral coordinate fixed until through the leaf.
      const moved = await pulse(point(center, lateral(p)));
      if (!moved?.ok) return moved;
    }
    return failure('Doorway traversal exceeded bounded movement budget');
  }

  private async moveOne(
    task: TaskRecord,
    prevPosition: NavigationPosition,
    from: NavigationPosition,
    next: PathPosition,
    options: RunToGoalOptions,
    startingInWater = false,
  ): Promise<MoveOneResult | null> {
    const dx = next.x - from.x;
    const dz = next.z - from.z;
    if (Math.abs(dx) + Math.abs(dz) !== 1) {
      return {
        ok: false,
        reason: 'INVALID_STEP',
        message: `Invalid navigation step (${dx}, ${next.y - from.y}, ${dz})`,
      };
    }
    if (options.dryOnly) {
      // Verify the destination immediately before each short movement, since
      // fluid can change after planning. Unknown samples are not dry ground.
      const positions = [-1, 0, 1].map((dy) => ({ x: next.x, y: next.y + dy, z: next.z }));
      let samples: readonly NormalizedBlockRecord[] = [];
      try { samples = await this.readBlocksNormalized(positions); } catch { /* Fail closed. */ }
      if (!this.checkpoint(task)) return null;
      if (positions.some((p) => {
        const b = samples.find((sample) => sample.x === p.x && sample.y === p.y && sample.z === p.z);
        return !isKnownDryBlock(b);
      })) return { ok: false, reason: NAV_REASONS.NO_PATH, message: 'Dry-only route has wet or unknown destination' };
    }
    // Aim toward the center of the next cell so the bot self-centers along the
    // path instead of hugging block edges (which causes corner snags and
    // accidental drift into adjacent water).
    const aimDx = (next.x + 0.5) - prevPosition.x;
    const aimDz = (next.z + 0.5) - prevPosition.z;
    const aimDist = Math.hypot(aimDx, aimDz);
    const yaw = aimDist >= 0.05 ? yawForDirection(aimDx, aimDz) : yawForDirection(dx, dz);
    const lookRequest: NavigationLookRequest = { yaw, pitch: 0 };
    await this.deps.mover.look(lookRequest);
    if (!this.checkpoint(task)) return null;
    const climbing = next.y > from.y;
    // Calibrate step duration from actual distance to target center (~4.317 blocks/s walk, ~2.2 blocks/s swim).
    const estimatedMs = Math.round((aimDist / (startingInWater ? 2.2 : 4.317)) * 1000) + (climbing ? 110 : 25);
    const defaultDuration = startingInWater
      ? Math.max(520, Math.min(800, estimatedMs + 100))
      : climbing
        ? Math.max(280, Math.min(480, estimatedMs))
        : Math.max(180, Math.min(420, estimatedMs));
    const durationMs = clampInt(options.stepMs ?? defaultDuration, 40, 800, defaultDuration);
    const moveRequest: NavigationMoveRequest = {
      forward: 1,
      durationMs,
      signal: task.controller.signal,
      ...(climbing || startingInWater ? { jump: true } : {}),
      allowWater: options.dryOnly !== true,
      ...(task.emergencyEscape ? { emergencyEscape: true } : {}),
      ...(this.config.allowSprint ? { sprint: false } : {}),
    };
    let moved: NavigationMoveResult | null | undefined;
    try {
      moved = await this.deps.mover.move(moveRequest);
    } catch (error) {
      return {
        ok: false,
        reason: NAV_REASONS.STUCK,
        message: messageOf(error),
        details: { code: errorCodeOf(error, CODES.ACTION_FAILED) },
      };
    }
    task.moves += 1;
    if (moved?.ok === false) {
      return {
        ok: false,
        reason: moved.reason ?? NAV_REASONS.STUCK,
        message: moved.message ?? 'Movement failed',
        ...(moved.state !== undefined ? { state: moved.state === null ? null : this.normalizeRawState(moved.state) } : {}),
        details: moved,
      };
    }
    let state: NavigationWorldState | null = null;
    if (moved?.state) state = this.normalizeRawState(moved.state);
    if (!state) {
      try {
        state = await this.readState();
      } catch (error) {
        return {
          ok: false,
          reason: 'BACKEND_ERROR',
          message: messageOf(error),
          details: { code: errorCodeOf(error, CODES.BACKEND_ERROR) },
        };
      }
    }
    if (!state) {
      return { ok: false, reason: NAV_REASONS.DISCONNECTED, message: 'World state unavailable after move' };
    }
    if (next.y < from.y) {
      state = await this.settleDescent(task, next, state, options.dryOnly === true);
      if (state === null) return null;
    } else {
      state = await this.groundedState(task, state);
      if (state === null) return null;
    }
    if (options.dryOnly && (state.inWater !== false || state.headInWater === true)) {
      return { ok: false, reason: NAV_REASONS.DANGER_DROWNING, message: 'Dry-only route stopped: water contact or uncertain water state', state };
    }
    const feet = state.position ? floorPosition(state.position) : null;
    if (
      options.dryOnly !== true
      && next.y > from.y
      && state.onGround === true
      && feet?.y === next.y
      && feet.x === from.x
      && feet.z === from.z
    ) {
      const support = await this.readBlockAt(next.x, next.y - 1, next.z);
      if (support && isSolidSupportBlock(support)) {
        if (!this.checkpoint(task)) return null;
        try {
          const extraMove = await this.deps.mover.move({
            forward: 1,
            durationMs: 100,
            signal: task.controller.signal,
            ...(task.emergencyEscape ? { emergencyEscape: true } : {}),
          });
          task.moves += 1;
          if (extraMove?.ok === false) {
            return {
              ok: false,
              reason: extraMove.reason ?? NAV_REASONS.STUCK,
              message: extraMove.message ?? 'Movement failed',
              state,
            };
          }
        } catch (error) {
          this.deps.logger?.debug('navigation jump follow-through failed', { error: messageOf(error) });
        }
        await this.deps.sleep(100);
        if (!this.checkpoint(task)) return null;
        try {
          const settled = await this.readState();
          if (settled) state = settled;
        } catch (error) {
          this.deps.logger?.debug('navigation state read after jump failed', { error: messageOf(error) });
        }
      }
    }
    const safety = await this.checkSafety(task, state);
    if (safety.danger) {
      const abort = this.safetyAbortInfo(task, safety.danger);
      return {
        ok: false,
        reason: safety.danger.reason,
        message: abort.message,
        state,
        details: abort.details,
      };
    }
    if (state.position) {
      const actual = state.position;
      task.position = actual;
      if (horizontalDistance(actual, prevPosition) < 0.08 && Math.abs(actual.y - prevPosition.y) < 0.08) {
        task.failedMoves += 1;
        return {
          ok: false,
          reason: NAV_REASONS.STUCK,
          message: 'Movement made no progress',
          state,
        };
      }
    }
    return { ok: true, state };
  }

  private async settleDescent(task: TaskRecord, next: PathPosition, initial: NavigationWorldState, dryOnly: boolean): Promise<NavigationWorldState | null> {
    let state = initial;
    if (state.onGround === undefined) return state;
    for (let pulse = 0; pulse <= 1; pulse += 1) {
      const grounded = await this.groundedState(task, state);
      if (grounded === null) return null;
      state = grounded;
      // Dry-only movement must not add an unchecked follow-through pulse.
      // The caller rechecks water contact and replans from the observed landing.
      if (dryOnly) return state;
      const position = state.position;
      if (!position) return state;
      const feet = floorPosition(position);
      if (
        pulse === 1
        || state.onGround !== true
        || feet.y !== next.y + 1
        || feet.x !== next.x
        || feet.z !== next.z
      ) {
        return state;
      }
      const dx = next.x + 0.5 - position.x;
      const dz = next.z + 0.5 - position.z;
      if (Math.max(Math.abs(dx), Math.abs(dz)) < 0.2) return state;
      await this.deps.mover.look({ yaw: yawForDirection(dx, dz), pitch: 0 });
      if (!this.checkpoint(task)) return null;
      try {
        const moved = await this.deps.mover.move({ forward: 1, durationMs: 100, signal: task.controller.signal });
        task.moves += 1;
        if (moved?.ok === false) return state;
      } catch (error) {
        this.deps.logger?.debug('navigation descent settle move failed', { error: messageOf(error) });
        return state;
      }
      await this.deps.sleep(150);
      if (!this.checkpoint(task)) return null;
      try {
        const read = await this.readState();
        if (!read) return state;
        state = read;
      } catch (error) {
        this.deps.logger?.debug('navigation descent settle read failed', { error: messageOf(error) });
        return state;
      }
    }
    return state;
  }

  /* --------------------------------- safety --------------------------------- */

  private dangerGuard(goal: PlannerGoal | null): NavigationGuardConfig {
    return guardForGoal(goal, {
      ...this.guardOverrides,
      dangerHealth: this.config.dangerHealth,
      avoidWater: false,
    });
  }

  private async checkSafety(
    task: TaskRecord,
    state: NavigationWorldState,
  ): Promise<SafetyCheck> {
    let feetBlock: string | null = null;
    let headBlock: string | null = null;
    if (state.position) {
      const feet = floorPosition(state.position);
      try {
        const samples = await this.readBlocksNormalized([
          { x: feet.x, y: feet.y, z: feet.z },
          { x: feet.x, y: feet.y + 1, z: feet.z },
        ]);
        for (const sample of samples) {
          if (sample.x === feet.x && sample.y === feet.y && sample.z === feet.z) feetBlock = sample.name;
          else if (sample.x === feet.x && sample.y === feet.y + 1 && sample.z === feet.z) headBlock = sample.name;
        }
      } catch (error) {
        this.deps.logger?.debug('navigation safety block read failed', { error: messageOf(error) });
      }
    }
    const baseGuard = this.dangerGuard(null);
    // Low health and damage spikes never freeze navigation: the bot must still be able
    // to pathfind to food/chests/base or away from mobs at critical HP.
    // Lava, drowning, avoidWater and death checks remain active.
    const guard: NavigationGuardConfig = {
      ...baseGuard,
      dangerHealth: 0,
      damageWindowMax: Number.POSITIVE_INFINITY,
      drowningOxygen: -100,
    };
    const now = this.deps.clock.nowMs();
    task.damageWindow = updateDamageWindow(task.damageWindow, {
      health: state.health,
      now,
      guard,
    });
    const damageWindow = task.damageWindow;
    const danger = evaluateDanger(
      {
        dead: state.dead ?? null,
        health: state.health ?? null,
        oxygen: state.oxygen ?? null,
        inLava: state.inLava ?? null,
        inWater: state.inWater ?? null,
        feetBlock,
        headBlock,
        damageWindow: { lost: damageWindow.lost },
        vehicle: state.vehicle ?? null,
      },
      guard,
    );
    return { danger };
  }

  private safetyAbortInfo(task: TaskRecord, danger: DangerResult): {
    readonly message: string;
    readonly details: Record<string, unknown>;
  } {
    const lowHealthBlocked = danger.reason === NAV_REASONS.DANGER_LOW_HEALTH && !task.emergencyEscape;
    return {
      message: lowHealthBlocked
        ? `${danger.message}. Retreat with mc_goto emergencyEscape:true`
        : danger.message,
      details: {
        kind: danger.kind,
        ...(danger.details !== undefined ? { details: danger.details } : {}),
        ...(lowHealthBlocked
          ? { suggestion: '血量过低触发寻路保护。撤退回基地/水源/安全处可用 mc_goto 并传 emergencyEscape:true（仍拦截岩浆/死亡）。无服务器 OP 权限时 /heal、/kill 无效，不要反复尝试；不要在低血下继续挖矿或远行。' }
          : {}),
      },
    };
  }

  private isPlaceProtectedPosition(position: { readonly x: number; readonly y: number; readonly z: number }): boolean {
    try {
      // Check zone 'place' permission via protectedPlaceBlocks; fallback to legacy callback only if absent.
      if (this.deps.protectedPlaceBlocks !== undefined) {
        if (this.deps.protectedPlaceBlocks(position, 'cobblestone')) return true;
      } else if (this.deps.protectedBlocks?.(position, 'cobblestone') === true) {
        return true;
      }
      // Only auto-scaffold where we are also allowed to clean our own blocks back afterwards.
      return this.deps.protectedBlocks?.(position, 'cobblestone') === true;
    } catch (error) {
      this.deps.logger?.debug('navigation place protection check failed', { error: messageOf(error) });
      return true;
    }
  }

  private async reclaimScaffoldBlock(
    task: TaskRecord,
    place: { readonly x: number; readonly y: number; readonly z: number; readonly item: string },
  ): Promise<void> {
    const blockOps = this.deps.blockOps;
    if (!blockOps) return;
    try {
      // Never touch blocks in zones where breaking them is forbidden.
      if (this.deps.protectedBlocks?.({ x: place.x, y: place.y, z: place.z }, place.item) === true) return;
      const live = await this.readBlockAt(place.x, place.y, place.z);
      // Strict identity check: only dig if the live block IS the exact scaffold block we placed.
      if (!live?.known || live.isAir || normalizeBlockName(live.name) !== normalizeBlockName(place.item)) return;
      await blockOps.dig({
        x: place.x,
        y: place.y,
        z: place.z,
        expectedName: place.item,
        taskId: task.taskId,
        reason: 'rollback failed navigation scaffold',
        signal: task.controller.signal,
      });
    } catch (error) {
      this.deps.logger?.debug('navigation scaffold rollback failed', { error: messageOf(error) });
    }
  }

  private isProtectedPosition(position: { readonly x: number; readonly y: number; readonly z: number }): boolean {
    if (!this.config.protectBuilds) return false;
    const check = this.deps.protectedBlocks;
    if (!check) return false;
    try {
      return check({ x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) });
    } catch (error) {
      this.deps.logger?.debug('navigation protection check failed', { error: messageOf(error) });
      return true;
    }
  }
}

export function createNavigationService(deps: NavigationServiceDeps): NavigationService {
  return new NavigationService(deps);
}
