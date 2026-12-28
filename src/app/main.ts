/**
 * New application entry point composition root.
 *
 * `startApplication` assembles the process-wide core, the companion runtime,
 * the single-session game manager, and the unified HTTP app server
 * (REST + MCP Streamable HTTP + map/layer/preset APIs + the new WebUI) into a
 * runnable application. Every long-lived dependency is injected through the
 * option seams below so tests and alternative hosts never need a real database
 * or game backend.
 *
 * Dynamic bindings: the HTTP services are created once, but the current game
 * session is resolved on every request (`manager.current()`), so the tool
 * runtime, MCP tool list, map service, layer context/identity, and caller
 * session follow connect/disconnect/reconnect without recreating the server.
 *
 * The CLI helpers (`parseCliArgs`, `formatCliHelp`, `runCli`) live here so the
 * executable `src/index.ts` stays a thin wrapper and the parser is unit-testable.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clearInterval as nodeClearInterval, setInterval as nodeSetInterval } from 'node:timers';
import { fileURLToPath } from 'node:url';

import type { EnvPort, LoggerPort, PlatformPorts } from '../ports/index.ts';
import { AgentError, CODES } from '../shared/errors.ts';
import type { PassiveSchedulerPort } from '../modules/perception/index.ts';
import type { CompanionPosturePort, CompanionStatusSnapshot } from '../modules/companion/index.ts';
import { getIdlePreset } from '../modules/idle/index.ts';
import { createProcessCore } from './runtime-core.ts';
import type { ProcessCore, ProcessCoreOptions } from './runtime-core.ts';
import { createSessionManager } from './session-manager.ts';
import type {
  ConnectRequest,
  SessionManager,
  SessionManagerOptions,
  SessionRuntimeOverrides,
  SessionRuntimeReloadResult,
} from './session-manager.ts';
import { createCompanionRuntime } from './companion-runtime.ts';
import type {
  CompanionContextBroker,
  CompanionRuntime,
  CompanionRuntimeOptions,
} from './companion-runtime.ts';
import { createAppServer, DEFAULT_APP_HOST, DEFAULT_APP_PORT } from '../interfaces/http/app-server.ts';
import type {
  AppServer,
  AppServerAddress,
  AppServerOptions,
  AppServerServices,
  HotReloadStatusSnapshot,
} from '../interfaces/http/app-server.ts';
import { nodePlatform } from '../runtime/platform/node.ts';
import type { GameEventEnvelope } from '../runtime/backends/index.ts';
import {
  createVersionedModuleImporter,
  type VersionedModuleImporter,
} from '../runtime/versioned-module-import.ts';
import { createStderrLogger } from './app-logger.ts';
import {
  buildAppWiringServices,
  createDynamicToolRuntime,
  createStaticToolRegistry,
  normalizeToolName,
  refreshBuiltinPresets,
  type AppWiringDeps,
} from './app-wiring.ts';
import type * as AppWiringModule from './app-wiring.ts';

export { createDynamicToolRuntime, createStaticToolRegistry, normalizeToolName };

export const HOT_RESTART_EXIT_CODE = 75;
const HOT_RESTART_STATE_FILE = path.resolve('run', 'hot-restart-session.json');
const HOT_RESTART_MAX_AGE_MS = 90_000;

export type HotReloadClassification = 'in-process' | 'process-restart' | 'ignore';

/**
 * Classifies a changed path (relative to `src/`) into:
 * - `'in-process'`: safe to reload inside the running process without dropping
 *   the Minecraft connection (backend instances keep their live socket and get
 *   prototype methods swapped from the freshly imported class);
 * - `'process-restart'`: touches process shell/storage bootstrap files that own
 *   closures over global manager state; reconnects via session snapshot;
 * - `'ignore'`: static web assets (served fresh per request) or non-TS files.
 */
