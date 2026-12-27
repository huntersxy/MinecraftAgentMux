/**
 * Companion runtime composition layer.
 *
 * Wires the domain `CompanionController` to concrete effects: an in-process
 * stream hub, Node timer scheduler, recording Worker lifecycle, optional
 * ContextBroker projection, optional Memory experience learning, safe status
 * and posture shims. Nothing here talks to a game backend, a DSH host, old
 * companion files, or a database: persistence defaults to an in-memory store
 * and all external lifecycle (real Worker start/steer/stop, event ingestion)
 * stays behind injected ports/callbacks owned by the host.
 */
import {
  clearInterval as nodeClearInterval,
  clearTimeout as nodeClearTimeout,
  setInterval as nodeSetInterval,
  setTimeout as nodeSetTimeout,
} from 'node:timers';

import type {
  ClockPort,
  IdPort,
  LoggerPort,
  SessionIdentity,
} from '../ports/index.ts';
import type {
  CompanionContextPort,
  CompanionContextQuery,
  CompanionController,
  CompanionEventSourcePort,
  CompanionExperienceCandidate,
  CompanionLearningPort,
  CompanionPosturePort,
  CompanionSchedulerPort,
  CompanionStatusPort,
  CompanionStatusSnapshot,
  CompanionStorePort,
  CompanionStreamFrame,
  CompanionStreamPort,
  CompanionTimerHandle,
  CompanionWorkerLifecyclePort,
  CompanionWorkerStartRequest,
  CompanionWorkerSteerRequest,
  CompanionWorkerStopRequest,
  StreamAudience,
} from '../modules/companion/index.ts';
import {
  createCompanionController,
  createMemoryCompanionStore,
  isContextPacket,
  normalizeStreamAudience,
} from '../modules/companion/index.ts';
import type {
  ContextBuildOptions,
  ContextPacket,
  WorldSignalScope,
} from '../modules/perception/index.ts';
import { createContextPacket } from '../modules/perception/index.ts';
import type { ExperienceRecordInput, ExperienceSearchOptions } from '../modules/memory/index.ts';
import type { PresetRegistry } from '../modules/automation/index.ts';
import type {
  LayerApiServices,
  LayerContextPackBuilder,
  LayerContextSource,
  LayerIdentityProvider,
} from '../interfaces/http/layer-types.ts';
import { nodePlatform } from '../runtime/platform/node.ts';

/* -------------------------------------------------------------------------- */
/* Small shared helpers                                                       */
/* -------------------------------------------------------------------------- */

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const POSTURE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const NOOP_TIMER_HANDLE: CompanionTimerHandle = Object.freeze({
  cancel: (): void => undefined,
});

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === 'string') return new Error(error);
  return new Error(errorText(error));
}

function writeLog(
  logger: LoggerPort | undefined,
  level: 'warn' | 'error',
  message: string,
  extra?: unknown,
): void {
  if (logger === undefined) return;
  try {
    if (level === 'warn') {
      if (extra === undefined) logger.warn(message);
      else logger.warn(message, extra);
    } else if (extra === undefined) {
      logger.error(message);
    } else {
      logger.error(message, extra);
    }
  } catch {
    // Logging must never break companion flows.
  }
}

function logWarning(logger: LoggerPort | undefined, message: string, extra?: unknown): void {
  writeLog(logger, 'warn', message, extra);
}

function logError(logger: LoggerPort | undefined, message: string, extra?: unknown): void {
  writeLog(logger, 'error', message, extra);
}

function normalizeTimerDelay(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 1;
  return Math.min(MAX_TIMER_DELAY_MS, Math.trunc(ms));
}

