/**
 * Session manager for the redesigned runtime.
 *
 * Owns the single active game session of a process:
 *  - resolves/probes/routes connection requests (default implementation reuses
 *    the legacy low-level config/probe/router/backend components; never the
 *    legacy session controller);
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
import { perceptionScopeKey } from '../modules/perception/index.ts';
import {
  createSessionRuntime,
  type SessionCoreDeps,
  type SessionOwnerRef,
  type SessionRuntime,
  type SessionRuntimeOptions,
} from './session-runtime.ts';

import {
  loadConfig as legacyLoadConfig,
  serverConfigFor as legacyServerConfigFor,
} from '../legacy/config.js';
import { probeServer as legacyProbeServer } from '../legacy/core/probe.js';
import {
  decideMode as legacyDecideMode,
  parseRequestedMode as legacyParseRequestedMode,
} from '../legacy/core/router.js';
import {
  AdapterRegistry as LegacyAdapterRegistry,
  genericMarkerAdapter as legacyGenericMarkerAdapter,
} from '../legacy/core/adapters.js';
import { createDefaultBackendRegistry as legacyCreateBackendRegistry } from '../legacy/core/backend-registry.js';
import { ServerCache as LegacyServerCache } from '../legacy/core/cache.js';
import { MineflayerBackend as LegacyMineflayerBackend } from '../legacy/backends/mineflayer.js';
import { HeadlessMcBackend as LegacyHeadlessMcBackend } from '../legacy/backends/headlessmc.js';

/* -------------------------------------------------------------------------- */
/* Public contracts                                                           */
/* -------------------------------------------------------------------------- */

/** Session owner identity (`config.companion.owner`, request or backend-reported). */
export type SessionOwner = SessionOwnerRef;

/** Connection request accepted by {@link SessionManager.connect}. */
export interface ConnectRequest {
  /** Server hostname or IP (IPv6 without brackets is accepted). */
  readonly host: string;
  /** Server port, default 25565. */
  readonly port?: number;
  /** Bot/player username; defaults to server config, process defaults or `AgentBot`. */
  readonly username?: string;
  readonly owner?: SessionOwner;
  /** `auto` | `mineflayer` | `adapted:<id>` | `headlessmc`; defaults to config mode. */
  readonly mode?: string;
  /** `offline` | `microsoft`; defaults to config auth. */
  readonly auth?: string;
  /** Minecraft version override; defaults to config/Server List Ping. */
  readonly version?: string;
  /** Additional client mod jars used by the HeadlessMC real-client backend. */
  readonly clientMods?: readonly string[];
  /** Backend connection timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Mineflayer spawn wait in milliseconds. */
  readonly spawnWaitMs?: number;
  /** Server List Ping timeout in milliseconds. */
  readonly pingTimeoutMs?: number;
  /** Protocol login probe timeout in milliseconds. */
  readonly probeTimeoutMs?: number;
  /** Override the configured protocol login probe switch. */
  readonly loginProbe?: boolean;
  /** Reuse the persistent auto-routing cache (default true). */
  readonly useCache?: boolean;
  /** Ignore cached route evidence and probe again. */
  readonly forceProbe?: boolean;
  /** Use expired cache entries during lookup (legacy semantics). */
  readonly ignoreCacheExpiry?: boolean;
  readonly keepAliveTimeoutMs?: number | null;
  /** Force a fresh session even when the same target is active. */
  readonly reconnect?: boolean;
  /** Alias of `reconnect`. */
  readonly forceReconnect?: boolean;
}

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

/**
 * Value resolved by a backend connector (default or injected). The session
 * manager canonicalizes the identity (`serverKey` = `host:port`, dimension
 * lowercased without the `minecraft:` prefix, verified world id only).
 */
