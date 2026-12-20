/**
 * Small, scoped and human-readable world memory.
 *
 * Memory is deliberately separate from the action queue. A queue is short-lived
 * execution state, while this store keeps facts that are useful after a
 * reconnect, such as a home entrance, a farm location or a known danger.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function now() {
  return new Date().toISOString();
}

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function safeJson(file) {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
}

function normalizeScope(scope = {}) {
  const serverKey = String(scope.serverKey || 'local').trim().toLowerCase();
  const dimension = String(scope.dimension || 'overworld').trim().toLowerCase();
  return { serverKey, dimension };
}

function scopeKey(scope) {
  const s = normalizeScope(scope);
  return `${s.serverKey}|${s.dimension}`;
}

export class WorldMemory {
  constructor(file, { maxEntries = 500 } = {}) {
    this.file = file;
    this.maxEntries = Math.max(32, Number(maxEntries) || 500);
    this.data = safeJson(file) || { version: 1, scopes: {} };
    if (!this.data || typeof this.data !== 'object') this.data = { version: 1, scopes: {} };
    this.data.version = 1;
    this.data.scopes = this.data.scopes && typeof this.data.scopes === 'object' ? this.data.scopes : {};
    this._pruneExpired(false);
  }

  scopeKey(scope) {
    return scopeKey(scope);
  }

  scopeFromAgent(agent, state = null) {
    const session = agent?.session || {};
    const dimension = state?.game?.dimension || state?.dimension || 'overworld';
    return normalizeScope({
      serverKey: session.host ? `${session.host}:${session.port || 25565}` : 'local',
      dimension,
    });
  }

  _scope(scope, create = true) {
    const normalized = normalizeScope(scope);
    const key = scopeKey(normalized);
    if (!this.data.scopes[key] && create) {
      this.data.scopes[key] = { ...normalized, entries: {} };
    }
    return this.data.scopes[key] || null;
  }

  _write() {
    const dir = path.dirname(this.file);
    mkdirSync(dir, { recursive: true });
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(temp, this.file);
  }

  _pruneExpired(write = true) {
    const t = Date.now();
    let changed = false;
    for (const scope of Object.values(this.data.scopes || {})) {
      for (const [key, entry] of Object.entries(scope.entries || {})) {
        if (entry?.expiresAt && Date.parse(entry.expiresAt) <= t) {
          delete scope.entries[key];
          changed = true;
        }
      }
    }
    if (changed && write) this._write();
    return changed;
  }

  remember({ scope, key, category = 'general', value = null, note = null, pos = null, ttlMs = null } = {}) {
    if (!key || typeof key !== 'string') throw new Error('memory key is required');
    const bucket = this._scope(scope);
    const old = bucket.entries[key] || {};
    const at = now();
    const entry = {
      id: old.id || `mem-${randomUUID().slice(0, 10)}`,
      key,
      category: String(category || 'general'),
      value: clone(value),
      ...(note ? { note: String(note) } : {}),
      ...(pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y)) && Number.isFinite(Number(pos.z))
        ? { pos: { x: Number(pos.x), y: Number(pos.y), z: Number(pos.z) } }
        : {}),
      createdAt: old.createdAt || at,
      updatedAt: at,
      ...(Number(ttlMs) > 0 ? { expiresAt: new Date(Date.now() + Number(ttlMs)).toISOString() } : old.expiresAt ? { expiresAt: old.expiresAt } : {}),
    };
    bucket.entries[key] = entry;
    this._trim();
    this._write();
    return clone({ ok: true, action: 'remember', scope: { serverKey: bucket.serverKey, dimension: bucket.dimension }, entry });
  }

  recall({ scope, key, category, query, limit = 50 } = {}) {
    this._pruneExpired();
    const bucket = this._scope(scope, false);
    if (!bucket) return { ok: true, action: 'recall', scope: normalizeScope(scope), count: 0, entries: [] };
    const q = query ? String(query).toLowerCase() : null;
    const list = Object.values(bucket.entries || {})
      .filter((entry) => !key || entry.key === key)
      .filter((entry) => !category || entry.category === category)
      .filter((entry) => !q || JSON.stringify(entry).toLowerCase().includes(q))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
    return { ok: true, action: 'recall', scope: { serverKey: bucket.serverKey, dimension: bucket.dimension }, count: list.length, entries: clone(list) };
  }

  forget({ scope, key, category } = {}) {
    const bucket = this._scope(scope, false);
    if (!bucket) return { ok: true, action: 'forget', removed: 0 };
    let removed = 0;
    for (const [entryKey, entry] of Object.entries(bucket.entries || {})) {
      if ((!key || entryKey === key) && (!category || entry.category === category)) {
        delete bucket.entries[entryKey];
        removed++;
      }
    }
    if (removed) this._write();
    return { ok: removed > 0, action: 'forget', removed };
  }

  _trim() {
    const all = [];
    for (const [sk, scope] of Object.entries(this.data.scopes || {})) {
      for (const [key, entry] of Object.entries(scope.entries || {})) all.push({ sk, key, at: Date.parse(entry.updatedAt) || 0 });
    }
    if (all.length <= this.maxEntries) return;
    all.sort((a, b) => a.at - b.at);
    for (const old of all.slice(0, all.length - this.maxEntries)) delete this.data.scopes[old.sk]?.entries?.[old.key];
  }

  snapshot({ scope = null, limit = 200 } = {}) {
    this._pruneExpired();
    const scopes = scope ? [this._scope(scope, false)].filter(Boolean) : Object.values(this.data.scopes || {});
    const entries = scopes.flatMap((s) => Object.values(s.entries || {}).map((entry) => ({
      scope: { serverKey: s.serverKey, dimension: s.dimension },
      ...entry,
    })));
    entries.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { ok: true, version: this.data.version, scopes: scopes.length, count: entries.length, entries: clone(entries.slice(0, Math.max(1, Math.min(500, Number(limit) || 200)))) };
  }

  summary() {
    let count = 0;
    let scopes = 0;
    for (const scope of Object.values(this.data.scopes || {})) {
      scopes++;
      count += Object.keys(scope.entries || {}).length;
    }
    return { file: this.file, version: this.data.version, scopes, entries: count };
  }

  async handle(args = {}, scope = {}) {
    const action = String(args.action || 'recall').toLowerCase();
    if (action === 'remember' || action === 'save') return this.remember({ ...args, scope });
    if (action === 'recall' || action === 'get' || action === 'list') return this.recall({ ...args, scope });
    if (action === 'forget' || action === 'delete') return this.forget({ ...args, scope });
    if (action === 'snapshot') return this.snapshot({ scope: args.allScopes ? null : scope, limit: args.limit });
    throw new Error(`Unknown memory action "${args.action}". Supported: remember, recall, forget, snapshot`);
  }
}