export function classifyHotReloadFile(filename: string): HotReloadClassification {
  const posix = filename.replace(/\\/g, '/');
  const srcIdx = posix.lastIndexOf('/src/');
  const rel = srcIdx >= 0
    ? posix.slice(srcIdx + 5)
    : posix.replace(/^\.?\//, '').replace(/^src\//, '');
  if (rel.startsWith('web/')) return 'ignore';
  if (!rel.endsWith('.ts')) return 'ignore';
  if (
    rel === 'index.ts'
    || rel === 'app/main.ts'
    || rel === 'app/session-manager.ts'
    || rel === 'app/database.ts'
    || rel === 'app/runtime-core.ts'
    || rel.startsWith('runtime/storage/')
  ) {
    return 'process-restart';
  }
  return 'in-process';
}

interface RestartSessionSnapshot {
  readonly savedAt: number;
  readonly reason: string;
  readonly connect: ConnectRequest;
}

function saveRestartSessionSnapshot(
  manager: SessionManager | null,
  reason: string,
  logger: LoggerPort | undefined,
): void {
  const active = manager?.current();
  if (active === null || active === undefined) return;
  const snapshot: RestartSessionSnapshot = {
    savedAt: Date.now(),
    reason,
    connect: {
      host: active.host,
      port: active.port,
      username: active.username,
      ...(active.mode !== '' ? { mode: active.mode } : {}),
    },
  };
  try {
    mkdirSync(path.dirname(HOT_RESTART_STATE_FILE), { recursive: true });
    writeFileSync(HOT_RESTART_STATE_FILE, JSON.stringify(snapshot, null, 2), 'utf8');
  } catch (error: unknown) {
    logSafely(logger, 'warn', 'hot restart: failed to save session snapshot', {
      error: errorText(error),
    });
  }
}

function consumeRestartSessionSnapshot(logger: LoggerPort | undefined): ConnectRequest | undefined {
  let rawText: string;
  try {
    rawText = readFileSync(HOT_RESTART_STATE_FILE, 'utf8');
  } catch {
    return undefined;
  }
  try {
    rmSync(HOT_RESTART_STATE_FILE, { force: true });
  } catch {
    // Best-effort cleanup.
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!isRecord(parsed)) return undefined;
    const savedAt = parsed['savedAt'];
    if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return undefined;
    if (Date.now() - savedAt > HOT_RESTART_MAX_AGE_MS) return undefined;
    const connectRaw = parsed['connect'];
    if (!isRecord(connectRaw)) return undefined;
    const host = typeof connectRaw['host'] === 'string' ? connectRaw['host'].trim() : '';
    if (host === '') return undefined;
    const port = typeof connectRaw['port'] === 'number' && Number.isInteger(connectRaw['port'])
      ? connectRaw['port']
      : undefined;
    const username = typeof connectRaw['username'] === 'string' && connectRaw['username'].trim() !== ''
      ? connectRaw['username'].trim()
      : undefined;
    const mode = typeof connectRaw['mode'] === 'string' && connectRaw['mode'].trim() !== ''
      ? connectRaw['mode'].trim()
      : undefined;
    return {
      host,
      ...(port !== undefined ? { port } : {}),
      ...(username !== undefined ? { username } : {}),
      ...(mode !== undefined ? { mode } : {}),
    };
  } catch (error: unknown) {
    logSafely(logger, 'warn', 'hot restart: invalid session snapshot ignored', {
      error: errorText(error),
    });
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* Constants and small helpers                                                */
/* -------------------------------------------------------------------------- */

const OWNER_ENV = 'MC_AGENT_OWNER';

/** Default static WebUI directory (`src/web` next to this module). */
export const DEFAULT_WEB_ROOT = fileURLToPath(new URL('../web', import.meta.url));

/** Package version (read once from package.json; fallback keeps the CLI usable). */
export const APP_VERSION: string = readPackageVersion();

function readPackageVersion(): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    if (isRecord(raw)) {
      const version = raw['version'];
      if (typeof version === 'string' && version.trim() !== '') return version.trim();
    }
  } catch {
    // Fall through to the fallback below.
  }
  return '0.1.0';
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}

function logSafely(
  logger: LoggerPort | undefined,
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  extra?: unknown,
): void {
  if (logger === undefined) return;
  try {
    if (extra === undefined) logger[level](message);
    else logger[level](message, extra);
  } catch {
    // A logging sink must never break application startup or shutdown.
  }
}

