/** Persistent per-server detection cache (JSON file inside the project run dir). */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { nowIso } from './util.js';

function slimPing(ping) {
  if (!ping) return null;
  return {
    ok: ping.ok,
    host: ping.host,
    port: ping.port,
    latencyMs: ping.latencyMs,
    legacy: ping.legacy,
    error: ping.error || null,
    version: ping.version || null,
    players: ping.players || null,
    descriptionText: ping.descriptionText ?? null,
    isModded: ping.isModded ?? null,
    forgeData: ping.forgeData || null,
    modinfo: ping.modinfo || null,
    extraKeys: ping.extraKeys || [],
  };
}

function slimProbe(probe) {
  if (!probe) return null;
  return {
    host: probe.host,
    port: probe.port,
    probedAt: probe.probedAt,
    durationMs: probe.durationMs,
    ping: slimPing(probe.ping),
    classification: probe.classification || null,
    clientVersion: probe.clientVersion || null,
    preProbeAdapter: probe.preProbeAdapter || null,
    loginProbe: probe.loginProbe
      ? {
          outcome: probe.loginProbe.outcome,
          stage: probe.loginProbe.stage,
          reason: probe.loginProbe.reason || null,
          failureKind: probe.loginProbe.failureKind || null,
          username: probe.loginProbe.username || null,
          version: probe.loginProbe.version || null,
          protocol: probe.loginProbe.protocol || null,
          durationMs: probe.loginProbe.durationMs ?? null,
          events: (probe.loginProbe.events || []).slice(-12),
        }
      : null,
  };
}

export class ServerCache {
  constructor(file, { ttlMs = 6 * 60 * 60 * 1000 } = {}) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.data = { schema: 1, servers: {} };
    this.load();
  }

  load() {
    try {
      if (this.file && existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.servers && typeof parsed.servers === 'object') this.data = { schema: 1, ...parsed };
      }
    } catch {
      this.data = { schema: 1, servers: {} };
    }
  }

  save() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    } catch {
      /* cache persistence is best-effort */
    }
  }

  static key(host, port) {
    return `${String(host).toLowerCase()}:${Number(port) || 25565}`;
  }

  get(host, port, { ttlMs = this.ttlMs, now = Date.now(), ignoreExpiry = false } = {}) {
    const entry = this.data.servers[ServerCache.key(host, port)];
    if (!entry) return null;
    if (!ignoreExpiry && entry.expiresAt && Date.parse(entry.expiresAt) <= now && ttlMs >= 0) {
      return { ...entry, expired: true };
    }
    return entry;
  }

  set(host, port, { probe, decision, source = 'auto', ttlMs = this.ttlMs }) {
    const key = ServerCache.key(host, port);
    const now = Date.now();
    const entry = {
      key,
      host,
      port: Number(port) || 25565,
      schema: 1,
      source,
      checkedAt: nowIso(),
      expiresAt: new Date(now + ttlMs).toISOString(),
      mode: decision?.mode ?? null,
      backend: decision?.backend ?? null,
      adapter: decision?.adapter ?? null,
      reason: decision?.reason ?? null,
      evidence: decision?.evidence ?? [],
      confidence: decision?.confidence ?? null,
      requestedMode: decision?.requestedMode ?? 'auto',
      probe: slimProbe(probe),
    };
    this.data.servers[key] = entry;
    this.save();
    return entry;
  }

  invalidate(host, port) {
    const key = ServerCache.key(host, port);
    if (this.data.servers[key]) {
      delete this.data.servers[key];
      this.save();
      return true;
    }
    return false;
  }

  list() {
    return Object.values(this.data.servers);
  }

  clear() {
    this.data.servers = {};
    this.save();
  }
}