export interface ConnectedBackend {
  /** Live raw backend object handed to `createSessionRuntime`. */
  readonly backend: unknown;
  /** Optional identity hint; host/port/serverKey are always re-derived from the request. */
  readonly identity?: SessionIdentity;
  /** Backend/default-config owner fallback (request owner wins). */
  readonly owner?: SessionOwner;
  /** Actual username reported by the backend. */
  readonly username?: string;
  /** Username requested/resolved from config (used for reuse comparisons). */
  readonly requestedUsername?: string;
  /** Resolved mode (`mineflayer` / `adapted:<id>` / `headlessmc`). */
  readonly mode?: string;
  /** Backend kind (`mineflayer` / `headlessmc`). */
  readonly backendKind?: string;
  /** Resolved auth (`offline` / `microsoft`). */
  readonly auth?: string;
  /** Resolved Minecraft version. */
  readonly version?: string;
  readonly decision?: unknown;
  readonly probe?: unknown;
  readonly fromCache?: boolean;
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

/** Narrow adapter registry surface consumed by the default connector. */
export interface LegacyAdapterRegistryLike {
  get?(id: string): unknown;
  pickForProbe?(ctx: UnknownRecord): unknown;
}

/** Narrow backend registry surface consumed by the default connector. */
export interface LegacyBackendRegistryLike {
  connect(backend: unknown, context: UnknownRecord): Promise<unknown>;
}

/** Narrow persistent route cache surface consumed by the default connector. */
export interface LegacyServerCacheLike {
  get(
    host: string,
    port: number,
    options?: { readonly ttlMs?: number; readonly now?: number; readonly ignoreExpiry?: boolean },
  ): unknown;
  set(
    host: string,
    port: number,
    options: { readonly probe: unknown; readonly decision: unknown; readonly source?: string; readonly ttlMs?: number },
  ): unknown;
  invalidate(host: string, port: number): boolean;
}

export interface LegacyProbeOptions {
  readonly host: string;
  readonly port: number;
  readonly version?: string;
  readonly timeoutMs?: number;
  readonly loginProbe?: boolean;
  readonly probeTimeoutMs?: number;
  readonly username?: string;
  readonly logger?: LoggerPort;
  readonly adapterForProbe?: (ctx: UnknownRecord) => unknown;
}

export interface LegacyDecideOptions {
  readonly probe: unknown;
  readonly registry: unknown;
  readonly requestedMode?: string;
  readonly config?: unknown;
  readonly auth?: string;
}

export interface LegacyMineflayerBackendOptions {
  readonly config: unknown;
  readonly logger: LoggerPort;
  readonly mode: string;
  readonly adapter: unknown;
  readonly decision: unknown;
}

export interface LegacyHeadlessMcBackendOptions {
  readonly config: unknown;
  readonly logger: LoggerPort;
  readonly decision: unknown;
  readonly serverConfig: UnknownRecord;
}

/**
 * Test seams over the legacy low-level config/probe/router/backend components.
 * Production callers omit this; defaults are the legacy modules themselves.
 */
export interface LegacyRoutingOverrides {
  readonly loadConfig?: (overrides?: UnknownRecord) => unknown;
  readonly serverConfigFor?: (config: unknown, host: string, port: number) => unknown;
  readonly probeServer?: (options: LegacyProbeOptions) => Promise<unknown>;
  readonly decideMode?: (options: LegacyDecideOptions) => unknown;
  readonly createAdapterRegistry?: () => LegacyAdapterRegistryLike;
  readonly createBackendRegistry?: () => LegacyBackendRegistryLike;
  readonly createServerCache?: (
    file: string,
    options?: { readonly ttlMs?: number },
  ) => LegacyServerCacheLike;
  readonly createMineflayerBackend?: (options: LegacyMineflayerBackendOptions) => unknown;
  readonly createHeadlessMcBackend?: (options: LegacyHeadlessMcBackendOptions) => unknown;
  readonly genericMarkerAdapter?: (id: string) => unknown;
}

/** Runtime options forwarded to `createSessionRuntime` (core/backend/identity are supplied by the manager). */
export type SessionRuntimeOverrides = Omit<SessionRuntimeOptions, 'core' | 'backend' | 'identity'>;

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
  /** `MC_AGENT_SERVERS_FILE` override for the legacy config loader. */
  readonly configPath?: string;
  /** Pre-loaded config object; skips `loadConfig`. */
  readonly config?: unknown;
  /** Environment port used as config-path fallback. */
  readonly env?: EnvPort;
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
}

/* -------------------------------------------------------------------------- */
/* Internal types and guards                                                  */
/* -------------------------------------------------------------------------- */

type UnknownRecord = Record<string, unknown>;
type LogLevel = 'debug' | 'info' | 'warn' | 'error';
type ModeKind = 'auto' | 'mineflayer' | 'headlessmc' | 'adapted';

const DEFAULT_PORT = 25_565;
const DEFAULT_CONNECT_TIMEOUT_MS = 45_000;
const DEFAULT_SPAWN_WAIT_MS = 30_000;
const DEFAULT_PING_TIMEOUT_MS = 5_000;
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const DIMENSION_PREFIX = 'minecraft:';
const noop = (): void => undefined;
const fallbackLogger: LoggerPort = Object.freeze({
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
});

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObjectLike(value: unknown): value is UnknownRecord {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function asRecord(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}

function readProp(value: unknown, key: string): unknown {
  if (!isObjectLike(value)) return undefined;
  try {
    return value[key];
  } catch {
    return undefined;
  }
}

function stringField(record: UnknownRecord, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function numberField(record: UnknownRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function booleanField(record: UnknownRecord, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}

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

function invalidArgs(message: string): AgentError {
  return new AgentError(CODES.INVALID_ARGS, message);
}

function hasWhitespaceOrControl(value: string): boolean {
  for (const character of value) {
    if (/\s/.test(character)) return true;
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) return true;
  }
  return false;
}

function normalizeHost(value: unknown): string {
  if (typeof value !== 'string') throw invalidArgs('host must be a non-empty string');
  let host = value.trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.toLowerCase();
  if (host === '' || hasWhitespaceOrControl(host)) {
    throw invalidArgs('host must be a non-empty hostname or IP address');
  }
  return host;
}

function normalizePort(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_PORT;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65_535) {
    throw invalidArgs('port must be an integer in the range 1..65535');
  }
  return value;
}

function optionalTrimmedString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalidArgs(`${label} must be a string`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function optionalNonEmptyString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalidArgs(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed === '') throw invalidArgs(`${label} must be a non-empty string`);
  return trimmed;
}

function optionalPositiveNumber(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalidArgs(`${label} must be a positive number`);
  }
  return value;
}

