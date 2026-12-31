/**
 * Session manager for the redesigned runtime.
 *
 * Owns the single active game session of a process:
 *  - resolves/probes/routes connection requests through the session runtime
 *    (`src/runtime/session/**`); only the low-level Mineflayer/HeadlessMC
 *    backend classes are still constructed from legacy as a transition seam;
 *  - connects a raw backend and creates a session-scoped `SessionRuntime`
 *    (`createSessionRuntime`), starting it once the backend is in world;
 *  - disposes the runtime and disconnects the raw backend on switch,
 *    disconnect or shutdown, without ever closing the process core / DB;
 *  - exposes `status`/`current`, change subscriptions and the callback bundle
 *    consumed by the HTTP app server (`SessionControlPort`).
 *
 * Mutating calls (`connect`/`disconnect`/`shutdown`) are serialized FIFO;
 * `status`/`current` stay readable while a connection attempt is pending.
 * `shutdown()` is a terminal, idempotent operation: after it starts, queued
 * `connect` calls fail with `CANCELLED`. There is no automatic reconnect.
 */
import type { EnvPort, LoggerPort, SessionIdentity } from '../ports/index.ts';
import { AgentError, CODES, toAgentError, type AgentErrorJson } from '../shared/errors.ts';
import { perceptionScopeKey, zoneActorRefFromIdentity } from '../modules/perception/index.ts';
import {
  createSessionRuntime,
  type SessionCoreDeps,
  type SessionRuntime,
  type SessionRuntimeOptions,
} from './session-runtime.ts';
import {
  asRecord,
  errorMessage,
  isObjectLike,
  isRecord,
  readProp,
  stringField,
  type ConnectRequest,
  type ConnectedBackend,
  type SessionOwnerRef,
} from '../runtime/session/types.ts';
import {
  buildIdentity,
  readIdentitySeed,
} from '../runtime/session/identity.ts';
import {
  invalidArgs,
  normalizeConnectRequest,
  optionalBoolean,
  optionalTrimmedString,
  parseOwner,
  type NormalizedConnectRequest,
} from '../runtime/session/request.ts';
import {
  createDefaultConnectBackend,
  type LegacyRoutingOverrides,
} from '../runtime/session/connector.ts';

export type {
  ConnectRequest,
  ConnectedBackend,
} from '../runtime/session/types.ts';
export type {
  LegacyAdapterRegistryLike,
  LegacyBackendRegistryLike,
  LegacyDecideOptions,
  LegacyHeadlessMcBackendOptions,
  LegacyMineflayerBackendOptions,
  LegacyProbeOptions,
  LegacyRoutingOverrides,
  LegacyServerCacheLike,
} from '../runtime/session/connector.ts';

import { HeadlessMcBackend } from '../backends/headlessmc.ts';
import { MineflayerBackend } from '../backends/mineflayer.ts';
import type * as SessionRuntimeModule from './session-runtime.ts';
import { createVersionedModuleImporter } from '../runtime/versioned-module-import.ts';

/* -------------------------------------------------------------------------- */
/* Public contracts                                                           */
/* -------------------------------------------------------------------------- */

/** Session owner identity (`config.companion.owner`, request or backend-reported). */
export type SessionOwner = SessionOwnerRef;

/** Options accepted by {@link SessionManager.disconnect}. */
export interface DisconnectOptions {
  readonly reason?: string;
  readonly force?: boolean;
  /** Forwarded to the raw backend (HeadlessMC keeps its client JVM running). */
  readonly keepClient?: boolean;
}

/** Result of {@link SessionManager.disconnect}; resolves even when cleanup fails. */
export interface DisconnectResult {
  readonly ok: boolean;
  /** True when the active session was removed (idempotent, also when none existed). */
  readonly disconnected: boolean;
  readonly wasConnected: boolean;
  readonly mode?: string;
  readonly backend?: string;
  /** Cleanup error summary (isolated: never rejects the disconnect). */
  readonly error?: string;
}

/** Successful result of {@link SessionManager.connect}. */
export interface ConnectResult {
  readonly ok: true;
  readonly connected: true;
  readonly reused: boolean;
  readonly identity: SessionIdentity;
  readonly scopeKey: string;
  readonly mode: string;
  /** Backend kind (`mineflayer` / `headlessmc` / custom fallback). */
  readonly backend: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly owner?: SessionOwner;
  readonly connectedAt: string;
  readonly probe?: unknown;
  readonly decision?: unknown;
  readonly fromCache?: boolean;
  readonly runtime: SessionRuntime;
}

