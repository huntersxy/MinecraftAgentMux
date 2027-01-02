/**
 * Session-scoped adapter from an existing raw Minecraft backend instance to
 * the new runtime ports.
 *
 * The adapter is intentionally a strict bridge:
 *  - it never imports legacy source, `McAgent`, or business modules that
 *    depend on them; only the narrow structural `RawGameBackend` contract,
 *    shared errors, navigation/perception port types and the pure navigation
 *    service factory are imported;
 *  - every host action checks/forwards the per-call `ActionContext` (`signal`,
 *    `deadlineMs`, `traceId`) and normalizes failures to `AgentError`;
 *  - missing raw methods produce `UNSUPPORTED_BY_MODE` with capability
 *    diagnostics, never fake success;
 *  - backend objects keep their receiver (`method.call(raw, ...)`) so class
 *    methods relying on `this` (the real Mineflayer/HeadlessMC instances) work.
 *
 * Chosen lifecycle boundary: `connect`/`disconnect` are forwarded to the raw
 * backend when present, but this adapter does not create/destroy sessions.
 * `SessionManager` remains the owner of connect/reconnect generation, tool-host
 * rebinding and disposal; a missing raw method returns an explicit error that
 * points at that owner.
 */
import type {
  ActionContext,
  ClockPort,
  IdPort,
  LoggerPort,
  SessionIdentity,
} from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { combatEngage } from '../../modules/combat/service.ts';
import { evaluateCombatReadiness } from '../../modules/combat/combat-tactics.ts';
import { defaultCombatDamage } from '../../modules/combat/damage.ts';
import { defaultCombatKnowledge } from '../../modules/combat/ports.ts';
import { normalizeChatArgs } from '../../shared/text-encoding.ts';
import { ARMOR_SLOTS, bestEquipmentItem, equipmentCategoryOf, foodCandidateNames, inventoryItems, summarizeItems } from '../../modules/inventory/index.ts';
import {
  isAirBlockName,
  isContainerWithLid,
  isLiquidBlockName,
  isOpenableBlock,
  isSneakPlaceTargetBlock,
  isStructureBlockName,
  isWorkstationBlockName,
  normalizeItemName,
} from '../../modules/knowledge/index.ts';
import { isShorePickupCell, shoreCellKey, shoreCellSamples, type ShorePickupCell } from '../../modules/navigation/shallow-water.ts';
import { assessLanding, landingSamplePositions } from '../../modules/navigation/arrival-safety.ts';
import {
  createNavigationService,
  normalizeBlockName,
  normalizeBlockRecord,
} from '../../modules/navigation/index.ts';
import {
  isNaturalMiningTarget,
  isUtilityBlockItem,
} from '../../modules/perception/index.ts';
import type {
  NavConfigPatch,
  NavigationBlockOpsPort,
  NavigationBlocksResult,
  NavigationDigRequest,
  NavigationDigResult,
  NavigationEntitiesResult,
  NavigationEventSinkPort,
  NavigationFindBlocksResult,
  NavigationGuardInput,
  NavigationInventoryPort,
  NavigationMoveResult,
  NavigationMoverPort,
  NavigationPlaceBlockRequest,
  NavigationPlaceBlockResult,
  NavigationUseBlockRequest,
  NavigationUseBlockResult,
  NavigationPosition,
  NavigationPlannerPort,
  NavigationService,
  NavigationServiceDeps,
  NavigationSleep,
  NavigationStopResult,
  NavigationTaskResult,
  NavigationWorldPort,
  NavigationWorldState,
  PlaceResolverPort,
  WaypointResolverPort,
} from '../../modules/navigation/index.ts';
import type {
  BlockProperties,
  BlockPropertyValue,
  BlockSample,
  Bounds3D,
  Vec3,
  WorldModel,
  WorldSignal,
} from '../../modules/perception/index.ts';
import type {
  HostAttackArgs,
  HostChatArgs,
  HostClickArgs,
  HostConnectArgs,
  HostDigArgs,
  HostDisconnectArgs,
  HostInventoryArgs,
  HostLookArgs,
  HostMoveArgs,
  HostObserveArgs,
  HostScreenArgs,
  HostStatusArgs,
  HostStopArgs,
  HostUseArgs,
  HostWaitArgs,
  SessionToolHost,
} from '../tools/session-tool-host.ts';
import type { RawBackendArgs, RawGameBackend, RawBackendResult } from './raw-backend-types.ts';
import { resolveBackend } from './raw-backend-types.ts';

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export type BackendSleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;

export interface SessionZoneGuardDecision {
  readonly allowed: boolean;
  readonly code?: string;
  readonly reason?: string;
  readonly blockingZone?: { readonly id: string; readonly kind: string; readonly label: string };
  readonly matchedZones?: readonly {
    readonly relation: 'core' | 'buffer';
    readonly zone: {
      readonly origin: string;
      readonly affiliation: string;
      readonly policy: { readonly allowBreak: boolean };
    };
  }[];
  readonly nearestMineZone?: { readonly id: string; readonly label: string; readonly centroid: Vec3 };
  readonly safeAwayDistance?: number;
}

export interface SessionZoneGuard {
  checkAction(
    position: Vec3,
    action: 'enter' | 'break' | 'mine' | 'place' | 'place_utility' | 'interact' | 'take' | 'store',
    options?: { readonly blockName?: string; readonly itemName?: string },
  ): SessionZoneGuardDecision;
  hasNoEntryZones?(): boolean;
  recordSelfPlacement?(position: Vec3): void;
  isSelfPlaced?(position: Vec3): boolean;
}

export interface CreateSessionBackendAdapterOptions {
  /** Existing raw game backend instance (Mineflayer / HeadlessMC / fake). */
  readonly backend: unknown;
  readonly clock: ClockPort;
  /** Needed only when creating a navigation service (task ids). */
  readonly ids?: IdPort;
  readonly logger?: LoggerPort;
  /** Static or lazily resolved identity used by `host.defaultIdentity`. */
  readonly identity?: SessionIdentity | (() => SessionIdentity);
  /** Fallback used by `host.wait` when neither `ms` nor `ticks` is given. */
  readonly defaultWaitMs?: number;
  /**
   * Injected wait primitive. When provided it takes precedence over
   * `raw.wait`, keeping tests and virtual clocks free of real timers.
   */
  readonly sleep?: BackendSleep;
  /** Optional zone policy guard enforcing active/passive area protection. */
  readonly zoneGuard?: SessionZoneGuard | null;
  /** Optional hook invoked when `mc_stop` runs globally (without `taskId`). */
  readonly onStopAll?: (reason: string) => Promise<void> | void;
}

/** Normalized single-point state captured from `raw.state()`. */
export interface BackendStateSnapshot {
  readonly position: Vec3 | null;
  readonly dimension: string | null;
  readonly inWorld: boolean | null;
  readonly health: number | null;
  readonly food: number | null;
  readonly oxygen: number | null;
  readonly onGround: boolean | null;
  readonly inWater: boolean | null;
  readonly inLava: boolean | null;
  readonly dead: boolean | null;
  readonly flying: boolean | null;
  readonly gameMode: string | null;
  readonly yawDeg: number | null;
  readonly pitchDeg: number | null;
  /** Unmodified raw state record for fields not modeled above. */
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface BackendStateObservation {
  readonly available: boolean;
  readonly observedAt: number;
  readonly state: BackendStateSnapshot | null;
  readonly reason?: string;
}

export interface BlockSampleQuery {
  /** Exact block coordinates to sample through `raw.blocksAt`. */
  readonly positions?: readonly Vec3[];
  /** Inclusive bounds; prefers `raw.blocksBox`, otherwise enumerates `raw.blocksAt`. */
  readonly bounds?: Bounds3D;
}

export interface BlockSampleObservation {
  readonly available: boolean;
  readonly sampledAt: number;
  readonly samples: readonly BlockSample[];
  readonly skipped: number;
  readonly reason?: string;
}

export interface SyncWorldModelOptions {
  readonly positions?: readonly Vec3[];
  readonly bounds?: Bounds3D;
}

export interface WorldModelSyncResult {
  readonly ok: boolean;
  readonly observedAt: number;
  readonly stateAvailable: boolean;
  readonly stateApplied: boolean;
  readonly blocksRequested: boolean;
  readonly blocksAvailable: boolean;
  readonly blockSamples: number;
  readonly blocksIngested: boolean;
  readonly skippedSamples: number;
  readonly reasons: readonly string[];
}

export interface BackendPerceptionBridge {
  observeState(ctx: ActionContext): Promise<BackendStateObservation>;
  readBlockSamples(query: BlockSampleQuery, ctx: ActionContext): Promise<BlockSampleObservation>;
  syncWorldModel(
    world: WorldModel,
    ctx: ActionContext,
    options?: SyncWorldModelOptions,
  ): Promise<WorldModelSyncResult>;
}

export interface NavigationPorts {
  readonly world: NavigationWorldPort;
  readonly mover: NavigationMoverPort;
  readonly blockOps: NavigationBlockOpsPort;
  readonly inventory: NavigationInventoryPort;
}

export interface AdapterNavigationServiceOptions {
  readonly ids?: IdPort;
  readonly sleep?: NavigationSleep;
  readonly logger?: LoggerPort;
  readonly places?: PlaceResolverPort;
  readonly waypoints?: WaypointResolverPort;
  readonly events?: NavigationEventSinkPort;
  readonly config?: NavConfigPatch;
  readonly pathfinder?: NavigationServiceDeps['pathfinder'];
  readonly guard?: NavigationGuardInput;
  readonly protectedBlocks?: (position: NavigationPosition, blockName?: string) => boolean;
  readonly protectedPlaceBlocks?: (position: NavigationPosition, blockName?: string) => boolean;
  readonly checkEnter?: (position: NavigationPosition) => { readonly allowed: boolean; readonly reason?: string } | null;
  readonly hasForbiddenEnter?: () => boolean;
  readonly onTaskFinished?: (result: NavigationTaskResult) => void;
  readonly taskHistoryLimit?: number;
  readonly planner?: NavigationPlannerPort;
}

export interface SessionBackendAdapter {
  readonly host: SessionToolHost;
  readonly backend: RawGameBackend;
  /** Navigation ports for constructing a NavigationService. */
  readonly navigation: NavigationPorts;
  /** Observation + WorldModel normalization bridge. */
  readonly world: BackendPerceptionBridge;
  /** Alias of `world` (observation entry point). */
  readonly observe: BackendPerceptionBridge;
  /** Resolved static/dynamic identity when one was configured. */
  readonly identity?: SessionIdentity;
  readonly getIdentity: () => SessionIdentity | undefined;
  /** Lists nearby dropped items on the ground (filterable by item/radius). */
  readonly listDrops: (
    request: { readonly item?: string; readonly radius?: number; readonly limit?: number; readonly center?: Vec3 },
    ctx: ActionContext,
  ) => Promise<{
    readonly ok: true;
    readonly total: number;
    readonly totalCount: number;
    readonly summaryByItem: Record<string, number>;
    readonly drops: readonly Record<string, unknown>[];
  }>;
  /** Walks over and collects nearby safe dropped items, verifying inventory delta. */
  readonly collectDrops: (
    request: { readonly item?: string; readonly count?: number; readonly radius?: number; readonly center?: Vec3; readonly maxDrops?: number; readonly allowWaterPickup?: boolean },
    ctx: ActionContext,
  ) => Promise<Record<string, unknown>>;
  /** Registers an externally created NavigationService for cooperative `stop`. */
  readonly registerNavigationService: (service: NavigationService) => void;
  readonly createNavigationService: (options?: AdapterNavigationServiceOptions) => NavigationService;
}

export interface CreateNavigationServiceForBackendOptions {
  /** Raw backend instance; optional when prebuilt `ports` are provided. */
  readonly backend?: unknown;
  /** Prebuilt ports from `createSessionBackendAdapter(...).navigation`. */
  readonly ports?: NavigationPorts;
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly sleep?: NavigationSleep;
  readonly logger?: LoggerPort;
  readonly places?: PlaceResolverPort;
  readonly waypoints?: WaypointResolverPort;
  readonly events?: NavigationEventSinkPort;
  readonly config?: NavConfigPatch;
  readonly pathfinder?: NavigationServiceDeps['pathfinder'];
  readonly guard?: NavigationGuardInput;
  readonly protectedBlocks?: (position: NavigationPosition, blockName?: string) => boolean;
  readonly protectedPlaceBlocks?: (position: NavigationPosition, blockName?: string) => boolean;
  readonly checkEnter?: (position: NavigationPosition) => { readonly allowed: boolean; readonly reason?: string } | null;
  readonly hasForbiddenEnter?: () => boolean;
  readonly onTaskFinished?: (result: NavigationTaskResult) => void;
  readonly taskHistoryLimit?: number;
  readonly planner?: NavigationPlannerPort;
}

/* -------------------------------------------------------------------------- */
/* Runtime guards and formatting helpers                                      */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function toNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function readField(record: Record<string, unknown>, key: string): unknown {
  return record[key];
}

function readFiniteNumber(record: Record<string, unknown>, key: string): number | null {
  return toFiniteNumber(readField(record, key));
}

function copyDefinedEntries(source: object): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function contextFields(ctx: ActionContext): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (ctx.signal !== undefined) fields['signal'] = ctx.signal;
  if (ctx.deadlineMs !== undefined) fields['deadlineMs'] = ctx.deadlineMs;
  if (ctx.traceId !== undefined) fields['traceId'] = ctx.traceId;
  return fields;
}

function withContext(args: Record<string, unknown>, ctx: ActionContext): Record<string, unknown> {
  return { ...args, ...contextFields(ctx) };
}

/* -------------------------------------------------------------------------- */
/* Error normalization                                                        */
/* -------------------------------------------------------------------------- */

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.values(CODES));

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message;
  if (isRecord(error)) {
    const message = readField(error, 'message');
    if (typeof message === 'string' && message !== '') return message;
  }
  if (typeof error === 'string' && error !== '') return error;
  return 'unknown backend error';
}

function optionalStringField(error: unknown, key: string): string | undefined {
  if (!isRecord(error)) return undefined;
  const value = readField(error, key);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function isAbortErrorLike(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return true;
    if (optionalStringField(error, 'code') === 'ABORT_ERR') return true;
  }
  return optionalStringField(error, 'name') === 'AbortError'
    || optionalStringField(error, 'code') === 'ABORT_ERR';
}

function isTimeoutErrorLike(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return true;
    if (optionalStringField(error, 'code') === 'ETIMEDOUT') return true;
  }
  return optionalStringField(error, 'name') === 'TimeoutError'
    || optionalStringField(error, 'code') === 'ETIMEDOUT';
}

function abortError(action: string, signal: AbortSignal): AgentError {
  const rawReason: unknown = Reflect.get(signal, 'reason');
  let reason = 'ABORTED';
  if (rawReason instanceof Error && rawReason.message !== '') reason = rawReason.message;
  else if (typeof rawReason === 'string' && rawReason.trim() !== '') reason = rawReason.trim();
  return new AgentError(CODES.CANCELLED, `${action} cancelled`, { action, reason });
}

function normalizeBackendError(action: string, error: unknown): AgentError {
  if (error instanceof AgentError) return error;
  if (isAbortErrorLike(error)) {
    return new AgentError(CODES.CANCELLED, `${action} cancelled`, {
      action,
      causeName: optionalStringField(error, 'name'),
      causeCode: optionalStringField(error, 'code'),
    });
  }
  if (isTimeoutErrorLike(error)) {
    return new AgentError(CODES.TIMEOUT, `${action} timed out`, {
      action,
      causeName: optionalStringField(error, 'name'),
      causeCode: optionalStringField(error, 'code'),
    });
  }
  const rawCode = optionalStringField(error, 'code');
  const code = rawCode !== undefined && KNOWN_CODES.has(rawCode) ? rawCode : CODES.BACKEND_ERROR;
  const message = errorMessageOf(error);
  return new AgentError(code, `${action} failed: ${message}`, {
    action,
    ...(rawCode !== undefined ? { causeCode: rawCode } : {}),
    ...(optionalStringField(error, 'name') !== undefined ? { causeName: optionalStringField(error, 'name') } : {}),
  });
}

function unsupportedCapability(action: string, capability: string, message?: string): AgentError {
  return new AgentError(
    CODES.UNSUPPORTED_BY_MODE,
    message ?? `Raw backend does not support capability "${capability}" required by ${action}`,
    { action, capability, supported: false },
  );
}

function invalidArgs(message: string, details?: Record<string, unknown>): AgentError {
  return new AgentError(CODES.INVALID_ARGS, message, details);
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function assertContext(action: string, ctx: ActionContext, clock: ClockPort): void {
  if (ctx.signal !== undefined && isSignalAborted(ctx.signal)) throw abortError(action, ctx.signal);
  if (ctx.deadlineMs !== undefined) {
    const now = clock.nowMs();
    if (Number.isFinite(now) && Number.isFinite(ctx.deadlineMs) && now >= ctx.deadlineMs) {
      throw new AgentError(CODES.TIMEOUT, `${action} exceeded its deadline`, {
        action,
        deadlineMs: ctx.deadlineMs,
        nowMs: now,
      });
    }
  }
}

/**
 * Runs one backend operation with explicit cancellation/deadline guards and
 * AgentError normalization. The raw operation receives the original context
 * signal in its argument bag; the race guards also settle calls whose backend
 * ignores signals, while preserving the raw rejection reason.
 */
async function runWithContext<T>(
  action: string,
  ctx: ActionContext,
  clock: ClockPort,
  operation: () => Promise<T> | T,
): Promise<T> {
  assertContext(action, ctx, clock);
  const promise = Promise.resolve().then(operation);
  const racers: Promise<T>[] = [promise];
  const cleanups: (() => void)[] = [];

  const signal = ctx.signal;
  if (signal !== undefined) {
    racers.push(new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => {
        reject(abortError(action, signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push((): void => {
        signal.removeEventListener('abort', onAbort);
      });
      if (isSignalAborted(signal)) onAbort();
    }));
  }
  if (ctx.deadlineMs !== undefined) {
    const deadlineMs = ctx.deadlineMs;
    const remaining = deadlineMs - clock.nowMs();
    if (Number.isFinite(remaining)) {
      racers.push(new Promise<never>((_resolve, reject) => {
        const deadlineTimer = setTimeout(() => {
          reject(new AgentError(CODES.TIMEOUT, `${action} timed out`, { action, deadlineMs }));
        }, Math.max(0, remaining));
        cleanups.push((): void => {
          clearTimeout(deadlineTimer);
        });
      }));
    }
  }

  try {
    const result = await Promise.race(racers);
    assertContext(action, ctx, clock);
    return result;
  } catch (error) {
    throw normalizeBackendError(action, error);
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
}

/* -------------------------------------------------------------------------- */
/* Normalization helpers                                                      */
/* -------------------------------------------------------------------------- */

function normalizeVec3(value: unknown): Vec3 | null {
  if (!isRecord(value)) return null;
  const x = readFiniteNumber(value, 'x');
  const y = readFiniteNumber(value, 'y');
  const z = readFiniteNumber(value, 'z');
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

function normalizeVehicle(value: unknown): { readonly name?: unknown; readonly type?: unknown } | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const name = readField(value, 'name');
  const type = readField(value, 'type');
  return {
    ...(name !== undefined ? { name } : {}),
    ...(type !== undefined ? { type } : {}),
  };
}

function normalizeBackendState(rawValue: unknown, action = 'state'): BackendStateSnapshot | null {
  if (rawValue === null || rawValue === undefined) return null;
  if (!isRecord(rawValue)) {
    throw new AgentError(CODES.BACKEND_ERROR, `Raw backend ${action}() returned a non-object state`, {
      action,
      receivedType: Array.isArray(rawValue) ? 'array' : typeof rawValue,
    });
  }
  const rawPosition = readField(rawValue, 'position');
  const position = normalizeVec3(rawPosition ?? rawValue);
  const game = isRecord(rawValue['game']) ? rawValue['game'] : null;
  const dimension = toNonEmptyString(rawValue['dimension'])
    ?? (game !== null ? toNonEmptyString(game['dimension']) : null);
  const gameMode = toNonEmptyString(rawValue['gameMode'])
    ?? (game !== null ? toNonEmptyString(game['gameMode']) : null);
  return {
    position,
    dimension,
    inWorld: toBoolean(rawValue['inWorld']),
    health: readFiniteNumber(rawValue, 'health'),
    food: readFiniteNumber(rawValue, 'food'),
    oxygen: readFiniteNumber(rawValue, 'oxygen'),
    onGround: toBoolean(rawValue['onGround']),
    inWater: toBoolean(rawValue['inWater']) ?? toBoolean(rawValue['isInWater']),
    inLava: toBoolean(rawValue['inLava']) ?? toBoolean(rawValue['isInLava']),
    dead: toBoolean(rawValue['dead']),
    flying: toBoolean(rawValue['flying']),
    gameMode,
    yawDeg: readFiniteNumber(rawValue, 'yawDeg'),
    pitchDeg: readFiniteNumber(rawValue, 'pitchDeg'),
    raw: rawValue,
  };
}

function normalizeNavigationState(rawValue: unknown): NavigationWorldState | null {
  if (rawValue === null || rawValue === undefined) return null;
  const snapshot = normalizeBackendState(rawValue, 'state');
  if (snapshot === null) return null;
  const vehicle = normalizeVehicle(isRecord(rawValue) ? rawValue['vehicle'] : undefined);
  return {
    ...(snapshot.position !== null ? { position: snapshot.position } : {}),
    ...(snapshot.dimension !== null ? { dimension: snapshot.dimension } : {}),
    inWorld: snapshot.inWorld,
    health: snapshot.health,
    oxygen: snapshot.oxygen,
    onGround: snapshot.onGround,
    inLava: snapshot.inLava,
    inWater: snapshot.inWater,
    headInWater: toBoolean(snapshot.raw['headInWater']),
    dead: snapshot.dead,
    flying: snapshot.flying,
    ...(vehicle !== undefined ? { vehicle } : {}),
  };
}

function extractBlockRows(result: unknown, action: string): readonly unknown[] {
  if (result === null || result === undefined) return [];
  if (isUnknownArray(result)) return result;
  if (!isRecord(result)) {
    throw new AgentError(CODES.BACKEND_ERROR, `Raw backend ${action} returned a non-object result`, {
      action,
      receivedType: typeof result,
    });
  }
  const blocks = readField(result, 'blocks');
  if (blocks === null || blocks === undefined) return [];
  if (!isUnknownArray(blocks)) {
    throw new AgentError(CODES.BACKEND_ERROR, `Raw backend ${action} result.blocks is not an array`, { action });
  }
  return blocks;
}

function normalizeBlocksResult(result: unknown, action: string): NavigationBlocksResult {
  if (result === null || result === undefined) return null;
  return { blocks: extractBlockRows(result, action) };
}

function extractEntityRows(result: unknown, action: string): readonly unknown[] | null {
  if (result === null || result === undefined) return null;
  if (isUnknownArray(result)) return result;
  if (!isRecord(result)) {
    throw new AgentError(CODES.BACKEND_ERROR, `Raw backend ${action} returned a non-object result`, { action });
  }
  const direct = readField(result, 'entities');
  if (isUnknownArray(direct)) return direct;
  const nearby = readField(result, 'nearbyEntities');
  if (isUnknownArray(nearby)) return nearby;
  if (isRecord(nearby)) {
    const nested = readField(nearby, 'entities');
    if (isUnknownArray(nested)) return nested;
  }
  return null;
}

function normalizeEntitiesResult(result: unknown, action: string): NavigationEntitiesResult {
  const rows = extractEntityRows(result, action);
  if (rows === null) {
    if (result === null || result === undefined) return { entities: [] };
    throw new AgentError(CODES.BACKEND_ERROR, `Raw backend ${action} result did not contain an entities list`, { action });
  }
  return { entities: rows };
}

function normalizeEntitiesFromObserve(result: unknown): NavigationEntitiesResult {
  const rows = extractEntityRows(result, 'observe');
  if (rows === null) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw backend observe() result did not contain nearbyEntities.entities', {
      action: 'navigation.world.entities',
    });
  }
  return { entities: rows };
}