function optionalKeepAlive(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidArgs('keepAliveTimeoutMs must be a non-negative number or null');
  }
  return value;
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw invalidArgs(`${label} must be a boolean`);
  return value;
}

function optionalClientMods(value: unknown): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isUnknownArray(value)) throw invalidArgs('clientMods must be an array of non-empty strings');
  const mods: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw invalidArgs('clientMods must be an array of non-empty strings');
    }
    mods.push(item.trim());
  }
  return mods;
}

function parseOwner(value: unknown, strict: boolean): SessionOwnerRef | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    if (strict) throw invalidArgs('owner must be an object with optional name/uuid strings');
    return undefined;
  }
  const nameRaw = value['name'];
  const uuidRaw = value['uuid'];
  if (strict) {
    if (nameRaw !== undefined && typeof nameRaw !== 'string') throw invalidArgs('owner.name must be a string');
    if (uuidRaw !== undefined && typeof uuidRaw !== 'string') throw invalidArgs('owner.uuid must be a string');
  }
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  const uuid = typeof uuidRaw === 'string' ? uuidRaw.trim() : '';
  if (name === '' && uuid === '') return undefined;
  return {
    ...(name !== '' ? { name } : {}),
    ...(uuid !== '' ? { uuid } : {}),
  };
}

function normalizeWorldId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function normalizeDimension(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let dimension = value.trim().toLowerCase();
  if (dimension.startsWith(DIMENSION_PREFIX)) dimension = dimension.slice(DIMENSION_PREFIX.length);
  dimension = dimension.trim();
  return dimension === '' ? undefined : dimension;
}

interface LegacyParsedMode {
  readonly kind: string;
  readonly raw?: string;
  readonly adapter?: string;
  readonly message?: string;
}

interface ModeResolution {
  readonly mode: string;
  readonly kind: ModeKind;
  readonly adapter?: string;
}

function resolveRequestedMode(value: unknown): ModeResolution {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw invalidArgs('mode must be a string');
  }
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const parsed = defaultParseRequestedMode(trimmed === '' ? 'auto' : trimmed);
  if (parsed.kind === 'invalid') throw invalidArgs(parsed.message ?? 'Invalid mode');
  if (parsed.kind === 'adapted') {
    const adapter = parsed.adapter ?? '';
    if (adapter === '') throw invalidArgs('Invalid adapter id in mode');
    return { mode: `adapted:${adapter}`, kind: 'adapted', adapter };
  }
  if (parsed.kind === 'auto' || parsed.kind === 'mineflayer' || parsed.kind === 'headlessmc') {
    return { mode: parsed.kind, kind: parsed.kind };
  }
  throw invalidArgs(`Unknown mode "${typeof value === 'string' ? value : String(value)}"`);
}

interface NormalizedConnectRequest {
  readonly request: ConnectRequest;
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly owner?: SessionOwnerRef;
  readonly mode: string;
  readonly modeKind: ModeKind;
  readonly adapter?: string;
  readonly auth?: string;
  readonly version?: string;
  readonly clientMods?: readonly string[];
  readonly timeoutMs?: number;
  readonly spawnWaitMs?: number;
  readonly pingTimeoutMs?: number;
  readonly probeTimeoutMs?: number;
  readonly loginProbe?: boolean;
  readonly useCache?: boolean;
  readonly forceProbe?: boolean;
  readonly ignoreCacheExpiry?: boolean;
  readonly keepAliveTimeoutMs?: number | null;
  readonly reconnect: boolean;
  readonly forceReconnect: boolean;
}