/** Read-only snapshot of the active session returned by {@link SessionManager.current}. */
export interface ActiveSessionSnapshot {
  readonly identity: SessionIdentity;
  readonly scopeKey: string;
  readonly runtime: SessionRuntime;
  readonly backend: unknown;
  readonly mode: string;
  readonly backendKind: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly owner?: SessionOwner;
  readonly connectedAt: string;
  readonly probe?: unknown;
  readonly decision?: unknown;
  readonly fromCache: boolean;
}

/** Lifecycle change event delivered to `onChange` subscribers. */
export interface SessionChangeEvent {
  readonly type: 'connecting' | 'connected' | 'connect-failed' | 'disconnected' | 'shutdown';
  readonly snapshot: ActiveSessionSnapshot | null;
  readonly reason?: string;
  readonly reused?: boolean;
  readonly error?: AgentErrorJson;
}

/** Callback bundle assignable to the HTTP app server's `SessionControlPort`. */
export interface SessionControlHooks {
  status(): Promise<Record<string, unknown>>;
  connect(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  disconnect(input?: Record<string, unknown>): Promise<DisconnectResult>;
}

/** Runtime options forwarded to `createSessionRuntime` (core/backend/identity are supplied by the manager). */
export type SessionRuntimeOverrides = Omit<SessionRuntimeOptions, 'core' | 'backend' | 'identity' | 'zoneActorRef'>;

/** Construction options for {@link createSessionManager}. */
export interface SessionManagerOptions {
  /** Process-wide collaborators (a full `ProcessCore` or the narrow fake core). */
  readonly core: SessionCoreDeps;
  readonly logger?: LoggerPort;
  /** Forwarded to `createSessionRuntime` (owner/username/passive/services overrides, ...). */
  readonly runtimeOptions?: SessionRuntimeOverrides;
  /** Replace the whole backend resolution/connection pipeline. */
  readonly connectBackend?: (request: ConnectRequest) => Promise<ConnectedBackend>;
  /** Replace the session runtime factory (default `createSessionRuntime`). */
  readonly createRuntime?: (options: SessionRuntimeOptions) => Promise<SessionRuntime>;
  /** Called after the session runtime is started and saved as active. */
  readonly onRuntimeCreated?: (runtime: SessionRuntime, identity: SessionIdentity) => void | Promise<void>;
  /** Called after the active runtime/backend were torn down (also on failed hook startup). */
  readonly onRuntimeDisposed?: (runtime: SessionRuntime, identity: SessionIdentity) => void | Promise<void>;
  /** `MC_AGENT_SERVERS_FILE` override for the session config loader. */
  readonly configPath?: string;
  /** Pre-loaded config object; skips `loadConfig`. */
  readonly config?: unknown;
  /** Environment port used as config-path fallback. */
  readonly env?: EnvPort;
  /**
   * Test seams over the default connector components. Production callers omit
   * this; defaults are the migrated `src/runtime/session/**` modules.
   */
  readonly legacy?: LegacyRoutingOverrides;
}

/** Single-session lifecycle manager. There is no implicit reconnect. */
export interface SessionManager {
  /** Connect (or reuse) the single active session; serialized with other mutations. */
  connect(request: ConnectRequest): Promise<ConnectResult>;
  /** Dispose the active runtime and disconnect its backend (idempotent, errors isolated). */
  disconnect(options?: DisconnectOptions): Promise<DisconnectResult>;
  /** JSON-friendly status snapshot; never throws. */
  status(): Promise<Record<string, unknown>>;
  /** Current active session snapshot, or null. */
  current(): ActiveSessionSnapshot | null;
  /** Callbacks for `createAppServer({ session: manager.bindServerHooks() })`. */
  bindServerHooks(): SessionControlHooks;
  /** Terminal idempotent shutdown: disconnects the session but never closes the process core. */
  shutdown(): Promise<void>;
  /** Subscribe to lifecycle changes; returns an unsubscribe function. */
  onChange(listener: (event: SessionChangeEvent) => void): () => void;
  /** Rebuilds connection-scoped services while retaining the connected backend. */
  reloadRuntime(reason?: string): Promise<SessionRuntimeReloadResult>;
}

export interface SessionRuntimeReloadResult {
  readonly ok: boolean;
  readonly reason: string;
  readonly reloadedAt: number;
  readonly preservedConnection: boolean;
  readonly modules: readonly string[];
  readonly deferred?: boolean;
  readonly error?: string;
}

/* -------------------------------------------------------------------------- */
/* Internal types and guards                                                  */
/* -------------------------------------------------------------------------- */

type UnknownRecord = Record<string, unknown>;
type LogLevel = 'debug' | 'info' | 'warn' | 'error';

function safeLog(
  logger: LoggerPort | undefined,
  level: LogLevel,
  message: string,
  extra?: unknown,
): void {
  if (logger === undefined) return;
  try {
    logger[level](message, extra);
  } catch {
    // A logging sink must never break the session lifecycle.
  }
}
interface NormalizedDisconnectOptions {
  readonly reason?: string;
  readonly force: boolean;
  readonly keepClient?: boolean;
}

function normalizeDisconnectOptions(raw: unknown): NormalizedDisconnectOptions {
  if (raw === undefined || raw === null) return { force: false };
  if (!isRecord(raw)) throw invalidArgs('Disconnect options must be an object');
  const reason = optionalTrimmedString(raw['reason'], 'reason');
  const force = optionalBoolean(raw['force'], 'force');
  const keepClient = optionalBoolean(raw['keepClient'], 'keepClient');
  return {
    force: force === true,
    ...(reason !== undefined ? { reason } : {}),
    ...(keepClient !== undefined ? { keepClient } : {}),
  };
}
function ownerFromConfigRecord(config: UnknownRecord): SessionOwnerRef | undefined {
  const companion = asRecord(config['companion']);
  const fromCompanion = parseOwner(companion['owner'], false);
  if (fromCompanion !== undefined) return fromCompanion;
  return parseOwner(config['owner'], false);
}

async function readBackendStateSafe(backend: unknown): Promise<UnknownRecord | null> {
  const stateFn = readProp(backend, 'state');
  if (typeof stateFn !== 'function') return null;
  try {
    const raw: unknown = (stateFn as unknown as (this: unknown) => unknown).call(backend);
    const value: unknown = await Promise.resolve(raw);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

async function disconnectBackendSafely(
  backend: unknown,
  payload: UnknownRecord,
  logger: LoggerPort | undefined,
): Promise<string | undefined> {
  const disconnectFn = readProp(backend, 'disconnect');
  if (typeof disconnectFn !== 'function') return undefined;
  try {
    await Promise.resolve(
      (disconnectFn as unknown as (this: unknown, options: UnknownRecord) => unknown).call(backend, payload),
    );
    return undefined;
  } catch (error) {
    const message = errorMessage(error);
    safeLog(logger, 'warn', 'session-manager: backend disconnect failed', { error: message });
    return message;
  }
}
/* -------------------------------------------------------------------------- */
/* Manager factory                                                            */
/* -------------------------------------------------------------------------- */

interface ActiveSession extends ActiveSessionSnapshot {
  readonly zoneActorRef: string | undefined;
  readonly requestedUsername: string;
  readonly auth: string | undefined;
  readonly version: string | undefined;
  readonly clientMods: readonly string[] | undefined;
}

interface TeardownResult {
  readonly wasConnected: boolean;
  readonly mode?: string;
  readonly backendKind?: string;
  readonly error?: string;
}

interface RuntimeOptionsContext {
  readonly core: SessionCoreDeps;
  readonly runtimeOptions: SessionRuntimeOverrides | undefined;
  readonly backend: unknown;
  readonly identity: SessionIdentity;
  readonly owner: SessionOwnerRef | undefined;
  readonly username: string | undefined;
  readonly zoneActorRef: string | undefined;
  readonly logger: LoggerPort | undefined;
}

function buildRuntimeOptions(context: RuntimeOptionsContext): SessionRuntimeOptions {
  const { runtimeOptions, core, backend, identity, owner, username, zoneActorRef, logger } = context;
  const runtimeLogger = runtimeOptions?.logger ?? logger;
  return {
    ...runtimeOptions,
    core,
    backend,
    identity,
    ...(owner !== undefined ? { owner } : {}),
    ...(username !== undefined && username !== '' ? { username } : {}),
    ...(zoneActorRef !== undefined ? { zoneActorRef } : {}),
    ...(runtimeLogger !== undefined ? { logger: runtimeLogger } : {}),
  };
}

function snapshotOf(session: ActiveSession): ActiveSessionSnapshot {
  return {
    identity: session.identity,
    scopeKey: session.scopeKey,
    runtime: session.runtime,
    backend: session.backend,
    mode: session.mode,
    backendKind: session.backendKind,
    host: session.host,
    port: session.port,
    username: session.username,
    ...(session.owner !== undefined ? { owner: session.owner } : {}),
    connectedAt: session.connectedAt,
    ...(session.probe !== undefined ? { probe: session.probe } : {}),
    ...(session.decision !== undefined ? { decision: session.decision } : {}),
    fromCache: session.fromCache,
  };
}

function toConnectResult(session: ActiveSession, reused: boolean): ConnectResult {
  return {
    ok: true,
    connected: true,
    reused,
    identity: session.identity,
    scopeKey: session.scopeKey,
    mode: session.mode,
    backend: session.backendKind,
    host: session.host,
    port: session.port,
    username: session.username,
    ...(session.owner !== undefined ? { owner: session.owner } : {}),
    connectedAt: session.connectedAt,
    ...(session.probe !== undefined ? { probe: session.probe } : {}),
    ...(session.decision !== undefined ? { decision: session.decision } : {}),
    ...(session.fromCache ? { fromCache: true } : {}),
    runtime: session.runtime,
  };
}

function publicConnectResult(result: ConnectResult): Record<string, unknown> {
  return {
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
    ...(result.owner !== undefined ? { owner: result.owner } : {}),
    connectedAt: result.connectedAt,
    ...(result.probe !== undefined ? { probe: result.probe } : {}),
    ...(result.decision !== undefined ? { decision: result.decision } : {}),
    ...(result.fromCache === true ? { fromCache: true } : {}),
    runtime: {
      scopeKey: result.scopeKey,
      mode: result.mode,
      disposed: result.runtime.disposed,
    },
  };
}

function decorateConnectError(
  error: unknown,
  host: string,
  port: number,
  decision: unknown,
): AgentError {
  const base = toAgentError(error, CODES.CONNECT_FAILED);
  const decisionRecord = isRecord(decision) ? decision : null;
  const mode = decisionRecord !== null ? stringField(decisionRecord, 'mode') : undefined;
  const backendKind = decisionRecord !== null ? stringField(decisionRecord, 'backend') : undefined;
  if (base.mode === undefined && mode !== undefined) base.mode = mode;
  if (base.backend === undefined && backendKind !== undefined) base.backend = backendKind;
  const details = isRecord(base.details) ? base.details : {};
  base.details = { ...details, host, port };
  return base;
}

function hotSwapBackendMethods(backend: unknown, freshCtor: unknown): number {
  if (!isObjectLike(backend) || typeof freshCtor !== 'function') return 0;
  let oldProto = Object.getPrototypeOf(backend) as object | null;
  let freshProto = (freshCtor as { prototype?: object }).prototype ?? null;
  let swapped = 0;
  while (oldProto !== null && oldProto !== Object.prototype && freshProto !== null
    && freshProto !== Object.prototype
    && (freshProto as { constructor?: { name?: string } }).constructor?.name !== 'EventEmitter') {
    for (const name of Object.getOwnPropertyNames(freshProto)) {
      if (name === 'constructor') continue;
      const desc = Object.getOwnPropertyDescriptor(freshProto, name);
      if (desc === undefined) continue;
      Object.defineProperty(oldProto, name, desc);
      swapped += 1;
    }
    oldProto = Object.getPrototypeOf(oldProto) as object | null;
    freshProto = Object.getPrototypeOf(freshProto) as object | null;
  }
  return swapped;
}

function backendLooksReady(backend: unknown): boolean {
  if (!isObjectLike(backend)) return false;
  if (readProp(backend, 'connected') === false) return false;
  if (readProp(backend, 'inWorld') === false) return false;
  return true;
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Creates the session manager owning the single active game session.
 *
 * The default connector uses the migrated `src/runtime/session/**` pipeline
 * (config/probe/router/adapters/cache/backend-registry). Only the concrete
 * low-level backend class constructors still transition through legacy
 * backends; inject `connectBackend`/`legacy` overrides in tests or hosts.
 */
export function createSessionManager(options: SessionManagerOptions): SessionManager {
  const {
    core,
    logger,
    runtimeOptions,
    onRuntimeCreated,
    onRuntimeDisposed,
  } = options;
  let MineflayerBackendClass = MineflayerBackend;
  let HeadlessMcBackendClass = HeadlessMcBackend;
  const makeDefaultConnector = (factory = createDefaultConnectBackend): ReturnType<typeof createDefaultConnectBackend> =>
    factory({
      ...(options.config !== undefined ? { config: options.config } : {}),
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(logger !== undefined ? { logger } : {}),
      ...(options.legacy !== undefined ? { legacy: options.legacy } : {}),
      createMineflayerBackend: (backendOptions) => new MineflayerBackendClass(backendOptions),
      createHeadlessMcBackend: (backendOptions) => new HeadlessMcBackendClass(backendOptions),
    });
  let connectBackendFn = options.connectBackend ?? makeDefaultConnector();
  let createRuntimeFn = options.createRuntime ?? createSessionRuntime;
  const optionConfigOwner = options.config !== undefined && isRecord(options.config)
    ? ownerFromConfigRecord(options.config)
    : undefined;

  let active: ActiveSession | null = null;
  let lastError: AgentError | null = null;
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;
  let tail: Promise<void> = Promise.resolve();
  let pendingMutations = 0;
  let connecting = false;
  const listeners = new Set<(event: SessionChangeEvent) => void>();

  function emitChange(event: SessionChangeEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        safeLog(logger, 'warn', 'session-manager: onChange listener failed', {
          error: errorMessage(error),
        });
      }
    }
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    pendingMutations += 1;
    const result = tail.then(operation);
    tail = result.then(
      (): void => {
        pendingMutations -= 1;
      },
      (): void => {
        pendingMutations -= 1;
      },
    );
    return result;
  }

  function canReuse(request: NormalizedConnectRequest): boolean {
    const session = active;
    if (session === null) return false;
    if (session.runtime.disposed) return false;
    if (request.reconnect || request.forceReconnect) return false;
    if (session.host !== request.host || session.port !== request.port) return false;
    if (request.username !== undefined
      && request.username !== session.username
      && request.username !== session.requestedUsername) {
      return false;
    }
    if (request.modeKind !== 'auto' && request.mode !== session.mode) return false;
    if (request.auth !== undefined && session.auth !== request.auth) return false;
    if (request.version !== undefined && session.version !== request.version) return false;
    if (request.clientMods !== undefined && !sameStringList(request.clientMods, session.clientMods)) {
      return false;
    }
    return backendLooksReady(session.backend);
  }

  async function disposeRuntimeSafely(runtime: SessionRuntime, context: string): Promise<string | undefined> {
    try {
      await runtime.dispose();
      return undefined;
    } catch (error) {
      const message = errorMessage(error);
      safeLog(logger, 'warn', `session-manager: runtime dispose failed (${context})`, { error: message });
      return message;
    }
  }

  async function notifyDisposed(runtime: SessionRuntime, identity: SessionIdentity): Promise<void> {
    if (onRuntimeDisposed === undefined) return;
    try {
      await onRuntimeDisposed(runtime, identity);
    } catch (error) {
      safeLog(logger, 'warn', 'session-manager: onRuntimeDisposed hook failed', {
        error: errorMessage(error),
      });
    }
  }

  async function teardownActive(context: {
    readonly reason: string;
    readonly force: boolean;
    readonly keepClient?: boolean;
    readonly shutdown?: boolean;
  }): Promise<TeardownResult> {
    const session = active;
    if (session === null) return { wasConnected: false };

    const errors: string[] = [];
    const runtimeError = await disposeRuntimeSafely(session.runtime, context.reason);
    if (runtimeError !== undefined) errors.push(`runtime: ${runtimeError}`);

    const payload: UnknownRecord = {
      force: context.force,
      ...(context.keepClient !== undefined ? { keepClient: context.keepClient } : {}),
      ...(context.shutdown === true ? { shutdown: true } : {}),
    };
    const backendError = await disconnectBackendSafely(session.backend, payload, logger);
    if (backendError !== undefined) errors.push(`backend: ${backendError}`);

    active = null;
    await notifyDisposed(session.runtime, session.identity);
    emitChange({ type: 'disconnected', snapshot: null, reason: context.reason });
    return {
      wasConnected: true,
      mode: session.mode,
      backendKind: session.backendKind,
      ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    };
  }

  async function doConnect(raw: unknown): Promise<ConnectResult> {
    if (shuttingDown) {
      throw new AgentError(CODES.CANCELLED, 'Session manager is shutting down; connect is not allowed');
    }
    const request = normalizeConnectRequest(raw);
    if (canReuse(request)) {
      const reusable = active;
      if (reusable !== null) {
        emitChange({ type: 'connected', snapshot: snapshotOf(reusable), reused: true });
        return toConnectResult(reusable, true);
      }
    }

    if (active !== null) {
      await teardownActive({ reason: 'switching session', force: false });
    }

    emitChange({
      type: 'connecting',
      snapshot: null,
      reason: `connecting ${request.host}:${request.port}`,
    });

    connecting = true;
    let connected: ConnectedBackend | null = null;
    let runtime: SessionRuntime | null = null;
    let identity: SessionIdentity | null = null;
    let session: ActiveSession | null = null;
    let decision: unknown;
    try {
      connected = await connectBackendFn(request.request);
      const connectedRecord = asRecord(connected);
      const rawBackend = connectedRecord['backend'];
      if (!isObjectLike(rawBackend)) {
        throw new AgentError(CODES.CONNECT_FAILED, 'connectBackend must resolve to an object backend', {
          host: request.host,
          port: request.port,
        });
      }
      decision = connectedRecord['decision'];
      const probe = connectedRecord['probe'];
      const state = await readBackendStateSafe(rawBackend);
      identity = buildIdentity(request, readIdentitySeed(connectedRecord['identity']), rawBackend, state ?? undefined);

      const connectedOwner = parseOwner(connectedRecord['owner'], false);
      const owner = runtimeOptions?.ownerConfig
        ?? runtimeOptions?.owner
        ?? request.owner
        ?? connectedOwner
        ?? optionConfigOwner;
      const connectedUsername = stringField(connectedRecord, 'username');
      const observedUsername = stringField(state ?? {}, 'username') ?? stringField(state ?? {}, 'playerName');
      const username = observedUsername ?? connectedUsername ?? runtimeOptions?.username ?? request.username;
      const zoneActorRef = zoneActorRefFromIdentity(stringField(state ?? {}, 'uuid'), observedUsername);
      const backendKind = stringField(connectedRecord, 'backendKind')
        ?? stringField(asRecord(rawBackend), 'name')
        ?? (request.modeKind === 'auto' ? 'custom' : request.mode);
      const mode = stringField(connectedRecord, 'mode')
        ?? (request.modeKind === 'auto' ? backendKind : request.mode);

      runtime = await createRuntimeFn(buildRuntimeOptions({
        core,
        runtimeOptions,
        backend: rawBackend,
        identity,
        owner,
        username,
        zoneActorRef,
        logger,
      }));
      runtime.start();

      const connectedAt = core.platform.clock.nowIso();
      const scopeKey = typeof runtime.scopeKey === 'string' && runtime.scopeKey !== ''
        ? runtime.scopeKey
        : perceptionScopeKey(identity);
      const activeSession: ActiveSession = {
        identity,
        scopeKey,
        runtime,
        backend: rawBackend,
        mode,
        backendKind,
        host: request.host,
        port: request.port,
        username: username ?? '',
        zoneActorRef,
        requestedUsername: stringField(connectedRecord, 'requestedUsername') ?? request.username ?? username ?? '',
        ...(owner !== undefined ? { owner } : {}),
        connectedAt,
        ...(probe !== undefined ? { probe } : {}),
        ...(decision !== undefined ? { decision } : {}),
        fromCache: connectedRecord['fromCache'] === true,
        auth: request.auth ?? stringField(connectedRecord, 'auth'),
        version: request.version ?? stringField(connectedRecord, 'version'),
        clientMods: request.clientMods,
      };
      session = activeSession;
      active = activeSession;

      if (onRuntimeCreated !== undefined) {
        await onRuntimeCreated(runtime, identity);
      }
      lastError = null;
      connecting = false;
      emitChange({ type: 'connected', snapshot: snapshotOf(activeSession), reused: false });
      return toConnectResult(activeSession, false);
    } catch (error) {
      connecting = false;
      if (session !== null) {
        await disposeRuntimeSafely(session.runtime, 'failed hook startup');
        const payload: UnknownRecord = { force: false };
        await disconnectBackendSafely(session.backend, payload, logger);
        active = null;
        await notifyDisposed(session.runtime, session.identity);
      } else {
        if (runtime !== null) {
          await disposeRuntimeSafely(runtime, 'failed connect');
          if (identity !== null) await notifyDisposed(runtime, identity);
        }
        if (connected !== null) {
          const rawBackend = asRecord(connected)['backend'];
          if (isObjectLike(rawBackend)) {
            const payload: UnknownRecord = { force: false };
            await disconnectBackendSafely(rawBackend, payload, logger);
          }
        }
      }
      const decorated = decorateConnectError(error, request.host, request.port, decision);
      lastError = decorated;
      emitChange({
        type: 'connect-failed',
        snapshot: active === null ? null : snapshotOf(active),
        error: decorated.toJSON(),
        reason: decorated.message,
      });
      throw decorated;
    }
  }

  function connect(request: ConnectRequest): Promise<ConnectResult> {
    return enqueue((): Promise<ConnectResult> => doConnect(request));
  }

  function disconnect(disconnectOptions: DisconnectOptions = {}): Promise<DisconnectResult> {
    return enqueue(async (): Promise<DisconnectResult> => {
      const normalized = normalizeDisconnectOptions(disconnectOptions);
      const result = await teardownActive({
        reason: normalized.reason ?? 'disconnect',
        force: normalized.force,
        ...(normalized.keepClient !== undefined ? { keepClient: normalized.keepClient } : {}),
      });
      return {
        ok: true,
        disconnected: true,
        wasConnected: result.wasConnected,
        ...(result.mode !== undefined ? { mode: result.mode } : {}),
        ...(result.backendKind !== undefined ? { backend: result.backendKind } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    });
  }

  async function status(): Promise<Record<string, unknown>> {
    const base: Record<string, unknown> = {
      ok: true,
      shuttingDown,
      changing: pendingMutations > 0,
      connecting,
      lastError: lastError !== null ? lastError.toJSON() : null,
    };
    try {
      const session = active;
      if (session === null) {
        return {
          ...base,
          connected: false,
          inWorld: false,
          host: null,
          port: null,
          username: null,
          owner: null,
          mode: null,
          backend: null,
          decision: null,
          identity: null,
          scopeKey: null,
          connectedAt: null,
          state: null,
        };
      }
      const state = await readBackendStateSafe(session.backend);
      const stateConnected = state !== null && typeof state['connected'] === 'boolean'
        ? state['connected']
        : undefined;
      const backendConnected = readProp(session.backend, 'connected');
      const connected = stateConnected ?? (typeof backendConnected === 'boolean' ? backendConnected : true);
      const stateInWorld = state !== null && typeof state['inWorld'] === 'boolean' ? state['inWorld'] : undefined;
      const backendInWorld = readProp(session.backend, 'inWorld');
      const inWorld = stateInWorld ?? (typeof backendInWorld === 'boolean' ? backendInWorld : connected);
      return {
        ...base,
        connected,
        inWorld,
        host: session.host,
        port: session.port,
        username: session.username,
        owner: session.owner ?? null,
        mode: session.mode,
        backend: session.backendKind,
        decision: session.decision ?? null,
        identity: session.identity,
        scopeKey: session.scopeKey,
        connectedAt: session.connectedAt,
        fromCache: session.fromCache,
        state: state ?? null,
        runtimeDisposed: session.runtime.disposed,
      };
    } catch (error) {
      return {
        ...base,
        connected: false,
        inWorld: false,
        statusError: errorMessage(error),
      };
    }
  }

  function current(): ActiveSessionSnapshot | null {
    return active === null ? null : snapshotOf(active);
  }

  function reloadRuntime(reason = 'automatic file change'): Promise<SessionRuntimeReloadResult> {
    return enqueue(async (): Promise<SessionRuntimeReloadResult> => {
      const session = active;
      const previous = session?.runtime;
      const report = (result: Pick<SessionRuntimeReloadResult, 'ok' | 'modules' | 'error' | 'deferred'>): SessionRuntimeReloadResult => ({
        ...result, reason, reloadedAt: Date.now(), preservedConnection: session !== null && backendLooksReady(session.backend),
      });
      const deferred = (): SessionRuntimeReloadResult => report({ ok: false, modules: [], deferred: true });
      if (shuttingDown) return report({ ok: false, modules: [], error: 'Session manager is shutting down' });
      if (options.createRuntime !== undefined) return report({ ok: true, modules: [] });
      let replacement: SessionRuntime | null = null;
      let paused = false;
      let startIdle = false;
      let importer: ReturnType<typeof createVersionedModuleImporter> | undefined;
      try {
        if (await previous?.isBusyForReload()) return deferred();
        importer = createVersionedModuleImporter();
        const module = await importer.importModule<typeof SessionRuntimeModule>(new URL('./session-runtime.ts', import.meta.url));
        let freshMineflayerCtor: typeof MineflayerBackend | null = null;
        let freshHeadlessMcCtor: typeof HeadlessMcBackend | null = null;
        if (session === null || session.backendKind === 'mineflayer') {
          const mf = await importer.importModule<{ MineflayerBackend?: typeof MineflayerBackend }>(
            new URL('../backends/mineflayer.ts', import.meta.url),
          );
          if (typeof mf.MineflayerBackend === 'function') freshMineflayerCtor = mf.MineflayerBackend;
        }
        if (session === null || session.backendKind === 'headlessmc') {
          const hm = await importer.importModule<{ HeadlessMcBackend?: typeof HeadlessMcBackend }>(
            new URL('../backends/headlessmc.ts', import.meta.url),
          );
          if (typeof hm.HeadlessMcBackend === 'function') freshHeadlessMcCtor = hm.HeadlessMcBackend;
        }
        if (session !== null && previous !== undefined) {
          if (await previous.isBusyForReload()) return deferred();
          replacement = await module.createSessionRuntime({
            ...buildRuntimeOptions({ core, runtimeOptions, backend: session.backend, identity: session.identity,
              owner: session.owner, username: session.username, zoneActorRef: session.zoneActorRef, logger }),
            droneRecorder: previous.droneRecorder,
          });
          startIdle = previous.idleController?.summary().active === true;
          paused = await previous.stopForReload();
          if (!paused) return deferred();
          if (freshMineflayerCtor !== null) {
            hotSwapBackendMethods(session.backend, freshMineflayerCtor);
            MineflayerBackendClass = freshMineflayerCtor;
          }
          if (freshHeadlessMcCtor !== null) {
            hotSwapBackendMethods(session.backend, freshHeadlessMcCtor);
            HeadlessMcBackendClass = freshHeadlessMcCtor;
          }
          replacement.start({ startIdle });
          if (onRuntimeCreated !== undefined) await onRuntimeCreated(replacement, session.identity);
          active = { ...session, runtime: replacement };
          replacement = null;
          await previous.discardForReload();
          await notifyDisposed(previous, session.identity);
          emitChange({ type: 'connected', snapshot: snapshotOf(active), reused: true, reason });
        }
        if (freshMineflayerCtor !== null) MineflayerBackendClass = freshMineflayerCtor;
        if (freshHeadlessMcCtor !== null) HeadlessMcBackendClass = freshHeadlessMcCtor;
        if (options.connectBackend === undefined) {
          const connectorMod = await importer.importModule<{ createDefaultConnectBackend?: typeof createDefaultConnectBackend }>(
            new URL('../runtime/session/connector.ts', import.meta.url),
          );
          if (typeof connectorMod.createDefaultConnectBackend === 'function') {
            connectBackendFn = makeDefaultConnector(connectorMod.createDefaultConnectBackend);
          }
        }
        createRuntimeFn = module.createSessionRuntime;
        return report({ ok: true, modules: [
          ...(session === null ? ['session-runtime-factory'] : [
            'session-runtime', 'navigation', 'perception', 'building', 'acquisition', 'combat', 'reflex', 'idle', 'automation', 'tool-registry',
          ]),
          ...(freshMineflayerCtor !== null ? ['mineflayer-backend-methods'] : []),
          ...(freshHeadlessMcCtor !== null ? ['headlessmc-backend-methods'] : []),
        ] });
      } catch (error: unknown) {
        safeLog(logger, 'warn', 'session-manager: hot runtime reload failed', { reason, error: errorMessage(error) });
        return report({ ok: false, modules: [], error: errorMessage(error) });
      } finally {
        if (replacement !== null) {
          await replacement.discardForReload().catch((error: unknown) => {
            safeLog(logger, 'warn', 'session-manager: candidate runtime cleanup failed', { error: errorMessage(error) });
          });
        }
        if (paused && active === session) previous?.start({ startIdle });
        importer?.close();
      }
    });
  }

  function bindServerHooks(): SessionControlHooks {
    return {
      status: (): Promise<Record<string, unknown>> => status(),
      connect: async (input: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const result = await connect(input as unknown as ConnectRequest);
        return publicConnectResult(result);
      },
      disconnect: (input: Record<string, unknown> = {}): Promise<DisconnectResult> =>
        disconnect(input),
    };
  }

  function shutdown(): Promise<void> {
    if (shutdownPromise !== null) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = enqueue(async (): Promise<void> => {
      try {
        await teardownActive({ reason: 'shutdown', force: false, shutdown: true });
      } catch (error) {
        safeLog(logger, 'warn', 'session-manager: shutdown teardown failed', {
          error: errorMessage(error),
        });
      }
      emitChange({ type: 'shutdown', snapshot: null, reason: 'shutdown' });
      listeners.clear();
    });
    return shutdownPromise;
  }

  function onChange(listener: (event: SessionChangeEvent) => void): () => void {
    listeners.add(listener);
    return (): void => {
      listeners.delete(listener);
    };
  }

  return {
    connect,
    disconnect,
    status,
    current,
    bindServerHooks,
    shutdown,
    onChange,
    reloadRuntime,
  };
}
