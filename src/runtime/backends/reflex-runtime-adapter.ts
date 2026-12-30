/**
 * Reflex runtime adapter: wires the migrated `ReflexEngine` (always-on
 * survival policy) to a live session.
 *
 * The adapter maps the engine's narrow ports onto the raw game backend, the
 * session tool host, the injected `NavigationService` and the protocol
 * perception threat feed:
 *  - state/inventory are cached so the engine's synchronous reads work for
 *    both sync (Mineflayer) and async (HeadlessMC) raw backends; the cache is
 *    refreshed before every cycle and errors are isolated;
 *  - actions (eat/respawn) go through `host.inventory` first and fall back to
 *    raw `equip` + `interact`; unsupported capabilities return explicit
 *    `{ ok: false, error: { reason } }` results, never a fake success;
 *  - navigation delegates to the injected `NavigationService` when present
 *    (flee runs in the background and is adopted by the engine) and falls
 *    back to raw `move` / `stop`;
 *  - a minimal melee combat port (equip best weapon, approach, bounded
 *    `attack_entity` loop with low-health abort) is built from raw + host +
 *    navigation when no explicit combat port is injected; without those
 *    capabilities the engine falls back to fleeing;
 *  - threats are consumed from the protocol perception bridge's
 *    `subscribeThreats` feed (or any injected source exposing it).
 *
 * Lifecycle: `start()` subscribes the engine and registers one periodic cycle
 * (default every 1000 ms, unref'ed timer, single in-flight cycle); `stop()`
 * cancels timers/subscription and is idempotent; `dispose()` permanently
 * clears caches and refuses further starts.
 */
import type { ActionContext, ClockPort, IdPort, LoggerPort, SessionIdentity } from '../../ports/index.ts';
import type { SessionToolHost, HostInventoryArgs } from '../tools/index.ts';
import type { GotoArgs } from '../../modules/navigation/index.ts';
import type { ThreatSignal } from '../../modules/perception/index.ts';
import {
  createCombatService,
  defaultCombatDamage,
  defaultCombatKnowledge,
  evaluateCombatReadiness,
  type CombatStateView,
} from '../../modules/combat/index.ts';
import { createReflexEngine, isRunningEscapeTask, normalizeReflexState } from '../../modules/reflex/index.ts';
import type {
  ReflexActionPort,
  ReflexCombatPort,
  ReflexCombatRequest,
  ReflexCombatResult,
  ReflexConfig,
  ReflexCycleOptions,
  ReflexDecision,
  ReflexEatRequest,
  ReflexEatResult,
  ReflexEngine,
  ReflexEngineDeps,
  ReflexEventPort,
  ReflexEventRecord,
  ReflexGotoRequest,
  ReflexHazardSensePort,
  ReflexInterruptPort,
  ReflexMoveRequest,
  ReflexMoveResult,
  ReflexNavActionRequest,
  ReflexNavigationPort,
  ReflexNavigationResult,
  ReflexPolicyOptions,
  ReflexPreemptionRequest,
  ReflexSchedulerPort,
  ReflexSnapshot,
  ReflexStatePort,
  ReflexThreatFeedPort,
  ReflexVec3,
} from '../../modules/reflex/index.ts';
import type { SessionBackendAdapter } from './session-backend-adapter.ts';

/* -------------------------------------------------------------------------- */
/* Public contracts                                                           */
/* -------------------------------------------------------------------------- */

export const DEFAULT_REFLEX_RUN_INTERVAL_MS = 1_000;
export const DEFAULT_REFLEX_ENTITY_RADIUS = 16;

/** Timer surface used by the reflex runtime; tests inject a manual scheduler. */
export interface ReflexRuntimeTimerScheduler {
  /** Schedules `callback` every `intervalMs`; returns a cancel function. */
  every?(intervalMs: number, callback: () => void): () => void;
  /** Schedules a one-shot callback; returns a cancel function. */
  setTimeout?(delayMs: number, callback: () => void): () => void;
  /** Alias of `setTimeout` for one-shot callbacks. */
  schedule?(delayMs: number, callback: () => void): () => void;
}

/** Structural view of the injected `NavigationService` (real service or fake). */
export interface ReflexNavigationServiceLike {
  goto?(args: GotoArgs, ctx: ActionContext): unknown;
  stop?(taskId?: string, cancelReason?: string): unknown;
  status?(taskId?: string): unknown;
}

/** Structural view of a threat feed (the protocol bridge or a fake). */
export interface ReflexThreatSourceLike {
  subscribeThreats?(listener: (signal: ThreatSignal) => void): () => void;
  subscribe?(listener: (signal: ThreatSignal) => void): () => void;
}

export interface CreateReflexRuntimeOptions {
  /** Connected raw game backend (Mineflayer / HeadlessMC / fake). */
  readonly backend?: unknown;
  /** Session backend adapter; its raw backend/host are used when not passed directly. */
  readonly adapter?: SessionBackendAdapter | null;
  /** Session tool host; used for eat/respawn/equip actions. */
  readonly host?: SessionToolHost | null;
  /** NavigationService (or structural fake) for goto/flee/stop. */
  readonly navigation?: ReflexNavigationServiceLike | null;
  readonly clock: ClockPort;
  readonly ids?: IdPort;
  readonly logger?: LoggerPort;
  readonly identity?: SessionIdentity;
  /** Protocol perception bridge (or any source exposing `subscribeThreats`). */
  readonly threatSource?: ReflexThreatSourceLike | null;
  /** Explicit combat port; `null` disables combat, `undefined` builds the minimal port. */
  readonly combat?: ReflexCombatPort | null;
  /** Optional overrides of individual action ports (tests / custom wiring). */
  readonly actions?: Partial<ReflexActionPort>;
  /** Optional overrides of individual state ports (tests / custom wiring). */
  readonly state?: Partial<ReflexStatePort>;
  /** Optional overrides of individual navigation ports. */
  readonly navigationPort?: ReflexNavigationPort;
  /** Optional hazards port override; `null` disables hazard sensing. */
  readonly hazards?: ReflexHazardSensePort | null;
  /** Optional interrupt port overrides. */
  readonly interrupts?: Partial<ReflexInterruptPort>;
  /** Optional event port overrides. */
  readonly events?: Partial<ReflexEventPort>;
  /** Timer scheduler override (default: unref'ed `setInterval`/`setTimeout`). */
  readonly scheduler?: ReflexRuntimeTimerScheduler;
  readonly policy?: Partial<ReflexPolicyOptions>;
  readonly config?: Partial<ReflexConfig>;
  /** Periodic cycle interval in ms (default 1000, minimum 1). */
  readonly runIntervalMs?: number;
  /** Include night safety in periodic cycles (default true unless `isBusy` returns true). */
  readonly includeNightSafety?: boolean;
  /**
   * Optional predicate indicating explicit agent work is active (e.g. mutating
   * tool call or building pass). While true, medium-urgency ambient shelter
   * (`includeNightSafety`) yields so background cover-seeking does not hijack
   * active work, while critical survival reflexes (vitals, hazard escape,
   * self-defense, emergency auto-eat) remain active.
   */
  readonly isBusy?: () => boolean;
  /** Pass `reflexOnly` to `engine.runCycle` (default true: reflex policy only). */
  readonly reflexOnly?: boolean;
  /** Injectable wait used by the minimal combat loop (tests / virtual clocks). */
  readonly wait?: (milliseconds: number) => Promise<void>;
  /** Optional sink for recorded reflex events. */
  readonly onEvent?: (event: ReflexEventRecord) => void;
}

