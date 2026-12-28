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
import { normalizeChatArgs } from '../../shared/text-encoding.ts';
import { ARMOR_SLOTS, bestEquipmentItem, equipmentCategoryOf, inventoryItems, summarizeItems } from '../../modules/inventory/index.ts';
import { isStructureBlockName, normalizeItemName } from '../../modules/knowledge/index.ts';
import {
  createNavigationService,
  normalizeBlockName,
  normalizeBlockRecord,
} from '../../modules/navigation/index.ts';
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
  readonly protectedBlocks?: (position: NavigationPosition) => boolean;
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
  readonly protectedBlocks?: (position: NavigationPosition) => boolean;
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
    inWater: toBoolean(rawValue['inWater']),
    inLava: toBoolean(rawValue['inLava']),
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

export function createNavigationPorts(backendInput: unknown): NavigationPorts {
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
      const args: RawBackendArgs = {
        action: 'dig_block',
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
      return normalizePlaceResult(result);
    },

    async useBlock(request: NavigationUseBlockRequest): Promise<NavigationUseBlockResult | null> {
      const interact = raw.interact;
      if (interact === undefined) throw unsupportedCapability('navigation.blockOps.useBlock', 'interact');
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
        const value = await runTracked('use', ctx, (derived) => interact.call(raw, withContext({
          action: 'use_block',
          x: target.x,
          y: target.y,
          z: target.z,
          ...(target.face !== undefined ? { face: target.face } : {}),
        }, derived)));
        return ensureHostResult('use', value);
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
      const holdTicks = args.holdMs !== undefined
        ? Math.min(600, Math.max(0, Math.round(args.holdMs / 50)))
        : undefined;
      const value = await runTracked('use', ctx, (derived) => interact.call(raw, withContext({
        action: 'use_item',
        offhand,
        ...(holdTicks !== undefined ? { holdTicks } : {}),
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
      if (args.holdMs !== undefined && args.holdMs > 0) {
        throw unsupportedCapability(
          'attack',
          'interact:attack_entity_hold',
          'Raw attack_entity is an instantaneous hit and cannot hold the attack button',
        );
      }
      const times = args.times;
      if (!Number.isInteger(times) || times < 1 || times > 64) {
        throw invalidArgs('attack times must be an integer within 1..64');
      }
      if (args.intervalMs !== undefined && (!Number.isFinite(args.intervalMs) || args.intervalMs < 0)) {
        throw invalidArgs('attack intervalMs must be a non-negative finite number');
      }
      const radius = args.radius;
      if (radius !== undefined && (!Number.isFinite(radius) || radius <= 0)) {
        throw invalidArgs('attack radius must be a positive finite number');
      }
      let last: unknown;
      for (let hit = 0; hit < times; hit += 1) {
        if (hit > 0 && args.intervalMs !== undefined && args.intervalMs > 0) {
          await pause(args.intervalMs, ctx, 'attack.interval');
        }
        assertContext('attack', ctx, clock);
        last = await runTracked('attack', ctx, (derived) => interact.call(raw, withContext({
          action: 'attack_entity',
          ...(args.entityId !== undefined ? { entityId: args.entityId } : {}),
          ...(args.type !== undefined ? { type: args.type } : {}),
          ...(args.player !== undefined ? { name: args.player } : {}),
          ...(radius !== undefined ? { radius } : {}),
        }, derived)));
        if (isRecord(last) && last['ok'] === false) return last;
      }
      return ensureHostResult('attack', last);
    },

    async dig(args: HostDigArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('dig', ctx, clock);
      const interact = raw.interact;
      if (interact === undefined) throw unsupportedCapability('dig', 'interact');
      if (args.allowDrop === false) {
        throw unsupportedCapability(
          'dig',
          'dig:collect_drops',
          'Raw dig_block leaves drops in the world; allowDrop=false drop collection is not supported by this bridge',
        );
      }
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
          findBlocks.call(raw, withContext({ blocks: [target.block], radius, maxCount: 1 }, ctx)));
        const rows = extractBlockRows(found, 'dig.findBlocks');
        const first = rows.find((row) => isRecord(row) && normalizeVec3(row) !== null);
        if (first === undefined) {
          throw new AgentError(CODES.ACTION_FAILED, `No ${target.block} found within radius ${radius}`, {
            action: 'dig',
            reason: 'TARGET_NOT_FOUND',
            block: target.block,
          });
        }
        const position = normalizeVec3(first);
        if (position === null) throw invalidArgs('dig nearest resolved an invalid block position');
        x = Math.floor(position.x);
        y = Math.floor(position.y);
        z = Math.floor(position.z);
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
      if (isStructureBlockName(row)) {
        throw new AgentError(CODES.ACTION_FAILED, `Refusing to break protected block ${block.name} at ${x},${y},${z}`, {
          reason: 'PROTECTED_BLOCK',
          block: block.name,
          position,
        });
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
      const value = await runTracked('dig', ctx, (derived) => interact.call(raw, withContext({
        action: 'dig_block',
        x,
        y,
        z,
        expectedBlock: block.name,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }, derived)));
      return ensureHostResult('dig', value);
    },

    async click(args: HostClickArgs, ctx: ActionContext): Promise<unknown> {
      assertContext('click', ctx, clock);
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
      if (args.action === 'state') {
        const state = raw.state;
        if (state === undefined) throw unsupportedCapability('observe.state', 'state');
        const value = await runWithContext('observe.state', ctx, clock, () => state.call(raw));
        return ensureHostResult('observe.state', value);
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
          return { ...value, ...summarizeItems(inventoryItems(value)) };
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
        const needsEquip = args.item !== undefined || args.slot !== undefined;
        if (needsEquip) {
          const equip = raw.equip;
          if (equip === undefined) throw unsupportedCapability('inventory.eat', 'equip');
          const equipArgs = withContext({
            ...(args.item !== undefined ? { item: args.item } : {}),
            ...(args.slot !== undefined ? { slot: args.slot } : {}),
            destination: 'hand',
          }, ctx);
          const equipResult = await runWithContext('inventory.eat.equip', ctx, clock, () => equip.call(raw, equipArgs));
          ensureRawOk('inventory.eat.equip', equipResult);
        }
        const holdMs = args.holdMs;
        if (holdMs !== undefined && (!Number.isFinite(holdMs) || holdMs < 0)) {
          throw invalidArgs('inventory eat holdMs must be a non-negative finite number');
        }
        const holdTicks = holdMs === undefined ? 38 : Math.min(600, Math.max(0, Math.round(holdMs / 50)));
        const rawArgs = withContext({ action: 'use_item', holdTicks, offhand: false }, ctx);
        const value = await runWithContext('inventory.eat', ctx, clock, () => interact.call(raw, rawArgs));
        return ensureHostResult('inventory.eat', value);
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

  const navigation = createNavigationPorts(raw);
  const bridge = createBackendPerceptionBridge(raw, clock);

  const adapter: SessionBackendAdapter = {
    host,
    backend: raw,
    navigation,
    world: bridge,
    observe: bridge,
    getIdentity: resolveIdentity,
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