function normalizeOwner(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function envValue(env: EnvPort, name: string): string | undefined {
  return normalizeOwner(env.get(name));
}

/* -------------------------------------------------------------------------- */
/* Companion status mapping + passive scheduler                               */
/* -------------------------------------------------------------------------- */

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Safely maps a session-manager status payload onto the companion snapshot.
 * Only fields with valid runtime types are copied; missing or malformed values
 * stay absent (never invented). Health/food/position are read from the
 * raw backend `state` when they are not present at the top level.
 */
export function mapCompanionStatus(raw: unknown): CompanionStatusSnapshot {
  if (!isRecord(raw)) return {};
  const state = isRecord(raw['state']) ? raw['state'] : {};
  const read = (key: string): unknown => (raw[key] !== undefined ? raw[key] : state[key]);
  const snapshot: { -readonly [Key in keyof CompanionStatusSnapshot]?: CompanionStatusSnapshot[Key] } = {};

  const connected = read('connected');
  if (typeof connected === 'boolean') snapshot.connected = connected;
  const inWorld = read('inWorld');
  if (typeof inWorld === 'boolean') snapshot.inWorld = inWorld;

  const username = read('username');
  if (typeof username === 'string' || username === null) snapshot.username = username;
  const mode = read('mode');
  if (typeof mode === 'string' || mode === null) snapshot.mode = mode;

  const position = read('position');
  if (position === null) {
    snapshot.position = null;
  } else if (isRecord(position)) {
    const x = finiteNumber(position['x']);
    const y = finiteNumber(position['y']);
    const z = finiteNumber(position['z']);
    if (x !== undefined && y !== undefined && z !== undefined) snapshot.position = { x, y, z };
  }

  const health = read('health');
  if (health === null) snapshot.health = null;
  else {
    const value = finiteNumber(health);
    if (value !== undefined) snapshot.health = value;
  }
  const food = read('food');
  if (food === null) snapshot.food = null;
  else {
    const value = finiteNumber(food);
    if (value !== undefined) snapshot.food = value;
  }
  return snapshot;
}

/** Companion status provider over the session manager (never throws). */
export async function companionStatus(manager: SessionManager | null): Promise<CompanionStatusSnapshot> {
  if (manager === null) return {};
  try {
    const base = mapCompanionStatus(await manager.status());
    const runtime = manager.current()?.runtime ?? null;
    if (runtime === null) return base;
    const idleSummary = runtime.idleController?.summary() ?? null;
    const navStatus = typeof runtime.services.navigation?.status === 'function'
      ? runtime.services.navigation.status()
      : null;
    const navRunning = isRecord(navStatus) && navStatus['running'] === true;
    return {
      ...base,
      ...(idleSummary !== null
        ? {
            idleActive: idleSummary.active,
            posture: idleSummary.active ? (idleSummary.preset ?? idleSummary.mode) : 'off',
          }
        : {}),
      queueRunning: navRunning,
    };
  } catch {
    return {};
  }
}

/**
 * Node `PassiveSchedulerPort`: a repeating unref'ed interval whose cancel
 * function clears it. Callback failures are logged and never crash the process.
 */
export function createPassiveScheduler(logger?: LoggerPort): PassiveSchedulerPort {
  return {
    every(intervalMs: number, callback: () => void): () => void {
      const delay = Number.isFinite(intervalMs) && intervalMs > 0 ? Math.max(1, Math.trunc(intervalMs)) : 1;
      let cancelled = false;
      const timer = nodeSetInterval((): void => {
        if (cancelled) return;
        try {
          callback();
        } catch (error: unknown) {
          logSafely(logger, 'warn', 'passive scheduler tick failed', { error: errorText(error) });
        }
      }, delay);
      timer.unref();
      return (): void => {
        if (cancelled) return;
        cancelled = true;
        nodeClearInterval(timer);
      };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Application options / result                                               */
/* -------------------------------------------------------------------------- */

/** Companion runtime options owned by the entry point (platform/logger/status/... are wired here). */
export type CompanionRuntimeOverrides = Omit<
  CompanionRuntimeOptions,
  | 'platform'
  | 'logger'
  | 'memory'
  | 'presetRegistry'
  | 'getContextBroker'
  | 'getOwner'
  | 'status'
  | 'sessionRuntime'
  | 'identity'
>;

export interface StartApplicationOptions {
  /** Environment port; defaults to `nodePlatform.env`. */
  readonly env?: EnvPort;
  /** Platform ports; defaults to `nodePlatform`. */
  readonly platform?: PlatformPorts;
  /** HTTP bind host; defaults to `127.0.0.1`. */
  readonly host?: string;
  /** HTTP bind port; defaults to `8767` (`0` = ephemeral). */
  readonly port?: number;
  /** Static WebUI directory; defaults to `src/web` when it exists. */
  readonly webRoot?: string;
  /** Structured logger; defaults to a stderr logger. */
  readonly logger?: LoggerPort;
  /** Process-core options passed through (memory, embedding, connectionString, presetExecution, ...). */
  readonly coreOptions?: Omit<ProcessCoreOptions, 'env' | 'platform' | 'logger' | 'loggerPort'>;
  /** Session-runtime overrides passed through the session manager. */
  readonly runtimeOptions?: SessionRuntimeOverrides;
  /** Optional companion overrides (persistence/store/scheduler/streamHub/workerHooks, ...). */
  readonly companionOptions?: CompanionRuntimeOverrides;
  /** Optional session to connect right after startup (failures clean up and rethrow). */
  readonly autoConnect?: ConnectRequest;
  /** Register SIGINT/SIGTERM handlers for graceful shutdown; defaults to true. */
  readonly handleSignals?: boolean;
  /** Companion/owner fallback; defaults to env `MC_AGENT_OWNER`. */
  readonly owner?: string;
  /** `MC_AGENT_SERVERS_FILE` override passed to the session manager. */
  readonly configPath?: string;
  /** Watch TypeScript source and reload the session runtime and API handlers in place. */
  readonly hotReload?: boolean;
  /** Automatically restart the process when non-hot-reloadable core/backend files change. */
  readonly hotReloadAutoRestart?: boolean;
  /** Pre-built process core (owned by the application: `close()` closes it). */
  readonly core?: ProcessCore;
  /** Injectable core factory for tests/alternate hosts. */
  readonly createProcessCore?: (options: ProcessCoreOptions) => Promise<ProcessCore>;
  /** Injectable companion factory for tests/alternate hosts. */
  readonly createCompanionRuntime?: (options: CompanionRuntimeOptions) => Promise<CompanionRuntime>;
  /** Injectable session-manager factory for tests/alternate hosts. */
  readonly createSessionManager?: (options: SessionManagerOptions) => SessionManager;
  /** Injectable app-server factory for tests/alternate hosts. */
  readonly createAppServer?: (services: AppServerServices, options: AppServerOptions) => Promise<AppServer>;
}

export interface RunningApplication {
  readonly core: ProcessCore;
  readonly manager: SessionManager;
  readonly companionRuntime: CompanionRuntime;
  readonly app: AppServer;
  readonly address: AppServerAddress;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly services: AppServerServices;
  /** True when `autoConnect` succeeded at startup. */
  readonly connected: boolean;
  /** Idempotent graceful shutdown: app -> companion -> manager -> core. */
  close(): Promise<void>;
}

function resolveWebRootPath(explicit: string | undefined): string | undefined {
  const candidate = explicit ?? DEFAULT_WEB_ROOT;
  const trimmed = candidate.trim();
  if (trimmed === '') return undefined;
  try {
    const resolved = path.resolve(trimmed);
    return statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* Application factory                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Starts the complete application. Startup order:
 *   process core -> companion runtime -> session manager -> dynamic services
 *   -> HTTP app server create + listen -> companion scheduler start -> optional
 *   autoConnect -> return running handle.
 *
 * Any failure after a resource was created tears it down through the same
 * idempotent `close()` path and rethrows the original error. `close()` is
 * idempotent, isolates each step's failure, removes signal handlers, and
 * always runs in the order app server -> companion runtime -> session manager
 * -> process core.
 */
export async function startApplication(
  options: StartApplicationOptions = {},
): Promise<RunningApplication> {
  const env = options.env ?? nodePlatform.env;
  const basePlatform = options.platform ?? nodePlatform;
  const logger = options.logger ?? createStderrLogger();
  const ownerFallback = normalizeOwner(options.owner ?? env.get(OWNER_ENV));
  const host = options.host ?? DEFAULT_APP_HOST;
  const port = options.port ?? DEFAULT_APP_PORT;
  const createCore = options.createProcessCore ?? createProcessCore;
  const createCompanion = options.createCompanionRuntime ?? createCompanionRuntime;
  const createManager = options.createSessionManager ?? createSessionManager;
  const createServer = options.createAppServer ?? createAppServer;

  let core: ProcessCore | null = null;
  let companionRuntime: CompanionRuntime | null = null;
  let manager: SessionManager | null = null;
  let app: AppServer | null = null;
  let closePromise: Promise<void> | null = null;
  const hotReloadWatchers: { close: () => void }[] = [];
  let hotReloadTimer: ReturnType<typeof setTimeout> | null = null;
  let hotReloadRunning = false;
  let hotReloadRestartPending = false;
  const pendingChangedFiles = new Set<string>();
  const supervised = envValue(env, 'MC_AGENT_SUPERVISED') === '1';
  // Watcher-triggered reloads stay in-process by default (fs.watch on Windows emits
  // phantom sibling filenames; process restarts must only be explicitly requested).
  const allowAutoRestart = options.hotReloadAutoRestart === true
    || envValue(env, 'MC_AGENT_HOT_AUTO_RESTART') === '1';
  const hotReloadState: {
    enabled: boolean;
    revision: number;
    supervised: boolean;
    lastReloadAt: number | null;
    lastReason: string | null;
    lastOk: boolean | null;
    lastModules: readonly string[];
    lastError: string | null;
    lastMode: 'in-process' | 'process-restart' | null;
  } = {
    enabled: options.hotReload !== false,
    revision: 0,
    supervised,
    lastReloadAt: null,
    lastReason: null,
    lastOk: null,
    lastModules: [],
    lastError: null,
    lastMode: null,
  };
  const getHotReloadStatus = (): HotReloadStatusSnapshot => ({ ...hotReloadState });
  const signalHandlers: { readonly signal: NodeJS.Signals; readonly listener: NodeJS.SignalsListener }[] = [];

  const removeSignalHandlers = (): void => {
    for (const registration of signalHandlers.splice(0)) {
      try {
        process.off(registration.signal, registration.listener);
      } catch (error: unknown) {
        logSafely(logger, 'warn', 'failed to remove process signal handler', {
          signal: registration.signal,
          error: errorText(error),
        });
      }
    }
  };

  const closeStep = async (label: string, action: () => Promise<void> | void): Promise<void> => {
    try {
      await action();
    } catch (error: unknown) {
      logSafely(logger, 'error', `application close: ${label} failed`, { error: errorText(error) });
    }
  };

  const close = (): Promise<void> => {
    closePromise ??= (async (): Promise<void> => {
      removeSignalHandlers();
      if (hotReloadTimer !== null) {
        clearTimeout(hotReloadTimer);
        hotReloadTimer = null;
      }
      for (const watcher of hotReloadWatchers.splice(0)) watcher.close();
      await closeStep('app server', async (): Promise<void> => {
        if (app !== null) await app.close();
      });
      await closeStep('companion runtime', async (): Promise<void> => {
        if (companionRuntime !== null) await companionRuntime.dispose();
      });
      await closeStep('session manager', async (): Promise<void> => {
        if (manager !== null) await manager.shutdown();
      });
      await closeStep('process core', async (): Promise<void> => {
        if (core !== null) await core.close();
      });
    })();
    return closePromise;
  };

  try {
    core = options.core ?? await createCore({
      ...(options.coreOptions ?? {}),
      env,
      platform: basePlatform,
      logger,
    });
    const processCore = core;

    /* Runtime options: owner fallback + unref'ed passive scheduler when the adapter exists. */
    const runtimeOverrides = options.runtimeOptions;
    const passiveOverrides = runtimeOverrides?.passive;
    const mergedRuntimeOptions: SessionRuntimeOverrides = {
      ...(runtimeOverrides ?? {}),
      ...(ownerFallback !== undefined
        && runtimeOverrides?.owner === undefined
        && runtimeOverrides?.ownerConfig === undefined
        ? { owner: { name: ownerFallback } }
        : {}),
      ...(processCore.adapterContext !== null
        ? {
            passive: {
              ...(passiveOverrides ?? {}),
              scheduler: passiveOverrides?.scheduler ?? createPassiveScheduler(logger),
              enabled: true,
            },
          }
        : {}),
    };

    const defaultPosturePort: CompanionPosturePort = {
      isAllowed(posture: string): boolean {
        const normalized = posture.trim().toLowerCase();
        return normalized === 'off' || normalized === 'none' || getIdlePreset(normalized) !== null;
      },
      async disableIdle(): Promise<boolean> {
        const idle = manager?.current()?.runtime.idleController ?? null;
        if (idle === null) return false;
        await idle.disable({ reason: 'Owner directive received' });
        return true;
      },
      async apply(posture: string, context: { readonly owner?: string | null }): Promise<void> {
        const idle = manager?.current()?.runtime.idleController ?? null;
        if (idle === null) return;
        const normalized = posture.trim().toLowerCase();
        if (normalized === 'off' || normalized === 'none') {
          await idle.disable({ reason: 'Companion posture set to off' });
          return;
        }
        const ownerName = typeof context.owner === 'string' && context.owner.trim() !== ''
          ? context.owner.trim()
          : undefined;
        await idle.handle({
          preset: normalized,
          ...(ownerName !== undefined ? { target: ownerName } : {}),
          enabled: true,
        });
      },
    };

    // Declared before `manager` is assigned: the companion closures below read
    // the live session lazily and are never invoked during construction.
    companionRuntime = await createCompanion({
      ...(options.companionOptions ?? {}),
      platform: processCore.platform,
      logger,
      memory: processCore.memory,
      presetRegistry: processCore.presetRegistry ?? null,
      getContextBroker: (): CompanionContextBroker | null => manager?.current()?.runtime.contextBroker ?? null,
      getOwner: (): string | null | undefined => manager?.current()?.owner?.name ?? ownerFallback,
      status: async (): Promise<CompanionStatusSnapshot> => companionStatus(manager),
      ownsTask: (taskId: string): boolean => manager?.current()?.runtime.idleController?.ownsTask(taskId) === true,
      posture: options.companionOptions?.posture ?? defaultPosturePort,
    });
    const companion = companionRuntime;

    const userGameEvents = mergedRuntimeOptions.gameEvents;
    const gameEventsOption = userGameEvents === false
      ? false
      : {
          ...(userGameEvents ?? {}),
          onEvent: async (event: GameEventEnvelope): Promise<void> => {
            if (typeof userGameEvents === 'object' && userGameEvents.onEvent !== undefined) {
              await userGameEvents.onEvent(event);
            }
            try {
              await companion.companion.publishEvent(event);
            } catch (error: unknown) {
              logSafely(logger, 'warn', 'companion event publish failed', {
                type: event.type,
                error: errorText(error),
              });
            }
          },
        };
    const userIdleOptions = mergedRuntimeOptions.idle;
    let idleOption = userIdleOptions;
    if (userIdleOptions !== false) {
      const baseIdle = userIdleOptions ?? {};
      const userOnIdleEvent = baseIdle.onEvent;
      const userOnOpportunity = baseIdle.onOpportunity;
      idleOption = {
        ...baseIdle,
        resolveInitialPosture: baseIdle.resolveInitialPosture ?? (() => {
          const summary = companion.companion.summary();
          if (summary.worker?.status === 'running' || summary.pendingDirectives > 0) {
            return { posture: 'off', owner: summary.owner };
          }
          if (summary.posture === 'off') {
            return { posture: 'off', owner: summary.owner };
          }
          // When a Chat session is bound, follow its configured posture; otherwise fall back to idle default.
          if (summary.chat !== null && summary.posture !== '') {
            return { posture: summary.posture, owner: summary.owner };
          }
          return null;
        }),
        onEvent: (type: string, data: Readonly<Record<string, unknown>>): void => {
          try {
            userOnIdleEvent?.(type, data);
          } catch (error: unknown) {
            logSafely(logger, 'warn', 'idle event sink failed', { type, error: errorText(error) });
          }
          if (type === 'idle_replan_needed') {
            void companion.companion.publishEvent({ type: 'idle_replan_needed', data }).catch((error: unknown) => {
              logSafely(logger, 'warn', 'companion idle replan publish failed', { error: errorText(error) });
            });
          }
        },
        onOpportunity: (opportunity): void => {
          try {
            userOnOpportunity?.(opportunity);
          } catch (error: unknown) {
            logSafely(logger, 'warn', 'idle opportunity sink failed', { error: errorText(error) });
          }
          void companion.companion.publishEvent({ type: 'idle_opportunity', data: { ...opportunity } }).catch((error: unknown) => {
            logSafely(logger, 'warn', 'companion idle opportunity publish failed', { error: errorText(error) });
          });
        },
      };
    }
    const userReflexOptions = mergedRuntimeOptions.reflex;
    const reflexOption = userReflexOptions === false
      ? false
      : {
          ...(userReflexOptions ?? {}),
          isBusy: (): boolean => {
            if (userReflexOptions?.isBusy?.() === true) return true;
            const summary = companion.companion.summary();
            return summary.worker?.status === 'running' || summary.pendingDirectives > 0;
          },
        };
    manager = createManager({
      core: processCore,
      logger,
      runtimeOptions: {
        ...mergedRuntimeOptions,
        gameEvents: gameEventsOption,
        ...(idleOption !== undefined ? { idle: idleOption } : {}),
        reflex: reflexOption,
      },
      env: processCore.env,
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    });
    const sessionManager = manager;

    const webRoot = resolveWebRootPath(options.webRoot);
    if (webRoot === undefined && options.webRoot !== undefined) {
      logSafely(logger, 'warn', 'web root does not exist or is not a directory; WebUI disabled', {
        webRoot: options.webRoot,
      });
    }

    const requestProcessRestart = async (reason: string): Promise<void> => {
      if (closePromise !== null) return;
      hotReloadState.lastMode = 'process-restart';
      hotReloadState.lastReason = reason;
      hotReloadState.lastReloadAt = Date.now();
      saveRestartSessionSnapshot(sessionManager, reason, logger);
      logSafely(logger, 'info', 'hot reload: performing clean process restart for core/backend change', {
        reason,
        supervised,
      });
      await close();
      if (supervised) {
        process.exit(HOT_RESTART_EXIT_CODE);
      }
      const child = spawn(process.execPath, process.argv.slice(1), {
        cwd: process.cwd(),
        env: process.env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      process.exit(0);
    };

    const reloadRuntimeWithBuiltins = async (reason: string): Promise<SessionRuntimeReloadResult> => {
      // Refresh built-in presets/categories first so the newly built SessionRuntime
      // registers updated domain presets immediately without a process restart.
      if (processCore.presetRegistry !== null) {
        const presetImporter = createVersionedModuleImporter();
        try {
          const freshWiring = await presetImporter.importModule<typeof AppWiringModule>(
            new URL('./app-wiring.ts', import.meta.url),
          );
          freshWiring.refreshBuiltinPresets(processCore);
        } catch (error: unknown) {
          logSafely(logger, 'warn', 'hot reload: builtin preset refresh failed', {
            reason,
            error: errorText(error),
          });
        } finally {
          presetImporter.close();
        }
      }
      return await sessionManager.reloadRuntime(reason);
    };

    const baseWiringDeps: AppWiringDeps = {
      core: processCore,
      companion,
      manager: sessionManager,
      logger,
      version: APP_VERSION,
      ...(webRoot !== undefined ? { webRoot } : {}),
      ...(ownerFallback !== undefined ? { ownerIdentity: ownerFallback } : {}),
      shutdown: () => {
        setTimeout((): void => {
          void close();
        }, 25);
      },
      reloadRuntime: reloadRuntimeWithBuiltins,
      getHotReloadStatus,
      requestProcessRestart,
    };

    const recordReloadResult = (result: {
      readonly ok: boolean;
      readonly reason: string;
      readonly reloadedAt: number;
      readonly modules: readonly string[];
      readonly deferred?: boolean;
      readonly error?: string;
    }): void => {
      if (result.deferred === true) return;
      hotReloadState.lastReloadAt = result.reloadedAt;
      hotReloadState.lastReason = result.reason;
      hotReloadState.lastOk = result.ok;
      hotReloadState.lastModules = result.modules;
      hotReloadState.lastError = result.error ?? null;
      hotReloadState.lastMode = 'in-process';
      if (result.ok) hotReloadState.revision += 1;
    };

    const rebuildServices = async (
      importer: VersionedModuleImporter,
    ): Promise<AppServerServices> => {
      const freshWiring = await importer.importModule<typeof AppWiringModule>(
        new URL('./app-wiring.ts', import.meta.url),
      );
      freshWiring.refreshBuiltinPresets(processCore);
      return {
        ...freshWiring.buildAppWiringServices(baseWiringDeps),
        rebuildServices,
        onReload: recordReloadResult,
      };
    };

    refreshBuiltinPresets(processCore);
    const services: AppServerServices = {
      ...buildAppWiringServices(baseWiringDeps),
      rebuildServices,
      onReload: recordReloadResult,
    };

    const server = await createServer(services, { host, port });
    app = server;
    const address = await server.listen();

    if (options.hotReload !== false) {
      const watchedDirectories = ['src']
        .map((relative) => path.resolve(relative))
        .filter((directory) => {
          try {
            return statSync(directory).isDirectory();
          } catch {
            return false;
          }
        });
      const scheduleHotReload = (changedFile: string, delayMs = 800): void => {
        if (closePromise !== null) return;
        const classification = classifyHotReloadFile(changedFile);
        if (classification === 'ignore') return;
        pendingChangedFiles.add(changedFile.replace(/\\/g, '/'));
        if (classification === 'process-restart') hotReloadRestartPending = true;
        if (hotReloadRunning) return;
        if (hotReloadTimer !== null) clearTimeout(hotReloadTimer);
        hotReloadTimer = setTimeout((): void => {
          hotReloadTimer = null;
          if (closePromise !== null || hotReloadRunning) return;
          const files = [...pendingChangedFiles];
          pendingChangedFiles.clear();
          const needsRestart = hotReloadRestartPending;
          hotReloadRestartPending = false;
          const reason = files.length > 0 ? files.slice(0, 5).join(', ') : 'automatic file change';
          hotReloadRunning = true;

          if (needsRestart && allowAutoRestart) {
            void (async (): Promise<void> => {
              const busy = await sessionManager.current()?.runtime.isBusyForReload() ?? false;
              if (busy) {
                logSafely(logger, 'info', 'hot reload: deferring process restart until active task finishes', { reason });
                hotReloadRestartPending = true;
                for (const file of files) pendingChangedFiles.add(file);
                hotReloadRunning = false;
                scheduleHotReload(files[0] ?? 'src/app/main.ts', 2_000);
                return;
              }
              await requestProcessRestart(reason);
            })().catch((error: unknown): void => {
              hotReloadRunning = false;
              hotReloadState.lastOk = false;
              hotReloadState.lastError = errorText(error);
              logSafely(logger, 'warn', 'hot restart failed', { error: errorText(error), reason });
            });
            return;
          }

          let deferred = false;
          void server.reload(reason).then((result): void => {
            deferred = result.deferred === true;
            if (deferred) return;
            logSafely(logger, result.ok ? 'info' : 'warn', result.ok
              ? 'hot reload applied without closing game session'
              : 'hot reload failed', result);
          }).catch((error: unknown): void => {
            recordReloadResult({
              ok: false,
              reason,
              reloadedAt: Date.now(),
              modules: [],
              error: errorText(error),
            });
            logSafely(logger, 'warn', 'hot reload failed', { error: errorText(error), reason });
          }).finally((): void => {
            hotReloadRunning = false;
            if (pendingChangedFiles.size > 0 || hotReloadRestartPending) {
              const nextFile = pendingChangedFiles.values().next().value ?? 'src/app/app-wiring.ts';
              scheduleHotReload(nextFile, 250);
            } else if (deferred) {
              scheduleHotReload(files[0] ?? 'src/app/session-runtime.ts', 2_000);
            }
          });
        }, delayMs);
      };
      for (const directory of watchedDirectories) {
        try {
          hotReloadWatchers.push(watch(directory, { recursive: true }, (_event, filename) => {
            if (typeof filename === 'string' && filename.endsWith('.ts')) {
              scheduleHotReload(filename);
            }
          }));
        } catch (error: unknown) {
          logSafely(logger, 'warn', 'hot reload watcher unavailable', {
            directory,
            error: errorText(error),
          });
        }
      }
      logSafely(logger, 'info', 'hot reload enabled', {
        directories: watchedDirectories,
        autoRestartOnCoreChange: allowAutoRestart,
        supervised,
      });
    }
    companion.start();

    if (options.handleSignals !== false) {
      const onSignal: NodeJS.SignalsListener = (signal: NodeJS.Signals): void => {
        logSafely(logger, 'info', `received ${signal}; shutting down`);
        void close();
      };
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, onSignal);
        signalHandlers.push({ signal, listener: onSignal });
      }
    }

    let connected = false;
    if (options.autoConnect !== undefined) {
      await sessionManager.connect(options.autoConnect);
      connected = true;
    }

    return {
      core: processCore,
      manager: sessionManager,
      companionRuntime: companion,
      app: server,
      address,
      host: address.host,
      port: address.port,
      url: address.url,
      services,
      connected,
      close,
    };
  } catch (error: unknown) {
    await close();
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* CLI argument parsing + runner                                              */
/* -------------------------------------------------------------------------- */

export interface ParsedCliArgs {
  readonly command: 'serve';
  readonly host?: string;
  readonly port?: number;
  readonly webRoot?: string;
  readonly quiet?: boolean;
  readonly help: boolean;
  readonly version: boolean;
  readonly hotReload?: boolean;
}

function parsePortValue(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new AgentError(CODES.INVALID_ARGS, `${label} must be an integer between 0 and 65535`);
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new AgentError(CODES.INVALID_ARGS, `${label} must be an integer between 0 and 65535`);
  }
  return value;
}

/**
 * Parses `serve` CLI arguments. Supports an optional `serve` subcommand,
 * `--host`, `--port`, `--web-root`, `--quiet`, `--help`/`-h`, `--version`/`-v`.
 * Unknown commands/options, missing values and invalid ports throw `AgentError(INVALID_ARGS)`.
 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let command: 'serve' | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let webRoot: string | undefined;
  let quiet = false;
  let help = false;
  let version = false;
  let hotReload = true;
  let index = 0;

  const requireValue = (flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new AgentError(CODES.INVALID_ARGS, `Option ${flag} requires a value`);
    }
    index += 1;
    return value;
  };

  for (; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === undefined) continue;
    if (raw === '-h') {
      help = true;
      continue;
    }
    if (raw === '-v') {
      version = true;
      continue;
    }
    if (!raw.startsWith('-')) {
      if (command === undefined) {
        if (raw !== 'serve') {
          throw new AgentError(CODES.INVALID_ARGS, `Unknown command "${raw}" (supported: serve)`);
        }
        command = 'serve';
      } else {
        throw new AgentError(CODES.INVALID_ARGS, `Unexpected extra argument "${raw}"`);
      }
      continue;
    }
    if (!raw.startsWith('--')) {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown option "${raw}"`);
    }
    const equals = raw.indexOf('=');
    const flag = equals >= 0 ? raw.slice(0, equals) : raw;
    const inline = equals >= 0 ? raw.slice(equals + 1) : undefined;
    switch (flag) {
      case '--host': {
        const value = (inline ?? requireValue(flag)).trim();
        if (value === '') throw new AgentError(CODES.INVALID_ARGS, '--host must be a non-empty string');
        host = value;
        break;
      }
      case '--port':
        port = parsePortValue(inline ?? requireValue(flag), '--port');
        break;
      case '--web-root': {
        const value = inline ?? requireValue(flag);
        if (value.trim() === '') {
          throw new AgentError(CODES.INVALID_ARGS, '--web-root must be a non-empty path');
        }
        webRoot = value;
        break;
      }
      case '--quiet':
        if (inline !== undefined) throw new AgentError(CODES.INVALID_ARGS, '--quiet does not take a value');
        quiet = true;
        break;
      case '--help':
        if (inline !== undefined) throw new AgentError(CODES.INVALID_ARGS, '--help does not take a value');
        help = true;
        break;
      case '--version':
        if (inline !== undefined) throw new AgentError(CODES.INVALID_ARGS, '--version does not take a value');
        version = true;
        break;
      case '--no-hot-reload':
        if (inline !== undefined) throw new AgentError(CODES.INVALID_ARGS, '--no-hot-reload does not take a value');
        hotReload = false;
        break;
      default:
        throw new AgentError(CODES.INVALID_ARGS, `Unknown option "${raw}"`);
    }
  }

  return {
    command: 'serve',
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(webRoot !== undefined ? { webRoot } : {}),
    ...(quiet ? { quiet: true } : {}),
    help,
    version,
    ...(hotReload ? {} : { hotReload: false }),
  };
}

/** Human-readable CLI help (used by `--help`, parse errors and the README). */
export function formatCliHelp(version: string): string {
  return [
    `minecraft-agent-mux ${version} - HTTP control plane (REST + MCP Streamable HTTP + WebUI)`,
    '',
    'Usage:',
    '  mc-agent [serve] [options]',
    '  node src/index.ts serve [options]',
    '',
    'Options:',
    '  --host <host>       Bind address (default: 127.0.0.1; env MC_AGENT_HOST)',
    '  --port <port>       Bind port, 0 for an ephemeral port (default: 8767; env MC_AGENT_PORT)',
    '  --web-root <path>   Static WebUI directory (default: src/web)',
    '  --quiet             Only write errors to stderr',
    '  --help, -h          Show this help',
    '  --version, -v       Print the version',
    '',
    'Only the HTTP server entry is provided by this CLI (no stdio MCP or legacy subcommands).',
    '',
  ].join('\n');
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/**
 * Runs the CLI: parses args, prints help/version, or starts the HTTP
 * application (with SIGINT/SIGTERM graceful shutdown). Returns the process
 * exit code; the caller (`src/index.ts`) assigns it to `process.exitCode`.
 */
export async function runCli(
  argv: readonly string[],
  io: Partial<CliIo> = {},
): Promise<number> {
  const writeOut = io.stdout ?? ((text: string): void => {
    process.stdout.write(text);
  });
  const writeErr = io.stderr ?? ((text: string): void => {
    process.stderr.write(text);
  });

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (error: unknown) {
    writeErr(`${errorText(error)}\n\n${formatCliHelp(APP_VERSION)}`);
    return 1;
  }
  if (parsed.help) {
    writeOut(formatCliHelp(APP_VERSION));
    return 0;
  }
  if (parsed.version) {
    writeOut(`${APP_VERSION}\n`);
    return 0;
  }

  try {
    const env = nodePlatform.env;
    const host = parsed.host ?? envValue(env, 'MC_AGENT_HOST') ?? DEFAULT_APP_HOST;
    const envPort = envValue(env, 'MC_AGENT_PORT');
    const port = parsed.port
      ?? (envPort !== undefined ? parsePortValue(envPort, 'MC_AGENT_PORT') : DEFAULT_APP_PORT);
    const cliLogger = parsed.quiet === true ? createStderrLogger({ quiet: true }) : undefined;
    const restoreConnect = consumeRestartSessionSnapshot(cliLogger);
    const running = await startApplication({
      host,
      port,
      ...(parsed.webRoot !== undefined ? { webRoot: parsed.webRoot } : {}),
      handleSignals: true,
      ...(parsed.hotReload !== undefined ? { hotReload: parsed.hotReload } : {}),
      ...(cliLogger !== undefined ? { logger: cliLogger } : {}),
    });
    if (restoreConnect !== undefined) {
      // Reconnect the previously active Minecraft session asynchronously so
      // HTTP/MCP is immediately ready while the game client rejoins.
      void running.manager.connect(restoreConnect).catch((error: unknown) => {
        logSafely(cliLogger ?? running.services.logger, 'warn', 'hot restart: auto-reconnect failed', {
          host: restoreConnect.host,
          port: restoreConnect.port,
          error: errorText(error),
        });
      });
    }
    if (parsed.quiet !== true) {
      writeOut(`minecraft-agent-mux ${APP_VERSION} listening on ${running.url}\n`);
      writeOut(`  WebUI  ${running.url}/ui/\n  MCP    ${running.url}/mcp\n  Health ${running.url}/healthz\n`);
    }
    return 0;
  } catch (error: unknown) {
    writeErr(`error: ${errorText(error)}\n`);
    return 1;
  }
}
