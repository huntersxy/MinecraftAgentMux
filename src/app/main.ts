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
import { readFileSync, statSync, watch } from 'node:fs';
import path from 'node:path';
import { clearInterval as nodeClearInterval, setInterval as nodeSetInterval } from 'node:timers';
import { fileURLToPath } from 'node:url';
import type { ZodError } from 'zod';

import type { EnvPort, LoggerPort, PlatformPorts } from '../ports/index.ts';
import { AgentError, CODES } from '../shared/errors.ts';
import type { ContextPacket, PassiveSchedulerPort } from '../modules/perception/index.ts';
import type { CompanionPosturePort, CompanionStatusSnapshot } from '../modules/companion/index.ts';
import { getIdlePreset } from '../modules/idle/index.ts';
import { createDomainToolDefinitionsFromRegistry } from '../runtime/tools/index.ts';
import { ALL_TOOL_DEFINITIONS, connectTool, disconnectTool } from '../tools/definitions/index.ts';
import { ToolRegistry, TOOL_ERROR_CODES } from '../tools/core/index.ts';
import type { ToolAudience, ToolCallContext, ToolCallResult, ToolRuntime } from '../tools/core/index.ts';
import { createProcessCore } from './runtime-core.ts';
import type { ProcessCore, ProcessCoreOptions } from './runtime-core.ts';
import { createSessionManager } from './session-manager.ts';
import type {
  ConnectRequest,
  ConnectResult,
  DisconnectOptions,
  DisconnectResult,
  SessionManager,
  SessionManagerOptions,
  SessionRuntimeOverrides,
} from './session-manager.ts';
import { createCompanionRuntime } from './companion-runtime.ts';
import type {
  CompanionContextBroker,
  CompanionRuntime,
  CompanionRuntimeOptions,
} from './companion-runtime.ts';
import { createAppServer, DEFAULT_APP_HOST, DEFAULT_APP_PORT } from '../interfaces/http/app-server.ts';
import type {
  AppCallerResolver,
  AppServer,
  AppServerAddress,
  AppServerOptions,
  AppServerServices,
} from '../interfaces/http/app-server.ts';
import type { LayerApiServices, LayerContextPackBuilder } from '../interfaces/http/layer-types.ts';
import type { DroneApiServices } from '../interfaces/http/drone-api.ts';
import type { MapApiServices } from '../interfaces/http/map-types.ts';
import { nodePlatform } from '../runtime/platform/node.ts';
import type { GameEventEnvelope } from '../runtime/backends/index.ts';
import { normalizeChatArgs } from '../shared/text-encoding.ts';
import { createStderrLogger } from './app-logger.ts';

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
/* Tool registry + dynamic tool runtime                                       */
/* -------------------------------------------------------------------------- */

/** Builds the registry of all static base/advanced tool definitions. */
export function createStaticToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  for (const definition of ALL_TOOL_DEFINITIONS) registry.register(definition);
  return registry;
}

/** Normalizes `mc_`-prefixed / short tool names to their short form. */
export function normalizeToolName(rawName: string): string {
  const trimmed = rawName.trim();
  return trimmed.startsWith('mc_') ? trimmed.slice(3) : trimmed;
}

interface ValidationIssue {
  readonly path: readonly (string | number)[];
  readonly code: string;
  readonly message: string;
}

function validationIssues(error: ZodError): readonly ValidationIssue[] {
  return error.issues.slice(0, 8).map((issue): ValidationIssue => ({
    path: issue.path.map((segment): string | number => (typeof segment === 'number' ? segment : String(segment))),
    code: issue.code,
    message: issue.message,
  }));
}

function zodInputError(tool: string, error: ZodError): AgentError {
  const issues = validationIssues(error);
  const first = issues[0];
  const pathText = first === undefined || first.path.length === 0 ? 'args' : first.path.join('.');
  const detail = first === undefined ? 'invalid arguments' : first.message;
  return new AgentError(CODES.INVALID_ARGS, `${tool} ${pathText}: ${detail}`, { tool, issues });
}

