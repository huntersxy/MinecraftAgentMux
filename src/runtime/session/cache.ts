/** Persistent per-server detection cache (JSON file inside the project run dir). */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { asRecord, isRecord } from './types.ts';
import { nowIso } from './util.ts';

export interface SlimPing {
  readonly ok: unknown;
  readonly host: unknown;
  readonly port: unknown;
  readonly latencyMs: unknown;
  readonly legacy: unknown;
  readonly error: unknown;
  readonly version: unknown;
  readonly players: unknown;
  readonly descriptionText: unknown;
  readonly isModded: unknown;
  readonly forgeData: unknown;
  readonly modinfo: unknown;
  readonly extraKeys: unknown;
}

export interface SlimLoginProbe {
  readonly outcome: unknown;
  readonly stage: unknown;
  readonly reason: unknown;
  readonly failureKind: unknown;
  readonly username: unknown;
  readonly version: unknown;
  readonly protocol: unknown;
  readonly durationMs: unknown;
  readonly events: readonly unknown[];
}

export interface SlimProbe {
  readonly host: unknown;
  readonly port: unknown;
  readonly probedAt: unknown;
  readonly durationMs: unknown;
  readonly ping: SlimPing | null;
  readonly classification: unknown;
  readonly clientVersion: unknown;
  readonly preProbeAdapter: unknown;
  readonly loginProbe: SlimLoginProbe | null;
}

export interface ServerCacheEntry {
  readonly [key: string]: unknown;
  readonly key?: string;
  readonly host?: unknown;
  readonly port?: number;
  readonly schema?: unknown;
  readonly source?: string;
  readonly checkedAt?: string;
  readonly expiresAt?: string;
  readonly mode?: unknown;
  readonly backend?: unknown;
  readonly adapter?: unknown;
  readonly reason?: unknown;
  readonly evidence?: unknown;
  readonly confidence?: unknown;
  readonly requestedMode?: unknown;
  readonly probe?: SlimProbe | null;
  readonly expired?: boolean;
}

interface CacheData {
  readonly schema: number;
  readonly servers: Record<string, ServerCacheEntry>;
}

export interface ServerCacheOptions {
  readonly ttlMs?: number;
}

export interface ServerCacheGetOptions {
  readonly ttlMs?: number;
  readonly now?: number;
  readonly ignoreExpiry?: boolean;
}

export interface ServerCacheSetOptions {
  readonly probe: unknown;
  readonly decision: unknown;
  readonly source?: string;
  readonly ttlMs?: number;
}

function slimPing(ping: unknown): SlimPing | null {
  if (!ping) return null;
  const record = asRecord(ping);
  return {
    ok: record['ok'],
    host: record['host'],
    port: record['port'],
    latencyMs: record['latencyMs'],
    legacy: record['legacy'],
    error: record['error'] ?? null,
    version: record['version'] ?? null,
    players: record['players'] ?? null,
    descriptionText: record['descriptionText'] ?? null,
    isModded: record['isModded'] ?? null,
    forgeData: record['forgeData'] ?? null,
    modinfo: record['modinfo'] ?? null,
    extraKeys: record['extraKeys'] ?? [],
  };
}

function slimProbe(probe: unknown): SlimProbe | null {
  if (!probe) return null;
  const record = asRecord(probe);
  const loginRaw = record['loginProbe'];
  const login = loginRaw ? asRecord(loginRaw) : null;
  const loginEvents = login !== null && Array.isArray(login['events']) ? login['events'] : [];
  return {
    host: record['host'],
    port: record['port'],
    probedAt: record['probedAt'],
    durationMs: record['durationMs'],
    ping: slimPing(record['ping']),
    classification: record['classification'] ?? null,
    clientVersion: record['clientVersion'] ?? null,
    preProbeAdapter: record['preProbeAdapter'] ?? null,
    loginProbe: login !== null
      ? {
          outcome: login['outcome'],
          stage: login['stage'],
          reason: login['reason'] ?? null,
          failureKind: login['failureKind'] ?? null,
          username: login['username'] ?? null,
          version: login['version'] ?? null,
          protocol: login['protocol'] ?? null,
          durationMs: login['durationMs'] ?? null,
          events: loginEvents.slice(-12),
        }
      : null,
  };
}

export class ServerCache {
  readonly file: string;
  readonly ttlMs: number;
  data: CacheData;

  constructor(file: string, { ttlMs = 6 * 60 * 60 * 1000 }: ServerCacheOptions = {}) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.data = { schema: 1, servers: {} };
    this.load();
  }

  load(): void {
    try {
      if (this.file && existsSync(this.file)) {
        const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
        if (isRecord(parsed) && isRecord(parsed['servers'])) {
          const servers: Record<string, ServerCacheEntry> = {};
          for (const [key, value] of Object.entries(parsed['servers'])) {
            if (isRecord(value)) servers[key] = value;
          }
          this.data = { schema: 1, ...parsed, servers };
        }
      }
    } catch {
      this.data = { schema: 1, servers: {} };
    }
  }

  save(): void {
    if (!this.file) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    } catch {
      // Cache persistence is best-effort.
    }
  }

  static key(host: unknown, port: unknown): string {
    return `${String(host).toLowerCase()}:${String(Number(port) || 25_565)}`;
  }

  get(host: unknown, port: unknown, options: ServerCacheGetOptions = {}): ServerCacheEntry | null {
    const { ttlMs = this.ttlMs, now = Date.now(), ignoreExpiry = false } = options;
    const entry = this.data.servers[ServerCache.key(host, port)];
    if (entry === undefined) return null;
    const expiresAt = entry.expiresAt;
    if (!ignoreExpiry && expiresAt && Date.parse(expiresAt) <= now && ttlMs >= 0) {
      return { ...entry, expired: true };
    }
    return entry;
  }

  set(host: unknown, port: unknown, options: ServerCacheSetOptions): ServerCacheEntry {
    const { probe, decision, source = 'auto', ttlMs = this.ttlMs } = options;
    const key = ServerCache.key(host, port);
    const now = Date.now();
    const decisionRecord = asRecord(decision);
    const entry: ServerCacheEntry = {
      key,
      host,
      port: Number(port) || 25_565,
      schema: 1,
      source,
      checkedAt: nowIso(),
      expiresAt: new Date(now + ttlMs).toISOString(),
      mode: decisionRecord['mode'] ?? null,
      backend: decisionRecord['backend'] ?? null,
      adapter: decisionRecord['adapter'] ?? null,
      reason: decisionRecord['reason'] ?? null,
      evidence: decisionRecord['evidence'] ?? [],
      confidence: decisionRecord['confidence'] ?? null,
      requestedMode: decisionRecord['requestedMode'] ?? 'auto',
      probe: slimProbe(probe),
    };
    this.data.servers[key] = entry;
    this.save();
    return entry;
  }

  invalidate(host: unknown, port: unknown): boolean {
    const key = ServerCache.key(host, port);
    if (this.data.servers[key] !== undefined) {
      Reflect.deleteProperty(this.data.servers, key);
      this.save();
      return true;
    }
    return false;
  }

  list(): ServerCacheEntry[] {
    return Object.values(this.data.servers);
  }

  clear(): void {
    this.data = { schema: 1, servers: {} };
    this.save();
  }
}
