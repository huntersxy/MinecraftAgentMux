/**
 * HTTP client for the embedded client-side NeoForge AgentBridgeServer
 * (`client-mods/baritone-bridge`).
 *
 * Discovers the running bridge via `<profileDir>/mcagent-bridge.json`,
 * verifies `/health`, and exposes unified world/inventory/container/interact/
 * recipe/craft primitives so HeadlessMC real clients achieve full parity with
 * Mineflayer protocol bots.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { LoggerPort } from '../ports/index.ts';
import { AgentError, CODES } from '../shared/errors.ts';
import { errorMessage, isRecord, type UnknownRecord } from './util.ts';

type ErrorCode = (typeof CODES)[keyof typeof CODES];

export interface ClientBridgeClientOptions {
  readonly profileDir?: string | null;
  readonly logger?: LoggerPort | null;
  readonly expectedPid?: number | null;
}

export interface ClientBridgeDiscoverOptions {
  readonly expectedPid?: number | null;
  readonly timeoutMs?: number;
}

export interface ClientBridgeDiscoverResult {
  readonly available: boolean;
  readonly reason?: string;
  readonly port?: number;
  readonly pid?: number | null;
  readonly version?: string | null;
  readonly health?: UnknownRecord;
}

function resolveBridgeErrorCode(rawCode: unknown, status: number): ErrorCode {
  if (typeof rawCode === 'string' && Object.hasOwn(CODES, rawCode)) {
    return (CODES as Readonly<Record<string, ErrorCode>>)[rawCode] ?? CODES.ACTION_FAILED;
  }
  return status === 400 ? CODES.INVALID_ARGS : CODES.ACTION_FAILED;
}

export class ClientBridgeClient {
  public readonly profileDir: string | null;
  public readonly logger: LoggerPort | null;
  public expectedPid: number | null;
  public port: number | null;
  public token: string | null;
  public pid: number | null;
  public version: string | null;
  public available: boolean;
  public lastError: string | null;

  constructor(options: ClientBridgeClientOptions = {}) {
    this.profileDir = options.profileDir ?? null;
    this.logger = options.logger ?? null;
    this.expectedPid = options.expectedPid ?? null;
    this.port = null;
    this.token = null;
    this.pid = null;
    this.version = null;
    this.available = false;
    this.lastError = null;
  }

  descriptorPath(): string | null {
    if (!this.profileDir) return null;
    return path.join(this.profileDir, 'mcagent-bridge.json');
  }

  reset(): void {
    this.port = null;
    this.token = null;
    this.pid = null;
    this.version = null;
    this.available = false;
    this.lastError = null;
  }

  async discover(options: ClientBridgeDiscoverOptions = {}): Promise<ClientBridgeDiscoverResult> {
    const expectedPid = options.expectedPid ?? this.expectedPid;
    const timeoutMs = options.timeoutMs ?? 4000;
    this.expectedPid = expectedPid;
    const file = this.descriptorPath();
    if (!file || !existsSync(file)) {
      this.available = false;
      this.lastError = 'mcagent-bridge.json not found';
      return { available: false, reason: this.lastError };
    }
    let desc: unknown;
    try {
      desc = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e: unknown) {
      this.available = false;
      this.lastError = `invalid bridge descriptor: ${errorMessage(e)}`;
      return { available: false, reason: this.lastError };
    }
    if (!isRecord(desc) || !desc['port'] || !desc['token']) {
      this.available = false;
      this.lastError = 'bridge descriptor missing port/token';
      return { available: false, reason: this.lastError };
    }
    if (this.expectedPid !== null && Number(desc['pid']) !== this.expectedPid) {
      this.reset();
      this.lastError = 'Bridge descriptor does not belong to the selected game process';
      return { available: false, reason: this.lastError };
    }
    this.port = Number(desc['port']);
    const rawToken = desc['token'];
    this.token = typeof rawToken === 'string'
      ? rawToken
      : typeof rawToken === 'number' || typeof rawToken === 'boolean'
        ? String(rawToken)
        : '';
    this.pid = typeof desc['pid'] === 'number' ? desc['pid'] : null;
    this.version = typeof desc['version'] === 'string' ? desc['version'] : null;
    try {
      const h = await this.request('GET', '/health', null, timeoutMs);
      if (h['ok']) {
        this.available = true;
        this.lastError = null;
        if (typeof h['version'] === 'string' && h['version'] !== '') this.version = h['version'];
        return {
          available: true,
          port: this.port,
          pid: this.pid,
          version: this.version,
          health: h,
        };
      }
    } catch (e: unknown) {
      this.lastError = errorMessage(e);
    }
    this.available = false;
    return { available: false, reason: this.lastError ?? 'health check failed' };
  }

  async request(
    method: string,
    route: string,
    body: unknown = null,
    timeoutMs = 15000,
  ): Promise<UnknownRecord> {
    if (this.port === null || !this.token) {
      throw new AgentError(CODES.BACKEND_UNAVAILABLE, 'Client bridge is not connected/discovered');
    }
    const url = `http://127.0.0.1:${this.port}${route}`;
    const init: RequestInit = {
      method,
      headers: {
        'X-McAgent-Token': this.token,
        ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    };
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (e: unknown) {
      this.available = false;
      throw new AgentError(CODES.BACKEND_ERROR, `Client bridge ${method} ${route} failed: ${errorMessage(e)}`, { route });
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AgentError(
        CODES.BACKEND_ERROR,
        `Client bridge ${route} returned non-JSON: ${text.slice(0, 200)}`,
        { route, status: res.status },
      );
    }
    const json = isRecord(parsed) ? parsed : {};
    if (!res.ok || json['ok'] === false) {
      const code = resolveBridgeErrorCode(json['code'], res.status);
      const message = typeof json['message'] === 'string' && json['message'] !== ''
        ? json['message']
        : `Client bridge ${route} error (HTTP ${res.status})`;
      throw new AgentError(code, message, {
        route,
        status: res.status,
        bridgeCode: json['code'],
      });
    }
    return json;
  }

  async ensureAvailable(): Promise<boolean> {
    if (this.available) return true;
    const d = await this.discover();
    return d.available;
  }

  health(timeoutMs = 5000): Promise<UnknownRecord> {
    return this.request('GET', '/health', null, timeoutMs);
  }

  state(timeoutMs = 8000): Promise<UnknownRecord> {
    return this.request('GET', '/state', null, timeoutMs);
  }

  observe(args: UnknownRecord = {}, timeoutMs = 15000): Promise<UnknownRecord> {
    return this.request('POST', '/observe', args, timeoutMs);
  }

  findBlocks(args: UnknownRecord = {}, timeoutMs = 15000): Promise<UnknownRecord> {
    return this.request('POST', '/blocks/find', args, timeoutMs);
  }

  blocksAt(args: UnknownRecord = {}, timeoutMs = 8000): Promise<UnknownRecord> {
    return this.request('POST', '/blocks/at', args, timeoutMs);
  }

  /** Read a bounded voxel box in one client-thread transaction. */
  blocksBox(args: UnknownRecord = {}, timeoutMs = 12000): Promise<UnknownRecord> {
    return this.request('POST', '/blocks/box', args, timeoutMs);
  }

  inventory(timeoutMs = 8000): Promise<UnknownRecord> {
    return this.request('GET', '/inventory', null, timeoutMs);
  }

  container(timeoutMs = 8000): Promise<UnknownRecord> {
    return this.request('GET', '/container', null, timeoutMs);
  }

  containerClick(args: UnknownRecord = {}, timeoutMs = 10000): Promise<UnknownRecord> {
    return this.request('POST', '/container/click', args, timeoutMs);
  }

  containerClose(timeoutMs = 8000): Promise<UnknownRecord> {
    return this.request('POST', '/container/close', {}, timeoutMs);
  }

  look(args: UnknownRecord = {}, timeoutMs = 8000): Promise<UnknownRecord> {
    return this.request('POST', '/look', args, timeoutMs);
  }

  interact(args: UnknownRecord = {}, timeoutMs = 65000): Promise<UnknownRecord> {
    return this.request('POST', '/interact', args, timeoutMs);
  }

  recipes(args: UnknownRecord = {}, timeoutMs = 10000): Promise<UnknownRecord> {
    return this.request('POST', '/recipes', args, timeoutMs);
  }

  craft(args: UnknownRecord = {}, timeoutMs = 30000): Promise<UnknownRecord> {
    return this.request('POST', '/craft', args, timeoutMs);
  }

  chat(args: UnknownRecord = {}, timeoutMs = 8000): Promise<UnknownRecord> {
    return this.request('POST', '/chat', args, timeoutMs);
  }
}