function normalizeConnectRequest(raw: unknown): NormalizedConnectRequest {
  if (!isRecord(raw)) throw invalidArgs('Session connect request must be an object');

  const host = normalizeHost(raw['host']);
  const port = normalizePort(raw['port']);
  const username = optionalNonEmptyString(raw['username'], 'username');
  const owner = parseOwner(raw['owner'], true);
  const mode = resolveRequestedMode(raw['mode']);
  const authRaw = optionalNonEmptyString(raw['auth'], 'auth');
  if (authRaw !== undefined && authRaw !== 'offline' && authRaw !== 'microsoft') {
    throw invalidArgs('auth must be offline or microsoft');
  }
  const version = optionalTrimmedString(raw['version'], 'version');
  const clientMods = optionalClientMods(raw['clientMods']);
  const timeoutMs = optionalPositiveNumber(raw['timeoutMs'], 'timeoutMs');
  const spawnWaitMs = optionalPositiveNumber(raw['spawnWaitMs'], 'spawnWaitMs');
  const pingTimeoutMs = optionalPositiveNumber(raw['pingTimeoutMs'], 'pingTimeoutMs');
  const probeTimeoutMs = optionalPositiveNumber(raw['probeTimeoutMs'], 'probeTimeoutMs');
  const loginProbe = optionalBoolean(raw['loginProbe'], 'loginProbe');
  const useCache = optionalBoolean(raw['useCache'], 'useCache');
  const forceProbe = optionalBoolean(raw['forceProbe'], 'forceProbe');
  const ignoreCacheExpiry = optionalBoolean(raw['ignoreCacheExpiry'], 'ignoreCacheExpiry');
  const keepAliveTimeoutMs = optionalKeepAlive(raw['keepAliveTimeoutMs']);
  const reconnect = optionalBoolean(raw['reconnect'], 'reconnect') === true;
  const forceReconnect = optionalBoolean(raw['forceReconnect'], 'forceReconnect') === true;

  const request: ConnectRequest = {
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(owner !== undefined ? { owner } : {}),
    mode: mode.mode,
    ...(authRaw !== undefined ? { auth: authRaw } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(clientMods !== undefined ? { clientMods } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(spawnWaitMs !== undefined ? { spawnWaitMs } : {}),
    ...(pingTimeoutMs !== undefined ? { pingTimeoutMs } : {}),
    ...(probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
    ...(loginProbe !== undefined ? { loginProbe } : {}),
    ...(useCache !== undefined ? { useCache } : {}),
    ...(forceProbe !== undefined ? { forceProbe } : {}),
    ...(ignoreCacheExpiry !== undefined ? { ignoreCacheExpiry } : {}),
    ...(keepAliveTimeoutMs !== undefined ? { keepAliveTimeoutMs } : {}),
    ...(reconnect ? { reconnect: true } : {}),
    ...(forceReconnect ? { forceReconnect: true } : {}),
  };

  return {
    request,
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(owner !== undefined ? { owner } : {}),
    mode: mode.mode,
    modeKind: mode.kind,
    ...(mode.adapter !== undefined ? { adapter: mode.adapter } : {}),
    ...(authRaw !== undefined ? { auth: authRaw } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(clientMods !== undefined ? { clientMods } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(spawnWaitMs !== undefined ? { spawnWaitMs } : {}),
    ...(pingTimeoutMs !== undefined ? { pingTimeoutMs } : {}),
    ...(probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
    ...(loginProbe !== undefined ? { loginProbe } : {}),
    ...(useCache !== undefined ? { useCache } : {}),
    ...(forceProbe !== undefined ? { forceProbe } : {}),
    ...(ignoreCacheExpiry !== undefined ? { ignoreCacheExpiry } : {}),
    ...(keepAliveTimeoutMs !== undefined ? { keepAliveTimeoutMs } : {}),
    reconnect,
    forceReconnect,
  };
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

/* -------------------------------------------------------------------------- */
/* Legacy low-level component wiring (typed, no unsafe values leave this part) */
/* -------------------------------------------------------------------------- */

const defaultLoadConfig = legacyLoadConfig as unknown as (overrides?: UnknownRecord) => unknown;
const defaultServerConfigFor = legacyServerConfigFor as unknown as (
  config: unknown,
  host: string,
  port: number,
) => unknown;
const defaultProbeServer = legacyProbeServer as unknown as (options: LegacyProbeOptions) => Promise<unknown>;
const defaultDecideMode = legacyDecideMode as unknown as (options: LegacyDecideOptions) => unknown;
const defaultParseRequestedMode = legacyParseRequestedMode as unknown as (mode?: unknown) => LegacyParsedMode;
const DefaultAdapterRegistry = LegacyAdapterRegistry as unknown as new () => LegacyAdapterRegistryLike;
const defaultCreateBackendRegistry = legacyCreateBackendRegistry as unknown as () => LegacyBackendRegistryLike;
const DefaultServerCache = LegacyServerCache as unknown as new (
  file: string,
  options?: { readonly ttlMs?: number },
) => LegacyServerCacheLike;
const defaultGenericMarkerAdapter = legacyGenericMarkerAdapter as unknown as (id: string) => unknown;
const DefaultMineflayerBackend = LegacyMineflayerBackend as unknown as new (
  options: LegacyMineflayerBackendOptions,
) => unknown;
const DefaultHeadlessMcBackend = LegacyHeadlessMcBackend as unknown as new (
  options: LegacyHeadlessMcBackendOptions,
) => unknown;

function decisionUsable(decision: UnknownRecord): boolean {
  return (
    stringField(decision, 'mode') !== undefined
    && stringField(decision, 'backend') !== undefined
    && !isRecord(decision['error'])
  );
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

async function cleanupFailedBackend(backend: unknown, logger: LoggerPort | undefined): Promise<void> {
  if (backend === null || backend === undefined) return;
  const cleanupFn = readProp(backend, 'cleanupFailedConnect');
  try {
    if (typeof cleanupFn === 'function') {
      await Promise.resolve(
        (cleanupFn as unknown as (this: unknown) => unknown).call(backend),
      );
      return;
    }
  } catch (error) {
    safeLog(logger, 'warn', 'session-manager: backend cleanupFailedConnect failed', {
      error: errorMessage(error),
    });
    return;
  }
  const message = await disconnectBackendSafely(backend, {}, logger);
  if (message !== undefined) {
    safeLog(logger, 'warn', 'session-manager: cleanup after failed connect did not finish cleanly', {
      error: message,
    });
  }
}

function dimensionFromState(state: UnknownRecord): string | undefined {
  const game = asRecord(state['game']);
  return normalizeDimension(stringField(game, 'dimension'))
    ?? normalizeDimension(stringField(state, 'dimension'));
}

function verifiedWorldId(value: unknown): string | undefined {
  if (typeof value === 'string') return normalizeWorldId(value);
  if (!isRecord(value)) return undefined;
  // Legacy scope logic: a capture whose hashedSeed is explicitly null is not a verified save identity.
  if (value['hashedSeed'] === null) return undefined;
  return normalizeWorldId(value['id']) ?? normalizeWorldId(value['worldId']);
}

function deriveWorldId(backend: unknown, state: UnknownRecord, seed: string | undefined): string | undefined {
  const direct = normalizeWorldId(seed)
    ?? normalizeWorldId(readProp(backend, 'worldId'));
  if (direct !== undefined) return direct;
  const candidates = [
    readProp(backend, 'worldIdentity'),
    readProp(backend, 'identity'),
    state['worldIdentity'],
    state['identity'],
  ];
  for (const candidate of candidates) {
    const found = verifiedWorldId(candidate);
    if (found !== undefined) return found;
  }
  return normalizeWorldId(state['worldId']);
}

interface IdentitySeed {
  readonly dimension?: string;
  readonly worldId?: string;
}

function readIdentitySeed(value: unknown): IdentitySeed | undefined {
  if (!isRecord(value)) return undefined;
  const dimension = stringField(value, 'dimension');
  const worldId = normalizeWorldId(value['worldId']);
  if (dimension === undefined && worldId === undefined) return undefined;
  return {
    ...(dimension !== undefined ? { dimension } : {}),
    ...(worldId !== undefined ? { worldId } : {}),
  };
}

function buildIdentity(
  request: NormalizedConnectRequest,
  seed: IdentitySeed | undefined,
  backend: unknown,
  state: UnknownRecord | undefined,
): SessionIdentity {
  const { host, port } = request;
  const dimension = normalizeDimension(seed?.dimension)
    ?? dimensionFromState(state ?? {})
    ?? 'overworld';
  const worldId = deriveWorldId(backend, state ?? {}, seed?.worldId);
  return {
    serverKey: `${host}:${port}`,
    host,
    port,
    dimension,
    ...(worldId !== undefined ? { worldId } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Default backend connector (legacy low-level config/probe/router/backends)  */
/* -------------------------------------------------------------------------- */

function createLegacyConnectBackend(
  options: SessionManagerOptions,
): (request: ConnectRequest) => Promise<ConnectedBackend> {
  const legacy = options.legacy ?? {};
  const logger = options.logger;
  const loadConfigFn = legacy.loadConfig ?? defaultLoadConfig;
  const serverConfigForFn = legacy.serverConfigFor ?? defaultServerConfigFor;
  const probeServerFn = legacy.probeServer ?? defaultProbeServer;
  const decideModeFn = legacy.decideMode ?? defaultDecideMode;
  const createAdapterRegistryFn = legacy.createAdapterRegistry
    ?? ((): LegacyAdapterRegistryLike => new DefaultAdapterRegistry());
  const createBackendRegistryFn = legacy.createBackendRegistry ?? defaultCreateBackendRegistry;
  const createCacheFn = legacy.createServerCache
    ?? ((file: string, cacheOptions?: { readonly ttlMs?: number }): LegacyServerCacheLike =>
      cacheOptions !== undefined ? new DefaultServerCache(file, cacheOptions) : new DefaultServerCache(file));
  const markerAdapterFn = legacy.genericMarkerAdapter ?? defaultGenericMarkerAdapter;
  const createMineflayerBackendFn = legacy.createMineflayerBackend
    ?? ((backendOptions: LegacyMineflayerBackendOptions): unknown => new DefaultMineflayerBackend(backendOptions));
  const createHeadlessMcBackendFn = legacy.createHeadlessMcBackend
    ?? ((backendOptions: LegacyHeadlessMcBackendOptions): unknown => new DefaultHeadlessMcBackend(backendOptions));

  let resolvedConfig: unknown;
  let configLoaded = false;
  const resolveConfig = (): unknown => {
    if (configLoaded) return resolvedConfig;
    if (options.config !== undefined) {
      resolvedConfig = options.config;
    } else {
      const override = options.configPath ?? options.env?.get('MC_AGENT_SERVERS_FILE');
      const trimmed = typeof override === 'string' ? override.trim() : '';
      try {
        resolvedConfig = loadConfigFn(trimmed !== '' ? { serversConfigFile: trimmed } : {});
      } catch (error) {
        throw toAgentError(error, CODES.INVALID_ARGS);
      }
    }
    configLoaded = true;
    return resolvedConfig;
  };

  let adapterRegistryHandle: LegacyAdapterRegistryLike | null = null;
  const resolveAdapterRegistry = (): LegacyAdapterRegistryLike => {
    adapterRegistryHandle ??= createAdapterRegistryFn();
    return adapterRegistryHandle;
  };
  let backendRegistryHandle: LegacyBackendRegistryLike | null = null;
  const resolveBackendRegistry = (): LegacyBackendRegistryLike => {
    backendRegistryHandle ??= createBackendRegistryFn();
    return backendRegistryHandle;
  };
  let cacheHandle: LegacyServerCacheLike | null | undefined;
  const resolveServerCache = (config: UnknownRecord): LegacyServerCacheLike | null => {
    if (cacheHandle !== undefined) return cacheHandle;
    const file = stringField(config, 'cacheFile');
    if (file === undefined) {
      cacheHandle = null;
      return null;
    }
    const ttlMs = numberField(config, 'cacheTtlMs');
    cacheHandle = createCacheFn(file, ttlMs !== undefined ? { ttlMs } : {});
    return cacheHandle;
  };

  const createBackendForDecision = (context: {
    readonly decision: UnknownRecord;
    readonly mode: string;
    readonly backendKind: string;
    readonly adapterId: string | undefined;
    readonly probe: unknown;
    readonly configValue: unknown;
    readonly config: UnknownRecord;
    readonly serverCfg: UnknownRecord;
    readonly adapterRegistry: LegacyAdapterRegistryLike;
    readonly backendLogger: LoggerPort;
  }): unknown => {
    const {
      backendKind, mode, adapterId, probe, configValue, config, serverCfg, adapterRegistry, backendLogger,
    } = context;
    let backend: unknown;
    if (backendKind === 'mineflayer') {
      let adapter: unknown = null;
      if (adapterId !== undefined) {
        const registered = typeof adapterRegistry.get === 'function' ? adapterRegistry.get(adapterId) : null;
        adapter = registered ?? markerAdapterFn(adapterId);
        const prepare = readProp(adapter, 'prepare');
        if (typeof prepare === 'function') {
          try {
            const prepared: unknown = (prepare as unknown as (this: unknown, ctx: UnknownRecord) => unknown).call(
              adapter,
              {
                classification: readProp(probe, 'classification'),
                ping: readProp(probe, 'ping'),
                probe,
              },
            );
            if (isRecord(prepared)) {
              adapter = { ...asRecord(adapter), ...prepared };
            }
          } catch (error) {
            safeLog(backendLogger, 'warn', 'session-manager: adapter prepare failed', {
              adapter: adapterId,
              error: errorMessage(error),
            });
          }
        }
      }
      backend = createMineflayerBackendFn({
        config: configValue,
        logger: backendLogger,
        mode,
        adapter,
        decision: context.decision,
      });
    } else if (backendKind === 'headlessmc') {
      backend = createHeadlessMcBackendFn({
        config: configValue,
        logger: backendLogger,
        decision: context.decision,
        serverConfig: serverCfg,
      });
    } else {
      throw new AgentError(
        CODES.MODE_UNSUPPORTED,
        `Unsupported backend "${backendKind}" for mode "${mode}"`,
        { mode, backend: backendKind },
      );
    }

    // Modded registry snapshot/bridge port hint, mirroring the legacy routing layer.
    const registryOptions: UnknownRecord = {
      ...asRecord(serverCfg['moddedRegistry'] ?? config['moddedRegistry']),
    };
    const classification = asRecord(readProp(probe, 'classification'));
    const bridgePort = numberField(classification, 'bridgePort');
    const hasUrl = registryOptions['url'] !== undefined && registryOptions['url'] !== null;
    const hasPort = registryOptions['port'] !== undefined && registryOptions['port'] !== null;
    if (!hasUrl && !hasPort && bridgePort !== undefined && Number.isInteger(bridgePort) && bridgePort >= 1 && bridgePort <= 65_535) {
      registryOptions['port'] = bridgePort;
    }
    if (isObjectLike(backend)) {
      try {
        backend['registryOptions'] = registryOptions;
      } catch (error) {
        safeLog(backendLogger, 'warn', 'session-manager: cannot attach registry options to backend', {
          error: errorMessage(error),
        });
      }
    }
    return backend;
  };

  const connectLegacy = async (rawRequest: ConnectRequest): Promise<ConnectedBackend> => {
    const request = normalizeConnectRequest(rawRequest);
    const configValue = resolveConfig();
    if (!isRecord(configValue)) throw invalidArgs('Configuration must be an object');
    const config = configValue;
    const serverCfg = asRecord(serverConfigForFn(configValue, request.host, request.port));
    const defaults = asRecord(config['defaults']);
    const probeConfig = asRecord(config['probe']);
    const requestedMode = request.mode;
    const auth = request.auth ?? stringField(serverCfg, 'auth') ?? stringField(defaults, 'auth') ?? 'offline';
    if (auth !== 'offline' && auth !== 'microsoft') {
      throw invalidArgs('auth must be offline or microsoft');
    }
    const username = request.username ?? stringField(serverCfg, 'username') ?? stringField(defaults, 'username') ?? 'AgentBot';
    const version = request.version ?? stringField(serverCfg, 'version') ?? stringField(defaults, 'version') ?? null;
    const loginProbe = request.loginProbe ?? booleanField(probeConfig, 'loginProbe') ?? true;
    const pingTimeoutMs = request.pingTimeoutMs ?? numberField(probeConfig, 'timeoutMs') ?? DEFAULT_PING_TIMEOUT_MS;
    const probeTimeoutMs = request.probeTimeoutMs ?? numberField(probeConfig, 'probeTimeoutMs') ?? DEFAULT_PROBE_TIMEOUT_MS;
    const timeoutMs = request.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const spawnWaitMs = request.spawnWaitMs ?? DEFAULT_SPAWN_WAIT_MS;
    const keepAliveTimeoutMs = request.keepAliveTimeoutMs !== undefined
      ? request.keepAliveTimeoutMs
      : (numberField(serverCfg, 'keepAliveTimeoutMs') ?? numberField(defaults, 'keepAliveTimeoutMs') ?? null);
    const owner = request.owner ?? ownerFromConfigRecord(config);
    const autoMode = request.modeKind === 'auto';
    const cache = autoMode && request.useCache !== false ? resolveServerCache(config) : null;
    const backendLogger: LoggerPort = logger ?? fallbackLogger;

    const decide = (probe: unknown): UnknownRecord => asRecord(decideModeFn({
      probe,
      registry: resolveAdapterRegistry(),
      requestedMode,
      config: configValue,
      auth,
    }));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let probe: unknown = null;
      let decision: UnknownRecord | null = null;
      let fromCache = false;

      if (cache !== null && request.forceProbe !== true) {
        try {
          const entry = asRecord(cache.get(request.host, request.port, {
            ignoreExpiry: request.ignoreCacheExpiry === true,
          }));
          const entryProbe = isRecord(entry['probe']) ? entry['probe'] : null;
          const clientVersion = entryProbe !== null && isRecord(entryProbe['clientVersion'])
            ? entryProbe['clientVersion']
            : null;
          const versionMatches = version !== null
            ? clientVersion?.['version'] === version
            : clientVersion?.['source'] !== 'requested';
          const fresh = Object.keys(entry).length > 0 && entry['expired'] !== true;
          if (fresh && versionMatches && entryProbe !== null && isRecord(entryProbe['loginProbe'])) {
            const cachedDecision = decide(entryProbe);
            if (decisionUsable(cachedDecision)) {
              probe = entryProbe;
              decision = { ...cachedDecision, fromCache: true, checkedAt: entry['checkedAt'] };
              fromCache = true;
            }
          }
        } catch (error) {
          safeLog(logger, 'debug', 'session-manager: cached route lookup failed; probing again', {
            error: errorMessage(error),
          });
        }
      }

      if (!fromCache) {
        const adapterRegistry = resolveAdapterRegistry();
        const probeOptions: LegacyProbeOptions = {
          host: request.host,
          port: request.port,
          ...(version !== null ? { version } : {}),
          timeoutMs: pingTimeoutMs,
          loginProbe,
          probeTimeoutMs,
          ...(auth !== 'microsoft' ? { username } : {}),
          ...(logger !== undefined ? { logger } : {}),
          adapterForProbe: (ctx: UnknownRecord): unknown =>
            typeof adapterRegistry.pickForProbe === 'function'
              ? adapterRegistry.pickForProbe.call(adapterRegistry, ctx)
              : null,
        };
        probe = await probeServerFn(probeOptions);
        decision = decide(probe);
        const probeRecord = asRecord(probe);
        const classification = asRecord(probeRecord['classification']);
        safeLog(logger, 'info', `session-manager: probe ${request.host}:${request.port}`, {
          family: stringField(classification, 'family') ?? 'unreachable',
          login: stringField(asRecord(probeRecord['loginProbe']), 'outcome') ?? 'n/a',
          decision: stringField(decision, 'mode') ?? stringField(asRecord(decision['error']), 'code') ?? 'none',
        });
        if (autoMode && isRecord(probeRecord['loginProbe']) && decisionUsable(decision) && cache !== null) {
          try {
            cache.set(request.host, request.port, {
              probe,
              decision,
              source: attempt > 0 ? 'auto-reprobe' : 'auto',
            });
          } catch (error) {
            safeLog(logger, 'debug', 'session-manager: route cache write failed', {
              error: errorMessage(error),
            });
          }
        }
      }

      if (decision === null) throw new AgentError(CODES.CONNECT_FAILED, 'Routing produced no decision');
      const decisionError = decision['error'];
      if (isRecord(decisionError)) {
        const code = typeof decisionError['code'] === 'string' ? decisionError['code'] : CODES.CONNECT_FAILED;
        const message = typeof decisionError['message'] === 'string' ? decisionError['message'] : 'Routing failed';
        throw new AgentError(code, message, decisionError['details']);
      }
      const mode = stringField(decision, 'mode');
      const backendKind = stringField(decision, 'backend');
      if (mode === undefined || backendKind === undefined) {
        throw new AgentError(CODES.MODE_NOT_AVAILABLE, 'Routing produced no usable mode', {
          decision,
          host: request.host,
          port: request.port,
        });
      }
      const adapterId = stringField(decision, 'adapter');

      let backend: unknown = null;
      try {
        backend = createBackendForDecision({
          decision,
          mode,
          backendKind,
          adapterId,
          probe,
          configValue,
          config,
          serverCfg,
          adapterRegistry: resolveAdapterRegistry(),
          backendLogger,
        });

        const legacyRequest: UnknownRecord = {
          serverCfg,
          parsedMode: {
            kind: request.modeKind,
            raw: requestedMode,
            ...(request.adapter !== undefined ? { adapter: request.adapter } : {}),
          },
          requestedMode,
          username,
          version,
          auth,
          keepAliveTimeoutMs,
        };
        const legacyArgs: UnknownRecord = {
          ...(request.clientMods !== undefined ? { clientMods: [...request.clientMods] } : {}),
          timeoutMs,
          spawnWaitMs,
        };
        await resolveBackendRegistry().connect(backend, {
          target: { host: request.host, port: request.port },
          req: legacyRequest,
          probe,
          args: legacyArgs,
          decision,
        });

        const state = await readBackendStateSafe(backend) ?? {};
        if (state['inWorld'] === false || readProp(backend, 'connected') === false) {
          throw new AgentError(
            CODES.CONNECT_FAILED,
            'Connection ended before the player entered the world',
            { host: request.host, port: request.port },
          );
        }

        const identity = buildIdentity(request, undefined, backend, state);
        const actualUsername = stringField(state, 'username')
          ?? stringField(state, 'playerName')
          ?? stringField(asRecord(readProp(backend, 'bot')), 'username')
          ?? username;
        const resolvedVersion = stringField(asRecord(backend), 'version')
          ?? stringField(state, 'clientVersion')
          ?? version
          ?? undefined;
        return {
          backend,
          identity,
          ...(owner !== undefined ? { owner } : {}),
          username: actualUsername,
          requestedUsername: username,
          mode,
          backendKind,
          auth,
          ...(resolvedVersion !== undefined ? { version: resolvedVersion } : {}),
          ...(probe !== null ? { probe } : {}),
          decision,
          fromCache,
        };
      } catch (error) {
        await cleanupFailedBackend(backend, logger);
        if (attempt === 0 && fromCache && cache !== null) {
          try {
            cache.invalidate(request.host, request.port);
          } catch (invalidateError) {
            safeLog(logger, 'debug', 'session-manager: route cache invalidation failed', {
              error: errorMessage(invalidateError),
            });
          }
          continue;
        }
        throw error;
      }
    }
    throw new AgentError(CODES.CONNECT_FAILED, 'Connection failed after refreshing the cached route');
  };

  return connectLegacy;
}

/* -------------------------------------------------------------------------- */
/* Manager factory                                                            */
/* -------------------------------------------------------------------------- */

interface ActiveSession extends ActiveSessionSnapshot {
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
  readonly logger: LoggerPort | undefined;
}

function buildRuntimeOptions(context: RuntimeOptionsContext): SessionRuntimeOptions {
  const { runtimeOptions, core, backend, identity, owner, username, logger } = context;
  const runtimeLogger = runtimeOptions?.logger ?? logger;
  return {
    ...runtimeOptions,
    core,
    backend,
    identity,
    ...(owner !== undefined ? { owner } : {}),
    ...(username !== undefined && username !== '' ? { username } : {}),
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
 * The default connector never imports or constructs the legacy session
 * controller: it only reuses low-level config/probe/router/backend classes.
 * Inject `connectBackend`/`legacy` overrides in tests or alternative hosts.
 */
export function createSessionManager(options: SessionManagerOptions): SessionManager {
  const {
    core,
    logger,
    runtimeOptions,
    onRuntimeCreated,
    onRuntimeDisposed,
  } = options;
  const connectBackendFn = options.connectBackend ?? createLegacyConnectBackend(options);
  const createRuntimeFn = options.createRuntime ?? createSessionRuntime;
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
      const username = runtimeOptions?.username ?? connectedUsername ?? request.username;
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
  };
}
