/**
 * Connection request validation/normalization for the session manager.
 * Moved out of the app layer so the default connector can normalize requests
 * independently of the manager.
 */
import { AgentError, CODES } from '../../shared/errors.ts';
import { parseRequestedMode } from './router.ts';
import {
  isRecord,
  type ConnectRequest,
  type SessionOwnerRef,
} from './types.ts';

export type ModeKind = 'auto' | 'mineflayer' | 'headlessmc' | 'adapted';

export const DEFAULT_PORT = 25_565;

export function invalidArgs(message: string): AgentError {
  return new AgentError(CODES.INVALID_ARGS, message);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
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

export function optionalTrimmedString(value: unknown, label: string): string | undefined {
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

export function optionalBoolean(value: unknown, label: string): boolean | undefined {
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

export function parseOwner(value: unknown, strict: boolean): SessionOwnerRef | undefined {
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
  const parsed = parseRequestedMode(trimmed === '' ? 'auto' : trimmed);
  if (parsed.kind === 'invalid') throw invalidArgs(parsed.message);
  if (parsed.kind === 'adapted') {
    return { mode: `adapted:${parsed.adapter}`, kind: 'adapted', adapter: parsed.adapter };
  }
  return { mode: parsed.kind, kind: parsed.kind };
}

export interface NormalizedConnectRequest {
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

export function normalizeConnectRequest(raw: unknown): NormalizedConnectRequest {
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