export interface ReflexRuntimeSnapshot extends ReflexSnapshot {
  readonly running: boolean;
  readonly disposed: boolean;
  readonly cycles: number;
  readonly errors: number;
  readonly stateErrors: number;
  readonly events: number;
  readonly adoptedTasks: number;
  readonly lastCycleAt: number | null;
  readonly lastError: string | null;
}

export interface ReflexRuntimeServices {
  readonly engine: ReflexEngine;
  readonly scheduler: ReflexRuntimeTimerScheduler;
  readonly combat: ReflexCombatPort | null;
  readonly navigation: ReflexNavigationPort;
  readonly state: ReflexStatePort;
  readonly actions: ReflexActionPort;
  readonly threats: ReflexThreatFeedPort | null;
  /** Subscribe threats, register the periodic cycle and kick a state refresh. */
  start(): boolean;
  /** Cancel the periodic cycle, pending one-shots and the engine subscription. */
  stop(): boolean;
  /** Idempotent permanent teardown. */
  dispose(): void;
  isRunning(): boolean;
  isDisposed(): boolean;
  snapshot(): ReflexRuntimeSnapshot;
  /** Refresh cached state/inventory then run one engine cycle. */
  runCycleNow(options?: ReflexCycleOptions): Promise<ReflexDecision>;
  /** Refresh cached state/inventory (false when the state is unavailable). */
  refreshState(): Promise<boolean>;
  /** Cancel any background navigation task started by the reflex runtime. */
  cancelActiveTask(reason?: string): Promise<boolean>;
}

/* -------------------------------------------------------------------------- */
/* Guards and small helpers                                                   */
/* -------------------------------------------------------------------------- */

type UnknownFn = (...args: unknown[]) => unknown;

function comparableId(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asUnknownArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value)) return null;
  return value as readonly unknown[];
}