function normalizeMoveResult(result: unknown): NavigationMoveResult | null {
  if (result === null || result === undefined) return null;
  if (!isRecord(result)) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw backend move() returned a non-object result', { action: 'move' });
  }
  const stateRaw = readField(result, 'state');
  const state = stateRaw === undefined ? undefined : normalizeNavigationState(stateRaw);
  const ok = toBoolean(result['ok']);
  const reason = result['reason'];
  const message = result['message'];
  return {
    ...(ok !== null ? { ok } : {}),
    ...(typeof reason === 'string' ? { reason } : reason === null ? { reason: null } : {}),
    ...(typeof message === 'string' ? { message } : message === null ? { message: null } : {}),
    ...(state !== undefined ? { state } : {}),
  };
}

function normalizeDigResult(result: unknown): NavigationDigResult | null {
  if (result === null || result === undefined) return null;
  if (!isRecord(result)) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw backend dig result is not an object', { action: 'blockOps.dig' });
  }
  const ok = toBoolean(result['ok']);
  const broken = toBoolean(result['broken']);
  if (ok === null && broken === null) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw backend dig result had neither ok nor broken boolean', {
      action: 'blockOps.dig',
    });
  }
  const blockBefore = result['blockBefore'];
  const reason = result['reason'];
  const message = result['message'];
  return {
    ...(ok !== null ? { ok } : {}),
    ...(broken !== null ? { broken } : {}),
    ...(typeof blockBefore === 'string' ? { blockBefore } : blockBefore === null ? { blockBefore: null } : {}),
    ...(typeof reason === 'string' ? { reason } : reason === null ? { reason: null } : {}),
    ...(typeof message === 'string' ? { message } : message === null ? { message: null } : {}),
    ...(result['details'] !== undefined ? { details: result['details'] } : {}),
  };
}

function normalizePlaceResult(result: unknown): NavigationPlaceBlockResult | null {
  if (result === null || result === undefined) return null;
  if (!isRecord(result)) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw backend placeBlock result is not an object', {
      action: 'blockOps.placeBlock',
    });
  }
  const ok = toBoolean(result['ok']);
  const placed = toBoolean(result['placed']);
  if (ok === null && placed === null) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw backend placeBlock result had neither ok nor placed boolean', {
      action: 'blockOps.placeBlock',
    });
  }
  const reason = result['reason'];
  const message = result['message'];
  return {
    ...(ok !== null ? { ok } : {}),
    ...(placed !== null ? { placed } : {}),
    ...(typeof reason === 'string' ? { reason } : reason === null ? { reason: null } : {}),
    ...(typeof message === 'string' ? { message } : message === null ? { message: null } : {}),
    ...(result['details'] !== undefined ? { details: result['details'] } : {}),
  };
}

function normalizeUseBlockResult(result: unknown): NavigationUseBlockResult | null {
  if (result === null || result === undefined) return null;
  if (!isRecord(result)) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw backend useBlock result is not an object', {
      action: 'blockOps.useBlock',
    });
  }
  const ok = toBoolean(result['ok']);
  const used = toBoolean(result['used']);
  const opened = toBoolean(result['opened']);
  const block = result['block'];
  const reason = result['reason'];
  const message = result['message'];
  return {
    ...(ok !== null ? { ok } : {}),
    ...(used !== null ? { used } : {}),
    ...(opened !== null ? { opened } : {}),
    ...(typeof block === 'string' ? { block } : block === null ? { block: null } : {}),
    ...(result['properties'] !== undefined ? { properties: result['properties'] } : {}),
    ...(typeof reason === 'string' ? { reason } : reason === null ? { reason: null } : {}),
    ...(typeof message === 'string' ? { message } : message === null ? { message: null } : {}),
    ...(result['details'] !== undefined ? { details: result['details'] } : {}),
  };
}

function ensureHostResult(action: string, result: RawBackendResult): unknown {
  if (result === undefined || result === null) {
    throw new AgentError(CODES.BACKEND_ERROR, `Raw backend ${action} returned no result`, { action });
  }
  if (isRecord(result) || isUnknownArray(result)) return result;
  return { ok: true, action, result };
}

function ensureRawOk(action: string, result: unknown): void {
  if (!isRecord(result)) return;
  if (result['ok'] === false) {
    const reason = typeof result['reason'] === 'string' && result['reason'] !== ''
      ? result['reason']
      : 'ACTION_FAILED';
    const message = typeof result['message'] === 'string' && result['message'] !== ''
      ? result['message']
      : `Raw backend ${action} returned ok=false`;
    throw new AgentError(CODES.ACTION_FAILED, message, { action, reason, backendResult: result });
  }
}

/* -------------------------------------------------------------------------- */
/* Perception bridge                                                          */
/* -------------------------------------------------------------------------- */

const MAX_BLOCKS_BOX_VOLUME = 32_000;

function normalizeProperties(value: unknown): BlockProperties | undefined {
  if (!isRecord(value)) return undefined;
  const copied: Record<string, BlockPropertyValue> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string' || typeof raw === 'boolean') {
      copied[key] = raw;
      count += 1;
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      copied[key] = raw;
      count += 1;
    }
  }
  return count > 0 ? copied : undefined;
}

function normalizeTags(value: unknown): readonly string[] | undefined {
  if (!isUnknownArray(value)) return undefined;
  const tags: string[] = [];
  for (const tag of value) {
    if (typeof tag === 'string' && tag !== '') tags.push(tag);
  }
  return tags.length > 0 ? tags : undefined;
}

function toBlockSample(row: unknown): BlockSample | null {
  if (!isRecord(row)) return null;
  const rawPosition = readField(row, 'position');
  const position = isRecord(rawPosition) ? normalizeVec3(rawPosition) : normalizeVec3(row);
  if (position === null) return null;
  const rawName = readField(row, 'name') ?? readField(row, 'block');
  if (typeof rawName !== 'string' || rawName.trim() === '') return null;
  const properties = normalizeProperties(readField(row, 'properties'));
  const tags = normalizeTags(readField(row, 'tags'));
  const rawState = readField(row, 'state');
  const state = isRecord(rawState) ? { ...rawState } : undefined;
  return {
    position: { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) },
    name: rawName,
    ...(properties !== undefined ? { properties } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(tags !== undefined ? { tags } : {}),
  };
}

function enumerateBoundsPositions(bounds: Bounds3D): Vec3[] {
  const minX = Math.floor(bounds.min.x);
  const minY = Math.floor(bounds.min.y);
  const minZ = Math.floor(bounds.min.z);
  const maxX = Math.floor(bounds.max.x);
  const maxY = Math.floor(bounds.max.y);
  const maxZ = Math.floor(bounds.max.z);
  if (![minX, minY, minZ, maxX, maxY, maxZ].every(Number.isFinite)) {
    throw invalidArgs('Block sample bounds must be finite');
  }
  if (maxX < minX || maxY < minY || maxZ < minZ) {
    throw invalidArgs('Block sample bounds min must not exceed max');
  }
  const volume = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
  if (volume > MAX_BLOCKS_BOX_VOLUME) {
    throw invalidArgs(`Block sample box is too large (${volume} cells > ${MAX_BLOCKS_BOX_VOLUME})`, { volume });
  }
  const positions: Vec3[] = [];
  for (let x = minX; x <= maxX; x += 1) {
    for (let y = minY; y <= maxY; y += 1) {
      for (let z = minZ; z <= maxZ; z += 1) positions.push({ x, y, z });
    }
  }
  return positions;
}

export function createBackendPerceptionBridge(
  backendInput: unknown,
  clock: ClockPort,
): BackendPerceptionBridge {
  const raw = resolveBackend(backendInput);

  async function observeState(ctx: ActionContext): Promise<BackendStateObservation> {
    assertContext('observeState', ctx, clock);
    const stateFn = raw.state;
    if (stateFn === undefined) {
      return {
        available: false,
        observedAt: clock.nowMs(),
        state: null,
        reason: 'state capability is not supported by raw backend',
      };
    }
    const rawState = await runWithContext('observeState', ctx, clock, () => stateFn.call(raw));
    const state = normalizeBackendState(rawState, 'observeState');
    return { available: true, observedAt: clock.nowMs(), state };
  }

  async function readBlockSamples(
    query: BlockSampleQuery,
    ctx: ActionContext,
  ): Promise<BlockSampleObservation> {
    assertContext('readBlockSamples', ctx, clock);

    const positions = query.positions;
    const bounds = query.bounds;
    if (positions === undefined && bounds === undefined) {
      return {
        available: false,
        sampledAt: clock.nowMs(),
        samples: [],
        skipped: 0,
        reason: 'block sample query requires positions or bounds',
      };
    }
    if (positions?.length === 0) {
      return { available: true, sampledAt: clock.nowMs(), samples: [], skipped: 0 };
    }

    let rawResult: unknown;
    if (positions !== undefined) {
      const blocksAt = raw.blocksAt;
      if (blocksAt === undefined) {
        return {
          available: false,
          sampledAt: clock.nowMs(),
          samples: [],
          skipped: 0,
          reason: 'blocksAt capability is not supported by raw backend',
        };
      }
      const args = withContext({ positions }, ctx);
      rawResult = await runWithContext('readBlockSamples', ctx, clock, () => blocksAt.call(raw, args));
    } else if (bounds !== undefined) {
      const blocksBox = raw.blocksBox;
      if (blocksBox !== undefined) {
        const args = withContext({
          minX: bounds.min.x,
          minY: bounds.min.y,
          minZ: bounds.min.z,
          maxX: bounds.max.x,
          maxY: bounds.max.y,
          maxZ: bounds.max.z,
        }, ctx);
        rawResult = await runWithContext('readBlockSamples', ctx, clock, () => blocksBox.call(raw, args));
      } else {
        const blocksAt = raw.blocksAt;
        if (blocksAt === undefined) {
          return {
            available: false,
            sampledAt: clock.nowMs(),
            samples: [],
            skipped: 0,
            reason: 'blocksBox/blocksAt capabilities are not supported by raw backend',
          };
        }
        const positions = enumerateBoundsPositions(bounds);
        if (positions.length === 0) {
          return { available: true, sampledAt: clock.nowMs(), samples: [], skipped: 0 };
        }
        const args = withContext({ positions }, ctx);
        rawResult = await runWithContext('readBlockSamples', ctx, clock, () => blocksAt.call(raw, args));
      }
    } else {
      return { available: false, sampledAt: clock.nowMs(), samples: [], skipped: 0, reason: 'no block sample query' };
    }

    const rows = extractBlockRows(rawResult, 'readBlockSamples');
    const samples: BlockSample[] = [];
    let skipped = 0;
    for (const row of rows) {
      const sample = toBlockSample(row);
      if (sample === null) skipped += 1;
      else samples.push(sample);
    }
    return { available: true, sampledAt: clock.nowMs(), samples, skipped };
  }

  async function syncWorldModel(
    world: WorldModel,
    ctx: ActionContext,
    options: SyncWorldModelOptions = {},
  ): Promise<WorldModelSyncResult> {
    assertContext('syncWorldModel', ctx, clock);
    const reasons: string[] = [];
    const stateObs = await observeState(ctx);
    let stateApplied = false;
    if (!stateObs.available) {
      if (stateObs.reason !== undefined) reasons.push(stateObs.reason);
    } else if (stateObs.state !== null) {
      const signal: WorldSignal<BackendStateSnapshot> = {
        kind: 'player-state',
        source: 'protocol-self',
        at: stateObs.observedAt,
        confidence: 1,
        scope: ctx.identity,
        payload: stateObs.state,
      };
      stateApplied = world.applySignal(signal);
      if (!stateApplied) reasons.push('world model rejected the state signal');
    }

    const blocksRequested = options.positions !== undefined || options.bounds !== undefined;
    let blocksAvailable = false;
    let blockSamples = 0;
    let blocksIngested = false;
    let skippedSamples = 0;
    if (blocksRequested) {
      const blockObs = await readBlockSamples({
        ...(options.positions !== undefined ? { positions: options.positions } : {}),
        ...(options.bounds !== undefined ? { bounds: options.bounds } : {}),
      }, ctx);
      blocksAvailable = blockObs.available;
      blockSamples = blockObs.samples.length;
      skippedSamples = blockObs.skipped;
      if (!blockObs.available && blockObs.reason !== undefined) reasons.push(blockObs.reason);
      if (blockObs.available && blockSamples > 0) {
        world.ingestBlockSamples(blockObs.samples);
        blocksIngested = true;
      }
    } else {
      reasons.push('no block sample query was provided');
    }

    return {
      ok: stateApplied || blocksIngested,
      observedAt: clock.nowMs(),
      stateAvailable: stateObs.available,
      stateApplied,
      blocksRequested,
      blocksAvailable,
      blockSamples,
      blocksIngested,
      skippedSamples,
      reasons,
    };
  }

  return { observeState, readBlockSamples, syncWorldModel };
}

/* -------------------------------------------------------------------------- */
/* Navigation ports                                                           */
/* -------------------------------------------------------------------------- */

async function runRawAction<T>(
  action: string,
  signal: AbortSignal | undefined,
  operation: () => Promise<T> | T,
): Promise<T> {
  if (signal !== undefined && isSignalAborted(signal)) throw abortError(action, signal);
  try {
    const result = await operation();
    if (signal !== undefined && isSignalAborted(signal)) throw abortError(action, signal);
    return result;
  } catch (error) {
    throw normalizeBackendError(action, error);
  }
}

function extractInventoryRows(result: unknown): readonly unknown[] | null {
  if (result === null || result === undefined) return null;
  if (isUnknownArray(result)) return result;
  if (!isRecord(result)) {
    throw new AgentError(CODES.BACKEND_ERROR, 'Raw backend inventory() returned a non-object result', {
      action: 'navigation.inventory.materials',
    });
  }
  const items = readField(result, 'items');
  if (isUnknownArray(items)) return items;
  const counts = readField(result, 'counts');
  if (isRecord(counts)) {
    const rows: Record<string, unknown>[] = [];
    for (const [name, rawCount] of Object.entries(counts)) {
      const count = toFiniteNumber(rawCount);
      if (count !== null && count > 0) rows.push({ name, count });
    }
    return rows;
  }
  return null;
}

function zoneBlockedError(
  action: string,
  position: Vec3,
  decision: SessionZoneGuardDecision,
  extra?: Record<string, unknown>,
): AgentError {
  return new AgentError(
    CODES.ACTION_FAILED,
    decision.reason ?? `Action "${action}" at ${position.x},${position.y},${position.z} is blocked by zone policy`,
    {
      action,
      reason: decision.code ?? 'ZONE_PROTECTED',
      position,
      ...(decision.blockingZone !== undefined ? { blockingZone: decision.blockingZone } : {}),
      ...(decision.nearestMineZone !== undefined ? { nearestMineZone: decision.nearestMineZone } : {}),
      ...(decision.safeAwayDistance !== undefined ? { safeAwayDistance: decision.safeAwayDistance } : {}),
      ...(extra ?? {}),
    },
  );
}

function offsetByBlockFace(position: Vec3, face: string | undefined): Vec3 {
  switch (face) {
    case 'up':
      return { x: position.x, y: position.y + 1, z: position.z };
    case 'down':
      return { x: position.x, y: position.y - 1, z: position.z };
    case 'north':
      return { x: position.x, y: position.y, z: position.z - 1 };
    case 'south':
      return { x: position.x, y: position.y, z: position.z + 1 };
    case 'east':
      return { x: position.x + 1, y: position.y, z: position.z };
    case 'west':
      return { x: position.x - 1, y: position.y, z: position.z };
    default:
      return position;
  }
}

function isInteractiveBlock(block: unknown): boolean {
  if (block === null || block === undefined) return false;
  if (isSneakPlaceTargetBlock(block) || isWorkstationBlockName(block) || isContainerWithLid(block) || isOpenableBlock(block)) return true;
  const name = normalizeBlockName(isRecord(block) ? block['name'] : block);
  return /(?:_button|^lever|repeater|comparator|note_block|jukebox|bell|beacon|respawn_anchor|lodestone|campfire|soul_campfire|cauldron)$/.test(name);
}