function parseConnectArgs(rawArgs: unknown): ConnectRequest {
  const parsed = connectTool.inputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) throw zodInputError('mc_connect', parsed.error);
  const data = parsed.data;
  let host = data.host?.trim();
  let port = data.port;
  if (data.hostPort !== undefined) {
    const separator = data.hostPort.lastIndexOf(':');
    const hostPart = separator > 0 ? data.hostPort.slice(0, separator).trim() : '';
    const portPart = separator > 0 ? Number(data.hostPort.slice(separator + 1)) : Number.NaN;
    if (host === undefined || host === '') host = hostPart;
    if (port === undefined && Number.isInteger(portPart)) port = portPart;
  }
  if (host === undefined || host === '') {
    throw new AgentError(CODES.INVALID_ARGS, 'mc_connect requires host or hostPort (host:port)', {
      tool: 'mc_connect',
    });
  }
  return {
    host,
    ...(port !== undefined ? { port } : {}),
    ...(data.username !== undefined ? { username: data.username } : {}),
    ...(data.mode !== undefined ? { mode: data.mode } : {}),
    ...(data.version !== undefined ? { version: data.version } : {}),
    ...(data.auth !== undefined ? { auth: data.auth } : {}),
    ...(data.reconnect === true ? { reconnect: true } : {}),
    ...(data.forceProbe === true ? { forceProbe: true } : {}),
    ...(data.timeoutMs !== undefined ? { timeoutMs: data.timeoutMs } : {}),
  };
}

function parseDisconnectArgs(rawArgs: unknown): DisconnectOptions {
  const parsed = disconnectTool.inputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) throw zodInputError('mc_disconnect', parsed.error);
  const rawRecord = isRecord(rawArgs) ? rawArgs : {};
  const force = rawRecord['force'];
  if (force !== undefined && typeof force !== 'boolean') {
    throw new AgentError(CODES.INVALID_ARGS, 'mc_disconnect force: expected boolean', {
      tool: 'mc_disconnect',
    });
  }
  return {
    ...(parsed.data.keepClient !== undefined ? { keepClient: parsed.data.keepClient } : {}),
    ...(force === true ? { force: true } : {}),
  };
}

function copyJsonField(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) return;
  try {
    const text = JSON.stringify(value);
    target[key] = JSON.parse(text) as unknown;
  } catch {
    // Optional non-serializable routing details are dropped from the summary.
  }
}

function summarizeConnectResult(result: ConnectResult): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    ok: true,
    connected: true,
    reused: result.reused,
    identity: result.identity,
    scopeKey: result.scopeKey,
    mode: result.mode,
    backend: result.backend,
    host: result.host,
    port: result.port,
    username: result.username,
    connectedAt: result.connectedAt,
  };
  if (result.owner !== undefined) summary['owner'] = result.owner;
  if (result.fromCache === true) summary['fromCache'] = true;
  copyJsonField(summary, 'probe', result.probe);
  copyJsonField(summary, 'decision', result.decision);
  return summary;
}

function summarizeDisconnectResult(result: DisconnectResult): Record<string, unknown> {
  return {
    ok: result.ok,
    disconnected: result.disconnected,
    wasConnected: result.wasConnected,
    ...(result.mode !== undefined ? { mode: result.mode } : {}),
    ...(result.backend !== undefined ? { backend: result.backend } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
}

/** JSON round-trip helper keeping lifecycle payloads free of non-serializable objects. */
function jsonSafeRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  try {
    const text = JSON.stringify(value);
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? { ...parsed } : {};
  } catch {
    return {};
  }
}

function wrapToolResult(summary: Record<string, unknown>): ToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(summary) }],
    structured: summary,
  };
}

function notConnectedError(rawName: string): AgentError {
  return new AgentError(CODES.NOT_CONNECTED, 'No active game session; call mc_connect first.', {
    tool: rawName,
  });
}

function enforceToolAudience(
  definition: { readonly audiences: readonly ToolAudience[] },
  ctx: ToolCallContext,
  rawName: string,
): void {
  const audience = ctx.audience ?? ctx.caller?.audience;
  if (audience === undefined || definition.audiences.includes(audience)) return;
  const tool = `mc_${normalizeToolName(rawName)}`;
  throw new AgentError(
    TOOL_ERROR_CODES.AUDIENCE_FORBIDDEN,
    `${tool} is not available to audience "${audience}"`,
    { tool, audience, allowedAudiences: [...definition.audiences] },
  );
}

/**
 * Builds the stable `toolRuntime` service for the HTTP app server.
 *
 * Lifecycle tools (`connect` / `status` when disconnected / `disconnect`) are
 * executed against the session manager directly (with the same Zod schemas and
 * audience guards as the declarative definitions). Every other tool is
 * forwarded to the *current* session runtime, preserving audience/caller and
 * cancellation fields; the runtime keeps its own identity and any image content
 * blocks it returns are passed through untouched.
 */
