/**
 * Shared structural helpers and contracts for the session routing runtime.
 *
 * These modules replace the legacy low-level config/probe/router/adapters/
 * cache/backend-registry implementations for the redesigned runtime. They are
 * deliberately independent of `src/legacy/**` (except for the temporary
 * backend class construction seam in `src/app/session-manager.ts`).
 */

export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isObjectLike(value: unknown): value is UnknownRecord {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

export function asRecord(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}

/** Property read that tolerates primitive and throwing values. */
export function readProp(value: unknown, key: string): unknown {
  if (!isObjectLike(value)) return undefined;
  try {
    return value[key];
  } catch {
    return undefined;
  }
}

export function stringField(record: UnknownRecord, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function numberField(record: UnknownRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function booleanField(record: UnknownRecord, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}

/** Safe text conversion for record/template interpolation without object coercion. */
export function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'symbol') {
    return String(value);
  }
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  return '';
}

/** Matches `String(value || fallback)` for scalar config/probe fields. */
export function toTextOr(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === '' || value === false || value === 0) return fallback;
  return toText(value);
}

/** Matches `String(value ?? fallback)` for scalar config/probe fields. */
export function toTextNullish(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  return toText(value);
}

/** First non-empty string among `values`, or `fallback` (legacy `a || b || c` semantics). */
export function pickString(fallback: string, ...values: readonly (string | null | undefined)[]): string {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
}

/** First truthy value (legacy `a || b || c` semantics for arbitrary values). */
export function firstTruthy(...values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value) return value;
  }
  return undefined;
}

export function errorCode(error: unknown): string | undefined {
  const code = readProp(error, 'code');
  if (typeof code === 'string') return code;
  if (typeof code === 'number') return String(code);
  return undefined;
}

/** Invoke an object-owned method while preserving its receiver. */
export function invokeMethod(target: unknown, key: string, args: readonly unknown[] = []): unknown {
  const fn = readProp(target, key);
  if (typeof fn !== 'function') {
    throw new TypeError(`Expected ${key}() to be a function`);
  }
  const callable = fn as unknown as (this: unknown, ...params: unknown[]) => unknown;
  return callable.call(target, ...args);
}

/** Owner player identity supplied by config, request or backend. */
export interface SessionOwnerRef {
  readonly name?: string;
  readonly uuid?: string;
}

/** One raw game-session request accepted by a connector. */
export interface ConnectRequest {
  /** Server hostname or IP (IPv6 without brackets is accepted). */
  readonly host: string;
  /** Server port, default 25565. */
  readonly port?: number;
  /** Bot/player username; defaults to server config, process defaults or `AgentBot`. */
  readonly username?: string;
  readonly owner?: SessionOwnerRef;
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

/** Result produced by a connector after a backend is ready in world. */
export interface ConnectedBackend {
  /** Live raw backend object handed to `createSessionRuntime`. */
  readonly backend: unknown;
  /** Optional identity hint; host/port/serverKey are always re-derived from the request. */
  readonly identity?: {
    readonly serverKey: string;
    readonly host: string;
    readonly port: number;
    readonly dimension: string;
    readonly worldId?: string;
  };
  /** Backend/default-config owner fallback (request owner wins). */
  readonly owner?: SessionOwnerRef;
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

export interface LoggerLike {
  debug(message: string, extra?: unknown): void;
  info(message: string, extra?: unknown): void;
  warn(message: string, extra?: unknown): void;
  error(message: string, extra?: unknown): void;
}

export function warningMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error['message'] === 'string') return error['message'];
  return String(error);
}

export function safeWarn(logger: LoggerLike | null | undefined, message: string, extra?: unknown): void {
  if (logger === null || logger === undefined) return;
  try {
    logger.warn(message, extra);
  } catch {
    // A logging sink must never disrupt probing or routing.
  }
}

export function safeDebug(logger: LoggerLike | null | undefined, message: string, extra?: unknown): void {
  if (logger === null || logger === undefined) return;
  try {
    logger.debug(message, extra);
  } catch {
    // A logging sink must never disrupt probing or routing.
  }
}