export function createNavigationPorts(
  backendInput: unknown,
  zoneGuard?: SessionZoneGuard | null,
): NavigationPorts {
  const raw = resolveBackend(backendInput);

  const world: NavigationWorldPort = {
    async state(): Promise<NavigationWorldState | null> {
      const stateFn = raw.state;
      if (stateFn === undefined) throw unsupportedCapability('navigation.world.state', 'state');
      const result = await runRawAction('navigation.world.state', undefined, () => stateFn.call(raw));
      return normalizeNavigationState(result);
    },

    async blocksAt(query): Promise<NavigationBlocksResult> {
      const blocksAt = raw.blocksAt;
      if (blocksAt === undefined) throw unsupportedCapability('navigation.world.blocksAt', 'blocksAt');
      const result = await runRawAction('navigation.world.blocksAt', undefined, () =>
        blocksAt.call(raw, { positions: query.positions }));
      return normalizeBlocksResult(result, 'navigation.world.blocksAt');
    },
  };

  const rawBlocksBox = raw.blocksBox;
  if (rawBlocksBox !== undefined) {
    world.blocksBox = async (bounds): Promise<NavigationBlocksResult> => {
      const result = await runRawAction('navigation.world.blocksBox', undefined, () =>
        rawBlocksBox.call(raw, {
          minX: bounds.minX,
          maxX: bounds.maxX,
          minY: bounds.minY,
          maxY: bounds.maxY,
          minZ: bounds.minZ,
          maxZ: bounds.maxZ,
        }));
      return normalizeBlocksResult(result, 'navigation.world.blocksBox');
    };
  }

  const rawEntities = raw.entities;
  const rawObserve = raw.observe;
  if (rawEntities !== undefined) {
    world.entities = async (query): Promise<NavigationEntitiesResult> => {
      const result = await runRawAction('navigation.world.entities', undefined, () =>
        rawEntities.call(raw, { radius: query.radius }));
      return normalizeEntitiesResult(result, 'navigation.world.entities');
    };
  } else if (rawObserve !== undefined) {
    world.entities = async (query): Promise<NavigationEntitiesResult> => {
      const result = await runRawAction('navigation.world.entities', undefined, () =>
        rawObserve.call(raw, {
          includeBlocks: false,
          includeInventory: false,
          includeEntities: true,
          entityRadius: query.radius,
          chatLimit: 0,
        }));
      return normalizeEntitiesFromObserve(result);
    };
  }

  const rawFindBlocks = raw.findBlocks;
  if (rawFindBlocks !== undefined) {
    world.findBlocks = async (query): Promise<NavigationFindBlocksResult> => {
      const result = await runRawAction('navigation.world.findBlocks', undefined, () =>
        rawFindBlocks.call(raw, {
          blocks: query.blocks,
          radius: query.radius,
          maxCount: query.maxCount,
        }));
      return normalizeBlocksResult(result, 'navigation.world.findBlocks');
    };
  }

  const mover: NavigationMoverPort = {
    look(request): unknown {
      const look = raw.look;
      if (look === undefined) throw unsupportedCapability('navigation.mover.look', 'look');
      const args: RawBackendArgs = {
        yaw: request.yaw,
        ...(request.pitch !== undefined && request.pitch !== null ? { pitch: request.pitch } : {}),
      };
      return runRawAction('navigation.mover.look', undefined, () => look.call(raw, args));
    },

    async move(request): Promise<NavigationMoveResult | null> {
      const move = raw.move;
      if (move === undefined) throw unsupportedCapability('navigation.mover.move', 'move');
      const args: RawBackendArgs = {
        forward: request.forward,
        strafe: request.strafe ?? 0,
        jump: request.jump === true,
        sneak: request.sneak === true,
        sprint: request.sprint === true,
        ...(request.durationMs !== undefined ? { durationMs: request.durationMs } : {}),
        ...(request.allowWater === true ? { allowWater: true } : {}),
        ...(request.emergencyEscape === true ? { emergencyEscape: true } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      };
      const result = await runRawAction('navigation.mover.move', request.signal, () => move.call(raw, args));
      return normalizeMoveResult(result);
    },

    async jump(request): Promise<unknown> {
      const move = raw.move;
      if (move === undefined) throw unsupportedCapability('navigation.mover.jump', 'move');
      const args: RawBackendArgs = {
        forward: 0,
        strafe: 0,
        jump: true,
        sneak: false,
        sprint: false,
        durationMs: 50,
        ...(request?.signal !== undefined ? { signal: request.signal } : {}),
      };
      return await runRawAction('navigation.mover.jump', request?.signal, () => move.call(raw, args));
    },

    setControl(control): unknown {
      const setControl = raw.setControl;
      if (setControl === undefined) {
        throw unsupportedCapability(
          'navigation.mover.setControl',
          'setControl',
          'Raw backend exposes only timed move() controls; native setControl is unavailable',
        );
      }
      const args: RawBackendArgs = {
        ...(control.forward !== undefined ? { forward: control.forward } : {}),
        ...(control.strafe !== undefined ? { strafe: control.strafe } : {}),
        ...(control.jump !== undefined ? { jump: control.jump } : {}),
        ...(control.sneak !== undefined ? { sneak: control.sneak } : {}),
        ...(control.sprint !== undefined ? { sprint: control.sprint } : {}),
        ...(control.signal !== undefined ? { signal: control.signal } : {}),
      };
      return runRawAction('navigation.mover.setControl', control.signal, () => setControl.call(raw, args));
    },

    async release(): Promise<unknown> {
      const release = raw.releaseNavigationControls;
      if (release === undefined) {
        throw unsupportedCapability(
          'navigation.mover.release',
          'releaseNavigationControls',
          'Raw backend does not expose releaseNavigationControls',
        );
      }
      return await runRawAction('navigation.mover.release', undefined, () => release.call(raw));
    },
  };

  const blockOps: NavigationBlockOpsPort = {
    async dig(request: NavigationDigRequest): Promise<NavigationDigResult | null> {
      const interact = raw.interact;
      if (interact === undefined) throw unsupportedCapability('navigation.blockOps.dig', 'interact');
      if (zoneGuard !== undefined && zoneGuard !== null) {
        const pos = { x: Math.floor(request.x), y: Math.floor(request.y), z: Math.floor(request.z) };
        const checkAction = request.expectedName !== undefined && isNaturalMiningTarget(request.expectedName) ? 'mine' : 'break';
        const decision = zoneGuard.checkAction(pos, checkAction, {
          ...(request.expectedName !== undefined ? { blockName: request.expectedName } : {}),
        });
        if (!decision.allowed) {
          return {
            ok: false,
            broken: false,
            reason: decision.code ?? 'ZONE_PROTECTED',
            message: decision.reason ?? `Blocked by zone policy at ${pos.x},${pos.y},${pos.z}`,
          };
        }
      }
      const args: RawBackendArgs = {
        action: 'dig_block',
        harvest: false,
        x: request.x,
        y: request.y,
        z: request.z,
        ...(request.expectedName !== undefined ? { expectedBlock: request.expectedName } : {}),
        ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
        ...(request.reason !== undefined ? { reason: request.reason } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      };
      const result = await runRawAction('navigation.blockOps.dig', request.signal, () =>
        interact.call(raw, args));
      return normalizeDigResult(result);
    },

    async placeBlock(request: NavigationPlaceBlockRequest): Promise<NavigationPlaceBlockResult | null> {
      const interact = raw.interact;
      if (interact === undefined) throw unsupportedCapability('navigation.blockOps.placeBlock', 'interact');
      const pos = { x: Math.floor(request.x), y: Math.floor(request.y), z: Math.floor(request.z) };
      if (zoneGuard !== undefined && zoneGuard !== null) {
        const decision = zoneGuard.checkAction(pos, 'place');
        if (!decision.allowed) {
          return {
            ok: false,
            placed: false,
            reason: decision.code ?? 'ZONE_PROTECTED',
            message: decision.reason ?? `Blocked by zone policy at ${pos.x},${pos.y},${pos.z}`,
          };
        }
      }
      const args: RawBackendArgs = {
        action: 'place_block',
        x: request.x,
        y: request.y,
        z: request.z,
        ...(request.face !== undefined ? { face: request.face } : {}),
        ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      };
      const result = await runRawAction('navigation.blockOps.placeBlock', request.signal, () =>
        interact.call(raw, args));
      const normalized = normalizePlaceResult(result);
      if (normalized !== null && (normalized.placed === true || normalized.ok === true)) {
        zoneGuard?.recordSelfPlacement?.(pos);
      }
      return normalized;
    },

    async useBlock(request: NavigationUseBlockRequest): Promise<NavigationUseBlockResult | null> {
      const interact = raw.interact;
      if (interact === undefined) throw unsupportedCapability('navigation.blockOps.useBlock', 'interact');
      if (zoneGuard !== undefined && zoneGuard !== null) {
        const pos = { x: Math.floor(request.x), y: Math.floor(request.y), z: Math.floor(request.z) };
        const decision = zoneGuard.checkAction(pos, 'interact');
        if (!decision.allowed) {
          return {
            ok: false,
            used: false,
            reason: decision.code ?? 'ZONE_PROTECTED',
            message: decision.reason ?? `Blocked by zone policy at ${pos.x},${pos.y},${pos.z}`,
          };
        }
      }
      const args: RawBackendArgs = {
        action: 'use_block',
        x: request.x,
        y: request.y,
        z: request.z,
        ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      };
      const result = await runRawAction('navigation.blockOps.useBlock', request.signal, () =>
        interact.call(raw, args));
      return normalizeUseBlockResult(result);
    },
  };

  const inventory: NavigationInventoryPort = {
    async materials(): Promise<readonly unknown[] | null> {
      const inventoryFn = raw.inventory;
      if (inventoryFn === undefined) {
        throw unsupportedCapability('navigation.inventory.materials', 'inventory');
      }
      const result = await runRawAction('navigation.inventory.materials', undefined, () => inventoryFn.call(raw));
      return extractInventoryRows(result);
    },

    async equip(request): Promise<{ readonly ok?: boolean; readonly item?: unknown; readonly reason?: string | null; readonly message?: string | null } | null> {
      const equip = raw.equip;
      if (equip === undefined) throw unsupportedCapability('navigation.inventory.equip', 'equip');
      const args: RawBackendArgs = {
        item: request.item,
        destination: request.destination ?? 'hand',
      };
      const result = await runRawAction('navigation.inventory.equip', undefined, () => equip.call(raw, args));
      if (result === null || result === undefined) return null;
      if (!isRecord(result)) {
        throw new AgentError(CODES.BACKEND_ERROR, 'Raw backend equip() returned a non-object result', {
          action: 'navigation.inventory.equip',
        });
      }
      const ok = toBoolean(result['ok']);
      const reason = result['reason'];
      const message = result['message'];
      return {
        ...(ok !== null ? { ok } : {}),
        ...(result['item'] !== undefined ? { item: result['item'] } : {}),
        ...(typeof reason === 'string' ? { reason } : reason === null ? { reason: null } : {}),
        ...(typeof message === 'string' ? { message } : message === null ? { message: null } : {}),
      };
    },
  };

  return { world, mover, blockOps, inventory };
}

/* -------------------------------------------------------------------------- */
/* Navigation service factory                                                 */
/* -------------------------------------------------------------------------- */

function timerNavigationSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function createNavigationServiceForBackend(
  options: CreateNavigationServiceForBackendOptions,
): NavigationService {
  const ports = options.ports ?? (options.backend !== undefined
    ? createNavigationPorts(options.backend)
    : (() => {
      throw invalidArgs('createNavigationServiceForBackend requires backend or ports');
    })());
  const sleep = options.sleep ?? timerNavigationSleep;
  return createNavigationService({
    world: ports.world,
    mover: ports.mover,
    blockOps: ports.blockOps,
    inventory: ports.inventory,
    clock: options.clock,
    ids: options.ids,
    sleep,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.places !== undefined ? { places: options.places } : {}),
    ...(options.waypoints !== undefined ? { waypoints: options.waypoints } : {}),
    ...(options.events !== undefined ? { events: options.events } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.pathfinder !== undefined ? { pathfinder: options.pathfinder } : {}),
    ...(options.guard !== undefined ? { guard: options.guard } : {}),
    ...(options.protectedBlocks !== undefined ? { protectedBlocks: options.protectedBlocks } : {}),
    ...(options.protectedPlaceBlocks !== undefined ? { protectedPlaceBlocks: options.protectedPlaceBlocks } : {}),
    ...(options.checkEnter !== undefined ? { checkEnter: options.checkEnter } : {}),
    ...(options.hasForbiddenEnter !== undefined ? { hasForbiddenEnter: options.hasForbiddenEnter } : {}),
    ...(options.onTaskFinished !== undefined ? { onTaskFinished: options.onTaskFinished } : {}),
    ...(options.taskHistoryLimit !== undefined ? { taskHistoryLimit: options.taskHistoryLimit } : {}),
    ...(options.planner !== undefined ? { planner: options.planner } : {}),
  });
}

/* -------------------------------------------------------------------------- */
/* Session backend adapter                                                    */
/* -------------------------------------------------------------------------- */

function timerSleep(ms: number, signal?: AbortSignal, action = 'wait'): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal !== undefined && isSignalAborted(signal)) {
      reject(abortError(action, signal));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      if (signal !== undefined) reject(abortError(action, signal));
      else reject(new AgentError(CODES.CANCELLED, `${action} cancelled`, { action }));
    };
    if (signal !== undefined) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (isSignalAborted(signal)) {
        onAbort();
        return;
      }
    }
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
  });
}