export function createDynamicToolRuntime(
  getManager: () => SessionManager | null,
  options: { readonly onOutgoingChat?: (message: string) => void } = {},
): Pick<ToolRuntime, 'invoke'> {
  return {
    async invoke(
      name: string,
      rawArgs?: unknown,
      ctx: ToolCallContext = {},
    ): Promise<ToolCallResult> {
      const shortName = normalizeToolName(name);
      const manager = getManager();
      if (shortName === 'connect' || shortName === 'disconnect') {
        if (manager === null) throw notConnectedError(name);
        if (shortName === 'connect') {
          enforceToolAudience(connectTool, ctx, name);
          const result = await manager.connect(parseConnectArgs(rawArgs));
          return wrapToolResult(jsonSafeRecord(summarizeConnectResult(result)));
        }
        enforceToolAudience(disconnectTool, ctx, name);
        const result = await manager.disconnect(parseDisconnectArgs(rawArgs));
        return wrapToolResult(jsonSafeRecord(summarizeDisconnectResult(result)));
      }

      const active = manager?.current() ?? null;
      if (active === null) {
        if (shortName === 'status') {
          if (manager === null) throw notConnectedError(name);
          return wrapToolResult(jsonSafeRecord(await manager.status()));
        }
        throw notConnectedError(name);
      }

      const audience: ToolAudience = ctx.audience ?? ctx.caller?.audience ?? 'worker';
      const result = await active.runtime.invokeTool(shortName, rawArgs, {
        audience,
        ...(ctx.caller !== undefined ? { caller: ctx.caller } : {}),
        ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}),
        ...(ctx.deadlineMs !== undefined ? { deadlineMs: ctx.deadlineMs } : {}),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      if (shortName === 'chat' && options.onOutgoingChat !== undefined && isRecord(rawArgs)) {
        try {
          const message = typeof rawArgs['message'] === 'string'
            ? rawArgs['message']
            : normalizeChatArgs(rawArgs).message;
          options.onOutgoingChat(message);
        } catch {
          // Echo suppression is best-effort; the chat itself already succeeded.
        }
      }
      return result;
    },
  };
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
  let hotReloadQueuedReason: string | null = null;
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

    /* Stable dynamic services: every getter reads `manager.current()` per request. */
    const staticRegistry = createStaticToolRegistry();
    // Clients often cache tools/list before a player has joined the world.
    if (processCore.presetRegistry) {
      for (const definition of createDomainToolDefinitionsFromRegistry(processCore.presetRegistry)) {
        staticRegistry.register(definition);
      }
    }
    const toolRuntime = createDynamicToolRuntime(
      (): SessionManager | null => manager,
      { onOutgoingChat: (message: string): void => { companion.companion.noteOutgoingChat(message); } },
    );

    const dynamicContext: LayerContextPackBuilder = async (query): Promise<ContextPacket> => {
      const broker = manager?.current()?.runtime.contextBroker;
      if (broker === undefined) {
        throw new AgentError(CODES.NOT_CONNECTED, 'No active game session context');
      }
      return await broker.build({
        audience: query.audience,
        ...(query.query !== undefined ? { query: query.query } : {}),
        ...(query.scope !== undefined ? { scope: query.scope } : {}),
      });
    };
    const layerServices: LayerApiServices = companion.layerServices({
      context: dynamicContext,
      identity: () => manager?.current()?.identity ?? null,
      ...(processCore.presetRegistry !== null ? { presets: processCore.presetRegistry } : {}),
      clock: processCore.platform.clock,
      logger,
      stream: { heartbeatMs: 15_000 },
    });

    const mapServices: MapApiServices = {
      clock: processCore.platform.clock,
      logger,
      ...(processCore.atlasRepository !== null ? { atlas: processCore.atlasRepository } : {}),
      getMapService: () => manager?.current()?.runtime.mapService,
      session: {
        currentScope: () => manager?.current()?.identity ?? null,
        identity: () => manager?.current()?.identity ?? null,
      },
      listScopes: () => {
        const active = manager?.current();
        return active === null || active === undefined ? [] : [active.scopeKey];
      },
      refresh: {
        refresh: async () => {
          const runtime = manager?.current()?.runtime;
          if (runtime === undefined) {
            return { accepted: false, reason: 'NO_ACTIVE_SESSION', message: 'No active session perception bridge to refresh' };
          }
          const bridge = runtime.protocolPerceptionBridge;
          if (bridge !== null) await bridge.refresh();
          const scanned = runtime.refreshSurfaceMap();
          return {
            accepted: true,
            message: scanned > 0
              ? `Refreshed surface map (${String(scanned)} cells following server view-distance)`
              : 'Protocol perception refreshed',
          };
        },
      },
    };

    const resolveCaller: AppCallerResolver = () => {
      const active = manager?.current();
      return active === null || active === undefined ? {} : { session: active.identity };
    };

    const webRoot = resolveWebRootPath(options.webRoot);
    if (webRoot === undefined && options.webRoot !== undefined) {
      logSafely(logger, 'warn', 'web root does not exist or is not a directory; WebUI disabled', {
        webRoot: options.webRoot,
      });
    }

    const droneServices: DroneApiServices = {
      getRecorder: () => manager?.current()?.runtime.droneRecorder ?? null,
      captureLive: (captureOptions) => manager?.current()?.runtime.captureDroneSnapshot(captureOptions) ?? null,
    };

    const services: AppServerServices = {
      toolRuntime,
      toolRegistry: staticRegistry,
      getToolRegistry: () => manager?.current()?.runtime.toolRegistry ?? staticRegistry,
      map: mapServices,
      layer: layerServices,
      drone: droneServices,
      build: async (input, signal) => {
        const active = manager?.current();
        const building = active?.runtime.buildingService;
        if (active === null || active === undefined || building === null || building === undefined) {
          throw new AgentError(CODES.NOT_CONNECTED, 'No active session building service');
        }
        return await building.handle(input, {
          identity: active.identity,
          ...(signal !== undefined ? { signal } : {}),
        });
      },
      idle: async (input) => {
        const active = sessionManager.current();
        const idleController = active?.runtime.idleController;
        if (idleController === null || idleController === undefined) {
          return { ok: false, error: 'NO_ACTIVE_SESSION' };
        }
        return await idleController.handle(input);
      },
      session: sessionManager.bindServerHooks(),
      status: () => sessionManager.status(),
      logger,
      mcp: {
        enabled: true,
        // Standalone MCP clients send no `x-mc-audience` header and need
        // lifecycle tools (`mc_connect`/`mc_disconnect`/`mc_chat`). Layered
        // Chat/Worker plugins explicitly send `x-mc-audience: chat|worker`
        // to stay strictly isolated.
        audience: 'admin',
        serverName: 'minecraft-agent-mux',
        serverVersion: APP_VERSION,
        instructions:
          'Check mc_status for connection. Prefer mc_survival for multi-step work. Submit one async script with loops and inventory checks or use preset mc_survival_iron. For long runs set background:true and check action status by taskId. Use mc_observe drone_image for blocked routes.',
      },
      resolveCaller,
      shutdown: () => {
        // The HTTP layer answers first; we close after it has had time to flush.
        setTimeout((): void => {
          void close();
        }, 25);
      },
      reloadRuntime: (reason) => sessionManager.reloadRuntime(reason),
      ...(webRoot !== undefined ? { webRoot } : {}),
      ...(ownerFallback !== undefined ? { ownerIdentity: ownerFallback } : {}),
      version: APP_VERSION,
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
      const scheduleHotReload = (reason: string, delayMs = 350): void => {
        if (closePromise !== null) return;
        if (hotReloadRunning) {
          hotReloadQueuedReason = reason;
          return;
        }
        if (hotReloadTimer !== null) clearTimeout(hotReloadTimer);
        hotReloadTimer = setTimeout((): void => {
          hotReloadTimer = null;
          if (closePromise !== null || hotReloadRunning) return;
          hotReloadRunning = true;
          let deferred = false;
          void server.reload(reason).then((result): void => {
            deferred = result.deferred === true;
            if (deferred) return;
            logSafely(logger, result.ok ? 'info' : 'warn', result.ok
              ? 'hot reload applied without closing game session'
              : 'hot reload failed', result);
          }).catch((error: unknown): void => {
            logSafely(logger, 'warn', 'hot reload failed', { error: errorText(error), reason });
          }).finally((): void => {
            hotReloadRunning = false;
            const queuedReason = hotReloadQueuedReason;
            hotReloadQueuedReason = null;
            if (queuedReason !== null) scheduleHotReload(queuedReason);
            else if (deferred) scheduleHotReload(reason, 2_000);
          });
        }, delayMs);
      };
      for (const directory of watchedDirectories) {
        try {
          hotReloadWatchers.push(watch(directory, { recursive: true }, (_event, filename) => {
            if (filename?.endsWith('.ts') === true) scheduleHotReload(filename);
          }));
        } catch (error: unknown) {
          logSafely(logger, 'warn', 'hot reload watcher unavailable', {
            directory,
            error: errorText(error),
          });
        }
      }
      logSafely(logger, 'info', 'hot reload enabled', { directories: watchedDirectories });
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
    const running = await startApplication({
      host,
      port,
      ...(parsed.webRoot !== undefined ? { webRoot: parsed.webRoot } : {}),
      handleSignals: true,
      ...(parsed.hotReload !== undefined ? { hotReload: parsed.hotReload } : {}),
      ...(parsed.quiet === true ? { logger: createStderrLogger({ quiet: true }) } : {}),
    });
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