function normalizeOwner(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/* -------------------------------------------------------------------------- */
/* Stream hub                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * In-process multi-audience stream transport. Subscribers pass an audience
 * filter; `all`/`both` receive every frame, otherwise only frames whose
 * `frame.audience` matches. Listener failures are isolated and logged.
 */
export interface CompanionStreamHub extends CompanionStreamPort {
  /** Number of live subscriptions (optionally only for one audience filter). */
  subscriberCount(audience?: StreamAudience): number;
  /** Removes every subscription and ignores later publishes/subscriptions. */
  close(): void;
}

class MemoryCompanionStreamHub implements CompanionStreamHub {
  readonly #listeners = new Map<StreamAudience, Set<(frame: CompanionStreamFrame) => void>>();
  readonly #logger: LoggerPort | undefined;
  #closed = false;

  constructor(logger: LoggerPort | undefined) {
    this.#logger = logger;
  }

  subscribe(audience: StreamAudience, listener: (frame: CompanionStreamFrame) => void): () => void {
    if (this.#closed) return (): void => undefined;
    const normalized = normalizeStreamAudience(audience);
    let listeners = this.#listeners.get(normalized);
    if (listeners === undefined) {
      listeners = new Set();
      this.#listeners.set(normalized, listeners);
    }
    listeners.add(listener);
    let active = true;
    return (): void => {
      if (!active) return;
      active = false;
      const current = this.#listeners.get(normalized);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.#listeners.delete(normalized);
    };
  }

  publish(frame: CompanionStreamFrame): void {
    if (this.#closed) return;
    const targets: ((frame: CompanionStreamFrame) => void)[] = [];
    for (const [audience, listeners] of this.#listeners) {
      if (audience !== 'all' && audience !== 'both' && audience !== frame.audience) continue;
      for (const listener of [...listeners]) targets.push(listener);
    }
    for (const listener of targets) {
      try {
        listener(frame);
      } catch (error: unknown) {
        logWarning(this.#logger, 'companion runtime: stream listener failed', {
          frameId: frame.id,
          audience: frame.audience,
          error: errorText(error),
        });
      }
    }
  }

  subscriberCount(audience?: StreamAudience): number {
    if (audience === undefined) {
      let total = 0;
      for (const listeners of this.#listeners.values()) total += listeners.size;
      return total;
    }
    const normalized = normalizeStreamAudience(audience);
    if (normalized === 'all' || normalized === 'both') return this.subscriberCount();
    return this.#listeners.get(normalized)?.size ?? 0;
  }

  close(): void {
    this.#closed = true;
    this.#listeners.clear();
  }
}

/* -------------------------------------------------------------------------- */
/* Scheduler                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Scheduler port with optional lifecycle helpers. The default Node adapter
 * implements both; injected schedulers own their own disposal (the runtime
 * only asks the controller to cancel the timer it created).
 */
export interface CompanionRuntimeScheduler extends CompanionSchedulerPort {
  /** Clears every timer created by this adapter (default Node adapter). */
  dispose?(): void;
  /** Active timer count (default Node adapter and cooperating test doubles). */
  pendingCount?(): number;
}

type NodeTimer = ReturnType<typeof nodeSetInterval>;

class NodeTimerScheduler implements CompanionRuntimeScheduler {
  readonly #logger: LoggerPort | undefined;
  readonly #timers = new Map<NodeTimer, 'interval' | 'timeout'>();
  #disposed = false;

  constructor(logger: LoggerPort | undefined) {
    this.#logger = logger;
  }

  setInterval(callback: () => void, intervalMs: number): CompanionTimerHandle {
    return this.#schedule(callback, intervalMs, true);
  }

  setTimeout(callback: () => void, delayMs: number): CompanionTimerHandle {
    return this.#schedule(callback, delayMs, false);
  }

  pendingCount(): number {
    return this.#timers.size;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const [timer, kind] of this.#timers) {
      if (kind === 'interval') nodeClearInterval(timer);
      else nodeClearTimeout(timer);
    }
    this.#timers.clear();
  }

  #schedule(callback: () => void, rawMs: number, recurring: boolean): CompanionTimerHandle {
    if (this.#disposed) return NOOP_TIMER_HANDLE;
    const delay = normalizeTimerDelay(rawMs);
    let cancelled = false;
    let timer: NodeTimer | null = null;
    const invoke = (): void => {
      if (cancelled) return;
      if (timer !== null && !recurring) this.#timers.delete(timer);
      try {
        callback();
      } catch (error: unknown) {
        logWarning(this.#logger, 'companion runtime: scheduler callback failed', {
          error: errorText(error),
        });
      }
    };
    const created = recurring ? nodeSetInterval(invoke, delay) : nodeSetTimeout(invoke, delay);
    timer = created;
    // Never keep the host process alive for companion timers.
    created.unref();
    this.#timers.set(created, recurring ? 'interval' : 'timeout');
    return {
      cancel: (): void => {
        if (cancelled) return;
        cancelled = true;
        const kind = this.#timers.get(created);
        if (kind === undefined) return;
        this.#timers.delete(created);
        if (kind === 'interval') nodeClearInterval(created);
        else nodeClearTimeout(created);
      },
    };
  }
}

interface SchedulerGate {
  running: boolean;
}

/**
 * Wraps timer callbacks with a runtime gate so `runtime.stop()` pauses
 * controller-owned scheduling and `runtime.start()` resumes it. `start()` does
 * not retroactively re-arm a timer the controller never scheduled.
 */
function createGatedScheduler(inner: CompanionSchedulerPort, gate: SchedulerGate): CompanionSchedulerPort {
  return {
    setInterval: (callback: () => void, intervalMs: number): CompanionTimerHandle =>
      inner.setInterval((): void => {
        if (gate.running) callback();
      }, intervalMs),
    setTimeout: (callback: () => void, delayMs: number): CompanionTimerHandle =>
      inner.setTimeout((): void => {
        if (gate.running) callback();
      }, delayMs),
  };
}

/* -------------------------------------------------------------------------- */
/* Worker lifecycle                                                           */
/* -------------------------------------------------------------------------- */

/** Host callbacks for Worker lifecycle requests (real DSH Worker lives outside). */
export interface CompanionWorkerHooks {
  readonly start?: (request: CompanionWorkerStartRequest) => Promise<void> | void;
  readonly steer?: (request: CompanionWorkerSteerRequest) => Promise<void> | void;
  readonly stop?: (request: CompanionWorkerStopRequest) => Promise<void> | void;
}

export type CompanionWorkerLifecycleAction = 'start' | 'steer' | 'stop';
export type CompanionWorkerLifecycleStatus = 'idle' | 'running' | 'stopped' | 'failed';

/** Last recorded Worker lifecycle state; contains no game/session internals. */
export interface CompanionWorkerSnapshot {
  readonly status: CompanionWorkerLifecycleStatus;
  readonly taskId: string | null;
  readonly directiveId: string | null;
  readonly lastAction: CompanionWorkerLifecycleAction | null;
  readonly lastError: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly starts: number;
  readonly steers: number;
  readonly stops: number;
}

export interface CompanionRuntimeWorker extends CompanionWorkerLifecyclePort {
  snapshot(): CompanionWorkerSnapshot;
}

class RecordingWorkerLifecycle implements CompanionRuntimeWorker {
  readonly #clock: ClockPort;
  readonly #hooks: CompanionWorkerHooks;
  readonly #logger: LoggerPort | undefined;
  #status: CompanionWorkerLifecycleStatus = 'idle';
  #taskId: string | null = null;
  #directiveId: string | null = null;
  #lastAction: CompanionWorkerLifecycleAction | null = null;
  #lastError: string | null = null;
  #startedAt: string | null = null;
  #updatedAt: string;
  #starts = 0;
  #steers = 0;
  #stops = 0;

  constructor(clock: ClockPort, hooks: CompanionWorkerHooks, logger: LoggerPort | undefined) {
    this.#clock = clock;
    this.#hooks = hooks;
    this.#logger = logger;
    this.#updatedAt = clock.nowIso();
  }

  snapshot(): CompanionWorkerSnapshot {
    return {
      status: this.#status,
      taskId: this.#taskId,
      directiveId: this.#directiveId,
      lastAction: this.#lastAction,
      lastError: this.#lastError,
      startedAt: this.#startedAt,
      updatedAt: this.#updatedAt,
      starts: this.#starts,
      steers: this.#steers,
      stops: this.#stops,
    };
  }

  async startWorker(request: CompanionWorkerStartRequest): Promise<void> {
    const at = this.#clock.nowIso();
    this.#starts += 1;
    this.#status = 'running';
    this.#taskId = request.taskId;
    this.#directiveId = request.directive?.directiveId ?? null;
    this.#lastAction = 'start';
    this.#lastError = null;
    this.#startedAt = at;
    this.#updatedAt = at;
    try {
      await this.#hooks.start?.(request);
    } catch (error: unknown) {
      throw this.#fail(error, 'start', request.taskId);
    }
  }

  async steerWorker(request: CompanionWorkerSteerRequest): Promise<void> {
    const at = this.#clock.nowIso();
    this.#steers += 1;
    this.#status = 'running';
    if (this.#taskId !== request.taskId || this.#startedAt === null) this.#startedAt = at;
    this.#taskId = request.taskId;
    if (request.directive !== null) this.#directiveId = request.directive.directiveId;
    this.#lastAction = 'steer';
    this.#lastError = null;
    this.#updatedAt = at;
    try {
      await this.#hooks.steer?.(request);
    } catch (error: unknown) {
      throw this.#fail(error, 'steer', request.taskId);
    }
  }

  async stopWorker(request: CompanionWorkerStopRequest): Promise<void> {
    const at = this.#clock.nowIso();
    this.#stops += 1;
    this.#status = 'stopped';
    if (request.taskId !== null) this.#taskId = request.taskId;
    if (request.directiveId !== null) this.#directiveId = request.directiveId;
    this.#lastAction = 'stop';
    this.#lastError = null;
    this.#updatedAt = at;
    try {
      await this.#hooks.stop?.(request);
    } catch (error: unknown) {
      throw this.#fail(error, 'stop', request.taskId);
    }
  }

  #fail(error: unknown, action: CompanionWorkerLifecycleAction, taskId: string | null): Error {
    const failure = toError(error);
    this.#status = 'failed';
    this.#lastAction = action;
    this.#lastError = failure.message;
    if (taskId !== null) this.#taskId = taskId;
    this.#updatedAt = this.#clock.nowIso();
    logWarning(this.#logger, `companion runtime: worker ${action} hook failed`, {
      taskId,
      error: failure.message,
    });
    return failure;
  }
}