export function createSessionBackendAdapter(
  options: CreateSessionBackendAdapterOptions,
): SessionBackendAdapter {
  const raw = resolveBackend(options.backend);
  const { clock, ids, logger, sleep } = options;
  const zoneGuard = options.zoneGuard ?? null;
  if (options.defaultWaitMs !== undefined) {
    if (!Number.isFinite(options.defaultWaitMs) || options.defaultWaitMs <= 0) {
      throw invalidArgs('defaultWaitMs must be a positive finite number', {
        defaultWaitMs: options.defaultWaitMs,
      });
    }
  }

  const activeWaits = new Set<AbortController>();
  const navigationServices = new Set<NavigationService>();

  const resolveIdentity = (): SessionIdentity | undefined => {
    const configured = options.identity;
    if (configured === undefined) return undefined;
    return typeof configured === 'function' ? configured() : configured;
  };

  async function runTracked<T>(
    action: string,
    ctx: ActionContext,
    operation: (derivedCtx: ActionContext) => Promise<T> | T,
  ): Promise<T> {
    assertContext(action, ctx, clock);
    const controller = new AbortController();
    const parentSignal = ctx.signal;
    const abortFromParent = (): void => {
      controller.abort(parentSignal?.reason);
    };
    if (parentSignal !== undefined) {
      if (parentSignal.aborted) controller.abort(parentSignal.reason);
      else parentSignal.addEventListener('abort', abortFromParent, { once: true });
    }
    activeWaits.add(controller);
    const derived: ActionContext = {
      identity: ctx.identity,
      signal: controller.signal,
      ...(ctx.deadlineMs !== undefined ? { deadlineMs: ctx.deadlineMs } : {}),
      ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}),
    };
    try {
      return await runWithContext(action, derived, clock, () => operation(derived));
    } finally {
      activeWaits.delete(controller);
      if (parentSignal !== undefined) parentSignal.removeEventListener('abort', abortFromParent);
    }
  }

  async function pause(ms: number, ctx: ActionContext, action: string): Promise<void> {
    await runTracked(action, ctx, async (derived) => {
      if (sleep !== undefined) await sleep(ms, derived.signal);
      else await timerSleep(ms, derived.signal, action);
    });
  }

  function waitDurationMs(args: HostWaitArgs): number {
    const hasMs = args.ms !== undefined;
    const hasTicks = args.ticks !== undefined;
    if (hasMs && hasTicks) throw invalidArgs('mc_wait accepts either ms or ticks, not both');
    if (hasTicks) {
      const ticks = args.ticks ?? 0;
      if (!Number.isFinite(ticks) || ticks <= 0) throw invalidArgs('ticks must be a positive number');
      return ticks * 50;
    }
    if (hasMs) {
      const ms = args.ms ?? 0;
      if (!Number.isFinite(ms) || ms <= 0) throw invalidArgs('ms must be a positive number');
      return ms;
    }
    if (options.defaultWaitMs !== undefined) return options.defaultWaitMs;
    throw invalidArgs('mc_wait requires ms or ticks');
  }

  async function resolveLookEntityPosition(
    target: Extract<NonNullable<HostLookArgs['target']>, { readonly kind: 'entity' }>,
    ctx: ActionContext,
  ): Promise<{ readonly x: number; readonly y: number; readonly z: number }> {
    const observe = raw.observe;
    if (observe === undefined) {
      throw unsupportedCapability(
        'look',
        'observe',
        'Looking at an entity requires raw observe() to resolve its current position',
      );
    }
    const args = withContext({
      includeBlocks: false,
      includeInventory: false,
      includeEntities: true,
      entityRadius: 32,
      chatLimit: 0,
    }, ctx);
    const observed = await runWithContext('look.resolveEntity', ctx, clock, () => observe.call(raw, args));
    const rows = extractEntityRows(observed, 'look.resolveEntity') ?? [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const id = readField(row, 'id') ?? readField(row, 'entityId');
      const username = toNonEmptyString(readField(row, 'username'));
      const name = toNonEmptyString(readField(row, 'name'));
      const displayName = toNonEmptyString(readField(row, 'displayName'));
      const type = toNonEmptyString(readField(row, 'type'));
      let matches = true;
      if (target.entityId !== undefined) {
        matches = typeof id === 'number'
          ? id === target.entityId
          : typeof id === 'string' && id === String(target.entityId);
      }
      if (matches && target.player !== undefined) {
        const wanted = target.player.toLowerCase();
        const names = [username, name, displayName]
          .filter((value): value is string => value !== null)
          .map((value) => value.toLowerCase());
        matches = names.includes(wanted);
      }
      if (matches && target.type !== undefined) {
        const wanted = target.type.toLowerCase();
        matches = [type, name]
          .filter((value): value is string => value !== null)
          .some((value) => value.toLowerCase() === wanted);
      }
      if (!matches) continue;
      const position = normalizeVec3(readField(row, 'position'));
      if (position !== null) return position;
    }
    throw new AgentError(CODES.ACTION_FAILED, 'No matching entity found to look at', {
      action: 'look',
      reason: 'TARGET_NOT_FOUND',
    });
  }

  const host: SessionToolHost = {
    ...(options.identity !== undefined
      ? {
        get defaultIdentity(): SessionIdentity {
          const identity = resolveIdentity();
          if (identity === undefined) throw invalidArgs('configured identity resolver returned undefined');
          return identity;
        },
      }
      : {}),

    async status(_args: HostStatusArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('status', ctx, clock);
      const status = raw.status;
      if (status !== undefined) {
        const value = await runWithContext('status', ctx, clock, () => status.call(raw));
        return ensureHostResult('status', value);
      }
      const describe = raw.describe;
      if (describe !== undefined) {
        const value = await runWithContext('status', ctx, clock, () => describe.call(raw));
        return ensureHostResult('status', value);
      }
      const state = raw.state;
      if (state !== undefined) {
        const value = await runWithContext('status', ctx, clock, () => state.call(raw));
        return ensureHostResult('status', value);
      }
      throw unsupportedCapability('status', 'status', 'Raw backend exposes neither status(), describe() nor state()');
    },

    async connect(args: HostConnectArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('connect', ctx, clock);
      const connect = raw.connect;
      if (connect === undefined) {
        throw new AgentError(
          CODES.UNSUPPORTED_BY_MODE,
          'Raw backend has no connect(); connection lifecycle is owned by SessionManager',
          { action: 'connect', capability: 'connect', supported: false, lifecycleOwner: 'SessionManager' },
        );
      }
      const payload: Record<string, unknown> = {};
      if (args.host !== undefined) payload['host'] = args.host;
      if (args.port !== undefined) payload['port'] = args.port;
      if (args.hostPort !== undefined) {
        const index = args.hostPort.lastIndexOf(':');
        const host = index > 0 ? args.hostPort.slice(0, index) : '';
        const portText = index > 0 ? args.hostPort.slice(index + 1) : '';
        const port = Number(portText);
        if (host === '' || !Number.isInteger(port) || port < 1 || port > 65535) {
          throw invalidArgs('hostPort must be in "host:port" form', { hostPort: args.hostPort });
        }
        if (payload['host'] === undefined) payload['host'] = host;
        if (payload['port'] === undefined) payload['port'] = port;
      }
      if (args.username !== undefined) payload['username'] = args.username;
      if (args.version !== undefined) payload['version'] = args.version;
      if (args.auth !== undefined) payload['auth'] = args.auth;
      if (args.timeoutMs !== undefined) payload['timeoutMs'] = args.timeoutMs;
      const rawArgs = withContext(payload, ctx);
      const value = await runWithContext('connect', ctx, clock, () => connect.call(raw, rawArgs));
      return ensureHostResult('connect', value);
    },

    async disconnect(args: HostDisconnectArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('disconnect', ctx, clock);
      const disconnect = raw.disconnect;
      if (disconnect === undefined) {
        throw new AgentError(
          CODES.UNSUPPORTED_BY_MODE,
          'Raw backend has no disconnect(); connection lifecycle is owned by SessionManager',
          { action: 'disconnect', capability: 'disconnect', supported: false, lifecycleOwner: 'SessionManager' },
        );
      }
      const payload: Record<string, unknown> = {};
      if (args.keepClient !== undefined) payload['keepClient'] = args.keepClient;
      const rawArgs = withContext(payload, ctx);
      const value = await runWithContext('disconnect', ctx, clock, () => disconnect.call(raw, rawArgs));
      return ensureHostResult('disconnect', value);
    },

    async chat(args: HostChatArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('chat', ctx, clock);
      const chat = raw.chat;
      if (chat === undefined) throw unsupportedCapability('chat', 'chat');
      const normalized = normalizeChatArgs({
        ...(args.message !== undefined ? { message: args.message } : {}),
        ...(args.messageBase64 !== undefined ? { messageBase64: args.messageBase64 } : {}),
        ...(args.force !== undefined ? { force: args.force } : {}),
      });
      const rawArgs = withContext({ message: normalized.message }, ctx);
      const value = await runWithContext('chat', ctx, clock, () => chat.call(raw, rawArgs));
      return ensureHostResult('chat', value);
    },

    async wait(args: HostWaitArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('wait', ctx, clock);
      const durationMs = waitDurationMs(args);
      const rawWait = raw.wait;
      if (sleep === undefined && rawWait !== undefined) {
        const rawArgs = withContext(
          args.ticks !== undefined ? { ticks: args.ticks } : { ms: args.ms ?? durationMs },
          ctx,
        );
        const value = await runWithContext('wait', ctx, clock, () => rawWait.call(raw, rawArgs));
        return ensureHostResult('wait', value);
      }
      await pause(durationMs, ctx, 'wait');
      const state = raw.state;
      let stateValue: unknown;
      if (state !== undefined) {
        stateValue = await runWithContext('wait.state', ctx, clock, () => state.call(raw));
      }
      return {
        ok: true,
        action: 'wait',
        waitedMs: durationMs,
        waitedTicks: Math.round(durationMs / 50),
        ...(state !== undefined ? { state: stateValue } : {}),
      };
    },

    async stop(args: HostStopArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('stop', ctx, clock);
      const cancelReason = args.reason ?? 'Cancelled by mc_stop';
      let canceledOperations = 0;
      for (const controller of [...activeWaits]) {
        if (!controller.signal.aborted) {
          controller.abort(cancelReason);
          canceledOperations += 1;
        }
      }
      const navigationStops: NavigationStopResult[] = [];
      for (const service of [...navigationServices]) {
        try {
          const stoppedTask = await service.stop(args.taskId, cancelReason);
          if (stoppedTask.stopped) navigationStops.push(stoppedTask);
        } catch (error) {
          logger?.warn('navigation service stop failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (args.taskId === undefined && options.onStopAll !== undefined) {
        try {
          await options.onStopAll(cancelReason);
        } catch (error) {
          logger?.warn('onStopAll callback failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const rawStop = raw.stop;
      const rawRelease = raw.releaseNavigationControls;
      let rawResult: unknown;
      let controlsReleased = false;
      if (rawStop !== undefined) {
        const rawArgs = withContext({
          ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
          ...(args.reason !== undefined ? { reason: args.reason } : {}),
          ...(args.reason !== undefined ? { cancelReason: args.reason } : {}),
        }, ctx);
        rawResult = await runWithContext('stop', ctx, clock, () => rawStop.call(raw, rawArgs));
      } else if (rawRelease !== undefined) {
        try {
          await runWithContext('stop.releaseControls', ctx, clock, () => rawRelease.call(raw));
          controlsReleased = true;
        } catch (error) {
          logger?.warn('releaseNavigationControls failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const record = isRecord(rawResult) ? rawResult : {};
      const rawStopped = record['stopped'] === true;
      return {
        ...record,
        ...(rawResult !== undefined && !isRecord(rawResult) ? { result: rawResult } : {}),
        ok: record['ok'] === false ? false : true,
        action: 'stop',
        stopped: rawStopped || controlsReleased || canceledOperations > 0 || navigationStops.length > 0,
        canceledOperations,
        navigationTasksStopped: navigationStops.length,
        ...(controlsReleased ? { controlsReleased: true } : {}),
        ...(navigationStops.length > 0 ? { navigationStops } : {}),
        ...(rawStop === undefined && rawRelease === undefined ? { backendStopSupported: false } : {}),
        ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
      };
    },

    async look(args: HostLookArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('look', ctx, clock);
      const look = raw.look;
      if (look === undefined) throw unsupportedCapability('look', 'look');
      const hasTarget = args.target !== undefined;
      const hasAngles = args.yaw !== undefined || args.pitch !== undefined;
      if (hasTarget && hasAngles) throw invalidArgs('look accepts either target or yaw/pitch, not both');
      if (!hasTarget && !hasAngles) throw invalidArgs('look requires yaw/pitch or target');
      let payload: Record<string, unknown>;
      if (args.target !== undefined) {
        if (args.target.kind === 'position') {
          payload = { x: args.target.x, y: args.target.y, z: args.target.z };
        } else {
          const position = await resolveLookEntityPosition(args.target, ctx);
          payload = { x: position.x, y: position.y, z: position.z };
        }
      } else {
        payload = {};
        if (args.yaw !== undefined) {
          if (!Number.isFinite(args.yaw)) throw invalidArgs('look yaw must be finite');
          payload['yaw'] = args.yaw;
        }
        if (args.pitch !== undefined) {
          if (!Number.isFinite(args.pitch) || args.pitch < -90 || args.pitch > 90) {
            throw invalidArgs('look pitch must be between -90 and 90');
          }
          payload['pitch'] = args.pitch;
        }
      }
      const value = await runTracked('look', ctx, (derived) => look.call(raw, withContext(payload, derived)));
      return ensureHostResult('look', value);
    },

    async move(args: HostMoveArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('move', ctx, clock);
      const move = raw.move;
      if (move === undefined) throw unsupportedCapability('move', 'move');
      const forward = args.forward ?? 0;
      const backward = args.back ?? 0;
      const strafe = args.strafe ?? 0;
      if (forward < 0 || forward > 1 || backward < 0 || backward > 1) {
        throw invalidArgs('move forward/back must be within 0..1');
      }
      if (forward > 0 && backward > 0) throw invalidArgs('move cannot combine forward and back');
      if (!Number.isFinite(strafe) || strafe < -1 || strafe > 1) {
        throw invalidArgs('move strafe must be within -1..1');
      }
      const hasThrottle = forward > 0 || backward > 0 || strafe !== 0;
      const hasToggle = args.jump === true || args.sneak === true || args.sprint === true;
      if (!hasThrottle && !hasToggle) {
        throw invalidArgs('move requires at least one movement input');
      }
      if (args.durationMs !== undefined && (!Number.isFinite(args.durationMs) || args.durationMs <= 0)) {
        throw invalidArgs('move durationMs must be a positive finite number');
      }
      if (args.ticks !== undefined && (!Number.isFinite(args.ticks) || args.ticks <= 0)) {
        throw invalidArgs('move ticks must be a positive number');
      }
      const rawStateFn = raw.state;
      if (zoneGuard !== null && zoneGuard.hasNoEntryZones?.() !== false && hasThrottle && rawStateFn !== undefined) {
        try {
          const st = normalizeBackendState(await runWithContext('move.state', ctx, clock, () => rawStateFn.call(raw)), 'state');
          if (st?.position !== null && st?.position !== undefined && st.yawDeg !== null) {
            const yawRad = (st.yawDeg * Math.PI) / 180;
            const fwdNet = forward - backward;
            const fwdX = -Math.sin(yawRad);
            const fwdZ = Math.cos(yawRad);
            const leftX = Math.cos(yawRad);
            const leftZ = Math.sin(yawRad);
            const dirX = fwdX * fwdNet + leftX * strafe;
            const dirZ = fwdZ * fwdNet + leftZ * strafe;
            const mag = Math.hypot(dirX, dirZ);
            if (mag > 0.05) {
              const stepDist = Math.min(3, Math.max(1.2, ((args.ticks !== undefined ? args.ticks * 50 : args.durationMs ?? 250) / 1000) * 4.3));
              const ahead: Vec3 = {
                x: Math.floor(st.position.x + (dirX / mag) * stepDist),
                y: Math.floor(st.position.y),
                z: Math.floor(st.position.z + (dirZ / mag) * stepDist),
              };
              const decision = zoneGuard.checkAction(ahead, 'enter');
              if (!decision.allowed) throw zoneBlockedError('move', ahead, decision);
            }
          }
        } catch (error) {
          if (error instanceof AgentError && isRecord(error.details) && error.details['reason'] === 'ZONE_NO_ENTRY') {
            throw error;
          }
        }
      }
      const payload: Record<string, unknown> = {
        forward: forward - backward,
        strafe,
        jump: args.jump === true,
        sneak: args.sneak === true,
        sprint: args.sprint === true,
      };
      if (args.allowWater !== undefined) payload['allowWater'] = args.allowWater;
      if (args.emergencyEscape !== undefined) payload['emergencyEscape'] = args.emergencyEscape;
      if (args.ticks !== undefined) payload['ticks'] = args.ticks;
      else payload['durationMs'] = args.durationMs ?? 250;
      const value = await runTracked('move', ctx, (derived) => move.call(raw, withContext(payload, derived)));
      return ensureHostResult('move', value);
    },

    async use(args: HostUseArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('use', ctx, clock);
      const interact = raw.interact;
      if (interact === undefined) throw unsupportedCapability('use', 'interact');
      const button = args.button;
      if (button !== 'right') {
        throw unsupportedCapability(
          'use',
          'interact:button',
          `Raw interact has no "${button}"-button use action; only right-click use is supported`,
        );
      }
      const target = args.target ?? { kind: 'held' };
      if (target.kind === 'entity') {
        throw unsupportedCapability(
          'use',
          'interact:use_entity',
          'Raw interact contract has no use_entity action for protocol/real-client backends',
        );
      }
      if (target.kind === 'block') {
        const fluidFill = target.fluidFill === true;
        if (fluidFill && args.allowWaterApproach === true) {
          throw invalidArgs('Explicit fluidFill cannot automatically approach water', {});
        }
        if (target.expectedItem !== undefined && !fluidFill) {
          throw new AgentError(CODES.INVALID_ARGS, 'expectedItem requires fluidFill:true');
        }
        if (fluidFill && (args.sneak === true || args.waitForBite === true || (target.face !== undefined && target.face !== 'up'))) {
          throw new AgentError(CODES.INVALID_ARGS, 'fluidFill requires the top surface and cannot be combined with sneak or fishing');
        }
        const blockTargetItem = 'item' in target && typeof target.item === 'string' ? target.item : undefined;
        const expectedPlacement = target.expectedBlock !== undefined ? normalizeBlockName(target.expectedBlock) : null;
        if (expectedPlacement !== null && (expectedPlacement === '' || isAirBlockName(expectedPlacement) || isLiquidBlockName(expectedPlacement)
          || !blockTargetItem?.trim() || !target.face || fluidFill || args.offhand === true)) {
          throw invalidArgs('expectedBlock requires a non-fluid block ID, explicit item and face in the main hand', {});
        }
        if (blockTargetItem !== undefined && blockTargetItem.trim() !== '') {
          const equip = raw.equip;
          if (equip === undefined) throw unsupportedCapability('use.blockEquip', 'equip');
          const eq = await runWithContext('use.blockEquip', ctx, clock, () => equip.call(raw, withContext({
            item: blockTargetItem.trim(),
            destination: args.offhand === true ? 'offhand' : 'hand',
          }, ctx)));
          ensureRawOk('use.blockEquip', eq);
        }
        const targetPos: Vec3 = { x: Math.floor(target.x), y: Math.floor(target.y), z: Math.floor(target.z) };
        let recordedPlacementPos: Vec3 | null = null;
        if (zoneGuard !== null) {
          let targetBlockRow: unknown;
          if (raw.blocksAt !== undefined) {
            try {
              const observed = await runWithContext('use.blocksAt', ctx, clock, () =>
                navigation.world.blocksAt({ positions: [targetPos] }));
              targetBlockRow = extractBlockRows(observed, 'use.blocksAt').find((entry) => {
                if (!isRecord(entry)) return false;
                const c = normalizeVec3(entry) ?? normalizeVec3(entry['position']);
                return c?.x === targetPos.x && c.y === targetPos.y && c.z === targetPos.z;
              });
            } catch {
              targetBlockRow = undefined;
            }
          }
          const targetInteractive = isInteractiveBlock(targetBlockRow) && args.sneak !== true;
          if (expectedPlacement !== null && targetInteractive) {
            throw new AgentError(CODES.ACTION_FAILED, 'Explicit placement against an interactive block requires sneak:true',
              { reason: 'USE_PLACEMENT_REQUIRES_SNEAK', target: targetPos });
          }
          let heldItemName: string | undefined;
          const rawInventoryFn = raw.inventory;
          if (!targetInteractive && rawInventoryFn !== undefined) {
            try {
              const inv = await runWithContext('use.inventory', ctx, clock, () => rawInventoryFn.call(raw));
              if (isRecord(inv)) {
                const hand = args.offhand === true ? inv['offHand'] ?? inv['offhand'] : inv['mainHand'] ?? inv['heldItem'];
                if (isRecord(hand) && typeof hand['name'] === 'string' && hand['name'].trim() !== '') {
                  heldItemName = hand['name'].trim();
                }
              }
            } catch {
              heldItemName = undefined;
            }
          }
          const blockName = normalizeBlockRecord(targetBlockRow)?.name;
          // Filling can consume a source block; enforce target permissions,
          // not the unrelated adjacent placement coordinate.
          const targetLiquid = blockName !== undefined && isLiquidBlockName(blockName);
          if (fluidFill || (targetLiquid && blockTargetItem !== undefined)) {
            for (const action of ['interact', 'break'] as const) {
              const decision = zoneGuard.checkAction(targetPos, action, {
                ...(blockName !== undefined ? { blockName } : {}),
              });
              if (!decision.allowed) throw zoneBlockedError('use', targetPos, decision);
            }
          }
          if (!fluidFill && targetInteractive) {
            const decision = zoneGuard.checkAction(targetPos, 'interact', {
              ...(blockName !== undefined ? { blockName } : {}),
            });
            if (!decision.allowed) throw zoneBlockedError('use', targetPos, decision);
          } else if (!fluidFill) {
            const placePos = offsetByBlockFace(targetPos, target.face);
            const actionKind = heldItemName !== undefined && isUtilityBlockItem(heldItemName)
              ? 'place_utility'
              : 'place';
            const decision = zoneGuard.checkAction(placePos, actionKind, {
              ...(heldItemName !== undefined ? { itemName: heldItemName } : {}),
            });
            if (!decision.allowed) throw zoneBlockedError('use', placePos, decision, heldItemName ? { item: heldItemName } : undefined);
            recordedPlacementPos = placePos;
          }
        }
        // A block click is not an instruction to swim or build temporary
        // scaffolding. Measure the selected face rather than the block centre
        // so a reachable face below a bank does not trigger an unnecessary move.
        const adjacent = offsetByBlockFace(targetPos, target.face);
        const hit = {
          x: (targetPos.x + adjacent.x) / 2 + 0.5,
          y: (targetPos.y + adjacent.y) / 2 + 0.5,
          z: (targetPos.z + adjacent.z) / 2 + 0.5,
        };
        const eyeDistance = (st: BackendStateSnapshot | null): number | null => st?.position
          ? Math.hypot(st.position.x - hit.x, st.position.y + 1.62 - hit.y, st.position.z - hit.z)
          : null;
        const observation = (st: BackendStateSnapshot | null): Record<string, unknown> => ({
          position: st?.position ?? null,
          eyeDistance: eyeDistance(st),
          inWater: st?.inWater ?? null,
          headInWater: toBoolean(st?.raw['headInWater']),
          inLava: st?.inLava ?? null,
          onGround: st?.onGround ?? null,
          health: st?.health ?? null,
        });
        const stateFn = raw.state;
        const readApproachState = async (): Promise<BackendStateSnapshot | null> => {
          if (stateFn === undefined) return null;
          try {
            return normalizeBackendState(await runWithContext('use.state', ctx, clock, () => stateFn.call(raw)), 'state');
          } catch {
            assertContext('use.state', ctx, clock);
            return null;
          }
        };
        const dryOnly = args.allowWaterApproach !== true;
        const dry = (st: BackendStateSnapshot | null): boolean => st !== null && st.inWorld !== false && st.position !== null
          && st.inWater === false && st.raw['headInWater'] !== true && st.inLava !== true && st.dead !== true;
        let approach: Record<string, unknown> | null = null;
        if (!fluidFill) {
          const before = await readApproachState();
          const distance = eyeDistance(before);
          approach = {
            policy: dryOnly ? 'dry_only' : 'water_allowed',
            attempted: false, clickAttempted: false, threshold: 4.2, hitPoint: hit,
            before: observation(before), after: observation(before),
            reason: distance === null ? 'STATE_UNAVAILABLE' : distance <= 4.2 ? 'WITHIN_APPROACH_DISTANCE' : 'APPROACH_NOT_ATTEMPTED',
          };
          if (distance !== null && distance > 4.2) {
            const navService = navigationServices.values().next().value ?? null;
            if (before?.inWorld === false || before?.dead === true || before?.inLava === true) {
              approach['reason'] = 'USE_APPROACH_UNSAFE_STATE';
              throw new AgentError(CODES.ACTION_FAILED, 'Cannot approach a block from an unsafe or disconnected state', { reason: approach['reason'], approach });
            } else if (dryOnly && !dry(before)) {
              approach['reason'] = 'DRY_APPROACH_REQUIRES_KNOWN_DRY_START';
            } else if (!navService) {
              approach['reason'] = 'NAVIGATION_UNAVAILABLE';
            } else {
              approach['attempted'] = true;
              let danger: string | undefined;
              try {
                const go = await navService.goto({
                  target: { kind: 'position', ...hit },
                  range: 2.5,
                  allowBreak: false, allowPlace: false,
                  allowWater: !dryOnly, dryOnly,
                  timeoutMs: 20000,
                }, ctx);
                approach['navigation'] = {
                  ok: go.ok, reason: go.reason ?? go.error?.reason ?? go.error?.code ?? null,
                  message: go.message ?? null, distance: go.distance ?? null,
                  ...(go.taskId !== undefined ? { taskId: go.taskId } : {}),
                };
                approach['reason'] = go.ok ? 'APPROACH_REACHED' : 'APPROACH_NAVIGATION_FAILED';
                danger = [go.reason, go.error?.reason, go.error?.code]
                  .find(reason => reason?.startsWith('DANGER_') === true || reason === 'DEATH');
              } catch (error) {
                assertContext('use.approach', ctx, clock);
                approach['reason'] = 'APPROACH_NAVIGATION_FAILED';
                approach['navigation'] = { ok: false, message: errorMessageOf(error) };
                if (error instanceof AgentError && isRecord(error.details) && typeof error.details['reason'] === 'string') {
                  const code = error.details['reason'];
                  if (code.startsWith('DANGER_') || code === 'DEATH') danger = code;
                }
              }
              const after = await readApproachState();
              approach['after'] = observation(after);
              if (danger !== undefined || !after?.position || after.inWorld === false || after.inLava === true
                || after.dead === true || (dryOnly && !dry(after))) {
                const reason = danger ?? (!after?.position ? 'USE_APPROACH_STATE_UNAVAILABLE'
                  : dryOnly && (after.inWater === true || after.raw['headInWater'] === true) ? 'USE_APPROACH_UNSAFE_WATER'
                    : 'USE_APPROACH_UNSAFE_STATE');
                approach['reason'] = reason;
                throw new AgentError(CODES.ACTION_FAILED, 'Stopped before clicking: automatic approach did not preserve the required safe state', { reason, approach });
              }
            }
          }
        }
        // Explicit placement is observed at the destination immediately
        // before and after the one original click. Do not mistake a
        // pre-existing block, a packet acknowledgement or item loss alone
        // for a newly placed block.
        interface PlacementSnapshot {
          readonly block: string | null;
          readonly stateId: number | null;
          readonly itemCount: number | null;
          readonly blockError?: string;
          readonly inventoryError?: string;
        }
        const placementItem = expectedPlacement !== null ? normalizeItemName(blockTargetItem) : null;
        const placementPosition = offsetByBlockFace(targetPos, target.face);
        // The inventory backend can spend up to 2s synchronizing its window.
        // Do not discard an observed block when its inventory read times out.
        const readPlacement = async (readCtx: ActionContext): Promise<PlacementSnapshot> => {
          const blockRead = async (): Promise<Pick<PlacementSnapshot, 'block' | 'stateId' | 'blockError'>> => {
            const blocksAt = raw.blocksAt;
            if (blocksAt === undefined) return { block: null, stateId: null, blockError: 'BLOCK_OBSERVATION_UNAVAILABLE' };
            try {
              const rows = extractBlockRows(await runWithContext('use.placement.block', readCtx, clock,
                () => blocksAt.call(raw, { positions: [placementPosition] })), 'use.placement.block');
              const row = rows.find(r => {
                const pos = normalizeBlockRecord(r);
                return pos?.x === placementPosition.x && pos.y === placementPosition.y && pos.z === placementPosition.z;
              });
              const normalized = normalizeBlockRecord(row);
              if (normalized?.known && isRecord(row) && typeof (row['name'] ?? row['block'] ?? row['type']) === 'string') {
                return { block: normalized.name, stateId: readFiniteNumber(row, 'stateId') };
              }
              return { block: null, stateId: null, blockError: 'BLOCK_OBSERVATION_UNAVAILABLE' };
            } catch (error) {
              return { block: null, stateId: null, blockError: errorMessageOf(error) };
            }
          };
          const inventoryRead = async (): Promise<Pick<PlacementSnapshot, 'itemCount' | 'inventoryError'>> => {
            try {
              const inventory = await readInventoryCounts(readCtx);
              const countsKnown = isRecord(inventory.snapshot)
                && (isRecord(inventory.snapshot['counts']) || Array.isArray(inventory.snapshot['items']));
              return placementItem !== null && countsKnown
                ? { itemCount: inventory.counts[placementItem] ?? 0 }
                : { itemCount: null, inventoryError: 'INVENTORY_OBSERVATION_UNAVAILABLE' };
            } catch (error) {
              return { itemCount: null, inventoryError: errorMessageOf(error) };
            }
          };
          const [block, inventory] = await Promise.all([blockRead(), inventoryRead()]);
          return { ...block, ...inventory };
        };
        const placement = {
          before: null as PlacementSnapshot | null, after: null as PlacementSnapshot | null,
          lastKnownBlock: null as Pick<PlacementSnapshot, 'block' | 'stateId'> | null,
          lastKnownInventory: null as number | null,
        };
        const placementEvidence = (): Record<string, unknown> => {
          const before = placement.before;
          const after = placement.after;
          const consumed = before?.itemCount !== null && before?.itemCount !== undefined
            && after?.itemCount !== null && after?.itemCount !== undefined ? before.itemCount - after.itemCount : null;
          const changed = before?.block !== null && before?.block !== undefined
            && after?.block !== null && after?.block !== undefined ? before.block !== after.block : null;
          const blockMatchesExpected = after?.block !== null && after?.block !== undefined
            ? after.block === expectedPlacement : null;
          const consumptionConfirmed = consumed !== null ? consumed > 0 : null;
          return {
            expectedBlock: expectedPlacement, item: placementItem, position: placementPosition,
            before, after, blockChanged: changed, consumed, blockMatchesExpected, consumptionConfirmed,
            ...(after?.block === null && placement.lastKnownBlock !== null ? { lastKnownBlock: placement.lastKnownBlock } : {}),
            ...(after?.itemCount === null && placement.lastKnownInventory !== null ? { lastKnownItemCount: placement.lastKnownInventory } : {}),
            // Last-known fields are diagnostic only: both observations
            // must be available in the same post-click sample to verify.
            verified: changed === true && blockMatchesExpected === true && consumptionConfirmed === true,
          };
        };
        const placementFailure = (reason: string, message: string): AgentError =>
          new AgentError(CODES.ACTION_FAILED, message, { reason, placement: placementEvidence(), ...(approach !== null ? { approach } : {}) });
        if (expectedPlacement !== null) {
          try {
            placement.before = await readPlacement({ ...ctx, deadlineMs: Math.min(clock.nowMs() + 3000, ctx.deadlineMs ?? Number.POSITIVE_INFINITY) });
            assertContext('use.placement.before', ctx, clock);
          } catch {
            assertContext('use.placement.before', ctx, clock);
            throw placementFailure('USE_PLACEMENT_STATE_UNAVAILABLE', 'Cannot observe destination and inventory before placement; no click sent');
          }
          if (placement.before.block === null || placement.before.itemCount === null || placement.before.itemCount <= 0) {
            throw placementFailure('USE_PLACEMENT_STATE_UNAVAILABLE', 'Cannot confirm destination and available item before placement; no click sent');
          }
          if (placement.before.block === expectedPlacement) {
            throw placementFailure('USE_PLACEMENT_ALREADY_PRESENT', 'The destination already contains the expected block; no click sent');
          }
        }
        const verifyPlacement = async (): Promise<void> => {
          const until = Math.min(clock.nowMs() + 4800, ctx.deadlineMs ?? Number.POSITIVE_INFINITY);
          const observationCtx: ActionContext = { ...ctx, deadlineMs: until };
          for (let i = 0; i < 7 && clock.nowMs() < until; i += 1) {
            try {
              placement.after = await readPlacement(observationCtx);
              assertContext('use.placement.verify', ctx, clock);
              if (placement.after.block !== null) placement.lastKnownBlock = { block: placement.after.block, stateId: placement.after.stateId };
              if (placement.after.itemCount !== null) placement.lastKnownInventory = placement.after.itemCount;
              if (placementEvidence()['verified'] === true) return;
              if (clock.nowMs() + 100 >= until) break;
              await pause(100, observationCtx, 'use.placement.verify');
            } catch {
              assertContext('use.placement.verify', ctx, clock);
              return;
            }
          }
        };
        // A failed path does not prove that the selected face is unreachable.
        // Let the actual backend perform its normal reach/LOS check once, from
        // the observed safe position. Preserve the approach evidence on error.
        let value: RawBackendResult;
        // The raw backend identifies the actual main-hand item after travel.
        // Do not infer its water-pour authorization from a stale inventory
        // snapshot or from the offhand selector. Only that native branch uses
        // these fresh placement decisions, which fail closed. The server
        // may raycast a different outline than local collision, even against
        // the same clicked block; authorize all six neighbouring cells.
        const waterPourPermissions = { target: zoneGuard === null, adjacent: zoneGuard === null, allAdjacent: zoneGuard === null };
        if (!fluidFill && zoneGuard !== null) {
          try {
            const permit = (pos: Vec3): boolean => zoneGuard.checkAction(pos, 'place', { itemName: 'water_bucket' }).allowed;
            waterPourPermissions.target = permit(targetPos);
            waterPourPermissions.adjacent = permit(adjacent);
            waterPourPermissions.allAdjacent = (['up', 'down', 'north', 'south', 'east', 'west'] as const)
              .every((face) => permit(offsetByBlockFace(targetPos, face)));
          } catch {
            waterPourPermissions.target = false;
            waterPourPermissions.adjacent = false;
            waterPourPermissions.allAdjacent = false;
          }
        }
        if (approach !== null) approach['clickAttempted'] = true;
        try {
          value = await runTracked('use', ctx, (derived) => interact.call(raw, withContext({
          action: fluidFill ? 'fill_fluid' : 'use_block',
          x: target.x,
          y: target.y,
          z: target.z,
          ...(target.face !== undefined ? { face: target.face } : {}),
          ...(args.sneak === true ? { sneak: true } : {}),
          ...(!fluidFill ? { waterPourPermissions, ...(args.offhand === true ? { offhand: true } : {}) } : {}),
          ...(fluidFill ? {
            offhand: args.offhand === true,
            holdTicks: Math.min(20, Math.max(2, Math.round((args.holdMs ?? 350) / 50))),
            ...(blockTargetItem !== undefined ? { item: blockTargetItem } : {}),
            ...(target.expectedItem !== undefined ? { expectedItem: target.expectedItem } : {}),
          } : blockTargetItem !== undefined && expectedPlacement === null ? { verifyFluidEffect: true } : {}),
        }, derived)));
        } catch (error) {
          if (expectedPlacement !== null) await verifyPlacement();
          if ((approach !== null || expectedPlacement !== null) && error instanceof AgentError) {
            error.details = { ...(isRecord(error.details) ? error.details : error.details !== undefined ? { backendDetails: error.details } : {}),
              ...(approach !== null ? { approach } : {}),
              ...(expectedPlacement !== null ? { placement: placementEvidence() } : {}),
            };
          }
          throw error;
        }
        const hostResult = ensureHostResult('use', value);
        if (expectedPlacement !== null) {
          await verifyPlacement();
          if (isRecord(hostResult) && hostResult['ok'] === false) {
            throw placementFailure('USE_PLACEMENT_BACKEND_REJECTED', 'The backend reported a placement failure. Inspect the observed destination and inventory before retrying.');
          }
          if (placementEvidence()['verified'] !== true) {
            throw placementFailure('USE_PLACEMENT_NOT_CONFIRMED', 'Click sent, but the expected new block and item consumption were not both confirmed. Inspect the actual destination before retrying.');
          }
          zoneGuard?.recordSelfPlacement?.(placementPosition);
          return { ...(isRecord(hostResult) ? hostResult : { result: hostResult }), ok: true, placed: true,
            placedPosition: placementPosition, placement: placementEvidence(), ...(approach !== null ? { approach } : {}) };
        }
        if (isRecord(hostResult) && hostResult['ok'] !== false && !fluidFill) {
          const explicitPlaced = normalizeVec3(hostResult['placedPosition'])
            ?? (hostResult['placed'] === true ? normalizeVec3(hostResult['position']) : null);
          if (explicitPlaced !== null) {
            zoneGuard?.recordSelfPlacement?.(explicitPlaced);
          } else if (recordedPlacementPos !== null
            && hostResult['filled'] !== true && hostResult['fluidEffect'] === undefined && hostResult['adjacentBlockChanged'] !== false) {
            zoneGuard?.recordSelfPlacement?.(recordedPlacementPos);
          } else if (hostResult['placed'] === true) {
            zoneGuard?.recordSelfPlacement?.(offsetByBlockFace(targetPos, target.face));
          }
        }
        return approach !== null && isRecord(hostResult) ? { ...hostResult, approach } : hostResult;
      }

      const offhand = args.offhand === true;
      const needsEquip = target.kind === 'item' || args.slot !== undefined;
      if (needsEquip) {
        const equip = raw.equip;
        if (equip === undefined) {
          throw unsupportedCapability(
            'use',
            'equip',
            'Using a specific item/slot requires raw equip() to select it before use_item',
          );
        }
        const equipArgs = withContext({
          ...(target.kind === 'item' ? { item: target.item } : {}),
          ...(args.slot !== undefined ? { slot: args.slot } : {}),
          destination: offhand ? 'offhand' : 'hand',
        }, ctx);
        const equipResult = await runWithContext('use.equip', ctx, clock, () => equip.call(raw, equipArgs));
        ensureRawOk('use.equip', equipResult);
      }
      if (args.waitForBite === true) {
        const timeoutMs = args.holdMs !== undefined ? Math.min(60000, Math.max(3000, args.holdMs)) : 30000;
        const fishValue = await runTracked('use.fish', ctx, (derived) => interact.call(raw, withContext({
          action: 'fish',
          timeoutMs,
          offhand,
        }, derived)));
        return ensureHostResult('use', fishValue);
      }
      const holdTicks = args.holdMs !== undefined
        ? Math.min(600, Math.max(0, Math.round(args.holdMs / 50)))
        : 80;
      const value = await runTracked('use', ctx, (derived) => interact.call(raw, withContext({
        action: 'use_item',
        offhand,
        holdTicks,
        untilConsumed: true,
      }, derived)));
      return ensureHostResult('use', value);
    },

    async attack(args: HostAttackArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('attack', ctx, clock);
      const interact = raw.interact;
      if (interact === undefined) throw unsupportedCapability('attack', 'interact');
      if (args.entityId === undefined && args.player === undefined && args.type === undefined) {
        throw invalidArgs('attack requires entityId, player or type');
      }
      if (args.radius !== undefined && (!Number.isFinite(args.radius) || args.radius <= 0)) {
        throw invalidArgs('attack radius must be a positive finite number');
      }
      const times = args.times ?? 20;
      if (!Number.isInteger(times) || times < 1 || times > 64) {
        throw invalidArgs('attack times must be an integer within 1..64');
      }
      // Delegate to the combat service: auto-equips best weapon/shield/armor, closes
      // distance, blocks between swings and fights until the target dies (or low HP retreat).
      const interactFn = interact;
      const readInvSnap = async (): Promise<unknown> => {
        const fn = (raw as unknown as { inventory?: (a?: Record<string, unknown>) => unknown }).inventory;
        return typeof fn === 'function' ? fn.call(raw, {}) : null;
      };
      const findSuffixedItem = async (suffix: string): Promise<string | null> => {
        const snap = await readInvSnap();
        const rows = isRecord(snap) && Array.isArray(snap['items']) ? snap['items'] : [];
        const names: string[] = [];
        for (const r of rows) {
          if (!isRecord(r)) continue;
          const n = normalizeItemName(r['name'] ?? r['item']);
          if (n.endsWith(suffix)) names.push(n);
        }
        const order = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wood'];
        names.sort((a, b) => order.findIndex((m) => a.startsWith(m)) - order.findIndex((m) => b.startsWith(m)));
        return names[0] ?? null;
      };
      const result = await combatEngage(
        {
          backend: {
            state: async () => {
              const fn = (raw as unknown as { state: () => unknown }).state;
              return fn.call(raw) as Record<string, unknown>;
            },
            observe: async (q) => {
              const fn = (raw as unknown as { observe: (q: unknown) => unknown }).observe;
              return fn.call(raw, q) as Record<string, unknown>;
            },
            ...((raw as unknown as { blocksAt?: unknown }).blocksAt
              ? { blocksAt: async (q: unknown) => (raw as unknown as { blocksAt: (q: unknown) => unknown }).blocksAt!.call(raw, q) as never }
              : {}),
            ...(typeof (raw as unknown as { listEntities?: unknown }).listEntities === 'function'
              ? { listEntities: async (radius: number, maxCount: number) => (raw as unknown as { listEntities: (r: number, m: number) => unknown }).listEntities.call(raw, radius, maxCount) as never }
              : {}),
            ...(typeof (raw as unknown as { findEntities?: unknown }).findEntities === 'function'
              ? { findEntities: async (q: unknown) => (raw as unknown as { findEntities: (q: unknown) => unknown }).findEntities.call(raw, q) as never }
              : {}),
          },
          attack: {
            attackEntity: async (req) =>
              await runTracked('attack', ctx, (derived) =>
                interactFn.call(raw, withContext({
                  action: 'attack_entity',
                  radius: req.radius,
                  ...(req.entityId !== undefined && req.entityId !== null ? { entityId: req.entityId } : {}),
                }, derived))) as { readonly entityStillPresent?: unknown },
            useOffhandItem: async (req) =>
              await runWithContext('attack.shield', ctx, clock, () =>
                interactFn.call(raw, withContext({ action: 'use_item', offhand: true, holdTicks: req.holdTicks }, ctx))),
            ...((raw as unknown as { look?: unknown }).look !== undefined
              ? { lookAt: async (p: { x: number; y: number; z: number }) => (raw as unknown as { look: (a: unknown) => unknown }).look.call(raw, p) }
              : {}),
            ...((raw as unknown as { move?: unknown }).move !== undefined
              ? {
                  move: async (m: { forward: number; ticks: number; strafe?: number; jump?: boolean; allowWater?: boolean }) =>
                    await (raw as unknown as { move: (a: unknown) => unknown }).move.call(raw, {
                      forward: m.forward,
                      ticks: m.ticks,
                      ...(m.strafe !== undefined ? { strafe: m.strafe } : {}),
                      ...(m.jump !== undefined ? { jump: m.jump } : {}),
                      allowWater: m.allowWater ?? true,
                    }),
                }
              : {}),
          },
          inventory: {
            snapshot: readInvSnap,
            equip: async (req) => {
              const eqFn = (raw as unknown as { equip?: (a: Record<string, unknown>) => unknown }).equip;
              if (typeof eqFn !== 'function') return { ok: false };
              let concrete: string | null = req.item ?? null;
              if (!concrete) {
                if (req.selector === 'shield') concrete = 'shield';
                else if (req.selector === 'best_axe') concrete = (await findSuffixedItem('_axe')) ?? (await findSuffixedItem('_sword'));
                else if (req.selector === 'best_pickaxe') concrete = await findSuffixedItem('_pickaxe');
                else concrete = evaluateCombatReadiness(await readInvSnap()).bestWeapon;
              }
              if (!concrete) return { ok: false };
              try {
                const r = await eqFn.call(raw, { item: concrete, destination: req.destination ?? 'hand' });
                return { ok: !(isRecord(r) && r['ok'] === false), item: concrete };
              } catch (e) {
                return { ok: false, item: concrete, ...(e instanceof Error ? { message: e.message } : {}) };
              }
            },
          },
          navigation: {
            goto: async (req) => {
              const nav = navigationServices.values().next().value ?? null;
              if (nav === null) return { ok: false, error: { reason: 'NAVIGATION_UNAVAILABLE' } };
              const r = (await nav.goto({
                target: { kind: 'position', x: req.x, y: req.y, z: req.z },
                range: req.range,
                timeoutMs: req.timeoutMs,
                allowBreak: req.allowBreak === true,
                allowPlace: req.allowPlace === true,
                allowWater: req.allowWater ?? true,
                ...(req.avoidHostileMobs !== undefined ? { avoidHostileMobs: req.avoidHostileMobs } : {}),
                emergencyEscape: true,
              }, ctx)) as unknown as Record<string, unknown>;
              const ok = r['ok'] !== false;
              const running = Boolean(r['running']);
              return {
                ok,
                running,
                ...(r['taskId'] !== undefined ? { taskId: r['taskId'] } : {}),
                ...(r['state'] !== undefined ? { state: r['state'] } : {}),
                ...(r['elapsedMs'] !== undefined ? { elapsedMs: r['elapsedMs'] } : {}),
                ...(r['position'] !== undefined ? { position: r['position'] } : {}),
                ...(!ok ? { error: { reason: String(r['reason'] ?? 'NO_PATH'), message: String(r['message'] ?? '') } } : {}),
              };
            },
            stop: async (req) => {
              const nav = navigationServices.values().next().value ?? null;
              if (nav === null) return { ok: false };
              return await nav.stop(typeof req.taskId === 'string' ? req.taskId : undefined, req.cancelReason);
            },
            flee: async (req) => {
              const nav = navigationServices.values().next().value ?? null;
              if (nav === null) return { ok: false };
              const r = await nav.goto({
                target: { kind: 'position', x: req.x, y: req.y, z: req.z },
                range: 2,
                timeoutMs: Math.min(6000, req.timeoutMs || 5000),
                allowBreak: false,
                allowPlace: false,
                emergencyEscape: true,
              }, ctx);
              return { ok: r.ok };
            },
          },
          knowledge: defaultCombatKnowledge,
          damage: defaultCombatDamage,
          clock,
          sleep: (ms: number) => pause(ms, ctx, 'attack.cooldown'),
        },
        {
          ...(args.entityId !== undefined ? { entityId: args.entityId } : {}),
          ...(args.type !== undefined ? { type: args.type } : {}),
          ...(args.player !== undefined ? { name: args.player } : {}),
          ...(args.radius !== undefined ? { radius: args.radius } : {}),
          kill: true,
          maxHits: times,
          timeoutMs: 25000,
          autoEquip: true,
          useShield: true,
          // Explicit mc_attack commands must fight instead of refusing/fleeing at low HP.
          dangerHealth: 0,
          autoFlee: false,
        },
        ctx,
      );
      return ensureHostResult('attack', result);
    },

    async dig(args: HostDigArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('dig', ctx, clock);
      const interact = raw.interact;
      if (interact === undefined) throw unsupportedCapability('dig', 'interact');
      if (args.holdMs !== undefined && (!Number.isFinite(args.holdMs) || args.holdMs < 0)) {
        throw invalidArgs('dig holdMs must be a non-negative finite number');
      }
      const target = args.target ?? { kind: 'look' };
      let x: number;
      let y: number;
      let z: number;
      let expectedBlock: string | undefined;
      if (target.kind === 'block') {
        x = Math.floor(target.x);
        y = Math.floor(target.y);
        z = Math.floor(target.z);
        if (![x, y, z].every(Number.isFinite)) throw invalidArgs('dig block target requires finite x, y, z');
      } else if (target.kind === 'nearest') {
        const findBlocks = raw.findBlocks;
        if (findBlocks === undefined) {
          throw unsupportedCapability('dig', 'findBlocks', 'Digging the nearest block requires raw findBlocks()');
        }
        if (target.block.trim() === '') throw invalidArgs('dig nearest requires a block name');
        const radius = target.radius ?? 16;
        if (!Number.isFinite(radius) || radius <= 0) throw invalidArgs('dig nearest radius must be positive');
        const found = await runWithContext('dig.findBlocks', ctx, clock, () =>
          findBlocks.call(raw, withContext({ blocks: [target.block], radius, maxCount: zoneGuard !== null ? 32 : 8 }, ctx)));
        const rows = extractBlockRows(found, 'dig.findBlocks');
        const candidates = rows.filter((row) => isRecord(row) && normalizeVec3(row) !== null);
        if (candidates.length === 0) {
          throw new AgentError(CODES.ACTION_FAILED, `No ${target.block} found within radius ${radius}`, {
            action: 'dig',
            reason: 'TARGET_NOT_FOUND',
            block: target.block,
          });
        }
        let chosen: Vec3 | null = null;
        let firstBlocked: { readonly pos: Vec3; readonly decision: SessionZoneGuardDecision } | null = null;
        const digCheckAction = isNaturalMiningTarget(target.block) ? 'mine' : 'break';
        for (const candidateRow of candidates) {
          const p = normalizeVec3(candidateRow);
          if (p === null) continue;
          const floored: Vec3 = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
          if (zoneGuard !== null) {
            const decision = zoneGuard.checkAction(floored, digCheckAction, { blockName: target.block });
            if (!decision.allowed) {
              firstBlocked ??= { pos: floored, decision };
              continue;
            }
          }
          chosen = floored;
          break;
        }
        if (chosen === null) {
          if (firstBlocked !== null) {
            throw zoneBlockedError('dig', firstBlocked.pos, firstBlocked.decision, { block: target.block });
          }
          throw invalidArgs('dig nearest resolved an invalid block position');
        }
        x = chosen.x;
        y = chosen.y;
        z = chosen.z;
        expectedBlock = target.block;
      } else {
        const raycast = raw.raycast;
        if (raycast === undefined) {
          throw unsupportedCapability(
            'dig',
            'raycast',
            'Digging the block under the crosshair requires raw raycast() to resolve block coordinates',
          );
        }
        const cast = await runWithContext('dig.raycast', ctx, clock, () =>
          raycast.call(raw, withContext({ maxDistance: 5 }, ctx)));
        if (!isRecord(cast) || !isRecord(cast['hit'])) {
          throw new AgentError(CODES.ACTION_FAILED, 'No block under the crosshair', {
            action: 'dig',
            reason: 'TARGET_NOT_FOUND',
          });
        }
        const hit = normalizeVec3(cast['hit']);
        if (hit === null) {
          throw new AgentError(CODES.ACTION_FAILED, 'No block under the crosshair', {
            action: 'dig',
            reason: 'TARGET_NOT_FOUND',
          });
        }
        x = Math.floor(hit.x);
        y = Math.floor(hit.y);
        z = Math.floor(hit.z);
      }
      const position = { x, y, z };
      const observed = await runWithContext('dig.blocksAt', ctx, clock, () =>
        navigation.world.blocksAt({ positions: [position] }));
      const row = extractBlockRows(observed, 'dig.blocksAt').find((entry) => {
        if (!isRecord(entry)) return false;
        const candidate = normalizeVec3(entry) ?? normalizeVec3(entry['position']);
        return candidate?.x === x && candidate.y === y && candidate.z === z;
      });
      const block = normalizeBlockRecord(row);
      if (!block?.known || block.isAir) {
        throw new AgentError(CODES.ACTION_FAILED, `No loaded dig target at ${x},${y},${z}`, {
          reason: 'TARGET_NOT_FOUND',
          position,
        });
      }
      const selfPlaced = zoneGuard?.isSelfPlaced?.(position) === true;
      const breakDecision = zoneGuard !== null
        ? zoneGuard.checkAction(position, 'break', { blockName: block.name })
        : null;
      const inSelfBreakableCore = breakDecision !== null && breakDecision.allowed && (
        selfPlaced
        || (breakDecision.matchedZones ?? []).some(
          (m) => m.relation === 'core' && m.zone.origin === 'active' && m.zone.affiliation === 'self' && m.zone.policy.allowBreak,
        )
      );
      if (isStructureBlockName(row) && !inSelfBreakableCore) {
        throw new AgentError(CODES.ACTION_FAILED, `Refusing to break protected block ${block.name} at ${x},${y},${z}`, {
          reason: 'PROTECTED_BLOCK',
          block: block.name,
          position,
        });
      }
      if (zoneGuard !== null) {
        const digCheckAction = inSelfBreakableCore
          ? 'break'
          : (isNaturalMiningTarget(block.name) ? 'mine' : 'break');
        const decision = digCheckAction === 'break' && breakDecision !== null
          ? breakDecision
          : zoneGuard.checkAction(position, digCheckAction, { blockName: block.name });
        if (!decision.allowed) {
          throw zoneBlockedError('dig', position, decision, { block: block.name });
        }
      }
      if (expectedBlock !== undefined && normalizeBlockName(expectedBlock) !== block.name) {
        throw new AgentError(CODES.ACTION_FAILED, 'Dig target changed since selection', {
          reason: 'TARGET_CHANGED',
          expected: expectedBlock,
          actual: block.name,
          position,
        });
      }
      const timeoutMs = args.holdMs !== undefined && args.holdMs > 0 ? args.holdMs : undefined;
      const digAt = async (tx: number, ty: number, tz: number, blockName: string): Promise<unknown> => {
        // A cobblestone generator's empty production voxel is only temporary.
        // Recognize the narrow, observed vanilla-fluid layout before breaking it.
        let stationaryDig: StationaryDigPickup | undefined;
        if (args.allowDrop !== true && blockName === 'cobblestone') {
          const adjacent = [
            { x: tx - 1, y: ty, z: tz }, { x: tx + 1, y: ty, z: tz },
            { x: tx, y: ty, z: tz - 1 }, { x: tx, y: ty, z: tz + 1 },
          ];
          try {
            const rows = extractBlockRows(await runWithContext('dig.generator.blocksAt', ctx, clock,
              () => navigation.world.blocksAt({ positions: adjacent })), 'dig.generator.blocksAt');
            const samples = rows.map(normalizeBlockRecord);
            const names = adjacent.map((pos) => {
              const block = samples.find((entry) =>
                entry?.known === true && entry.x === pos.x && entry.y === pos.y && entry.z === pos.z);
              return block?.name;
            });
            if (names.some((name) => name === 'water' || name === 'flowing_water')
              && names.some((name) => name === 'lava' || name === 'flowing_lava')) {
              // Record the inventory before digging; an item may already reach
              // the stationary player before the ordinary post-dig settle.
              let state: BackendStateSnapshot | null = null;
              let inventory: Awaited<ReturnType<typeof readInventoryCounts>> | null = null;
              try {
                const stateFn = raw.state;
                if (stateFn !== undefined) state = normalizeBackendState(
                  await runWithContext('dig.generator.state', ctx, clock, () => stateFn.call(raw)), 'state');
                inventory = await readInventoryCounts(ctx);
              } catch { assertContext('dig.generator.baseline', ctx, clock); }
              stationaryDig = { target: { x: tx, y: ty, z: tz }, state, inventory };
            }
          } catch { assertContext('dig.generator.blocksAt', ctx, clock); }
        }
        const rawValue = await runTracked('dig', ctx, (derived) => interact.call(raw, withContext({
          action: 'dig_block',
          harvest: true,
          x: tx,
          y: ty,
          z: tz,
          expectedBlock: blockName,
          ...(args.tool !== undefined ? { tool: args.tool } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        }, derived)));
        const result = ensureHostResult('dig', rawValue);
        if (args.allowDrop !== true && isRecord(result) && result['ok'] !== false) {
          if (stationaryDig === undefined) await pause(450, ctx, 'dig.collectDrops.settle');
          try {
            if (stationaryDig !== undefined) await pause(450, ctx, 'dig.collectDrops.settle');
            const collected = await collectDropsImpl({
              center: { x: tx, y: ty, z: tz }, radius: 8, maxDrops: 8,
              ...(stationaryDig !== undefined ? { item: 'cobblestone', count: 1 } : {}),
            }, ctx, stationaryDig);
            return { ...result, collectedDrops: collected };
          } catch (error) {
            return {
              ...result,
              collectedDrops: {
                ok: false,
                reason: 'COLLECT_FAILED',
                ...(stationaryDig !== undefined
                  ? {
                      verified: false,
                      inventoryContinuity: false,
                      approachSkipped: REGENERATING_DIG_PICKUP,
                      movementStopped: 'COLLECT_FAILED',
                    }
                  : {}),
                message: errorMessageOf(error),
              },
            };
          }
        }
        return result;
      };

      let needsApproach = false;
      const stateFn = raw.state;
      if (stateFn !== undefined) {
        try {
          const st = normalizeBackendState(await runWithContext('dig.state', ctx, clock, () => stateFn.call(raw)), 'state');
          if (st?.position) {
            const eyeDist = Math.hypot(st.position.x - (x + 0.5), st.position.y + 1.62 - (y + 0.5), st.position.z - (z + 0.5));
            needsApproach = eyeDist > 4.2;
          }
        } catch {
          // Fall through to direct dig attempt when state is unavailable.
        }
      }
      const approachAttempts: Record<string, unknown>[] = [];
      const approachToTarget = async (tx: number, ty: number, tz: number): Promise<boolean> => {
        approachAttempts.length = 0;
        const navService = navigationServices.values().next().value ?? null;
        if (navService === null) return false;
        for (const mode of [
          { allowBreak: false, allowPlace: false, timeoutMs: 8000 },
          ...(args.tool === undefined ? [{ allowBreak: true, allowPlace: true, timeoutMs: 12000 }] : []),
        ]) {
          try {
            const go = await navService.goto({
              target: { kind: 'position', x: tx, y: ty, z: tz },
              range: 3.0,
              allowBreak: mode.allowBreak,
              allowPlace: mode.allowPlace,
              timeoutMs: mode.timeoutMs,
            }, ctx);
            approachAttempts.push({
              ...mode,
              ok: go.ok,
              reason: go.reason,
              message: go.message,
              state: go.state,
              ctxAbortedAfter: ctx.signal?.aborted === true,
              pos: isRecord(go.position) ? go.position : undefined,
            });
            if (go.ok) return true;
          } catch (err: unknown) {
            approachAttempts.push({ ...mode, error: errorMessageOf(err) });
          }
        }
        return false;
      };
      if (needsApproach) {
        const moved = await approachToTarget(x, y, z);
        if (!moved) {
          throw new AgentError(CODES.ACTION_FAILED, `Target ${block.name} at ${x},${y},${z} is unreachable within dig range`, {
            action: 'dig',
            reason: 'TARGET_OUT_OF_REACH',
            position,
            remainingBudgetMs: ctx.deadlineMs !== undefined ? ctx.deadlineMs - clock.nowMs() : null,
            attempts: approachAttempts,
          });
        }
      }
      try {
        return await digAt(x, y, z, block.name);
      } catch (error) {
        const msg = errorMessageOf(error);
        const isLosOrReach = msg.includes('blocks away') || msg.includes('occluded') || msg.includes('LINE_OF_SIGHT_BLOCKED') || msg.includes('line of sight');
        if (!isLosOrReach) throw error;
        const moved = await approachToTarget(x, y, z);
        if (!moved) throw error;
        return await digAt(x, y, z, block.name);
      }
    },

    async click(args: HostClickArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('click', ctx, clock);
      if (args.mode === 'close') {
        const interact = raw.interact;
        if (interact === undefined) throw unsupportedCapability('click.close', 'interact');
        const closed = await runWithContext('click.close', ctx, clock, () =>
          interact.call(raw, withContext({ action: 'close_container' }, ctx)));
        return ensureHostResult('click.close', closed);
      }
      const click = raw.click;
      if (click === undefined) throw unsupportedCapability('click', 'click');
      const button = args.button;
      const mode = args.mode;
      if (args.slot === undefined && args.elementId === undefined) {
        throw invalidArgs('click requires slot or elementId');
      }
      let rawPayload: Record<string, unknown>;
      let throwCount = 1;
      if (args.slot !== undefined) {
        if (!Number.isInteger(args.slot) || args.slot < 0) throw invalidArgs('click slot must be a non-negative integer');
        let rawMode: string;
        let rawButton: number;
        if (mode === 'click') {
          if (button === 'middle') {
            throw unsupportedCapability('click', 'click:middle', 'Raw slot click does not support the middle mouse button');
          }
          rawMode = button === 'right' ? 'right' : 'left';
          rawButton = button === 'right' ? 1 : 0;
        } else if (mode === 'shift' || mode === 'quick_move') {
          if (button === 'middle') {
            throw unsupportedCapability('click', 'click:middle', `Raw slot click mode "${mode}" does not support middle button`);
          }
          rawMode = mode;
          rawButton = button === 'right' ? 1 : 0;
        } else if (mode === 'number_key' || mode === 'swap') {
          if (args.key === undefined || !Number.isInteger(args.key) || args.key < 0 || args.key > 8) {
            throw invalidArgs(`click mode "${mode}" requires key within 0..8`);
          }
          rawMode = mode;
          rawButton = args.key;
        } else {
          if (button === 'middle') {
            throw unsupportedCapability('click', 'click:throw', 'Raw throw click does not support middle button');
          }
          rawMode = 'throw';
          rawButton = button === 'right' ? 1 : 0;
          throwCount = args.count ?? 1;
          if (!Number.isInteger(throwCount) || throwCount < 1 || throwCount > 64) {
            throw invalidArgs('click throw count must be an integer within 1..64');
          }
        }
        rawPayload = {
          slot: args.slot,
          mode: rawMode,
          button: rawButton,
        };
      } else {
        if (button === 'middle') {
          throw unsupportedCapability('click', 'click:middle', 'Raw GUI element click supports only left/right buttons');
        }
        if (mode !== 'click') {
          throw unsupportedCapability(
            'click',
            `gui:${mode}`,
            'Raw GUI element click only supports normal click mode, not slot click modes',
          );
        }
        rawPayload = {
          elementId: args.elementId,
          button: button === 'right' ? 1 : 0,
        };
      }
      let last: unknown;
      for (let index = 0; index < throwCount; index += 1) {
        assertContext('click', ctx, clock);
        const rawArgs = withContext(rawPayload, ctx);
        last = await runWithContext('click', ctx, clock, () => click.call(raw, rawArgs));
        if (isRecord(last) && last['ok'] === false) return last;
      }
      return ensureHostResult('click', last);
    },

    async screen(_args: HostScreenArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('screen', ctx, clock);
      const screen = raw.screen;
      if (screen === undefined) throw unsupportedCapability('screen', 'screen');
      const value = await runWithContext('screen', ctx, clock, () => screen.call(raw));
      return ensureHostResult('screen', value);
    },

    async observe(args: HostObserveArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('observe', ctx, clock);
      if (args.action === 'drops') {
        return await listDropsImpl({
          ...(args.radius !== undefined ? { radius: args.radius } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.center !== undefined ? { center: args.center } : {}),
        }, ctx);
      }
      if (args.action === 'state') {
        const state = raw.state;
        if (state === undefined) throw unsupportedCapability('observe.state', 'state');
        const value = await runWithContext('observe.state', ctx, clock, () => state.call(raw));
        const ensured = ensureHostResult('observe.state', value);
        if (isRecord(ensured) && raw.nearbyDrops !== undefined) {
          try {
            const drops = await listDropsImpl({ radius: Math.min(32, args.radius ?? 16), limit: 16 }, ctx);
            if (drops.total > 0) return { ...ensured, nearbyDrops: drops };
          } catch {
            // Best-effort drop enrichment on state queries.
          }
        }
        return ensured;
      }
      const observe = raw.observe;
      if (observe === undefined) {
        throw unsupportedCapability('observe', 'observe');
      }
      const rawArgs = withContext(copyDefinedEntries(args), ctx);
      const value = await runWithContext('observe', ctx, clock, () => observe.call(raw, rawArgs));
      return ensureHostResult('observe', value);
    },

    async inventory(args: HostInventoryArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('inventory', ctx, clock);
      const action = args.action;
      if (action === 'summary' || action === 'list') {
        const inventory = raw.inventory;
        if (inventory === undefined) throw unsupportedCapability('inventory', 'inventory');
        const value = await runWithContext('inventory', ctx, clock, () => inventory.call(raw));
        if (action === 'summary' && isRecord(value) && value['ok'] !== false) {
          const summary = summarizeItems(inventoryItems(value));
          return { ...value, ...summary, food: summary.foods };
        }
        return ensureHostResult('inventory', value);
      }
      if (action === 'equip') {
        if (args.item === undefined && args.slot === undefined) {
          throw invalidArgs('inventory equip requires item or slot');
        }
        const equip = raw.equip;
        if (equip === undefined) throw unsupportedCapability('inventory.equip', 'equip');
        let item = args.item;
        let destination = args.destination;
        const selector = normalizeItemName(item);
        const category = equipmentCategoryOf(selector);
        const allArmor = selector === 'best_armor' || selector === 'armor';
        if (args.slot === undefined && (category !== null || allArmor)) {
          const inventory = raw.inventory;
          if (inventory === undefined) throw unsupportedCapability('inventory.equip', 'inventory');
          const snapshot = await runWithContext('inventory.equip.inventory', ctx, clock, () => inventory.call(raw));
          ensureRawOk('inventory.equip.inventory', snapshot);
          const items = inventoryItems(snapshot);
          if (allArmor) {
            const equipped: { item: string; destination: string }[] = [];
            for (const armorSlot of ARMOR_SLOTS) {
              const best = bestEquipmentItem(items, armorSlot.category);
              if (best === null) continue;
              const entry = { item: best.name, destination: armorSlot.destination };
              const result = await runWithContext('inventory.equip', ctx, clock, () => equip.call(raw, withContext(entry, ctx)));
              ensureRawOk('inventory.equip', ensureHostResult('inventory.equip', result));
              equipped.push(entry);
            }
            if (equipped.length === 0) throw new AgentError(CODES.ACTION_FAILED, 'No armor found in inventory');
            return { ok: true, action, equipped };
          }
          const best = category === null ? null : bestEquipmentItem(items, category);
          if (best === null) throw new AgentError(CODES.ACTION_FAILED, `No ${category} found in inventory`);
          item = best.name;
          destination ??= selector === 'shield' ? 'offhand' : undefined;
        }
        if (destination === undefined) {
          let checkName = normalizeItemName(item ?? '');
          const invFn = raw.inventory;
          if (!checkName && args.slot !== undefined && invFn !== undefined) {
            const snapshot = await runWithContext('inventory.equip.slotLookup', ctx, clock, () => invFn.call(raw));
            const slots: readonly unknown[] = isRecord(snapshot) && Array.isArray(snapshot['slots']) ? snapshot['slots'] : [];
            const entry = slots.find((row) => isRecord(row) && row['slot'] === args.slot);
            if (isRecord(entry) && typeof entry['name'] === 'string') checkName = normalizeItemName(entry['name']);
          }
          if (/(?:_helmet)$/.test(checkName) || checkName === 'turtle_shell') destination = 'head';
          else if (checkName.endsWith('_chestplate')) destination = 'torso';
          else if (checkName.endsWith('_leggings')) destination = 'legs';
          else if (checkName.endsWith('_boots')) destination = 'feet';
          else if (checkName.endsWith('shield')) destination = 'offhand';
        }
        const rawArgs = withContext({
          ...(item !== undefined ? { item } : {}),
          ...(args.slot !== undefined ? { slot: args.slot } : {}),
          ...(destination !== undefined ? { destination } : {}),
        }, ctx);
        const value = await runWithContext('inventory.equip', ctx, clock, () => equip.call(raw, rawArgs));
        return ensureHostResult('inventory.equip', value);
      }
      if (action === 'eat') {
        const interact = raw.interact;
        if (interact === undefined) throw unsupportedCapability('inventory.eat', 'interact');
        const equip = raw.equip;
        if (equip === undefined) throw unsupportedCapability('inventory.eat', 'equip');
        const inventoryFn = raw.inventory;
        const stateFn = raw.state;
        const readVitals = async (): Promise<{ food: number | null; health: number | null }> => {
          if (stateFn === undefined) return { food: null, health: null };
          const st = await runWithContext('inventory.eat.state', ctx, clock, () => stateFn.call(raw));
          const rec = isRecord(st) ? st : {};
          return {
            food: typeof rec['food'] === 'number' ? rec['food'] : null,
            health: typeof rec['health'] === 'number' ? rec['health'] : null,
          };
        };
        const readHeld = async (): Promise<{ name: string | null; count: number | null }> => {
          if (inventoryFn === undefined) return { name: null, count: null };
          const inv = await runWithContext('inventory.eat.held', ctx, clock, () => inventoryFn.call(raw));
          const rec = isRecord(inv) ? inv : {};
          const held = isRecord(rec['mainHand']) ? rec['mainHand'] : null;
          return {
            name: held && typeof held['name'] === 'string' ? held['name'] : null,
            count: held && typeof held['count'] === 'number' ? held['count'] : null,
          };
        };
        let targetItem = args.item;
        if (targetItem === undefined && args.slot === undefined) {
          if (inventoryFn === undefined) throw unsupportedCapability('inventory.eat', 'inventory');
          const invVal = await runWithContext('inventory.eat.inventory', ctx, clock, () => inventoryFn.call(raw));
          const vitals = await readVitals();
          const candidates = foodCandidateNames(inventoryItems(isRecord(invVal) ? invVal : {}), vitals.health ?? 20);
          if (candidates.length === 0) {
            throw new AgentError(CODES.ACTION_FAILED, 'No edible food found in inventory', {
              action: 'inventory',
              reason: 'NO_FOOD_IN_INVENTORY',
            });
          }
          targetItem = candidates[0];
        }
        const equipResult = await runWithContext('inventory.eat.equip', ctx, clock, () => equip.call(raw, withContext({
          ...(targetItem !== undefined ? { item: targetItem } : {}),
          ...(args.slot !== undefined ? { slot: args.slot } : {}),
          destination: 'hand',
        }, ctx)));
        ensureRawOk('inventory.eat.equip', equipResult);
        const heldBefore = await readHeld();
        const vitalsBefore = await readVitals();
        const holdMs = args.holdMs;
        if (holdMs !== undefined && (!Number.isFinite(holdMs) || holdMs < 0)) {
          throw invalidArgs('inventory eat holdMs must be a non-negative finite number');
        }
        const holdTicks = holdMs === undefined ? 100 : Math.min(600, Math.max(0, Math.round(holdMs / 50)));
        const rawArgs = withContext({ action: 'use_item', holdTicks, offhand: false, untilConsumed: true }, ctx);
        const value = ensureHostResult('inventory.eat', await runWithContext('inventory.eat', ctx, clock, () => interact.call(raw, rawArgs)));
        const heldAfter = await readHeld();
        const vitalsAfter = await readVitals();
        const consumed = (isRecord(value) && value['consumed'] === true)
          || (heldBefore.count !== null && heldAfter.count !== null && heldAfter.count < heldBefore.count)
          || (heldBefore.name !== null && heldAfter.name !== heldBefore.name)
          || (vitalsBefore.food !== null && vitalsAfter.food !== null && vitalsAfter.food > vitalsBefore.food);
        return {
          ...(isRecord(value) ? value : {}),
          ok: consumed,
          action: 'eat',
          eaten: consumed,
          consumedItem: heldBefore.name ?? targetItem ?? null,
          ...(vitalsBefore.food !== null ? { foodBefore: vitalsBefore.food } : {}),
          ...(vitalsAfter.food !== null ? { foodAfter: vitalsAfter.food } : {}),
          ...(!consumed ? {
            reason: 'EAT_NOT_CONSUMED',
            message: vitalsBefore.food !== null && vitalsBefore.food < 20
              ? `物品 ${heldBefore.name ?? '当前主手'} 在 ${holdTicks} tick 内未消耗（当前饱食 ${vitalsBefore.food}/20，并非满饱食）。该物品很可能是不可直接食用的合成原料或名字像食物的装饰品（无 minecraft:food 组件）；请用 Lua mc.item.get({item:"${heldBefore.name ?? ''}"}) 核查 food.nutrition，或改用真正可食用物品。`
              : `物品 ${heldBefore.name ?? '当前主手'} 在 ${holdTicks} tick 内未消耗。带饱食属性的食物/饮料在饱食满(20)时会被服务器拒吃（除非 alwaysEat 属性）；纯水瓶/净化水碗不受饱食限制可直接饮用补水，或先消耗饱食再试。`,
          } : {}),
        };
      }
      if (args.item === undefined && args.slot === undefined) {
        throw invalidArgs('inventory drop requires item or slot');
      }
      const interact = raw.interact;
      if (interact === undefined) throw unsupportedCapability('inventory.drop', 'interact');
      const equip = raw.equip;
      if (equip === undefined) throw unsupportedCapability('inventory.drop', 'equip');
      const equipArgs = withContext({
        ...(args.item !== undefined ? { item: args.item } : {}),
        ...(args.slot !== undefined ? { slot: args.slot } : {}),
        destination: 'hand',
      }, ctx);
      const equipResult = await runWithContext('inventory.drop.equip', ctx, clock, () => equip.call(raw, equipArgs));
      ensureRawOk('inventory.drop.equip', equipResult);
      if (args.count !== undefined && (!Number.isInteger(args.count) || args.count < 1)) {
        throw invalidArgs('inventory drop count must be a positive integer');
      }
      const rawArgs = withContext({
        action: 'drop_item',
        ...(args.count !== undefined ? { count: args.count } : {}),
        ...(args.all === true ? { all: true } : {}),
      }, ctx);
      const value = await runWithContext('inventory.drop', ctx, clock, () => interact.call(raw, rawArgs));
      return ensureHostResult('inventory.drop', value);
    },
  };

  const readInventoryCounts = async (ctx: ActionContext): Promise<{ counts: Record<string, number>; emptySlots: number | null; snapshot: unknown }> => {
    const invFn = raw.inventory;
    if (invFn === undefined) return { counts: {}, emptySlots: null, snapshot: null };
    const snap = await runWithContext('drops.inventory', ctx, clock, () => invFn.call(raw));
    const counts: Record<string, number> = {};
    let emptySlots: number | null = null;
    if (isRecord(snap)) {
      if (typeof snap['emptySlots'] === 'number' && Number.isFinite(snap['emptySlots'])) {
        emptySlots = Math.floor(snap['emptySlots']);
      }
      const rawCounts = snap['counts'];
      if (isRecord(rawCounts)) {
        for (const [key, val] of Object.entries(rawCounts)) {
          const n = typeof val === 'number' && Number.isFinite(val) ? Math.floor(val) : 0;
          if (n > 0) counts[normalizeItemName(key)] = (counts[normalizeItemName(key)] ?? 0) + n;
        }
      } else {
        for (const entry of inventoryItems(snap)) {
          const name = normalizeItemName(entry.name);
          if (name !== '' && entry.count > 0) counts[name] = (counts[name] ?? 0) + entry.count;
        }
      }
    }
    return { counts, emptySlots, snapshot: snap };
  };

  const REGENERATING_DIG_PICKUP = 'PICKUP_REGENERATING_DIG_TARGET';
  interface StationaryDigPickup {
    readonly target: Vec3;
    readonly state: BackendStateSnapshot | null;
    readonly inventory: Awaited<ReturnType<typeof readInventoryCounts>> | null;
  }
  const hasReadableInventoryCounts = (snapshot: unknown): boolean => {
    if (!isRecord(snapshot) || snapshot['ok'] === false || !isRecord(snapshot['counts'])) return false;
    return Object.values(snapshot['counts']).every((count) =>
      typeof count === 'number' && Number.isInteger(count) && count >= 0);
  };

  interface NormalizedDrop {
    readonly [key: string]: unknown;
    readonly entityId: number;
    readonly item: string;
    readonly displayName: string;
    readonly zhName?: string;
    readonly count: number;
    readonly position: Vec3;
    readonly distance: number;
    readonly inWater: boolean;
    readonly inLava: boolean;
  }

  const listDropsImpl = async (
    request: { readonly item?: string; readonly radius?: number; readonly limit?: number; readonly center?: Vec3 },
    ctx: ActionContext,
    exactWanted = false,
  ): Promise<{
    readonly ok: true;
    readonly total: number;
    readonly totalCount: number;
    readonly summaryByItem: Record<string, number>;
    readonly drops: readonly NormalizedDrop[];
  }> => {
    const radius = Math.max(1, Math.min(64, Math.floor(request.radius ?? 16)));
    const limit = Math.max(1, Math.min(64, Math.floor(request.limit ?? 24)));
    const wanted = request.item !== undefined && request.item.trim() !== ''
      ? normalizeItemName(request.item)
      : null;
    const wantedShort = wanted?.includes(':') ? wanted.slice(wanted.indexOf(':') + 1) : wanted;

    const drops: NormalizedDrop[] = [];
    const summaryByItem: Record<string, number> = {};
    let totalCount = 0;

    if (raw.nearbyDrops !== undefined) {
      const rawFn = raw.nearbyDrops;
      const res = await runWithContext('drops.nearbyDrops', ctx, clock, () => rawFn.call(raw, withContext({
        radius,
        limit,
        ...(wanted !== null ? { item: wanted } : {}),
        ...(request.center !== undefined ? { center: request.center } : {}),
      }, ctx)));
      if (isRecord(res) && Array.isArray(res['drops'])) {
        for (const entry of res['drops']) {
          if (!isRecord(entry)) continue;
          const pos = normalizeVec3(entry['position']);
          const entityId = typeof entry['entityId'] === 'number' ? entry['entityId'] : Number(entry['id']);
          if (pos === null || !Number.isFinite(entityId)) continue;
          const item = normalizeItemName(typeof entry['item'] === 'string' ? entry['item'] : 'item');
          if (exactWanted && wanted !== null && item !== wanted) continue;
          const count = typeof entry['count'] === 'number' && Number.isFinite(entry['count']) ? Math.max(1, Math.floor(entry['count'])) : 1;
          const distance = typeof entry['distance'] === 'number' && Number.isFinite(entry['distance']) ? entry['distance'] : 0;
          const displayName = typeof entry['displayName'] === 'string' ? entry['displayName'] : item;
          const zhName = typeof entry['zhName'] === 'string' && entry['zhName'] !== '' ? entry['zhName'] : undefined;
          drops.push({
            entityId,
            item,
            displayName,
            ...(zhName !== undefined ? { zhName } : {}),
            count,
            position: pos,
            distance,
            inWater: entry['inWater'] === true,
            inLava: entry['inLava'] === true,
          });
          summaryByItem[item] = (summaryByItem[item] ?? 0) + count;
          totalCount += count;
        }
      }
    } else if (raw.entities !== undefined) {
      const entitiesFn = raw.entities;
      const res = await runWithContext('drops.entities', ctx, clock, () => entitiesFn.call(raw, withContext({ radius, limit: 64 }, ctx)));
      const list = isRecord(res) && Array.isArray(res['entities']) ? res['entities'] : [];
      for (const entry of list) {
        if (!isRecord(entry)) continue;
        const rawName = typeof entry['name'] === 'string' ? normalizeItemName(entry['name']) : '';
        const itemNameRaw = typeof entry['itemName'] === 'string' ? entry['itemName'] : undefined;
        if (rawName !== 'item' && rawName !== 'item_stack' && itemNameRaw === undefined) continue;
        const item = normalizeItemName(itemNameRaw ?? rawName);
        const itemShort = item.includes(':') ? item.slice(item.indexOf(':') + 1) : item;
        if (wanted !== null && item !== wanted && (exactWanted || itemShort !== wantedShort)) continue;
        const pos = normalizeVec3(entry['position']);
        const entityId = typeof entry['id'] === 'number' ? entry['id'] : Number.NaN;
        if (pos === null || !Number.isFinite(entityId)) continue;
        const count = typeof entry['itemCount'] === 'number' && Number.isFinite(entry['itemCount'])
          ? Math.max(1, Math.floor(entry['itemCount']))
          : 1;
        const distance = typeof entry['distance'] === 'number' && Number.isFinite(entry['distance']) ? entry['distance'] : 0;
        drops.push({
          entityId,
          item,
          displayName: item,
          count,
          position: pos,
          distance,
          inWater: false,
          inLava: false,
        });
        summaryByItem[item] = (summaryByItem[item] ?? 0) + count;
        totalCount += count;
      }
    }
    drops.sort((a, b) => a.distance - b.distance);

    return {
      ok: true,
      total: drops.length,
      totalCount,
      summaryByItem,
      drops: drops.slice(0, limit),
    };
  };

  const dropMatchesWanted = (itemName: string, wanted: string | null): boolean => {
    if (wanted === null) return true;
    const norm = normalizeItemName(itemName);
    if (norm === wanted) return true;
    const normShort = norm.includes(':') ? norm.slice(norm.indexOf(':') + 1) : norm;
    const wantedShort = wanted.includes(':') ? wanted.slice(wanted.indexOf(':') + 1) : wanted;
    return normShort === wantedShort;
  };

  /** One bounded, explicit shore excursion; never used by dig or auto get. */
  const collectShallowWaterDrops = async (
    request: { readonly item?: string; readonly count?: number; readonly radius?: number },
    ctx: ActionContext,
  ): Promise<Record<string, unknown>> => {
    const wanted = normalizeItemName(request.item);
    if (!wanted) throw invalidArgs('Shallow-water pickup requires an explicit item', {});
    const requested = Math.max(1, Math.floor(request.count ?? 1));
    const radius = Math.min(8, Math.max(1, Math.floor(request.radius ?? 8)));
    const list = (): ReturnType<typeof listDropsImpl> => listDropsImpl({ item: wanted, radius, limit: 32 }, ctx);
    const before = await readInventoryCounts(ctx);
    const state = async (readCtx: ActionContext = ctx): Promise<BackendStateSnapshot | null> => {
      const read = raw.state;
      if (read === undefined) return null;
      return normalizeBackendState(await runWithContext('shorePickup.state', readCtx, clock, () => read.call(raw)));
    };
    const dry = (s: BackendStateSnapshot | null): boolean => s?.inWorld === true && s.inWater === false
      && s.raw['headInWater'] === false && s.onGround === true && s.dead !== true;
    const safe = (s: BackendStateSnapshot | null): s is BackendStateSnapshot & { position: Vec3 } =>
      s?.inWorld === true && s.position !== null && typeof s.inWater === 'boolean'
      && s.raw['headInWater'] === false && s.inLava !== true && s.dead !== true
      && s.flying !== true && !s.raw['vehicle'] && s.health !== null && s.health >= 6
      && (s.oxygen === null || s.oxygen >= 8);
    const floor = (p: Vec3): Vec3 => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
    const center = (c: ShorePickupCell): Vec3 => ({ x: c.x + 0.5, y: c.y, z: c.z + 0.5 });
    const distance = (a: Vec3,b: Vec3): number => Math.hypot(a.x-b.x,a.z-b.z);
    const zoneAllows = (c: ShorePickupCell): boolean => zoneGuard === null || zoneGuard.checkAction(c, 'enter').allowed;
    const initial = await state();
    const initialDrops = (await list()).drops;
    let finalState = initial;
    let reason = 'NO_SHALLOW_WATER_ROUTE';
    let anchor: ShorePickupCell | null = null;
    let chosenRoute: ShorePickupCell[] = [];
    let steps = 0;
    let rescueAttempted = false;
    const failure: { reason: string | null } = { reason: null };
    const deadline = Math.min(clock.nowMs() + 11000, ctx.deadlineMs ?? Number.POSITIVE_INFINITY);
    const budget = (returning: boolean): boolean => clock.nowMs() + (returning ? 900 : 3500) < deadline && steps < (returning ? 20 : 10);
    // A jump back onto shore may leave the feet and head dry but airborne
    // for several ticks. Observe the landing without another movement command.
    // Keep a separate confirmation bit: a single last-tick grounded sample
    // after the observation deadline is not a stable landing.
    const landing = { unconfirmed: false, safetyFailed: false };
    const needsWaterRescue = (s: BackendStateSnapshot | null): boolean => s?.inWater === true || s?.raw['headInWater'] === true;
    const awaitLanding = async (initialState: BackendStateSnapshot | null): Promise<BackendStateSnapshot | null> => {
      if (steps === 0 || !safe(initialState) || initialState.inWater !== false) return initialState;
      if (dry(initialState) && !landing.unconfirmed) return initialState;
      landing.unconfirmed = true;
      const until = Math.min(deadline, clock.nowMs() + 800);
      const readCtx: ActionContext = { ...ctx, deadlineMs: until };
      const startingHealth = initialState.health;
      let current = initialState;
      let consecutiveGrounded = dry(current) ? 1 : 0;
      for (let i = 0; i < 8 && clock.nowMs() + 100 < until; i += 1) {
        try {
          await pause(100, readCtx, 'shorePickup.landing.wait');
          const next = await state(readCtx);
          if (!safe(next)) {
            landing.safetyFailed = true;
            failure.reason ??= 'PICKUP_UNSAFE_LANDING_STATE';
            return next;
          }
          if (startingHealth !== null && next.health !== null && next.health < startingHealth) {
            landing.safetyFailed = true;
            failure.reason ??= 'PICKUP_DAMAGE';
            return next;
          }
          if (next.inWater !== false) return next;
          current = next;
          consecutiveGrounded = dry(current) ? consecutiveGrounded + 1 : 0;
          if (consecutiveGrounded >= 2) {
            landing.unconfirmed = false;
            return current;
          }
        } catch {
          // The local landing timeout is not a reason to retry movement or
          // invent a grounded observation. Still respect caller cancellation.
          assertContext('shorePickup.landing', ctx, clock);
          landing.safetyFailed = true;
          failure.reason ??= 'PICKUP_LANDING_STATE_UNCONFIRMED';
          return null;
        }
      }
      return current;
    };
    const sample = async (cells: readonly ShorePickupCell[]): Promise<readonly unknown[]> => {
      const blocksAt = raw.blocksAt;
      if (blocksAt === undefined) return [];
      const unique = new Map(cells.flatMap(shoreCellSamples).map(p => [shoreCellKey(p), p]));
      return extractBlockRows(await runWithContext('shorePickup.blocks', ctx, clock,
        () => blocksAt.call(raw, { positions: [...unique.values()] })), 'shorePickup.blocks');
    };
    const moveToward = async (cell: ShorePickupCell, returning: boolean): Promise<boolean> => {
      while (budget(returning)) {
        const s = await state();
        finalState = s;
        if (!safe(s)) { failure.reason = 'PICKUP_UNSAFE_STATE'; return false; }
        const c = center(cell);
        const dist = distance(s.position,c);
        if (dist <= 0.24 && Math.abs(s.position.y-c.y) <= 0.55) return true;
        if (dist > 1.65 || Math.abs(s.position.y-c.y) > 1.5) {
          failure.reason = 'PICKUP_LEFT_SHALLOW_ROUTE'; return false;
        }
        const samples = await sample(chosenRoute);
        if (!chosenRoute.every(p => zoneAllows(p) && isShorePickupCell(p, samples))) {
          failure.reason = 'PICKUP_SHORE_ROUTE_CHANGED'; return false;
        }
        const live = await state();
        if (!safe(live) || distance(live.position,s.position) > 0.35) {
          failure.reason = 'PICKUP_STATE_CHANGED'; return false;
        }
        const move = raw.move;
        if (move === undefined) return false;
        steps++;
        // Stop quickly, then re-read the position and all route cells. The
        // Mineflayer raw mover independently checks the same guard while moving.
        const yaw = Math.atan2(live.position.x-c.x,c.z-live.position.z)*180/Math.PI;
        const durationMs = Math.max(100, Math.min(250, Math.round(dist / (live.inWater ? 2.2 : 4.3)*1000)));
        try {
          const result = await runTracked('shorePickup.move', ctx, derived => move.call(raw, withContext({
            yaw, pitch: 0, forward: dist > 0.12 ? 1 : 0, sprint: false,
            jump: cell.y > live.position.y + 0.2, allowWater: true,
            ...(returning ? { emergencyEscape: true } : {}),
            durationMs, shorePickupCells: chosenRoute,
          }, derived)));
          if (!isRecord(result) || result['ok'] !== true) {
            failure.reason = isRecord(result) && typeof result['reason'] === 'string' ? result['reason'] : 'PICKUP_MOVEMENT_FAILED';
            return false;
          }
        } catch (error) {
          assertContext('shorePickup.move',ctx,clock);
          failure.reason = errorMessageOf(error); return false;
        }
      }
      failure.reason = 'PICKUP_BUDGET_EXHAUSTED';
      return false;
    };
    // Require a backend that enforces the internal per-pulse route guard,
    // plus observed dry standing ground and breathable state.
    if (initial?.raw['backend'] !== 'mineflayer' || !raw.nearbyDrops || !raw.blocksAt || !raw.move) {
      reason = 'SHALLOW_PICKUP_UNSUPPORTED';
    } else if (!safe(initial) || !dry(initial)) {
      reason = 'PICKUP_REQUIRES_SAFE_DRY_SHORE';
    } else {
      anchor = { ...floor(initial.position), wet: false };
      const candidates: ShorePickupCell[] = [anchor];
      for(let dx=-2;dx<=2;dx++) for(let dz=-2;dz<=2;dz++) {
        if (Math.abs(dx)+Math.abs(dz)>2 || (dx===0 && dz===0)) continue;
        for(let dy=-2;dy<=1;dy++) candidates.push({ x:anchor.x+dx,y:anchor.y+dy,z:anchor.z+dz,wet:true });
      }
      const samples = await sample(candidates);
      const usable = candidates.filter(c => zoneAllows(c) && isShorePickupCell(c,samples));
      if (!usable.includes(anchor)) reason = 'PICKUP_DRY_SHORE_UNCONFIRMED';
      else {
        const routes: ShorePickupCell[][] = [[anchor]];
        for (const route of routes) {
          if (route.length >= 3) continue;
          const at = route.at(-1);
          if (at === undefined) continue;
          for (const c of usable) {
            if (!c.wet || route.some(p=>p.x===c.x && p.z===c.z)
              || Math.abs(at.x-c.x)+Math.abs(at.z-c.z)!==1 || Math.abs(at.y-c.y)>1) continue;
            routes.push([...route,c]);
          }
        }
        const options = routes.slice(1).flatMap(route => {
          const last = route.at(-1);
          if (last === undefined) return [];
          const end = center(last);
          return initialDrops.filter(d => d.inWater && !d.inLava && distance(end,d.position)<=1.1
            && d.position.y >= end.y-1.0 && d.position.y <= end.y+1.4)
            .map(drop => ({ route, drop, distance:distance(end,drop.position) }));
        }).sort((a,b)=>a.route.length-b.route.length || a.distance-b.distance);
        const choice = options[0];
        if (!choice) reason = initialDrops.some(d => d.inWater) ? 'NO_SHALLOW_WATER_ROUTE' : 'NO_WATER_DROPS_FOUND';
        else {
          chosenRoute = choice.route;
          const targetDrop = choice.drop;
          // Check that the original observed target still exists before entering.
          const live = (await list()).drops.find(d => d.entityId === targetDrop.entityId);
          const last = chosenRoute.at(-1);
          if (!live || !last || live.inLava || !live.inWater || distance(center(last),live.position)>1.1
            || live.position.y < last.y-1 || live.position.y > last.y+1.4) {
            reason = 'PICKUP_DROP_MOVED';
          } else {
            reason = 'PICKUP_ROUTE_INCOMPLETE';
            // Center on the known dry anchor before the first wet step.
            let reached = await moveToward(anchor,false);
            for (const cell of chosenRoute.slice(1)) {
              if (!reached || clock.nowMs()+3500>=deadline || steps>=10) { reached=false;break; }
              reached = await moveToward(cell,false);
            }
            if (reached) {
              await pause(Math.max(100,Math.min(700,deadline-clock.nowMs()-3000)),ctx,'shorePickup.settle');
              reason = 'PICKUP_CONTACT_ATTEMPTED';
            }
            const current = await awaitLanding(await state());
            finalState = current;
            if (steps > 0 && needsWaterRescue(current)) {
              // Prefer reversing the same short validated route. If the live
              // scene changed, use the native bounded emergency shore approach.
              const location = current?.position;
              const fromIndex = location ? chosenRoute.findIndex(c=>Math.floor(location.x)===c.x && Math.floor(location.z)===c.z) : -1;
              let returned = fromIndex >= 0;
              for (let i=fromIndex-1;i>=0 && returned;i--) {
                const prior = chosenRoute[i];
                returned = prior !== undefined && await moveToward(prior,true);
              }
              if (returned) await pause(150,ctx,'shorePickup.return.settle');
              finalState=await awaitLanding(await state());
              if (needsWaterRescue(finalState)) {
                const nav = navigationServices.values().next().value ?? null;
                const remaining = deadline-clock.nowMs();
                if (nav && remaining>1000 && zoneAllows(anchor)
                  && isShorePickupCell(anchor,await sample([anchor]))) {
                  rescueAttempted=true;
                  try {
                    await nav.goto({target:{kind:'position',...center(anchor)},range:0.35,
                      timeoutMs:Math.min(3500,remaining-200),allowBreak:false,allowPlace:false,
                      allowWater:true,emergencyEscape:true},ctx);
                  } catch { assertContext('shorePickup.escape',ctx,clock); }
                  finalState=await awaitLanding(await state());
                }
              }
            }
          }
        }
      }
    }
    finalState = await awaitLanding(await state());
    const after = await readInventoryCounts(ctx);
    const pickedUp: Record<string,number> = {};
    let withdrawn=0,totalPickedUp=0;
    for(const [item,count] of Object.entries(after.counts)) {
      const gained=count-(before.counts[item]??0);
      if(gained<=0)continue;
      pickedUp[item]=gained;totalPickedUp+=gained;
      if(item===wanted) withdrawn+=gained;
    }
    const escaped = dry(finalState) && !landing.unconfirmed;
    const finalShore = escaped && safe(finalState) ? { ...floor(finalState.position), wet: false } : null;
    const safeOnShore = !landing.safetyFailed && finalShore !== null && zoneAllows(finalShore) && isShorePickupCell(finalShore, await sample([finalShore]));
    const ok = withdrawn>=requested && safeOnShore;
    const remainingDrops=(await list()).drops;
    return { ok,action:'get',from:'drops',item:wanted,requested,withdrawn,verified:withdrawn>0,pickedUp,totalPickedUp,
      mode:'shallow_water',safe:safeOnShore,escaped,steps,rescueAttempted,anchor,
      state:{position:finalState?.position??null,inWater:finalState?.inWater??null,headInWater:finalState?.raw['headInWater']??null,
        oxygen:finalState?.oxygen??null,onGround:finalState?.onGround??null},
      remainingDrops,skippedDrops:remainingDrops.filter(d=>d.inWater || d.inLava).map(d=>({entityId:d.entityId,item:d.item,position:d.position,
        reason:d.inLava?'IN_LAVA':'WATER_DROP_REMAINING'})),
      ...(failure.reason!==null?{movementStopped:failure.reason}:{}),
      ...(!ok?{reason:steps===0 && withdrawn===0?failure.reason??reason:!escaped?'PICKUP_SHORE_NOT_REACHED':!safeOnShore?'PICKUP_UNSAFE_STATE':withdrawn>0?'QUANTITY_SHORTFALL':failure.reason??reason,
        message:!escaped?'Stop collecting; use mc_survival_escape_to_shore to regain confirmed dry ground.':!safeOnShore?'Stopped on dry ground but health or state is unsafe; recover before collecting again.':`Picked up ${withdrawn} of ${requested}; ${failure.reason??reason}`}:{}),
    };
  };

  const collectDropsImpl = async (
    request: { readonly item?: string; readonly count?: number; readonly radius?: number; readonly center?: Vec3; readonly maxDrops?: number; readonly allowWaterPickup?: boolean },
    ctx: ActionContext,
    stationaryDig?: StationaryDigPickup,
  ): Promise<Record<string, unknown>> => {
    assertContext('collect_drops', ctx, clock);
    if (request.allowWaterPickup === true) return await collectShallowWaterDrops(request, ctx);
    const wanted = request.item !== undefined && request.item.trim() !== ''
      ? normalizeItemName(request.item)
      : null;
    const targetCount = wanted !== null && request.count !== undefined && Number.isFinite(request.count)
      ? Math.max(1, Math.floor(request.count))
      : null;
    // The generator proof is for vanilla cobblestone, not any mod item with
    // the same short name. Ordinary explicit pickup retains its fuzzy selector.
    const matchesPickupItem = (name: string): boolean => stationaryDig !== undefined
      ? name === 'cobblestone'
      : dropMatchesWanted(name, wanted);
    const radius = Math.max(1, Math.min(48, Math.floor(request.radius ?? 16)));
    const maxDrops = Math.max(1, Math.min(32, Math.floor(request.maxDrops ?? 16)));

    const skippedDrops: { readonly entityId: number; readonly item: string; readonly position: Vec3; readonly reason: string; readonly navError?: string | null }[] = [];
    const skippedIds = new Set<number>();
    const attemptCount = new Map<number, number>();
    const lastNavErrorByDrop = new Map<number, string>();
    const navService = navigationServices.values().next().value ?? null;

    const filterCollectible = (list: readonly NormalizedDrop[]): NormalizedDrop[] => {
      const usable: NormalizedDrop[] = [];
      for (const drop of list) {
        if (skippedIds.has(drop.entityId)) continue;
        if (drop.inLava) {
          skippedIds.add(drop.entityId);
          skippedDrops.push({ entityId: drop.entityId, item: drop.item, position: drop.position, reason: 'IN_LAVA' });
          continue;
        }
        if (drop.inWater) {
          skippedIds.add(drop.entityId);
          skippedDrops.push({ entityId: drop.entityId, item: drop.item, position: drop.position, reason: 'IN_WATER' });
          continue;
        }
        if (zoneGuard !== null) {
          const check = zoneGuard.checkAction(
            { x: Math.floor(drop.position.x), y: Math.floor(drop.position.y), z: Math.floor(drop.position.z) },
            'enter',
          );
          if (!check.allowed) {
            skippedIds.add(drop.entityId);
            skippedDrops.push({
              entityId: drop.entityId,
              item: drop.item,
              position: drop.position,
              reason: check.reason ?? 'ZONE_NO_ENTRY',
            });
            continue;
          }
        }
        usable.push(drop);
      }
      return usable;
    };

    // An ordinary pickup is not an instruction to swim. Do not continue
    // movement after entering water, even when a previous approach started dry.
    const pickupSafety: { stopped: string | null } = { stopped: null };
    const stopPickup = (reason: string): void => { pickupSafety.stopped ??= reason; };
    const lifeIdentity = (state: BackendStateSnapshot): readonly (string | number | null)[] => {
      const world = state.raw['worldIdentity'];
      return [
        state.dimension,
        readFiniteNumber(state.raw, 'spawnCount'),
        toNonEmptyString(state.raw['connectedAt']),
        isRecord(world) ? toNonEmptyString(world['id']) : null,
      ];
    };
    const hasStationaryLifeIdentity = (state: BackendStateSnapshot): boolean => {
      const spawnCount = state.raw['spawnCount'];
      return typeof spawnCount === 'number' && Number.isSafeInteger(spawnCount) && spawnCount >= 0
        && toNonEmptyString(state.raw['connectedAt']) !== null;
    };
    let observedLife: readonly (string | number | null)[] | null = null;
    const inventoryContinuity = { valid: true };
    const loseInventoryContinuity = (reason: string): void => {
      inventoryContinuity.valid = false;
      stopPickup(reason);
    };
    const readPickupState = async (readCtx: ActionContext = ctx): Promise<BackendStateSnapshot | null> => {
      assertContext('collect_drops', readCtx, clock);
      const stateFn = raw.state;
      let state: BackendStateSnapshot | null = null;
      try {
        if (stateFn !== undefined) {
          state = normalizeBackendState(
            await runWithContext('drops.state', readCtx, clock, () => stateFn.call(raw)),
            'state',
          );
        }
      } catch {
        assertContext('collect_drops', readCtx, clock);
      }
      // Known water must not be hidden by an unknown feet-water flag.
      if (state?.inWater === true || state?.raw['headInWater'] === true) {
        stopPickup('PICKUP_UNSAFE_WATER');
      } else if (!state?.position || state.inWater === null || state.inWorld === false) {
        stopPickup('PICKUP_STATE_UNAVAILABLE');
      } else if (state.inLava || state.dead || state.flying || (state.health !== null && state.health <= 0)) {
        stopPickup('PICKUP_UNSAFE_STATE');
      }
      if (state === null || state.inWorld === false || state.dead === true
        || (state.health !== null && state.health <= 0)) {
        loseInventoryContinuity('PICKUP_STATE_UNAVAILABLE');
      } else {
        const life = lifeIdentity(state);
        if ((state.dimension === null && life[3] === null)
          || (stationaryDig !== undefined && !hasStationaryLifeIdentity(state))
          || observedLife?.some((value, index) => value !== null && value !== life[index])) {
          loseInventoryContinuity('PICKUP_STATE_UNAVAILABLE');
        } else {
          observedLife = life;
        }
      }
      return state;
    };
    const readDryState = async (readCtx: ActionContext = ctx): Promise<BackendStateSnapshot | null> => {
      const state = await readPickupState(readCtx);
      return pickupSafety.stopped === null ? state : null;
    };
    const touchesStationaryTarget = (position: Vec3): boolean =>
      stationaryDig !== undefined && landingSamplePositions(position).some((p) =>
        p.x === stationaryDig.target.x && p.y === stationaryDig.target.y && p.z === stationaryDig.target.z);
    const distTo = (from: Vec3, to: Vec3): number =>
      Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);

    // Take the first lifecycle sample before counting inventory or selecting
    // drops: a respawn/reconnect during the initial reads is not a pickup.
    if (stationaryDig !== undefined) {
      const preDig = stationaryDig.state;
      if (!preDig?.position || preDig.inWorld !== true || preDig.dead === true
        || (preDig.health !== null && preDig.health <= 0)
        || !hasStationaryLifeIdentity(preDig)
        || (preDig.dimension === null && lifeIdentity(preDig)[3] === null)) {
        loseInventoryContinuity('PICKUP_STATE_UNAVAILABLE');
      } else observedLife = lifeIdentity(preDig);
      if (!hasReadableInventoryCounts(stationaryDig.inventory?.snapshot)) {
        loseInventoryContinuity('PICKUP_INVENTORY_UNAVAILABLE');
      }
    }
    await readDryState();
    const beforeInv = stationaryDig?.inventory ?? await readInventoryCounts(ctx);
    const initialList = await listDropsImpl({
      ...(wanted !== null ? { item: wanted } : {}),
      radius,
      limit: 32,
      ...(request.center !== undefined ? { center: request.center } : {}),
    }, ctx, stationaryDig !== undefined);

    filterCollectible(initialList.drops);
    await readDryState();

    let collectedSteps = 0;
    const countMatchedDelta = (afterCounts: Record<string, number>): number => {
      let gained = 0;
      for (const [k, afterVal] of Object.entries(afterCounts)) {
        if (!matchesPickupItem(k)) continue;
        const delta = afterVal - (beforeInv.counts[k] ?? 0);
        if (delta > 0) gained += delta;
      }
      return gained;
    };

    // Never navigate into the freshly broken generator slot. Natural pickup
    // can still occur within the ordinary post-dig settling interval.
    if (stationaryDig !== undefined && pickupSafety.stopped === null) {
      await pause(300, ctx, 'collect_drops.stationary.settle');
    }
    for (let step = 0; stationaryDig === undefined && step < maxDrops; step += 1) {
      const self = await readDryState();
      if (!self?.position) break;
      const currentList = step === 0
        ? initialList
        : await listDropsImpl({
            ...(wanted !== null ? { item: wanted } : {}),
            radius,
            limit: 32,
            ...(request.center !== undefined ? { center: request.center } : {}),
          }, ctx);
      const nextDrop = filterCollectible(currentList.drops)[0];
      if (nextDrop === undefined) break;
      const prevTries = attemptCount.get(nextDrop.entityId) ?? 0;
      if (prevTries >= 1) {
        skippedIds.add(nextDrop.entityId);
        skippedDrops.push({
          entityId: nextDrop.entityId, item: nextDrop.item, position: nextDrop.position,
          reason: 'UNCOLLECTED_AFTER_APPROACH',
          navError: lastNavErrorByDrop.get(nextDrop.entityId) ?? null,
        });
        continue;
      }
      attemptCount.set(nextDrop.entityId, prevTries + 1);

      const readLiveDrop = async (): Promise<NormalizedDrop | null> => {
        const live = await listDropsImpl({
          ...(wanted !== null ? { item: wanted } : {}),
          radius,
          limit: 32,
          ...(request.center !== undefined ? { center: request.center } : {}),
        }, ctx);
        return filterCollectible(live.drops.filter((d) => d.entityId === nextDrop.entityId))[0] ?? null;
      };

      // Replace open-loop magnet nudges with short, water-avoiding routes.
      // A wider fallback preserves collection near uneven dry ground.
      for (const approach of [
        { range: 0.8, timeoutMs: 4500 },
        { range: 1.4, timeoutMs: 3500 },
      ]) {
        const target = await readLiveDrop();
        if (target === null) break;
        const state = await readDryState();
        if (!state?.position) break;
        if (distTo(state.position, target.position) <= approach.range || navService === null) break;
        try {
          const goRes = await navService.goto({
            target: { kind: 'position', ...target.position },
            range: approach.range,
            allowBreak: false,
            allowPlace: false,
            allowWater: false,
            dryOnly: true,
            timeoutMs: approach.timeoutMs,
          }, ctx);
          const code = goRes.error?.reason ?? goRes.error?.code;
          if (!goRes.ok) {
            lastNavErrorByDrop.set(nextDrop.entityId, goRes.reason ?? code ?? goRes.message ?? 'GOTO_FAILED');
            const lifecycleStop = [goRes.reason, code].find((reason) => reason === 'DEATH'
              || reason === 'PLAYER_DIED_OR_RESPAWNED' || reason === 'PLAYER_LIFECYCLE_CHANGED' || reason === 'WORLD_CHANGED');
            if (lifecycleStop !== undefined) loseInventoryContinuity(lifecycleStop);
            const danger = [goRes.reason, code].find((reason) => reason?.startsWith('DANGER_') === true);
            if (danger !== undefined) stopPickup(danger);
          }
          if (pickupSafety.stopped !== null || await readDryState() === null || goRes.ok) break;
        } catch (e) {
          assertContext('collect_drops', ctx, clock);
          lastNavErrorByDrop.set(nextDrop.entityId, e instanceof Error ? e.message : String(e));
          if (await readDryState() === null) break;
        }
      }
      if (pickupSafety.stopped !== null) {
        skippedDrops.push({
          entityId: nextDrop.entityId, item: nextDrop.item, position: nextDrop.position,
          reason: pickupSafety.stopped,
          navError: lastNavErrorByDrop.get(nextDrop.entityId) ?? null,
        });
        break;
      }
      await pause(300, ctx, 'collect_drops.settle');
      collectedSteps += 1;
      if (await readDryState() === null) break;
      const midInv = await readInventoryCounts(ctx);
      if (targetCount !== null && countMatchedDelta(midInv.counts) >= targetCount) break;
      if (midInv.emptySlots !== null && midInv.emptySlots <= 0 && wanted === null) break;
    }

    let afterInv = await readInventoryCounts(ctx);
    let additionalInventoryObservation: 'observed' | 'unavailable' | undefined;
    // A nearby item may enter the stationary player's inventory a little
    // later, e.g. when the production block regenerates. One optional,
    // read-only observation is bounded independently of the main deadline.
    if (stationaryDig !== undefined && pickupSafety.stopped === null && inventoryContinuity.valid
      && hasReadableInventoryCounts(stationaryDig.inventory?.snapshot)
      && hasReadableInventoryCounts(afterInv.snapshot) && countMatchedDelta(afterInv.counts) === 0
      && initialList.drops.some((drop) => matchesPickupItem(drop.item))) {
      const until = Math.min(clock.nowMs() + 2000,
        (ctx.deadlineMs ?? Number.POSITIVE_INFINITY) - 500);
      const readCtx: ActionContext = { ...ctx, deadlineMs: until };
      const safeStation = (state: BackendStateSnapshot | null): state is BackendStateSnapshot & { position: Vec3 } =>
        state?.position !== null && state?.position !== undefined && state.onGround === true
        && state.inWater === false && state.raw['headInWater'] === false
        && !touchesStationaryTarget(state.position)
        && (zoneGuard === null || zoneGuard.checkAction({
          x: Math.floor(state.position.x), y: Math.floor(state.position.y), z: Math.floor(state.position.z),
        }, 'enter').allowed);
      try {
        if (until - clock.nowMs() >= 1300) {
          const station = await readDryState(readCtx);
          const blocksAt = raw.blocksAt;
          if (safeStation(station) && blocksAt !== undefined) {
            const currentDrops = await listDropsImpl({
              item: 'cobblestone', radius, limit: 16,
              ...(request.center !== undefined ? { center: request.center } : {}),
            }, readCtx, true);
            const positions = landingSamplePositions(station.position);
            const keys = new Set(positions.map((p) => `${p.x},${p.y},${p.z}`));
            const rows = extractBlockRows(await runWithContext('drops.stationary.landing', readCtx, clock,
              () => blocksAt.call(raw, { positions })), 'drops.stationary.landing');
            const current = await readDryState(readCtx);
            const landingState = current === null ? null : normalizeNavigationState(current.raw);
            if (safeStation(current)
              && landingSamplePositions(current.position).length === keys.size
              && landingSamplePositions(current.position).every((p) => keys.has(`${p.x},${p.y},${p.z}`))
              && landingState !== null
              && assessLanding(landingState, rows.map(normalizeBlockRecord).filter((row) => row !== null), true).ok
              && currentDrops.drops.some((drop) => matchesPickupItem(drop.item)
                && !drop.inWater && !drop.inLava && distTo(current.position, drop.position) <= 2)) {
              const waitMs = Math.min(1250, until - clock.nowMs() - 300);
              if (waitMs >= 1000) {
                additionalInventoryObservation = 'unavailable';
                await pause(waitMs, readCtx, 'collect_drops.stationary.extraSettle');
                const still = await readDryState(readCtx);
                if (safeStation(still) && distTo(current.position, still.position) <= 0.05) {
                  const refreshed = await readInventoryCounts(readCtx);
                  if (hasReadableInventoryCounts(refreshed.snapshot)) {
                    afterInv = refreshed;
                    additionalInventoryObservation = 'observed';
                  }
                }
              }
            }
          }
        }
      } catch (error) {
        // A local observation timeout must not invalidate the first known
        // zero quantity. Explicit mc_stop can cancel a tracked child without
        // aborting the parent signal; do not treat that as an optional timeout.
        if (error instanceof AgentError && error.code === CODES.CANCELLED) throw error;
        assertContext('collect_drops.stationary.extraObservation', ctx, clock);
        additionalInventoryObservation = 'unavailable';
      }
    }
    const stationaryCountsKnown = stationaryDig === undefined
      || (hasReadableInventoryCounts(stationaryDig.inventory?.snapshot)
        && hasReadableInventoryCounts(afterInv.snapshot));
    if (!stationaryCountsKnown) loseInventoryContinuity('PICKUP_INVENTORY_UNAVAILABLE');
    const pickedUp: Record<string, number> = {};
    let totalPickedUp = 0;
    let matchedPickedUp = 0;
    for (const [k, afterVal] of Object.entries(stationaryCountsKnown ? afterInv.counts : {})) {
      const delta = afterVal - (beforeInv.counts[k] ?? 0);
      if (delta > 0) {
        pickedUp[k] = delta;
        totalPickedUp += delta;
        if (matchesPickupItem(k)) matchedPickedUp += delta;
      }
    }

    const afterList = await listDropsImpl({
      ...(wanted !== null ? { item: wanted } : {}),
      radius,
      limit: 16,
      ...(request.center !== undefined ? { center: request.center } : {}),
    }, ctx, stationaryDig !== undefined);

    const withdrawn = wanted !== null ? matchedPickedUp : totalPickedUp;
    // Inventory gain is independent of safe completion. A last item can
    // enter the inventory while momentum carries the player off a dry edge.
    // Reuse navigation's actual dry landing gate, including when no goto
    // was needed because the drop was already within collecting distance.
    let finalState = await readPickupState();
    if (pickupSafety.stopped === null && finalState?.position
      && (withdrawn > 0 || attemptCount.size > 0 || stationaryDig !== undefined)) {
      const sampleLife = lifeIdentity(finalState);
      const blocksAt = raw.blocksAt;
      const positions = landingSamplePositions(finalState.position);
      const sampleKeys = new Set(positions.map((p) => `${p.x},${p.y},${p.z}`));
      let rows: readonly unknown[] = [];
      try {
        if (blocksAt !== undefined) {
          rows = extractBlockRows(await runWithContext('drops.landing.blocks', ctx, clock,
            () => blocksAt.call(raw, { positions })), 'drops.landing.blocks');
        }
      } catch { assertContext('drops.landing.blocks', ctx, clock); }
      const samples = rows.map(normalizeBlockRecord).filter((block) => block !== null);
      finalState = await readPickupState();
      const landingState = finalState === null ? null : normalizeNavigationState(finalState.raw);
      const currentPositions = finalState?.position ? landingSamplePositions(finalState.position) : [];
      if (finalState === null || lifeIdentity(finalState).some((value, index) => value !== sampleLife[index])) {
        loseInventoryContinuity('PICKUP_STATE_UNAVAILABLE');
      }
      if (landingState === null || currentPositions.length !== sampleKeys.size
        || currentPositions.some((pos) => !sampleKeys.has(`${pos.x},${pos.y},${pos.z}`))
        || !assessLanding(landingState, samples, true).ok) {
        stopPickup('PICKUP_DRY_LANDING_UNCONFIRMED');
      }
    }
    if (finalState?.position && zoneGuard !== null) {
      try {
        const at = finalState.position;
        const check = zoneGuard.checkAction({ x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) }, 'enter');
        if (!check.allowed) stopPickup(check.reason ?? 'ZONE_NO_ENTRY');
      } catch { stopPickup('PICKUP_DRY_LANDING_UNCONFIRMED'); }
    }
    const quantityMet = targetCount !== null ? matchedPickedUp >= targetCount : totalPickedUp > 0;
    if (stationaryDig !== undefined) {
      // Also reject an endpoint whose body/support samples overlap the known
      // unstable voxel: current dryness need not imply clear or stable space.
      const touchesTarget = finalState?.position && touchesStationaryTarget(finalState.position);
      if (!quantityMet || touchesTarget) stopPickup(REGENERATING_DIG_PICKUP);
    }
    const ok = quantityMet && pickupSafety.stopped === null;
    return {
      ok,
      action: 'get',
      from: 'drops',
      item: wanted ?? 'all',
      requested: targetCount ?? initialList.totalCount,
      withdrawn,
      verified: withdrawn > 0 && inventoryContinuity.valid,
      ...(!inventoryContinuity.valid ? { inventoryContinuity: false } : {}),
      pickedUp,
      totalPickedUp,
      steps: collectedSteps,
      state: {
        position: finalState?.position ?? null,
        inWater: finalState?.inWater ?? null,
        headInWater: toBoolean(finalState?.raw['headInWater']),
        onGround: finalState?.onGround ?? null,
      },
      ...(pickupSafety.stopped !== null ? { movementStopped: pickupSafety.stopped } : {}),
      ...(stationaryDig !== undefined ? { approachSkipped: REGENERATING_DIG_PICKUP } : {}),
      ...(additionalInventoryObservation !== undefined ? { additionalInventoryObservation } : {}),
      remainingDrops: afterList.drops,
      skippedDrops,
      ...(!ok
        ? {
            reason: pickupSafety.stopped ?? (withdrawn > 0 ? 'QUANTITY_SHORTFALL' : skippedDrops[0]?.reason ?? (initialList.total === 0 ? 'NO_DROPS_FOUND' : 'NO_DROPS_COLLECTED')),
            message: stationaryDig !== undefined && pickupSafety.stopped === REGENERATING_DIG_PICKUP
              ? `Automatic approach skipped at a regenerating dig target; picked up ${withdrawn} of ${targetCount ?? initialList.totalCount} without an automatic pickup approach. Verify a stable standing position before continuing.`
              : pickupSafety.stopped !== null
              ? `Pickup movement stopped: ${pickupSafety.stopped}; ${inventoryContinuity.valid ? 'picked up' : 'observed inventory increase of'} ${withdrawn} of ${targetCount ?? initialList.totalCount}. Verify safety before continuing.`
              : withdrawn > 0
                ? `Picked up ${withdrawn} ${wanted ?? 'items'} from nearby drops (requested ${targetCount ?? initialList.totalCount})`
                : skippedDrops.length > 0
                  ? `Skipped nearby drops: ${skippedDrops.map((drop) => `${drop.item}:${drop.reason}`).join(', ')}`
                  : `Could not collect nearby ${wanted ?? 'drops'} (inventory full or unreachable)`,
          }
        : {}),
    };
  };

  const navigation = createNavigationPorts(raw, zoneGuard);
  const bridge = createBackendPerceptionBridge(raw, clock);

  const adapter: SessionBackendAdapter = {
    host,
    backend: raw,
    navigation,
    world: bridge,
    observe: bridge,
    getIdentity: resolveIdentity,
    listDrops: listDropsImpl,
    collectDrops: collectDropsImpl,
    registerNavigationService(service: NavigationService): void {
      navigationServices.add(service);
    },
    ...(options.identity !== undefined
      ? {
        get identity(): SessionIdentity {
          const identity = resolveIdentity();
          if (identity === undefined) throw invalidArgs('configured identity resolver returned undefined');
          return identity;
        },
      }
      : {}),
    createNavigationService(overrides: AdapterNavigationServiceOptions = {}): NavigationService {
      const navIds = overrides.ids ?? ids;
      if (navIds === undefined) {
        throw invalidArgs('createNavigationService requires an IdPort (pass ids to the adapter or override)');
      }
      const navSleep = overrides.sleep ?? sleep ?? timerNavigationSleep;
      const navLogger = overrides.logger ?? logger;
      const service = createNavigationServiceForBackend({
        ports: navigation,
        clock,
        ids: navIds,
        sleep: navSleep,
        ...(navLogger !== undefined ? { logger: navLogger } : {}),
        ...(overrides.places !== undefined ? { places: overrides.places } : {}),
        ...(overrides.waypoints !== undefined ? { waypoints: overrides.waypoints } : {}),
        ...(overrides.events !== undefined ? { events: overrides.events } : {}),
        ...(overrides.config !== undefined ? { config: overrides.config } : {}),
        ...(overrides.pathfinder !== undefined ? { pathfinder: overrides.pathfinder } : {}),
        ...(overrides.guard !== undefined ? { guard: overrides.guard } : {}),
        ...(overrides.protectedBlocks !== undefined ? { protectedBlocks: overrides.protectedBlocks } : {}),
        ...(overrides.protectedPlaceBlocks !== undefined ? { protectedPlaceBlocks: overrides.protectedPlaceBlocks } : {}),
        ...(overrides.checkEnter !== undefined ? { checkEnter: overrides.checkEnter } : {}),
        ...(overrides.hasForbiddenEnter !== undefined ? { hasForbiddenEnter: overrides.hasForbiddenEnter } : {}),
        ...(overrides.onTaskFinished !== undefined ? { onTaskFinished: overrides.onTaskFinished } : {}),
        ...(overrides.taskHistoryLimit !== undefined ? { taskHistoryLimit: overrides.taskHistoryLimit } : {}),
        ...(overrides.planner !== undefined ? { planner: overrides.planner } : {}),
      });
      navigationServices.add(service);
      return service;
    },
  };
  return adapter;
}

/** Convenience alias for callers that prefer an explicit host factory. */
export function createSessionToolHostAdapter(
  options: CreateSessionBackendAdapterOptions,
): SessionToolHost {
  return createSessionBackendAdapter(options).host;
}