function asFunction(value: unknown): UnknownFn | null {
  return typeof value === 'function' ? (value as UnknownFn) : null;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return isRecord(value) && typeof value['then'] === 'function';
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readVec3(value: unknown): ReflexVec3 | null {
  if (!isRecord(value)) return null;
  const x = finiteNumber(value['x']);
  const y = finiteNumber(value['y']);
  const z = finiteNumber(value['z']);
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

function positiveInt(value: number | undefined, fallback: number, minimum = 1): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < minimum ? fallback : floored;
}

function reasonOf(error: unknown): string {
  if (isRecord(error)) {
    const details = isRecord(error['details']) ? error['details'] : null;
    const detailReason = details !== null ? details['reason'] : undefined;
    if (typeof detailReason === 'string' && detailReason !== '') return detailReason;
    const reason = error['reason'];
    if (typeof reason === 'string' && reason !== '') return reason;
    const code = error['code'];
    if (typeof code === 'string' && code !== '') return code;
  }
  if (error instanceof Error && error.message !== '') return error.message;
  if (typeof error === 'string' && error !== '') return error;
  return 'UNKNOWN_ERROR';
}

function failureReasonOf(value: Record<string, unknown>, fallback: string): string {
  const reason = value['reason'];
  if (typeof reason === 'string' && reason !== '') return reason;
  const nested = isRecord(value['error']) ? value['error'] : null;
  if (nested !== null) {
    const nestedReason = nested['reason'];
    if (typeof nestedReason === 'string' && nestedReason !== '') return nestedReason;
  }
  const details = isRecord(value['details']) ? value['details'] : null;
  if (details !== null) {
    const detailReason = details['reason'];
    if (typeof detailReason === 'string' && detailReason !== '') return detailReason;
  }
  const message = value['message'];
  if (typeof message === 'string' && message !== '') return message;
  return fallback;
}

function noneDecision(reason: string): ReflexDecision {
  return { action: 'none', reason, priority: 0, urgency: 'low' };
}

function extractEntityRows(value: unknown): readonly unknown[] | null {
  const direct = asUnknownArray(value);
  if (direct !== null) return direct;
  if (!isRecord(value)) return null;
  const nearby = value['nearbyEntities'];
  const nearbyArray = asUnknownArray(nearby);
  if (nearbyArray !== null) return nearbyArray;
  if (isRecord(nearby)) {
    const nested = asUnknownArray(nearby['entities']);
    if (nested !== null) return nested;
  }
  const entities = value['entities'];
  const entitiesArray = asUnknownArray(entities);
  if (entitiesArray !== null) return entitiesArray;
  if (isRecord(entities)) {
    const nested = asUnknownArray(entities['entities']);
    if (nested !== null) return nested;
  }
  if (isRecord(value['result'])) return extractEntityRows(value['result']);
  if (isRecord(value['data'])) return extractEntityRows(value['data']);
  return null;
}

function unwrapState(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const hasFlatState = ['health', 'food', 'oxygen', 'position', 'inWorld', 'dead']
    .some((key) => key in value);
  if (!hasFlatState && isRecord(value['state'])) return value['state'];
  return value;
}

function normalizeEatResult(value: unknown, request: ReflexEatRequest): ReflexEatResult {
  if (!isRecord(value)) {
    return {
      ok: false,
      item: request.item,
      error: { reason: value === undefined || value === null ? 'NO_RESULT' : 'INVALID_RESULT' },
    };
  }
  const okFlag = value['ok'];
  const used = value['used'] === true || value['ate'] === true
    || value['consumed'] === true || value['eaten'] === true;
  const ok = okFlag === true || (okFlag === undefined && used);
  const itemBefore = isRecord(value['itemBefore']) ? value['itemBefore'] : null;
  const itemAfter = isRecord(value['itemAfter']) ? value['itemAfter'] : null;
  const rawItem = typeof value['item'] === 'string' && value['item'] !== ''
    ? value['item']
    : (itemBefore !== null && typeof itemBefore['name'] === 'string' && itemBefore['name'] !== ''
      ? itemBefore['name']
      : (itemAfter !== null && typeof itemAfter['name'] === 'string' && itemAfter['name'] !== ''
        ? itemAfter['name']
        : request.item));
  const state = isRecord(value['state']) ? value['state'] : null;
  const foodAfter = finiteNumber(value['foodAfter'])
    ?? (state !== null ? finiteNumber(state['food']) : null);
  if (ok) {
    return {
      ok: true,
      item: rawItem,
      ...(foodAfter !== null ? { foodAfter } : {}),
    };
  }
  const reason = failureReasonOf(value, 'EAT_FAILED');
  return { ok: false, item: rawItem, reason, error: { reason } };
}

function normalizeActionAck(value: unknown, action: string): unknown {
  if (value === undefined || value === null) {
    return { ok: false, error: { reason: 'NO_RESULT' } };
  }
  if (!isRecord(value)) return { ok: true, action, result: value };
  if (value['ok'] === false) {
    return { ok: false, error: { reason: failureReasonOf(value, 'ACTION_FAILED') } };
  }
  if (value['ok'] === true) return value;
  const confirmed = value['action'] === action || value[`${action}ed`] === true;
  if (confirmed) return { ...value, ok: true };
  return { ok: false, error: { reason: 'UNCONFIRMED' } };
}

function normalizeNavigationResult(value: unknown): ReflexNavigationResult {
  if (!isRecord(value)) {
    return {
      ok: false,
      error: { reason: value === undefined || value === null ? 'NAVIGATION_NO_RESULT' : 'NAVIGATION_INVALID_RESULT' },
    };
  }
  const errorRecord = isRecord(value['error']) ? value['error'] : null;
  const errorReason = errorRecord !== null ? failureReasonOf(errorRecord, 'NAVIGATION_FAILED') : null;
  const okFlag = value['ok'];
  const ok = okFlag === true ? true : (okFlag === false ? false : errorRecord === null);
  const taskId = value['taskId'];
  const state = value['state'];
  if (ok) {
    return {
      ok: true,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(state !== undefined ? { state } : {}),
    };
  }
  const reason = errorReason ?? 'NAVIGATION_FAILED';
  return {
    ok: false,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(state !== undefined ? { state } : {}),
    error: { reason, details: { reason } },
  };
}

function defaultTimerScheduler(): ReflexRuntimeTimerScheduler {
  return {
    every(intervalMs: number, callback: () => void): () => void {
      const timer = setInterval(callback, intervalMs);
      timer.unref();
      return (): void => {
        clearInterval(timer);
      };
    },
    setTimeout(delayMs: number, callback: () => void): () => void {
      const timer = setTimeout(callback, delayMs);
      timer.unref();
      return (): void => {
        clearTimeout(timer);
      };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

export function createReflexRuntimeServices(options: CreateReflexRuntimeOptions): ReflexRuntimeServices {
  const clock = options.clock;
  const logger = options.logger;
  const timerScheduler: ReflexRuntimeTimerScheduler = options.scheduler ?? defaultTimerScheduler();
  const runIntervalMs = positiveInt(options.runIntervalMs, DEFAULT_REFLEX_RUN_INTERVAL_MS, 1);
  const raw: Record<string, unknown> | null = isRecord(options.backend)
    ? options.backend
    : (options.adapter !== undefined && options.adapter !== null && isRecord(options.adapter.backend)
      ? options.adapter.backend
      : null);
  const host: SessionToolHost | null = options.host ?? options.adapter?.host ?? null;
  const navigationService: ReflexNavigationServiceLike | null = options.navigation ?? null;
  const ctx: ActionContext | null = options.identity !== undefined ? { identity: options.identity } : null;

  const stateCache: { has: boolean; value: unknown } = { has: false, value: null };
  const inventoryCache: { has: boolean; value: unknown } = { has: false, value: null };

  let running = false;
  let disposed = false;
  let rawStateIsAsync = false;
  let cancelInterval: (() => void) | null = null;
  let cycleInFlight: Promise<ReflexDecision> | null = null;
  let cycles = 0;
  let errors = 0;
  let stateErrors = 0;
  let lastCycleAt: number | null = null;
  let lastError: string | null = null;
  let eventCount = 0;
  let adoptedTaskCount = 0;
  const pendingScheduled = new Set<() => void>();

  function safeDebug(message: string, extra?: unknown): void {
    try {
      logger?.debug(message, extra);
    } catch {
      // Logging must never break reflex ticks or lifecycle.
    }
  }

  function safeWarn(message: string, extra?: unknown): void {
    try {
      logger?.warn(message, extra);
    } catch {
      // Logging must never break reflex ticks or lifecycle.
    }
  }

  /* ------------------------------ state / world --------------------------- */

  async function readDefaultState(): Promise<unknown> {
    if (raw !== null) {
      const stateFn = asFunction(raw['state']);
      if (stateFn !== null) return await stateFn.call(raw);
    }
    if (host !== null && ctx !== null) {
      return await host.observe({ action: 'state' }, ctx);
    }
    return null;
  }

  async function readDefaultInventory(): Promise<unknown> {
    if (raw !== null) {
      const inventoryFn = asFunction(raw['inventory']);
      if (inventoryFn !== null) return await inventoryFn.call(raw);
    }
    if (host !== null && ctx !== null) {
      return await host.inventory({ action: 'summary' }, ctx);
    }
    return null;
  }

  async function readDefaultEntities(radius: number): Promise<readonly unknown[]> {
    if (raw !== null) {
      const observeFn = asFunction(raw['observe']);
      if (observeFn !== null) {
        try {
          const result: unknown = await observeFn.call(raw, {
            includeBlocks: false,
            includeInventory: false,
            includeEntities: true,
            entityRadius: radius,
            chatLimit: 0,
          });
          const rows = extractEntityRows(result);
          if (rows !== null) return rows;
        } catch (error: unknown) {
          safeDebug('reflex-runtime: entity observation failed', { error: reasonOf(error) });
        }
      }
      const entitiesFn = asFunction(raw['entities']);
      if (entitiesFn !== null) {
        try {
          const result: unknown = await entitiesFn.call(raw, { radius });
          const rows = extractEntityRows(result);
          if (rows !== null) return rows;
        } catch (error: unknown) {
          safeDebug('reflex-runtime: entities() failed', { error: reasonOf(error) });
        }
      }
    }
    return [];
  }

  async function readDefaultBlocksAt(positions: readonly ReflexVec3[]): Promise<unknown> {
    if (raw === null) return null;
    const blocksAt = asFunction(raw['blocksAt']);
    if (blocksAt === null) return null;
    try {
      return await blocksAt.call(raw, { positions });
    } catch (error: unknown) {
      safeDebug('reflex-runtime: blocksAt failed', { error: reasonOf(error) });
      return null;
    }
  }

  function readStateSync(): unknown {
    if (stateCache.has) return stateCache.value;
    if (raw === null || rawStateIsAsync) return null;
    const stateFn = asFunction(raw['state']);
    if (stateFn === null) return null;
    try {
      const value: unknown = stateFn.call(raw);
      if (isPromiseLike(value)) {
        rawStateIsAsync = true;
        void value.then(
          (resolved: unknown): void => {
            if (disposed) return;
            const unwrapped = unwrapState(resolved);
            if (unwrapped !== null && unwrapped !== undefined) {
              stateCache.value = unwrapped;
              stateCache.has = true;
            }
          },
          (error: unknown): void => {
            safeDebug('reflex-runtime: async state read failed', { error: reasonOf(error) });
          },
        );
        return null;
      }
      if (value !== null && value !== undefined) {
        stateCache.value = unwrapState(value);
        stateCache.has = true;
        return stateCache.value;
      }
    } catch (error: unknown) {
      safeDebug('reflex-runtime: sync state read failed', { error: reasonOf(error) });
    }
    return null;
  }

  function readPosition(): ReflexVec3 | null {
    if (!stateCache.has) return null;
    return normalizeReflexState(stateCache.value).position;
  }

  function readHealth(): number | null {
    if (!stateCache.has) return null;
    return normalizeReflexState(stateCache.value).health;
  }

  async function refreshInventoryCache(): Promise<void> {
    if (options.state?.readInventory !== undefined) return;
    try {
      const value = await readDefaultInventory();
      if (value === null || value === undefined) {
        inventoryCache.has = false;
        inventoryCache.value = null;
        return;
      }
      inventoryCache.value = value;
      inventoryCache.has = true;
    } catch (error: unknown) {
      inventoryCache.has = false;
      inventoryCache.value = null;
      safeDebug('reflex-runtime: inventory refresh failed', { error: reasonOf(error) });
    }
  }

  async function refreshStateCache(): Promise<boolean> {
    if (options.state?.readState !== undefined) return true;
    try {
      let value = await readDefaultState();
      if ((value === null || value === undefined) && raw !== null && host !== null && ctx !== null) {
        value = await host.observe({ action: 'state' }, ctx);
      }
      if (value === null || value === undefined) {
        stateCache.has = false;
        stateCache.value = null;
        await refreshInventoryCache();
        return false;
      }
      stateCache.value = unwrapState(value);
      stateCache.has = true;
      await refreshInventoryCache();
      return true;
    } catch (error: unknown) {
      stateErrors += 1;
      lastError = reasonOf(error);
      stateCache.has = false;
      stateCache.value = null;
      safeDebug('reflex-runtime: state refresh failed', { error: lastError });
      await refreshInventoryCache();
      return false;
    }
  }

  const defaultStatePort: ReflexStatePort = {
    readState: (): unknown => readStateSync(),
    readInventory: (): unknown => (inventoryCache.has ? inventoryCache.value : null),
    readEntities: async (radius: number): Promise<readonly unknown[]> => await readDefaultEntities(radius),
    readBlocksAt: async (positions: readonly ReflexVec3[]): Promise<unknown> => await readDefaultBlocksAt(positions),
  };
  const statePort: ReflexStatePort = { ...defaultStatePort, ...options.state };

  /* -------------------------------- actions ------------------------------- */

  async function rawEat(request: ReflexEatRequest): Promise<ReflexEatResult | null> {
    if (raw === null) return null;
    const interact = asFunction(raw['interact']);
    if (interact === null) return null;
    if (request.item !== null) {
      const equip = asFunction(raw['equip']);
      if (equip === null) {
        return { ok: false, item: request.item, error: { reason: 'UNSUPPORTED' } };
      }
      try {
        const equipResult: unknown = await equip.call(raw, { item: request.item, destination: 'hand' });
        if (isRecord(equipResult) && equipResult['ok'] === false) {
          return {
            ok: false,
            item: request.item,
            error: { reason: failureReasonOf(equipResult, 'EQUIP_FAILED') },
          };
        }
      } catch (error: unknown) {
        return { ok: false, item: request.item, error: { reason: reasonOf(error) } };
      }
    }
    try {
      const result: unknown = await interact.call(raw, { action: 'use_item', holdTicks: 38, offhand: false });
      return normalizeEatResult(result, request);
    } catch (error: unknown) {
      return { ok: false, item: request.item, error: { reason: reasonOf(error) } };
    }
  }

  async function defaultEat(request: ReflexEatRequest): Promise<ReflexEatResult> {
    if (host !== null && ctx !== null) {
      try {
        const args: HostInventoryArgs = {
          action: 'eat',
          ...(request.item !== null ? { item: request.item } : {}),
        };
        const result: unknown = await host.inventory(args, ctx);
        return normalizeEatResult(result, request);
      } catch (error: unknown) {
        const fallback = await rawEat(request);
        if (fallback !== null) return fallback;
        return { ok: false, item: request.item, error: { reason: reasonOf(error) } };
      }
    }
    const fallback = await rawEat(request);
    if (fallback !== null) return fallback;
    return { ok: false, item: request.item, error: { reason: 'UNSUPPORTED' } };
  }

  async function defaultRespawn(): Promise<unknown> {
    if (raw !== null) {
      const interact = asFunction(raw['interact']);
      if (interact !== null) {
        try {
          return normalizeActionAck(await interact.call(raw, { action: 'respawn' }), 'respawn');
        } catch (error: unknown) {
          return { ok: false, error: { reason: reasonOf(error) } };
        }
      }
      const respawn = asFunction(raw['respawn']);
      if (respawn !== null) {
        try {
          return normalizeActionAck(await respawn.call(raw), 'respawn');
        } catch (error: unknown) {
          return { ok: false, error: { reason: reasonOf(error) } };
        }
      }
    }
    return { ok: false, error: { reason: 'UNSUPPORTED' } };
  }

  const defaultActions: ReflexActionPort = {
    eat: defaultEat,
    respawn: defaultRespawn,
  };
  const actions: ReflexActionPort = {
    ...defaultActions,
    ...options.actions,
    ...(options.actions?.sleep !== undefined ? { sleep: options.actions.sleep } : {}),
  };

  /* ------------------------------ navigation ------------------------------ */

  async function gotoPosition(input: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly range: number;
    readonly timeoutMs: number;
    readonly allowBreak: boolean;
    readonly allowPlace: boolean;
    readonly allowWater?: boolean;
    readonly avoidHostileMobs?: boolean;
    readonly background: boolean;
    readonly emergencyEscape?: boolean;
    readonly progressive?: boolean;
    readonly progressiveStep?: number;
    readonly progressiveThreshold?: number;
  }): Promise<ReflexNavigationResult> {
    const nav = navigationService;
    if (nav === null || typeof nav.goto !== 'function') {
      return { ok: false, error: { reason: 'NAVIGATION_UNAVAILABLE' } };
    }
    if (ctx === null) return { ok: false, error: { reason: 'NO_IDENTITY' } };
    const args: GotoArgs = {
      target: { kind: 'position', x: input.x, y: input.y, z: input.z },
      range: input.range,
      timeoutMs: input.timeoutMs,
      allowBreak: input.allowBreak,
      allowPlace: input.allowPlace,
      ...(input.allowWater !== undefined ? { allowWater: input.allowWater } : {}),
      ...(input.avoidHostileMobs !== undefined ? { avoidHostileMobs: input.avoidHostileMobs } : {}),
      background: input.background,
      ...(input.emergencyEscape !== undefined ? { emergencyEscape: input.emergencyEscape } : {}),
      ...(input.progressive !== undefined ? { progressive: input.progressive } : {}),
      ...(input.progressiveStep !== undefined ? { progressiveStep: input.progressiveStep } : {}),
      ...(input.progressiveThreshold !== undefined ? { progressiveThreshold: input.progressiveThreshold } : {}),
    };
    try {
      const result: unknown = await nav.goto(args, ctx);
      return normalizeNavigationResult(result);
    } catch (error: unknown) {
      return { ok: false, error: { reason: reasonOf(error) } };
    }
  }

  async function defaultGoto(request: ReflexGotoRequest): Promise<ReflexNavigationResult> {
    const y = request.y ?? readPosition()?.y ?? null;
    if (y === null) return { ok: false, error: { reason: 'NO_POSITION' } };
    return await gotoPosition({
      x: request.x,
      y,
      z: request.z,
      range: request.range,
      timeoutMs: request.timeoutMs,
      allowBreak: request.allowBreak,
      allowPlace: request.allowPlace,
      background: false,
      ...(request.progressive !== undefined ? { progressive: request.progressive } : {}),
      ...(request.progressiveStep !== undefined ? { progressiveStep: request.progressiveStep } : {}),
      ...(request.progressiveThreshold !== undefined ? { progressiveThreshold: request.progressiveThreshold } : {}),
    });
  }

  async function defaultNavAction(request: ReflexNavActionRequest): Promise<ReflexNavigationResult> {
    if (request.action !== 'flee') {
      return { ok: false, error: { reason: 'UNSUPPORTED' } };
    }
    const current = readPosition();
    if (current === null) return { ok: false, error: { reason: 'NO_POSITION' } };
    const distance = Number.isFinite(request.distance) && request.distance > 0 ? request.distance : 8;
    let dx = current.x - request.x;
    let dz = current.z - request.z;
    let length = Math.hypot(dx, dz);
    if (length < 0.001) {
      dx = 1;
      dz = 0;
      length = 1;
    }
    const desired = Math.max(distance, length + 4);
    const targetX = request.x + (dx / length) * desired;
    const targetZ = request.z + (dz / length) * desired;
    return await gotoPosition({
      x: targetX,
      y: current.y,
      z: targetZ,
      range: 1,
      timeoutMs: request.timeoutMs,
      allowBreak: request.allowBreak,
      allowPlace: request.allowPlace,
      background: true,
    });
  }

  async function defaultMove(request: ReflexMoveRequest): Promise<ReflexMoveResult> {
    if (raw === null) return { ok: false, reason: 'UNSUPPORTED' };
    const moveFn = asFunction(raw['move']);
    if (moveFn === null) return { ok: false, reason: 'UNSUPPORTED' };
    const args: Record<string, unknown> = {};
    if (request.forward !== undefined) args['forward'] = request.forward;
    if (request.sprint !== undefined) args['sprint'] = request.sprint;
    if (request.jump !== undefined) args['jump'] = request.jump;
    if (request.durationMs !== undefined) args['durationMs'] = request.durationMs;
    if (request.ticks !== undefined) args['ticks'] = request.ticks;
    if (request.allowWater !== undefined) args['allowWater'] = request.allowWater;
    if (request.yaw !== undefined) args['yaw'] = request.yaw;
    if (request.pitch !== undefined) args['pitch'] = request.pitch;
    if (request.emergencyEscape !== undefined) args['emergencyEscape'] = request.emergencyEscape;
    if (ctx !== null) {
      if (ctx.signal !== undefined) args['signal'] = ctx.signal;
      if (ctx.deadlineMs !== undefined) args['deadlineMs'] = ctx.deadlineMs;
      if (ctx.traceId !== undefined) args['traceId'] = ctx.traceId;
    }
    try {
      const result: unknown = await moveFn.call(raw, args);
      if (!isRecord(result)) {
        if (result === false) return { ok: false, reason: 'MOVE_FAILED' };
        return { ok: true };
      }
      const ok = result['ok'] !== false;
      const reason = result['reason'];
      const state = result['state'];
      return {
        ok,
        ...(typeof reason === 'string' ? { reason } : {}),
        ...(state !== undefined ? { state } : {}),
      };
    } catch (error: unknown) {
      return { ok: false, reason: reasonOf(error) };
    }
  }

  async function defaultStop(request: { readonly taskId?: unknown; readonly cancelReason: string }): Promise<unknown> {
    if (navigationService !== null && typeof navigationService.stop === 'function') {
      try {
        const taskId = typeof request.taskId === 'string' ? request.taskId : undefined;
        const result: unknown = await navigationService.stop(taskId, request.cancelReason);
        return result ?? { ok: true };
      } catch (error: unknown) {
        return { ok: false, error: { reason: reasonOf(error) } };
      }
    }
    if (raw !== null) {
      const stopFn = asFunction(raw['stop']);
      if (stopFn !== null) {
        try {
          return await stopFn.call(raw, { reason: request.cancelReason });
        } catch (error: unknown) {
          return { ok: false, error: { reason: reasonOf(error) } };
        }
      }
    }
    return { ok: false, error: { reason: 'UNSUPPORTED' } };
  }

  const defaultNavigationPort: ReflexNavigationPort = {
    goto: defaultGoto,
    navAction: defaultNavAction,
    move: defaultMove,
    stop: defaultStop,
    ...(navigationService !== null && typeof (navigationService as { isRecentlyStopped?: unknown }).isRecentlyStopped === 'function'
      ? { isRecentlyStopped: (windowMs?: number): boolean => (navigationService as { isRecentlyStopped: (w?: number) => boolean }).isRecentlyStopped(windowMs) }
      : {}),
  };
  const navigationPort: ReflexNavigationPort = { ...defaultNavigationPort, ...options.navigationPort };

  /* ------------------------------- hazards -------------------------------- */

  function buildRawHazards(): ReflexHazardSensePort | null {
    if (raw === null) return null;
    const nearFn = asFunction(raw['findHazardNear']);
    const fieldFn = asFunction(raw['findHazardFieldNear']);
    if (nearFn === null && fieldFn === null) return null;
    return {
      findHazardNear(position: ReflexVec3): unknown {
        if (nearFn === null) return null;
        try {
          return nearFn.call(raw, position);
        } catch (error: unknown) {
          safeDebug('reflex-runtime: findHazardNear failed', { error: reasonOf(error) });
          return null;
        }
      },
      findHazardFieldNear(position: ReflexVec3, radius: number): unknown {
        if (fieldFn === null) return null;
        try {
          return fieldFn.call(raw, position, radius);
        } catch (error: unknown) {
          safeDebug('reflex-runtime: findHazardFieldNear failed', { error: reasonOf(error) });
          return null;
        }
      },
    };
  }

  const hazards: ReflexHazardSensePort | undefined = options.hazards !== undefined
    ? options.hazards ?? undefined
    : buildRawHazards() ?? undefined;

  /* -------------------------------- combat -------------------------------- */

  function defaultWait(milliseconds: number): Promise<void> {
    if (milliseconds <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout((): void => {
        resolve();
      }, milliseconds);
      timer.unref();
    });
  }

  const wait = options.wait ?? defaultWait;

  async function equipWeapon(
    weapon: string,
    destination: 'hand' | 'offhand' | 'head' | 'torso' | 'legs' | 'feet' = 'hand',
  ): Promise<boolean> {
    if (host !== null && ctx !== null) {
      try {
        await host.inventory({ action: 'equip', item: weapon, destination }, ctx);
        return true;
      } catch (error: unknown) {
        safeDebug('reflex-runtime: host equip failed', { error: reasonOf(error) });
      }
    }
    if (raw !== null) {
      const equipFn = asFunction(raw['equip']);
      if (equipFn !== null) {
        try {
          const result: unknown = await equipFn.call(raw, { item: weapon, destination });
          return !(isRecord(result) && result['ok'] === false);
        } catch (error: unknown) {
          safeDebug('reflex-runtime: raw equip failed', { error: reasonOf(error) });
        }
      }
    }
    return false;
  }

  function entityPosition(rows: readonly unknown[], request: ReflexCombatRequest): ReflexVec3 | null {
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const id = row['id'] ?? row['entityId'];
      const idText = comparableId(id);
      const requestIdText = comparableId(request.entityId);
      const idMatches = idText !== '' && idText === requestIdText;
      const name = typeof row['name'] === 'string'
        ? row['name']
        : (typeof row['type'] === 'string' ? row['type'] : null);
      const nameMatches = name !== null && name === request.targetName;
      if (!idMatches && !nameMatches) continue;
      const position = readVec3(row['position']) ?? readVec3(row['location']) ?? readVec3(row);
      if (position !== null) return position;
    }
    return null;
  }

  async function minimalEngage(request: ReflexCombatRequest): Promise<ReflexCombatResult> {
    const interact = raw !== null ? asFunction(raw['interact']) : null;
    if (interact === null || raw === null) {
      return {
        ok: false,
        hits: 0,
        killed: false,
        fled: false,
        strategy: 'melee',
        abortReason: 'COMBAT_PORT_UNAVAILABLE',
        error: { reason: 'COMBAT_PORT_UNAVAILABLE' },
      };
    }
    const maxHits = Number.isFinite(request.maxHits) && request.maxHits > 0
      ? Math.floor(request.maxHits)
      : 1;
    const timeoutMs = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
      ? request.timeoutMs
      : 10_000;
    const deadline = clock.nowMs() + timeoutMs;
    let hits = 0;

    try {
      const inventory = inventoryCache.has ? inventoryCache.value : await readDefaultInventory();
      const readiness = evaluateCombatReadiness(inventory);
      if (readiness.bestWeapon !== null) await equipWeapon(readiness.bestWeapon);
    } catch (error: unknown) {
      safeDebug('reflex-runtime: combat equip failed', { error: reasonOf(error) });
    }

    const entityRows = statePort.readEntities !== undefined
      ? await statePort.readEntities(DEFAULT_REFLEX_ENTITY_RADIUS)
      : [];
    const targetPos: ReflexVec3 | null = entityPosition(asUnknownArray(entityRows) ?? [], request);
    const selfPos = readPosition();
    if (targetPos !== null && selfPos !== null && navigationService !== null && ctx !== null) {
      const distance = Math.hypot(
        selfPos.x - targetPos.x,
        selfPos.y - targetPos.y,
        selfPos.z - targetPos.z,
      );
      if (distance > 3.5) {
        const approach = await gotoPosition({
          x: targetPos.x,
          y: targetPos.y,
          z: targetPos.z,
          range: 2.5,
          timeoutMs: Math.max(1000, Math.min(4000, deadline - clock.nowMs())),
          allowBreak: false,
          allowPlace: false,
          background: false,
          emergencyEscape: true,
        });
        if (approach.ok === false) {
          const reason = approach.error?.reason;
          const abortReason = typeof reason === 'string' && reason !== '' ? reason : 'TARGET_UNREACHABLE';
          return {
            ok: false,
            hits: 0,
            killed: false,
            fled: false,
            strategy: 'melee',
            abortReason,
            error: { reason: abortReason },
          };
        }
      }
    }

    while (hits < maxHits) {
      if (disposed) {
        return {
          ok: false,
          hits,
          killed: false,
          fled: false,
          strategy: 'melee',
          abortReason: 'DISPOSED',
          error: { reason: 'DISPOSED' },
        };
      }
      if (clock.nowMs() >= deadline) {
        return {
          ok: false,
          hits,
          killed: false,
          fled: false,
          strategy: 'melee',
          abortReason: 'COMBAT_TIMEOUT',
          error: { reason: 'COMBAT_TIMEOUT' },
        };
      }
      const health = readHealth();
      if (health !== null && health <= request.dangerHealth) {
        const freshSelfPos = readPosition() ?? selfPos;
        let freshTargetPos = targetPos;
        if (statePort.readEntities !== undefined) {
          try {
            const latestEntities = await statePort.readEntities(DEFAULT_REFLEX_ENTITY_RADIUS);
            const resolved = entityPosition(asUnknownArray(latestEntities) ?? [], request);
            if (resolved !== null) freshTargetPos = resolved;
          } catch (error: unknown) {
            safeDebug('reflex-runtime: flee entity refresh failed', { error: reasonOf(error) });
          }
        }
        if (freshTargetPos !== null && freshSelfPos !== null && navigationService !== null) {
          let dx = freshSelfPos.x - freshTargetPos.x;
          let dz = freshSelfPos.z - freshTargetPos.z;
          let length = Math.hypot(dx, dz);
          if (length < 0.001) {
            dx = 1;
            dz = 0;
            length = 1;
          }
          const fleeTarget = {
            x: freshTargetPos.x + (dx / length) * 12,
            y: freshSelfPos.y,
            z: freshTargetPos.z + (dz / length) * 12,
          };
          const fledResult = await gotoPosition({
            x: fleeTarget.x,
            y: fleeTarget.y,
            z: fleeTarget.z,
            range: 1,
            timeoutMs: 5000,
            allowBreak: false,
            allowPlace: false,
            background: true,
            emergencyEscape: true,
          });
          if (fledResult.ok === true) {
            return {
              ok: false,
              hits,
              killed: false,
              fled: true,
              strategy: 'melee',
              abortReason: 'DANGER_LOW_HEALTH',
              error: { reason: 'DANGER_LOW_HEALTH' },
            };
          }
        }
        return {
          ok: false,
          hits,
          killed: false,
          fled: false,
          strategy: 'melee',
          abortReason: 'DANGER_LOW_HEALTH',
          error: { reason: 'DANGER_LOW_HEALTH' },
        };
      }
      try {
        const attackArgs: Record<string, unknown> = {
          action: 'attack_entity',
          radius: 4.5,
          ...(request.entityId !== undefined && request.entityId !== null ? { entityId: request.entityId } : {}),
          ...(request.targetName !== '' ? { name: request.targetName } : {}),
        };
        const result: unknown = await interact.call(raw, attackArgs);
        if (isRecord(result) && result['ok'] === false) {
          const reason = failureReasonOf(result, 'ATTACK_FAILED');
          return {
            ok: false,
            hits,
            killed: false,
            fled: false,
            strategy: 'melee',
            abortReason: reason,
            error: { reason },
          };
        }
        hits += 1;
        if (isRecord(result) && result['entityStillPresent'] === false) {
          return {
            ok: true,
            hits,
            killed: true,
            fled: false,
            strategy: 'melee',
          };
        }
      } catch (error: unknown) {
        const reason = reasonOf(error);
        return {
          ok: false,
          hits,
          killed: false,
          fled: false,
          strategy: 'melee',
          abortReason: reason,
          error: { reason },
        };
      }
      if (hits < maxHits) {
        const remaining = deadline - clock.nowMs();
        if (remaining <= 0) {
          return {
            ok: false,
            hits,
            killed: false,
            fled: false,
            strategy: 'melee',
            abortReason: 'COMBAT_TIMEOUT',
            error: { reason: 'COMBAT_TIMEOUT' },
          };
        }
        await wait(Math.min(650, remaining));
      }
    }
    return hits > 0
      ? { ok: true, hits, killed: false, fled: false, strategy: 'melee' }
      : {
        ok: false,
        hits: 0,
        killed: false,
        fled: false,
        strategy: 'melee',
        abortReason: 'COMBAT_NO_HITS',
        error: { reason: 'COMBAT_NO_HITS' },
      };
  }

  function buildMinimalCombat(): ReflexCombatPort | null {
    if (raw === null) return null;
    const interactFn = asFunction(raw['interact']);
    if (interactFn === null) return null;
    const stateFn = asFunction(raw['state']);
    const observeFn = asFunction(raw['observe']);
    if (stateFn !== null && observeFn !== null) {
      const blocksAtFn = asFunction(raw['blocksAt']);
      const lookFn = asFunction(raw['look']);
      const moveFn = asFunction(raw['move']);
      const service = createCombatService({
        backend: {
          state: async (): Promise<CombatStateView> => {
            const value = await stateFn.call(raw);
            return isRecord(value) ? value : {};
          },
          observe: async (query) => {
            const value = await observeFn.call(raw, query);
            return isRecord(value) ? value : null;
          },
          ...(blocksAtFn !== null
            ? {
                blocksAt: async (query) => {
                  const value = await blocksAtFn.call(raw, query);
                  return isRecord(value) ? value : { blocks: null };
                },
              }
            : {}),
        },
        attack: {
          attackEntity: async (req) => {
            const value = await interactFn.call(raw, {
              action: 'attack_entity',
              radius: req.radius,
              ...(req.entityId !== undefined && req.entityId !== null ? { entityId: req.entityId } : {}),
            });
            return isRecord(value) ? value : {};
          },
          useOffhandItem: async (req) => await interactFn.call(raw, {
            action: 'use_item',
            offhand: true,
            holdTicks: req.holdTicks,
          }),
          ...(lookFn !== null
            ? { lookAt: async (req) => await lookFn.call(raw, req) }
            : {}),
          ...(moveFn !== null
            ? {
                move: async (req) => await moveFn.call(raw, {
                  forward: req.forward,
                  ticks: req.ticks,
                  ...(req.strafe !== undefined ? { strafe: req.strafe } : {}),
                  ...(req.jump !== undefined ? { jump: req.jump } : {}),
                  allowWater: req.allowWater ?? true,
                }),
              }
            : {}),
        },
        inventory: {
          snapshot: async () => (inventoryCache.has ? inventoryCache.value : await readDefaultInventory()),
          equip: async (req) => {
            const inv = inventoryCache.has ? inventoryCache.value : await readDefaultInventory();
            const readiness = evaluateCombatReadiness(inv);
            const item = req.item ?? (req.selector === 'shield' ? 'shield' : readiness.bestWeapon);
            if (item === null || item === '') return null;
            const ok = await equipWeapon(item, req.destination ?? 'hand');
            return ok ? { ok: true, item, destination: req.destination ?? 'hand' } : { ok: false, item };
          },
        },
        navigation: {
          flee: async (req) => {
            const res = await gotoPosition({
              x: req.x,
              y: req.y,
              z: req.z,
              range: 2,
              timeoutMs: Math.min(6000, req.timeoutMs || 5000),
              allowBreak: false,
              allowPlace: false,
              background: false,
              emergencyEscape: true,
            });
            if (req.waitMs > 0) await wait(Math.min(1200, req.waitMs));
            return { ok: res.ok };
          },
          goto: async (req) => {
            const res = await gotoPosition({
              x: req.x,
              y: req.y,
              z: req.z,
              range: req.range,
              timeoutMs: req.timeoutMs,
              allowBreak: req.allowBreak === true,
              allowPlace: req.allowPlace === true,
              allowWater: req.allowWater ?? true,
              ...(req.avoidHostileMobs !== undefined ? { avoidHostileMobs: req.avoidHostileMobs } : {}),
              background: false,
              emergencyEscape: true,
            });
            return {
              ok: res.ok,
              ...(res.taskId !== undefined ? { taskId: res.taskId } : {}),
              ...(res.error !== undefined && res.error !== null
                ? {
                    error: {
                      reason: typeof res.error.reason === 'string' ? res.error.reason : null,
                      ...(res.error.details !== undefined ? { details: res.error.details } : {}),
                    },
                  }
                : {}),
            };
          },
          ...(navigationService !== null && typeof navigationService.stop === 'function'
            ? {
                stop: async (req) => await navigationService.stop?.(
                  typeof req.taskId === 'string' ? req.taskId : undefined,
                  req.cancelReason,
                ),
              }
            : {}),
        },
        knowledge: defaultCombatKnowledge,
        damage: defaultCombatDamage,
        clock,
        sleep: wait,
      });
      return {
        engage: async (request: ReflexCombatRequest): Promise<ReflexCombatResult> => {
          const entityId = typeof request.entityId === 'string' || typeof request.entityId === 'number' || request.entityId === null
            ? request.entityId
            : undefined;
          const result = await service.engage({
            ...(entityId !== undefined ? { entityId } : {}),
            ...(request.targetName !== '' ? { name: request.targetName } : {}),
            kill: request.kill,
            maxHits: request.maxHits,
            timeoutMs: request.timeoutMs,
            autoEquip: request.autoEquip,
            useShield: request.useShield,
            autoFlee: request.autoFlee,
            dangerHealth: request.dangerHealth,
            allowTerrainModification: request.allowTerrainModification,
          }, { identity: options.identity ?? { serverKey: 'reflex', host: 'local', port: 25565, dimension: 'minecraft:overworld' } });
          return {
            ok: result.ok,
            hits: result.hits,
            killed: result.killed,
            fled: result.fled,
            strategy: result.strategy,
            ...(result.abortReason !== null ? { abortReason: result.abortReason } : {}),
            ...(result.abortReason !== null ? { error: { reason: result.abortReason } } : {}),
          };
        },
      };
    }
    return {
      engage: minimalEngage,
    };
  }

  const combat: ReflexCombatPort | null = options.combat !== undefined
    ? options.combat
    : buildMinimalCombat();

  /* ------------------------------- threats -------------------------------- */

  function buildThreatFeed(): ReflexThreatFeedPort | null {
    const source = options.threatSource ?? null;
    if (source === null) return null;
    const subscribeThreats = typeof source.subscribeThreats === 'function'
      ? source.subscribeThreats.bind(source)
      : null;
    if (subscribeThreats !== null) {
      return {
        subscribeThreats: (listener: (signal: ThreatSignal) => void): (() => void) => subscribeThreats(listener),
      };
    }
    const subscribe = typeof source.subscribe === 'function'
      ? source.subscribe.bind(source)
      : null;
    if (subscribe !== null) {
      return {
        subscribeThreats: (listener: (signal: ThreatSignal) => void): (() => void) => subscribe(listener),
      };
    }
    return null;
  }

  const threats: ReflexThreatFeedPort | null = buildThreatFeed();

  /* ------------------------- interrupts / events -------------------------- */

  let activeReflexTaskId: string | null = null;

  async function preempt(request: ReflexPreemptionRequest): Promise<void> {
    safeDebug('reflex-runtime: preempt requested', {
      reason: request.reason,
      priority: request.priority,
      preserveEscape: request.preserveEscape,
      preemptTasks: request.preemptTasks,
    });
    // Never cancel an active escape: only stop navigation when the engine
    // explicitly asks to preempt non-escape work.
    if (!request.preemptTasks) return;
    if (navigationService !== null && typeof navigationService.stop === 'function') {
      if (request.preserveEscape && typeof navigationService.status === 'function') {
        try {
          const activeStatus: unknown = navigationService.status();
          if (isRunningEscapeTask(activeStatus)) return;
        } catch (error: unknown) {
          safeDebug('reflex-runtime: preempt status check failed', { error: reasonOf(error) });
        }
      }
      try {
        await Promise.resolve(navigationService.stop(undefined, request.reason));
        activeReflexTaskId = null;
      } catch (error: unknown) {
        safeDebug('reflex-runtime: preempt navigation stop failed', { error: reasonOf(error) });
      }
    }
  }

  async function cancelActiveTask(reason = 'Preempted by explicit work'): Promise<boolean> {
    const taskId = activeReflexTaskId;
    if (taskId === null || navigationService === null || typeof navigationService.stop !== 'function') {
      return false;
    }
    activeReflexTaskId = null;
    try {
      const result: unknown = await navigationService.stop(taskId, reason);
      return isRecord(result) && result['stopped'] === true;
    } catch (error: unknown) {
      safeDebug('reflex-runtime: cancel active reflex task failed', { taskId, error: reasonOf(error) });
      return false;
    }
  }

  const defaultInterrupts: ReflexInterruptPort = {
    preempt,
    adoptTask(adoption): void {
      adoptedTaskCount += 1;
      if (typeof adoption.taskId === 'string' && adoption.taskId !== '') {
        activeReflexTaskId = adoption.taskId;
      }
      safeDebug('reflex-runtime: adopted task', { kind: adoption.kind, taskId: adoption.taskId });
    },
  };
  const interrupts: ReflexInterruptPort = { ...defaultInterrupts, ...options.interrupts };

  function recordEvent(event: ReflexEventRecord): void {
    eventCount += 1;
    if (options.onEvent !== undefined) {
      try {
        options.onEvent(event);
      } catch (error: unknown) {
        safeDebug('reflex-runtime: onEvent callback failed', { error: reasonOf(error) });
      }
    }
    safeDebug('reflex-runtime: event', { type: event.type, at: event.at, data: event.data });
  }

  const defaultEvents: ReflexEventPort = {
    record: recordEvent,
    emit(type: string, data: Readonly<Record<string, unknown>>): void {
      safeDebug('reflex-runtime: emit', { type, data });
    },
  };
  const events: ReflexEventPort = { ...defaultEvents, ...options.events };

  /* ------------------------------ scheduler ------------------------------- */

  function scheduleOnce(delayMs: number, callback: () => void): () => void {
    if (disposed) return (): void => undefined;
    let cancelled = false;
    let cancelRaw: (() => void) | null = null;

    function cancel(): void {
      if (cancelled) return;
      cancelled = true;
      pendingScheduled.delete(cancel);
      if (cancelRaw !== null) {
        try {
          cancelRaw();
        } catch (error: unknown) {
          safeDebug('reflex-runtime: scheduled cancel failed', { error: reasonOf(error) });
        }
      }
    }

    function wrapped(): void {
      if (cancelled || disposed) return;
      pendingScheduled.delete(cancel);
      try {
        callback();
      } catch (error: unknown) {
        safeDebug('reflex-runtime: scheduled callback failed', { error: reasonOf(error) });
      }
    }

    pendingScheduled.add(cancel);
    try {
      if (typeof timerScheduler.setTimeout === 'function') {
        cancelRaw = timerScheduler.setTimeout(Math.max(0, delayMs), wrapped);
      } else if (typeof timerScheduler.schedule === 'function') {
        cancelRaw = timerScheduler.schedule(Math.max(0, delayMs), wrapped);
      } else {
        const timer = setTimeout(wrapped, Math.max(0, delayMs));
        timer.unref();
        cancelRaw = (): void => {
          clearTimeout(timer);
        };
      }
    } catch (error: unknown) {
      pendingScheduled.delete(cancel);
      cancelled = true;
      safeDebug('reflex-runtime: schedule failed', { error: reasonOf(error) });
    }
    return cancel;
  }

  const schedulerPort: ReflexSchedulerPort = { schedule: scheduleOnce };

  /* --------------------------------- engine ------------------------------- */

  const deps: ReflexEngineDeps = {
    clock,
    ...(logger !== undefined ? { logger } : {}),
    state: statePort,
    actions,
    navigation: navigationPort,
    ...(hazards !== undefined ? { hazards } : {}),
    ...(combat !== null ? { combat } : {}),
    ...(threats !== null ? { threats } : {}),
    interrupts,
    events,
    scheduler: schedulerPort,
    ...(options.policy !== undefined ? { policy: options.policy } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
  };
  const engine = createReflexEngine(deps);
  engine.setMobWorkBusyProbe(() => options.isBusy?.() === true);

  /* ------------------------------- lifecycle ------------------------------ */

  async function executeCycle(cycleOptions?: ReflexCycleOptions): Promise<ReflexDecision> {
    try {
      const ready = await refreshStateCache();
      if (disposed) return noneDecision('disposed');
      if (!ready) return noneDecision('state_unavailable');
      const busy = options.isBusy?.() === true;
      const merged: ReflexCycleOptions = {
        reflexOnly: options.reflexOnly ?? true,
        suppressMobPreemption: busy,
        ...(cycleOptions ?? {}),
        includeNightSafety: cycleOptions?.includeNightSafety ?? (options.includeNightSafety !== false && !busy),
      };
      const decision = await engine.runCycle(merged);
      cycles += 1;
      lastCycleAt = clock.nowMs();
      return decision;
    } catch (error: unknown) {
      errors += 1;
      lastError = reasonOf(error);
      safeWarn('reflex-runtime: cycle failed', { error: lastError });
      return noneDecision('cycle_error');
    }
  }

  async function runCycleInternal(cycleOptions?: ReflexCycleOptions): Promise<ReflexDecision> {
    if (disposed) return noneDecision('disposed');
    if (cycleInFlight !== null) return await cycleInFlight;
    const task = executeCycle(cycleOptions);
    cycleInFlight = task;
    try {
      return await task;
    } finally {
      if (cycleInFlight === task) cycleInFlight = null;
    }
  }

  function onInterval(): void {
    if (!running || disposed || cycleInFlight !== null) return;
    void runCycleInternal().catch((error: unknown) => {
      errors += 1;
      lastError = reasonOf(error);
      safeWarn('reflex-runtime: periodic cycle failed', { error: lastError });
    });
  }

  function fallbackEvery(callback: () => void): () => void {
    const timer = setInterval(callback, runIntervalMs);
    timer.unref();
    return (): void => {
      clearInterval(timer);
    };
  }

  function start(): boolean {
    if (disposed) return false;
    if (running) return true;
    running = true;
    try {
      engine.start();
    } catch (error: unknown) {
      errors += 1;
      lastError = reasonOf(error);
      safeWarn('reflex-runtime: engine start failed', { error: lastError });
    }
    try {
      const everyFn = typeof timerScheduler.every === 'function'
        ? timerScheduler.every.bind(timerScheduler)
        : null;
      const cancel: unknown = everyFn !== null
        ? everyFn(runIntervalMs, onInterval)
        : fallbackEvery(onInterval);
      if (typeof cancel === 'function') {
        const cancelFn = cancel as () => void;
        cancelInterval = (): void => {
          cancelFn();
        };
      } else {
        errors += 1;
        lastError = 'SCHEDULER_NO_CANCEL';
        safeWarn('reflex-runtime: scheduler did not return a cancel function');
      }
    } catch (error: unknown) {
      errors += 1;
      lastError = reasonOf(error);
      safeWarn('reflex-runtime: scheduler start failed', { error: lastError });
      cancelInterval = null;
    }
    void refreshStateCache().catch((error: unknown) => {
      safeDebug('reflex-runtime: initial state refresh failed', { error: reasonOf(error) });
    });
    return true;
  }

  function stop(): boolean {
    const wasRunning = running;
    running = false;
    const cancel = cancelInterval;
    cancelInterval = null;
    if (cancel !== null) {
      try {
        cancel();
      } catch (error: unknown) {
        safeDebug('reflex-runtime: interval cancel failed', { error: reasonOf(error) });
      }
    }
    for (const cancelTask of [...pendingScheduled]) {
      try {
        cancelTask();
      } catch (error: unknown) {
        safeDebug('reflex-runtime: scheduled task cancel failed', { error: reasonOf(error) });
      }
    }
    pendingScheduled.clear();
    try {
      engine.stop();
    } catch (error: unknown) {
      safeWarn('reflex-runtime: engine stop failed', { error: reasonOf(error) });
    }
    return wasRunning;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stop();
    stateCache.has = false;
    stateCache.value = null;
    inventoryCache.has = false;
    inventoryCache.value = null;
  }

  function snapshot(): ReflexRuntimeSnapshot {
    return {
      ...engine.snapshot(),
      running,
      disposed,
      cycles,
      errors,
      stateErrors,
      events: eventCount,
      adoptedTasks: adoptedTaskCount,
      lastCycleAt,
      lastError,
    };
  }

  return {
    engine,
    scheduler: timerScheduler,
    combat,
    navigation: navigationPort,
    state: statePort,
    actions,
    threats,
    start,
    stop,
    dispose,
    isRunning: (): boolean => running && !disposed,
    isDisposed: (): boolean => disposed,
    snapshot,
    runCycleNow: runCycleInternal,
    refreshState: refreshStateCache,
    cancelActiveTask,
  };
}