/* -------------------------------------------------------------------------- */
/* Learning (experience-only)                                                 */
/* -------------------------------------------------------------------------- */

export interface CompanionExperienceRecordResult {
  readonly entry: { readonly id: string };
}

export interface CompanionExperienceSearchResult {
  readonly experiences: readonly Readonly<Record<string, unknown>>[];
}

/** Structural subset of `ExperienceMemory` used for learning. */
export interface CompanionExperienceMemoryLike {
  record(
    input: ExperienceRecordInput,
  ): Promise<CompanionExperienceRecordResult | null> | CompanionExperienceRecordResult | null;
  search(
    options: ExperienceSearchOptions,
  ): Promise<CompanionExperienceSearchResult> | CompanionExperienceSearchResult;
}

/**
 * Structural memory source accepted by the runtime. Both a `MemoryModule`
 * (`memory.experience`) and a `MemoryHub` (`hub.experience`) satisfy it, and
 * lightweight test doubles can provide only the two experience methods.
 */
export interface CompanionLearningMemorySource {
  readonly experience: CompanionExperienceMemoryLike;
}

/**
 * Records self-reported Worker report candidates as plain experience entries
 * (never `performance`, strategy/skill wins, or verified execution outcomes)
 * and searches existing experiences for directive hints.
 */
function createMemoryLearningPort(
  memory: CompanionLearningMemorySource,
  logger: LoggerPort | undefined,
): CompanionLearningPort {
  return {
    async recordExperience(
      candidate: CompanionExperienceCandidate,
    ): Promise<{ readonly id: string } | null> {
      const input: ExperienceRecordInput = {
        task: candidate.task,
        summary: candidate.summary,
        lessons: candidate.lessons,
        tags: candidate.tags,
        tools: candidate.tools,
        outcome: candidate.outcome,
        status: candidate.status,
        source: candidate.source,
        ...(candidate.directiveId === null ? {} : { directiveId: candidate.directiveId }),
      };
      try {
        const recorded = await memory.experience.record(input);
        if (recorded === null) return null;
        const id = recorded.entry.id.trim();
        return id === '' ? null : { id };
      } catch (error: unknown) {
        logWarning(logger, 'companion runtime: experience record failed', {
          error: errorText(error),
        });
        throw toError(error);
      }
    },
    async searchExperiences(
      query: string,
      options?: { readonly limit?: number },
    ): Promise<readonly Readonly<Record<string, unknown>>[]> {
      try {
        const found = await memory.experience.search({
          query,
          ...(options?.limit === undefined ? {} : { limit: options.limit }),
        });
        return found.experiences;
      } catch (error: unknown) {
        logWarning(logger, 'companion runtime: experience search failed', {
          error: errorText(error),
        });
        throw toError(error);
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Context, status and posture shims                                          */
/* -------------------------------------------------------------------------- */

/** Structural ContextBroker subset consumed by the runtime (sync or async build). */
export interface CompanionContextBroker {
  build(options: ContextBuildOptions): Promise<ContextPacket> | ContextPacket;
}

function fallbackContextPacket(query: CompanionContextQuery, reason: string): ContextPacket {
  return createContextPacket({
    audience: query.audience,
    generatedAt: query.nowMs,
    items: [],
    truncated: false,
    metadata: { fallback: true, reason },
  });
}

/**
 * Wraps `ContextBroker.build` as the controller context port. The query's
 * `scope` falls back to the active session identity; `query.query` (directive
 * text, report summary or wakeup summary) is forwarded. Missing brokers,
 * rejected builds and malformed packets degrade to an empty fallback packet,
 * which lets the controller add its own fallback items.
 */
function createResilientContextPort(input: {
  readonly logger: LoggerPort | undefined;
  readonly getBroker: () => CompanionContextBroker | null;
  readonly getDefaultScope: () => WorldSignalScope | undefined;
}): CompanionContextPort {
  return {
    async build(query: CompanionContextQuery): Promise<ContextPacket> {
      const broker = input.getBroker();
      if (broker === null) return fallbackContextPacket(query, 'CONTEXT_UNAVAILABLE');
      const scope = query.scope ?? input.getDefaultScope();
      try {
        const packet: unknown = await broker.build({
          audience: query.audience,
          ...(scope === undefined ? {} : { scope }),
          ...(query.query === undefined ? {} : { query: query.query }),
        });
        if (isContextPacket(packet) && packet.audience === query.audience) return packet;
        logWarning(input.logger, 'companion runtime: context broker returned an invalid packet', {
          audience: query.audience,
        });
        return fallbackContextPacket(query, 'INVALID_CONTEXT_PACKET');
      } catch (error: unknown) {
        logWarning(input.logger, 'companion runtime: context build failed', {
          audience: query.audience,
          error: errorText(error),
        });
        return fallbackContextPacket(query, 'CONTEXT_BUILD_FAILED');
      }
    },
  };
}

/** Status source: either a status port or a callback returning a snapshot. */
export type CompanionStatusProvider =
  | CompanionStatusPort
  | (() => CompanionStatusSnapshot | Promise<CompanionStatusSnapshot>);

function createSafeStatusPort(
  provider: CompanionStatusProvider | null | undefined,
  ownsTask: ((taskId: string) => boolean | Promise<boolean>) | undefined,
  logger: LoggerPort | undefined,
): CompanionStatusPort {
  const snapshot = async (): Promise<CompanionStatusSnapshot> => {
    if (provider === undefined || provider === null) return {};
    try {
      return typeof provider === 'function' ? await provider() : await provider.snapshot();
    } catch (error: unknown) {
      logWarning(logger, 'companion runtime: status snapshot failed', {
        error: errorText(error),
      });
      return {};
    }
  };
  return {
    snapshot,
    ...(ownsTask === undefined
      ? {}
      : {
          ownsTask: async (taskId: string): Promise<boolean> => {
            try {
              return await ownsTask(taskId);
            } catch (error: unknown) {
              logWarning(logger, 'companion runtime: idle task ownership check failed', {
                taskId,
                error: errorText(error),
              });
              return false;
            }
          },
        }),
  };
}

/**
 * Default posture port: validates posture names syntactically and records
 * them in controller config only. It never changes idle/queue state:
 * `disableIdle` reports unsupported (`false`) and `apply` is absent.
 */
function createDefaultPosturePort(): CompanionPosturePort {
  return {
    isAllowed(posture: string): boolean {
      return POSTURE_NAME_PATTERN.test(posture.trim().toLowerCase());
    },
    disableIdle(): boolean {
      return false;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Runtime                                                                    */
/* -------------------------------------------------------------------------- */

/** Minimal session-runtime view; a real `SessionRuntime` satisfies it. */
export interface CompanionSessionRuntimeLike {
  readonly identity?: SessionIdentity;
  readonly contextBroker?: CompanionContextBroker;
  readonly services?: {
    readonly presetRegistry?: PresetRegistry | null;
  } | null;
  readonly disposed?: boolean;
  readonly owner?: { readonly name?: string } | null;
}

/** Narrow platform subset needed for clock/ids when no full platform is passed. */
export interface CompanionRuntimePlatform {
  readonly clock: ClockPort;
  readonly ids: IdPort;
}

export interface CompanionRuntimeOptions {
  /** Platform source for clock/ids; defaults to `nodePlatform`. */
  readonly platform?: CompanionRuntimePlatform;
  /** Explicit clock, wins over `platform.clock` and the Node default. */
  readonly clock?: ClockPort;
  /** Explicit id generator, wins over `platform.ids` and the Node default. */
  readonly ids?: IdPort;
  readonly logger?: LoggerPort;
  /** Static ContextBroker source; `null` explicitly disables session fallback. */
  readonly contextBroker?: CompanionContextBroker | null;
  /** Dynamic ContextBroker resolver; takes precedence when it returns a broker. */
  readonly getContextBroker?: () => CompanionContextBroker | null | undefined;
  /** MemoryModule / MemoryHub / structural experience source for learning. */
  readonly memory?: CompanionLearningMemorySource | null;
  readonly presetRegistry?: PresetRegistry | null;
  /** Optional session runtime used for identity, context and preset fallback. */
  readonly sessionRuntime?: CompanionSessionRuntimeLike | null;
  /** Explicit companion store; wins over `persistence`. */
  readonly store?: CompanionStorePort | null;
  /** Store injection alias; `'memory'`/omitted selects the in-memory store. */
  readonly persistence?: CompanionStorePort | 'memory' | null;
  /** Scheduler adapter; defaults to the Node timer adapter. */
  readonly scheduler?: CompanionRuntimeScheduler | null;
  /** DSH/plugin Worker lifecycle callbacks; absent means record-only no-op. */
  readonly workerHooks?: CompanionWorkerHooks;
  /** Explicit learning port; `null` disables learning even when memory is set. */
  readonly learning?: CompanionLearningPort | null;
  /** Initial owner; otherwise read from getOwner / sessionRuntime.owner. */
  readonly owner?: string | null;
  readonly getOwner?: () => string | null | undefined;
  /** Session identity for context scope and layer API; overrides sessionRuntime. */
  readonly identity?: SessionIdentity | null;
  /** External stream transport; defaults to an in-process hub. Closed on dispose. */
  readonly streamHub?: CompanionStreamHub | null;
  /** Status snapshot callback/port; absent reports an empty safe snapshot. */
  readonly status?: CompanionStatusProvider | null;
  /** Optional idle-task ownership probe used by event routing. */
  readonly ownsTask?: (taskId: string) => boolean | Promise<boolean>;
  /** Posture validation/idle hooks; absent means validation-only, no side effects. */
  readonly posture?: CompanionPosturePort | null;
  /** External event source; owns producing game/router events (pass-through). */
  readonly events?: CompanionEventSourcePort | null;
  /**
   * Whether controller scheduling is initially enabled. When false, timer
   * callbacks stay gated until `runtime.start()`; default true.
   */
  readonly autoStartScheduler?: boolean;
}

export interface CompanionRuntime {
  readonly companion: CompanionController;
  readonly streamHub: CompanionStreamHub;
  readonly contextPort: CompanionContextPort;
  readonly store: CompanionStorePort;
  readonly scheduler: CompanionRuntimeScheduler;
  /** Null when no memory source and no explicit learning port were provided. */
  readonly learning: CompanionLearningPort | null;
  readonly worker: CompanionRuntimeWorker;
  readonly disposed: boolean;
  /** Builds `LayerApiServices` defaults; overrides win field by field. */
  layerServices(overrides?: Partial<LayerApiServices>): LayerApiServices;
  /** Opens the scheduler gate (after `autoStartScheduler: false` / `stop()`). */
  start(): void;
  /** Pauses controller scheduling callbacks without removing subscriptions. */
  stop(): void;
  /** Idempotent: controller dispose, stream hub close, owned scheduler cleanup. */
  dispose(): Promise<void>;
}

function resolveStore(options: CompanionRuntimeOptions): CompanionStorePort {
  if (options.store !== undefined && options.store !== null) return options.store;
  const persistence = options.persistence;
  if (persistence !== undefined && persistence !== null && persistence !== 'memory') return persistence;
  return createMemoryCompanionStore();
}

function resolveOwner(options: CompanionRuntimeOptions): string | null | undefined {
  if (options.owner !== undefined) return normalizeOwner(options.owner);
  const fromCallback = options.getOwner?.();
  if (fromCallback !== undefined) return normalizeOwner(fromCallback);
  return normalizeOwner(options.sessionRuntime?.owner?.name);
}

/**
 * Assembles a companion runtime. Awaiting the returned promise guarantees the
 * controller has finished loading persisted state before the runtime is used.
 */
export async function createCompanionRuntime(
  options: CompanionRuntimeOptions = {},
): Promise<CompanionRuntime> {
  const clock = options.clock ?? options.platform?.clock ?? nodePlatform.clock;
  const ids = options.ids ?? options.platform?.ids ?? nodePlatform.ids;
  const logger = options.logger;
  const sessionRuntime = options.sessionRuntime ?? null;
  const identity: SessionIdentity | null =
    options.identity !== undefined ? options.identity : (sessionRuntime?.identity ?? null);
  const defaultScope: WorldSignalScope | undefined = identity ?? undefined;
  const presetRegistry: PresetRegistry | null =
    options.presetRegistry !== undefined
      ? options.presetRegistry
      : (sessionRuntime?.services?.presetRegistry ?? null);

  const streamHub: CompanionStreamHub = options.streamHub ?? new MemoryCompanionStreamHub(logger);
  const ownsScheduler = options.scheduler === undefined || options.scheduler === null;
  const scheduler: CompanionRuntimeScheduler = options.scheduler ?? new NodeTimerScheduler(logger);
  const gate: SchedulerGate = { running: options.autoStartScheduler !== false };

  const store = resolveStore(options);
  const staticBroker: CompanionContextBroker | null =
    options.contextBroker !== undefined
      ? options.contextBroker
      : (sessionRuntime?.contextBroker ?? null);
  const getBroker = (): CompanionContextBroker | null => {
    const getter = options.getContextBroker;
    if (getter !== undefined) {
      try {
        const dynamic = getter();
        if (dynamic !== undefined && dynamic !== null) return dynamic;
      } catch (error: unknown) {
        logWarning(logger, 'companion runtime: context broker resolver failed', {
          error: errorText(error),
        });
      }
    }
    return staticBroker;
  };

  const contextPort = createResilientContextPort({
    logger,
    getBroker,
    getDefaultScope: (): WorldSignalScope | undefined => defaultScope,
  });

  const memory = options.memory ?? null;
  const learning: CompanionLearningPort | null =
    options.learning !== undefined
      ? options.learning
      : memory === null
        ? null
        : createMemoryLearningPort(memory, logger);

  const worker = new RecordingWorkerLifecycle(clock, options.workerHooks ?? {}, logger);
  const statusPort = createSafeStatusPort(options.status, options.ownsTask, logger);
  const posturePort = options.posture ?? createDefaultPosturePort();
  const gatedScheduler = createGatedScheduler(scheduler, gate);

  const owner = resolveOwner(options);
  const configPatch = owner === undefined ? undefined : { owner };
  const events: CompanionEventSourcePort | undefined = options.events ?? undefined;

  const controller = createCompanionController({
    clock,
    ids,
    ...(logger === undefined ? {} : { logger }),
    store,
    ...(events === undefined ? {} : { events }),
    stream: streamHub,
    context: contextPort,
    worker,
    ...(learning === null ? {} : { learning }),
    status: statusPort,
    scheduler: gatedScheduler,
    posture: posturePort,
    ...(configPatch === undefined ? {} : { config: configPatch }),
  });

  try {
    await controller.ready();
  } catch (error: unknown) {
    streamHub.close();
    if (ownsScheduler) scheduler.dispose?.();
    throw toError(error);
  }

  const layerContextBuilder: LayerContextPackBuilder | undefined =
    options.getContextBroker !== undefined || staticBroker !== null
      ? async (query): Promise<ContextPacket> => {
          const broker = getBroker();
          if (broker === null) throw new Error('Companion context broker is not configured');
          const scope = query.scope ?? defaultScope;
          return await broker.build({
            audience: query.audience,
            ...(scope === undefined ? {} : { scope }),
            ...(query.query === undefined ? {} : { query: query.query }),
          });
        }
      : undefined;
  const layerContext: LayerContextSource | undefined = layerContextBuilder;

  let disposed = false;
  let disposePromise: Promise<void> | null = null;

  const runDispose = async (): Promise<void> => {
    try {
      await controller.dispose();
    } catch (error: unknown) {
      logError(logger, 'companion runtime: controller dispose failed', {
        error: errorText(error),
      });
    }
    try {
      streamHub.close();
    } catch (error: unknown) {
      logError(logger, 'companion runtime: stream hub close failed', {
        error: errorText(error),
      });
    }
    if (ownsScheduler) {
      try {
        scheduler.dispose?.();
      } catch (error: unknown) {
        logError(logger, 'companion runtime: scheduler dispose failed', {
          error: errorText(error),
        });
      }
    }
  };

  return {
    companion: controller,
    streamHub,
    contextPort,
    store,
    scheduler,
    learning,
    worker,
    get disposed(): boolean {
      return disposed;
    },
    layerServices(overrides: Partial<LayerApiServices> = {}): LayerApiServices {
      const context = overrides.context ?? layerContext;
      const presets = overrides.presets ?? presetRegistry;
      const effectiveLogger = overrides.logger ?? logger;
      const effectiveClock = overrides.clock ?? clock;
      const identityProvider: LayerIdentityProvider = overrides.identity ?? ((): SessionIdentity | null => identity);
      return {
        companion: overrides.companion ?? controller,
        ...(context === undefined ? {} : { context }),
        ...(presets === null ? {} : { presets }),
        clock: effectiveClock,
        identity: identityProvider,
        ...(effectiveLogger === undefined ? {} : { logger: effectiveLogger }),
        ...(overrides.resolveIdentity === undefined
          ? {}
          : { resolveIdentity: overrides.resolveIdentity }),
        ...(overrides.stream === undefined ? {} : { stream: overrides.stream }),
      };
    },
    start(): void {
      if (disposed) return;
      gate.running = true;
    },
    stop(): void {
      gate.running = false;
    },
    dispose(): Promise<void> {
      if (disposePromise !== null) return disposePromise;
      disposed = true;
      gate.running = false;
      disposePromise = runDispose();
      return disposePromise;
    },
  };
}
